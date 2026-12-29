package zoo.android

import android.app.Activity
import android.net.Network
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.DecodedImageCache

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class StartupSessionBindingTest {
    private val controller = Robolectric.buildActivity(Activity::class.java).create()
    private val activity = controller.get()
    private val account = ShareAccount("https://startup.test", "me")
    private val identity = PushIdentity(account.server, account.userId, "current")
    private val channels = StartupChannels(activity, account) { _, _, _, _ -> error("Unexpected body") }

    @AfterTest fun destroy() { controller.destroy() }

    private class Host(var identity: PushIdentity) : StartupHost<StartupConnection> {
        override val active = MutableStateFlow<StartupConnection?>(null)
        override val canRestore = true
        override fun acceptsStartupCache(attempt: RestoreProgress) = identity == attempt.identity
        override fun imagesFor(account: ShareAccount?): DecodedImageCache? = null
        private val home = SavedHomeDisplay("home", null, emptyMap())
        val requestedHome = CompletableDeferred<ShareAccount>()
        override suspend fun savedHome(attempt: RestoreProgress, account: ShareAccount): SavedHomeDisplay {
            requestedHome.complete(account)
            return home
        }
        override fun watchRetry(listener: (Network?) -> Unit) = {}
        override suspend fun restore() = error("Unexpected second restore")
    }

    private fun window(host: Host, progress: RestoreProgress, result: Deferred<StartupConnection?>) =
        StartupSessionBinding(activity, host, NetworkLifecycleObserver(), CompletableDeferred(progress to result)) { _, _ -> }

    @Test fun onlyTheLoginThatOwnsTheChannelsMayPublishAnOfflineDisplay() = runTest {
        for (id in listOf(identity, identity.copy(user = "other"), identity.copy(server = "https://other.test"))) {
            val progress = RestoreProgress(id)
            progress.channels.complete(channels)
            val binding = window(Host(id), progress, CompletableDeferred<StartupConnection?>().apply { complete(null) })
            val shown = mutableListOf<StartupSnapshot>()
            assertNull(binding.restore(null) { shown += it })
            if (id == identity) assertEquals("home", shown.last().home?.timeline)
            else assertTrue(shown.isEmpty(), "A different server or user must not adopt the previous channel list")
        }
    }

    @Test fun savedHomeDoesNotWaitForTheChannelIndexAndCannotCrossAccounts() = runTest {
        for (other in listOf(true, false)) {
            val host = Host(identity)
            val release = CompletableDeferred<Unit>()
            val sessions = SharedSession<StartupConnection>(backgroundScope, { identity }) { error("Unexpected session") }
            val saved = if (other) account.copy(userId = "another") else account
            val (progress, result) = sessions.acquire { attempt ->
                attempt.withChannels({ release.await(); channels.takeUnless { other } }, saved) { null }
            }
            val displayed = mutableListOf<StartupSnapshot>()
            val load = launch { window(host, progress, result).restore(null) { displayed += it } }
            runCurrent()
            assertEquals(!other, host.requestedHome.isCompleted)
            assertTrue(displayed.isEmpty())
            release.complete(Unit)
            load.join()
            if (other) {
                assertTrue(displayed.isEmpty())
                assertFalse(host.requestedHome.isCompleted)
            } else {
                assertEquals(account, host.requestedHome.await())
                assertEquals(account, displayed.last().account)
            }
        }
    }

    @Test fun aTemporaryFailureKeepsTheParallelChannelReadForEveryWindow() = runTest {
        supervisorScope {
            val started = mutableSetOf<String>()
            val read = CompletableDeferred<Unit>()
            val login = CompletableDeferred<Unit>()
            val sessions = SharedSession<StartupConnection>(this, { identity }) { error("Unexpected session") }
            val (progress, result) = sessions.acquire { attempt ->
                attempt.withChannels({
                    started += "index"
                    read.await()
                    channels
                }) {
                    started += "login"
                    login.await()
                    throw LoginFailure("temporary")
                }
            }
            val host = Host(identity)
            val first = window(host, progress, result)
            val second = window(host, progress, result)
            val displayed = mutableListOf<StartupSnapshot>()
            val windows = listOf(first, second).map { route ->
                launch {
                    assertFailsWith<LoginFailure> { route.restore(null) { displayed += it } }
                }
            }
            runCurrent()
            assertEquals(setOf("index", "login"), started)
            login.complete(Unit)
            runCurrent()
            assertTrue(displayed.isEmpty())
            read.complete(Unit)
            windows.forEach { it.join() }
            val homes = displayed.mapNotNull { it.home }
            assertEquals(listOf("home", "home"), homes.map { it.timeline })
            assertTrue(homes.first() !== homes.last())
            assertTrue(displayed.all { it.channels === channels })
        }
    }

    @Test fun aRejectedLoginInvalidatesAllWaitersBeforeACancelledDatabaseReadFinishes() = runTest {
        supervisorScope {
            val read = CompletableDeferred<Unit>()
            val login = CompletableDeferred<Unit>()
            val sessions = SharedSession<StartupConnection>(this, { identity }) { error("Unexpected session") }
            val (progress, result) = sessions.acquire { attempt ->
                attempt.withChannels({
                    withContext(NonCancellable) { read.await() }
                    channels
                }) {
                    login.await()
                    throw LoginFailure("expired", requiresLogin = true)
                }
            }
            val displayed = mutableListOf<StartupSnapshot>()
            var expired = 0
            val windows = List(2) {
                val route = window(Host(identity), progress, result)
                launch {
                    assertFailsWith<LoginFailure> { route.restore(null) { displayed += it } }
                    expired++
                }
            }
            runCurrent()
            login.complete(Unit)
            runCurrent()
            val beforeDatabase = expired
            read.complete(Unit)
            windows.forEach { it.join() }
            result.join()
            assertEquals(2, beforeDatabase)
            assertTrue(displayed.isEmpty())
        }
    }

    @Test fun expiredLoginStopsTheWindowBeforeASlowIndexReturns() = runTest {
        val preparing = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val progress = RestoreProgress(identity)
        progress.channels.complete(object : StartupDisplaySource by channels {
            override suspend fun prepareDisplay() {
                preparing.complete(Unit)
                withContext(NonCancellable) { release.await() }
            }
        })
        val result = CompletableDeferred<StartupConnection?>()
        val binding = window(Host(identity), progress, result)
        val shown = mutableListOf<StartupSnapshot>()
        var expired = false
        val load = launch {
            assertFailsWith<LoginFailure> { binding.restore(null) { shown += it } }
            expired = true
        }
        preparing.await()
        result.completeExceptionally(LoginFailure("expired", requiresLogin = true))
        runCurrent()
        val beforeIndex = expired
        release.complete(Unit)
        load.join()
        assertTrue(beforeIndex)
        assertTrue(shown.isEmpty())
    }
}
