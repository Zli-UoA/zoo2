package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield

class StartupSessionStoreTest {
    private class Source : StartupSessions<String, String> {
        val reads = mutableListOf<(String) -> Unit>()
        val previousCaches = mutableListOf<String?>()
        val results = mutableListOf<CompletableDeferred<String?>>()
        val end = CompletableDeferred<String>()
        var owner = "first"
        var connected = mutableListOf<String>()
        var retry: ((Boolean) -> Unit)? = null

        override suspend fun restore(previous: String?, publish: (String) -> Unit): String? {
            previousCaches += previous
            reads += publish
            val result = CompletableDeferred<String?>()
            results += result
            return result.await()
        }
        override fun failure(cause: Exception?) = StartupFailure(retry = true, onReconnect = true)
        override suspend fun waitForRetry(failure: StartupFailure, delayedRetryUsed: Boolean, retry: (Boolean) -> Unit) {
            this.retry = retry
            awaitCancellation()
        }
        override suspend fun ended(running: String) = end.await()
        override fun validCache(cache: String, running: String?) = cache == owner && (running == null || cache == running)
        override fun validSession(running: String) = running == owner
        override fun changed(previous: StartupSession<String, String>, next: StartupSession<String, String>) {
            if (previous.running != next.running) next.running?.let(connected::add)
        }
    }

    @Test fun stoppedWindowCannotPublishItsLateReadOrReconnectAfterAnotherAccountHasTakenOver() = runTest {
        val source = Source()
        val store = StartupSessionStore(backgroundScope, source)
        store.dispatch(StartupSessionIntent.Visibility(true))
        yield()
        store.dispatch(StartupSessionIntent.Visibility(false))
        store.dispatch(StartupSessionIntent.Visibility(true))
        yield()
        source.reads.first()("first")
        assertNull(store.state.value.cache)
        source.reads.last()("first")
        assertEquals("first", store.state.value.cache)
        source.results.last().complete(null)
        yield()
        yield()
        assertTrue(store.state.value.failure.onReconnect)
        val retry = checkNotNull(source.retry)
        retry(false)
        retry(false)
        yield()
        assertEquals(3, source.reads.size)
        assertEquals("first", source.previousCaches.last())
        source.owner = "second"
        source.results.last().complete("second")
        yield()
        assertNull(store.state.value.cache)
        assertEquals("second", store.state.value.running)
        retry(false)
        store.dispatch(StartupSessionIntent.Visibility(false))
        source.end.complete("expired")
        yield()
        yield()
        assertNull(store.state.value.running)
        assertEquals("expired", store.state.value.failure.error)
        assertEquals(listOf("second"), source.connected)
        store.close()
    }

    @Test fun browserReturnWhileHiddenFinishesOnceAndNeverReplaysTheLoginOnResume() = runTest {
        val source = Source()
        val store = StartupSessionStore(backgroundScope, source)
        store.dispatch(StartupSessionIntent.Visibility(true))
        yield()
        source.results.single().complete(null)
        yield()
        val browser = CompletableDeferred<String>()
        val login = async { store.login { browser.await() } }
        yield()
        store.dispatch(StartupSessionIntent.Visibility(false))
        browser.complete("first")
        login.await()
        store.dispatch(StartupSessionIntent.Visibility(true))
        store.dispatch(StartupSessionIntent.Retry)
        yield()
        assertEquals(listOf("first"), source.connected)
        assertEquals(1, source.reads.size)
        assertEquals(StartupPhase.Connected, store.state.value.phase)
        store.close()
    }

    @Test fun aClosedWindowCannotLaunchAnOldSignInCallback() = runTest {
        val source = Source()
        val store = StartupSessionStore(backgroundScope, source)
        store.dispatch(StartupSessionIntent.Visibility(true))
        yield()
        source.results.single().complete(null)
        yield()
        store.close()
        assertFailsWith<CancellationException> { store.login { error("Closed window launched authorization") } }
    }
}
