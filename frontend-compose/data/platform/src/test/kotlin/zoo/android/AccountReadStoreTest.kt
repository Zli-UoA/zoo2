package zoo.android

import zoo.*
import android.app.Activity
import androidx.compose.runtime.mutableStateOf
import kotlin.coroutines.CoroutineContext
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.ZooApi
import zoo.android.ui.ThemeTopic

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AccountReadStoreTest {
    private val activity by lazy { Robolectric.buildActivity(Activity::class.java).setup().get() }
    private val account = ShareAccount("https://cache.test", "me")
    private val root get() = accountCacheDirectory(activity, account.server, account.userId)
    private val response = """{"topics":[{"prefix":"dev_","name":"開発","private":"ignored"}],"extra":"ignored"}"""
    private val expected = TopicRegistry(listOf(ThemeTopic("dev_", "開発")))

    private fun api(http: HttpClient): ZooApi {
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val platform = testAndroidPlatform(activity, http, config)
        return ZooApi(config, object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }, http)
    }

    private fun restart() = AccountReadStore.Registry().open(activity, account)

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun mentionDirectoryAndActorSurviveOfflineButCannotAuthorizeFederation() = runTest {
        var profileReads = 0
        var statusReads = 0
        var phase = 0
        suspend fun open(online: Boolean, who: ShareAccount = account, check: suspend (Session) -> Unit) {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val http = HttpClient(MockEngine(MockEngineConfig().apply {
                this.dispatcher = dispatcher
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/emoji-accounts" -> {
                            profileReads++
                            if (phase == 0) respond("""{"accounts":[{"username":"alice","display_name":"アリス","avatar_url":"https://test/avatar?signature=x","other":"ignored"}]}""")
                            else respond("""{"accounts":[]}""")
                        }
                        "/api/activitypub/status" -> {
                            statusReads++
                            if (phase == 0) respond("""{"enabled":true,"actor":"https://test/users/me"}""")
                            else respond("{}", HttpStatusCode.Forbidden)
                        }
                        else -> awaitCancellation()
                    }
                }
            }))
            val registry = AccountReadStore.Registry(dispatcher)
            val store = registry.open(activity, who)
            val config = zoo.Config(who.server, "/api/shapes", who.userId, false)
            val platform = testAndroidPlatform(activity, http, config)
            val transport = object : Platform by platform {
                override val displayReads = store
                override suspend fun headers() = emptyMap<String, String>()
            }
            val lifetime = CoroutineScope(backgroundScope.coroutineContext + SupervisorJob(backgroundScope.coroutineContext[Job]))
            val session = Session(Repository(config, transport, http, lifetime, synchronize = false),
                lifetime, Environment(online = online), activityPubDisplayDispatcher = dispatcher)
            try {
                session.start()
                session.loadAccountProfiles()
                runCurrent()
                check(session)
            } finally {
                lifetime.cancel()
                session.close()
                platform.close()
                registry.logout(store, erase = false)
                http.close()
            }
        }
        open(online = true) { assertEquals(true, it.activityPubAvailable) }
        open(online = false) {
            val alice = it.mentionProfiles.getValue("alice")
            assertEquals("アリス", alice.text("display_name"))
            assertFalse(alice.present("other") || alice.present("avatar_url"))
            assertEquals("https://test/users/me", it.activityPubActor)
            assertNull(it.activityPubAvailable)
        }
        open(online = false, who = account.copy(userId = "other")) {
            assertTrue(it.accountProfiles.isEmpty())
            assertNull(it.activityPubActor)
        }
        assertEquals(1, profileReads)
        assertEquals(1, statusReads)
        phase++
        open(online = true) { assertTrue(it.accountProfiles.isEmpty()) }
        open(online = false) {
            assertNull(it.activityPubActor)
            assertTrue(it.accountProfiles.isEmpty())
        }
        assertEquals(2, profileReads)
        assertEquals(2, statusReads)
    }

    @Test fun failedMigrationLeavesLegacyIntactAndRetriesOnRestart() {
        val legacy = AccountCache(root)
        val key = ThemeTopics.legacyKey(account)
        legacy.write(key, response)
        // 保存先のディレクトリを作れない状態にする。
        val blocked = DisplayDatabase.open(activity, account).file.parentFile!!
        blocked.writeText("blocked")
        assertNull(restart().entry(ThemeTopics, Unit).value)
        assertEquals(response, legacy.read(key))
        assertTrue(blocked.delete())
        assertEquals(expected, restart().entry(ThemeTopics, Unit).value)
        assertNull(legacy.read(key))
        assertEquals(expected, restart().entry(ThemeTopics, Unit).value)
    }

    @Test fun versionedReadsTakePrecedenceAndSurviveExpirationWithoutLegacyFiles() {
        val legacy = AccountCache(root)
        val reads = AccountCache(root.resolve("reads"))
        val slot = "12:theme-topics:/api/workspace/theme-topics"
        reads.write(slot, "v1\n$response")
        legacy.write(ThemeTopics.legacyKey(account), """{"topics":[]}""")
        val folders = AccountFolders(activity, account)
        assertEquals(expected, folders.registry.value)
        folders.expire()
        assertNull(folders.registry.value)
        assertNull(reads.read(slot))
        assertNull(legacy.read(ThemeTopics.legacyKey(account)))
        assertEquals(expected, AccountFolders(activity, account).registry.value)
    }

    @Test fun savesOnlyDisplayFieldsAndDistinguishesEmptyFromMissing() = runTest {
        val replies = ArrayDeque(listOf(response, """{"topics":[{}]}""", """{"topics":[]}"""))
        HttpClient(MockEngine { respond(replies.removeFirst()) }).use { http ->
            val api = api(http)
            val first = restart().entry(ThemeTopics, Unit)
            assertNull(first.value)
            first.refresh(api)
            val slot = "read:12:theme-topics:/api/workspace/theme-topics"
            assertFalse(assertNotNull(DisplayDatabase.open(activity, account).transaction { read(slot) }).contains("ignored"))
            val restored = restart().entry(ThemeTopics, Unit)
            assertEquals(expected, restored.value)
            restored.refresh(api)
            assertEquals(expected, restored.value)
            restored.refresh(api)
            assertEquals(TopicRegistry(emptyList()), restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun aTemporaryFailureKeepsTheSavedTopicsButDenialClearsAllReadersAndDisk() = runTest {
        val denial = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        var reads = 0
        HttpClient(MockEngine {
            when (++reads) {
                1 -> respond(response)
                2 -> respond("{}", HttpStatusCode.ServiceUnavailable)
                else -> {
                    started.complete(Unit)
                    denial.await()
                    respond("{}", HttpStatusCode.Forbidden)
                }
            }
        }).use { http ->
            val api = api(http)
            val store = restart()
            val entry = store.entry(ThemeTopics, Unit)
            entry.refresh(api)
            assertNull(entry.refresh(api))
            assertEquals(expected, entry.value)
            val one = mutableStateOf<TopicRegistry?>(expected)
            val two = mutableStateOf<TopicRegistry?>(expected)
            val first = launch(start = CoroutineStart.UNDISPATCHED) { entry.refresh(api, one) }
            started.await()
            val second = launch(start = CoroutineStart.UNDISPATCHED) { store.entry(ThemeTopics, Unit).refresh(api, two) }
            denial.complete(Unit)
            joinAll(first, second)
            assertEquals(3, reads)
            assertNull(entry.value)
            assertNull(one.value)
            assertNull(two.value)
            assertNull(restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun lateDenialCannotPurgeTheFolderAcceptedOnTheNewConnection() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var network = 0L
        var calls = 0
        HttpClient(MockEngine {
            if (++calls == 1) {
                started.complete(Unit)
                release.await()
                respond("{}", HttpStatusCode.Forbidden)
            } else respond(response)
        }).use { http ->
            val api = api(http)
            val entry = restart().entry(ThemeTopics, Unit)
            val old = async { entry.refresh(api, connection = { network }) {} }
            started.await()
            network++
            assertEquals(expected, entry.refresh(api, connection = { network }) {}?.display)
            release.complete(Unit)
            assertNull(old.await())
            assertEquals(2, calls)
            assertEquals(expected, entry.value)
            assertEquals(expected, restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun excludedAndNoStoreResultsAreOnlyAvailableToTheCaller() = runTest {
        val excluded = object : ReadResource<Unit, TopicRegistry>("temporary", ThemeTopics.codec,
            CachePolicy.Excluded("端末への保存禁止")) {
            override fun path(params: Unit) = "/temporary"
        }
        HttpClient(MockEngine {
            respond(response, headers = if (it.url.encodedPath == "/temporary") Headers.Empty
                else headersOf(HttpHeaders.CacheControl, "private, No-Store"))
        }).use { http ->
            val api = api(http)
            for (resource in listOf(excluded, ThemeTopics)) {
                val entry = restart().entry(resource, Unit)
                assertEquals(expected, entry.refresh(api)?.display)
                assertNull(entry.value)
                assertNull(restart().entry(resource, Unit).value)
            }
            assertTrue(root.resolve("reads").listFiles().isNullOrEmpty())
        }
    }

    @Test fun noStoreReplacesTheVisibleFolderBeforeDeletionEvenIfTheCallerLeaves() = runTest {
        AccountCache(root).write(ThemeTopics.legacyKey(account), response)
        val deletion = CompletableDeferred<Runnable>()
        val io = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                deletion.complete(block)
            }
        }
        val entry = AccountReadStore.Registry(io).open(activity, account).entry(ThemeTopics, Unit)
        val transient = mutableStateOf<TopicRegistry?>(null)
        fun displayed() = entry.value ?: transient.value
        assertEquals(expected, displayed())
        HttpClient(MockEngine {
            respond(response.replace("開発", "技術"), headers = headersOf(HttpHeaders.CacheControl, "no-store"))
        }).use { http ->
            val api = api(http)
            val request = launch { entry.refresh(api, transient) }
            val pending = deletion.await()
            try {
                assertNull(entry.value)
                assertEquals("技術", displayed()?.topics?.single()?.name)
                request.cancelAndJoin()
                assertEquals("技術", displayed()?.topics?.single()?.name)
            } finally {
                pending.run()
            }
            assertNull(restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun settingsSavedWhileReadIsRunningSurviveTheOlderResponse() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        HttpClient(MockEngine {
            started.complete(Unit)
            release.await()
            respond(response)
        }).use { http ->
            val entry = restart().entry(ThemeTopics, Unit)
            val read = async { entry.refresh(api(http)) }
            started.await()
            val edited = TopicRegistry(listOf(ThemeTopic("ops_", "運用")))
            entry.publish(edited, reusable = true)
            release.complete(Unit)
            assertNull(read.await())
            assertEquals(edited, entry.value)
            assertEquals(edited, restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun adminReentryWaitsForSaveAndAnOlderWindowCannotOverwriteIt() = runTest {
        val oldStarted = CompletableDeferred<Unit>()
        val oldRelease = CompletableDeferred<Unit>()
        val saveRelease = CompletableDeferred<Unit>()
        val currentStarted = CompletableDeferred<Unit>()
        val currentRelease = CompletableDeferred<Unit>()
        var count = 0
        HttpClient(MockEngine {
            if (++count == 1) {
                oldStarted.complete(Unit)
                oldRelease.await()
                respond("""{"enabled":false}""")
            } else {
                currentStarted.complete(Unit)
                currentRelease.await()
                respond("""{"enabled":true}""")
            }
        }).use { http ->
            val api = api(http)
            val entry = restart().entry(AdminResource, AdminRead.Posting)
            suspend fun read() = entry.readLatest(api, {}) { it.value.toString() }
            val old = async { read() }
            oldStarted.await()
            val saving = async(start = CoroutineStart.UNDISPATCHED) { entry.change(0) { saveRelease.await() } }
            val reopened = async(start = CoroutineStart.UNDISPATCHED) { read() }
            assertEquals(1, count)
            saveRelease.complete(Unit)
            assertEquals(1L, saving.await()?.first)
            currentStarted.await()
            oldRelease.complete(Unit)
            currentRelease.complete(Unit)
            val result = reopened.await()
            assertEquals(1L to """{"enabled":true}""", result)
            assertEquals(result, old.await())
            assertNull(entry.change(0) { error("stale write") })
            assertNull(entry.value)
        }
    }

    @Test fun incompatibleVersionAndCorruptEntryLeaveOtherKeysReadable() = runTest {
        fun resource(version: Int) = object : ReadResource<String, TopicRegistry>("test",
            object : ReadCodec<TopicRegistry> by ThemeTopics.codec { override val version = version }) {
            override fun path(params: String) = "/topics/${params.trim()}"
        }
        HttpClient(MockEngine { respond(response) }).use { http ->
            val api = api(http)
            val v1 = resource(1)
            val store = restart()
            store.entry(v1, "a").refresh(api)
            val damaged = "read:4:test:/topics/a"
            store.entry(v1, "b").refresh(api)
            val database = DisplayDatabase.open(activity, account)
            database.transaction { put(DisplayWindow.projection(damaged, "v1\n", "invalid")) }
            val next = restart()
            assertNull(next.entry(v1, "a").value)
            assertNull(database.transaction { read(damaged) })
            assertEquals(expected, next.entry(v1, " b ").value)
            assertNull(restart().entry(resource(2), "b").value)
            assertNull(restart().entry(v1, "b").value)
        }
    }

    @Test fun restoringAnotherSettingCannotHoldBackTheOpenWindows() = runTest {
        val restoring = CompletableDeferred<Unit>()
        val published = CountDownLatch(1)
        val receivedInTime = CompletableDeferred<Boolean>()
        val codec = object : ReadCodec<TopicRegistry> by ThemeTopics.codec {
            override fun decode(value: kotlinx.serialization.json.JsonElement): TopicRegistry {
                restoring.complete(Unit)
                // A deadlock guard only. The display callback must run before this read is released.
                receivedInTime.complete(published.await(5, TimeUnit.SECONDS))
                return ThemeTopics.codec.decode(value)
            }
        }
        val anotherSetting = object : ReadResource<Unit, TopicRegistry>("another-setting", codec) {
            override fun path(params: Unit) = "/api/other-setting"
        }
        restart().entry(anotherSetting, Unit).publish(expected, reusable = true)
        val store = restart()
        val open = store.entry(ThemeTopics, Unit)
        val delayed = async { store.restored(anotherSetting, Unit) }
        restoring.await()
        try {
            open.publish(TopicRegistry(emptyList()), reusable = true) { published.countDown() }
            assertTrue(receivedInTime.await())
            assertEquals(expected, delayed.await().value)
            assertEquals(TopicRegistry(emptyList()), open.value)
        } finally {
            published.countDown()
        }
    }

    @Test fun logoutDuringEncodingDoesNotOverwriteTheNextLogin() = runTest {
        val encoding = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val delayed = object : ReadCodec<TopicRegistry> by ThemeTopics.codec {
            override fun encode(display: TopicRegistry): String {
                encoding.complete(Unit)
                check(release.await(10, TimeUnit.SECONDS))
                return ThemeTopics.codec.encode(display)
            }
        }
        val resource = object : ReadResource<Unit, TopicRegistry>(ThemeTopics.id, delayed) {
            override fun path(params: Unit) = ThemeTopics.path(Unit)
        }
        val replies = ArrayDeque(listOf(response, """{"topics":[]}"""))
        HttpClient(MockEngine { respond(replies.removeFirst()) }).use { http ->
            val api = api(http)
            val registry = AccountReadStore.Registry()
            val owner = registry.open(activity, account)
            val old = launch { owner.entry(resource, Unit).refresh(api) }
            try {
                encoding.await()
                registry.logout(owner)
                registry.open(activity, account).entry(ThemeTopics, Unit).refresh(api)
            } finally {
                release.countDown()
            }
            old.join()
            assertEquals(TopicRegistry(emptyList()), restart().entry(ThemeTopics, Unit).value)
        }
    }

    @Test fun sharedRequestSurvivesOneObserverButCannotResurrectLoggedOutAccount() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var requests = 0
        HttpClient(MockEngine {
            if (++requests > 1) {
                started.complete(Unit)
                withContext(NonCancellable) { release.await() }
            }
            respond(response)
        }).use { http ->
            val api = api(http)
            val registry = AccountReadStore.process
            val owner = registry.open(activity, account)
            val entry = owner.entry(ThemeTopics, Unit)
            entry.refresh(api)
            assertEquals(expected, entry.value)
            val one = launch(start = CoroutineStart.UNDISPATCHED) { entry.refresh(api) }
            started.await()
            val two = launch(start = CoroutineStart.UNDISPATCHED) { entry.refresh(api) }
            one.cancelAndJoin()
            assertTrue(two.isActive)
            assertNull(registry.open(activity, account.copy(userId = "other")).entry(ThemeTopics, Unit).value)
            assertNull(registry.open(activity, account.copy(server = "https://other.test")).entry(ThemeTopics, Unit).value)
            registry.logout(owner)
            release.complete(Unit)
            two.join()
            assertTrue(two.isCancelled)
            assertEquals(2, requests)
            assertNull(entry.value)
            assertNull(registry.open(activity, account).entry(ThemeTopics, Unit).value)
            assertFalse(root.resolve("reads").exists())
        }
    }
}
