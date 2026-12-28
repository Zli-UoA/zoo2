package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class PublicProfileEditTest {
    /**
     * 保存の応答は、保存を始めた編集画面にだけ入れる。閉じて開き直した編集画面に古い応答が届いても、
     * 読み込み済みとして扱わない（空の表示名で保存できる状態にしない）。
     */
    @Test fun aSaveResponseIsNotAppliedToAReopenedEditor() = runTest {
        val saved = CompletableDeferred<Unit>()
        val reopened = CompletableDeferred<Unit>()
        var reads = 0
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when {
                    request.url.encodedPath != "/api/activitypub/profile" -> respond("[]", headers = json)
                    request.method == HttpMethod.Put -> {
                        saved.await()
                        respond("""{"display_name":"Saved","summary":"Saved bio"}""", headers = json)
                    }
                    else -> {
                        if (++reads > 1) reopened.await()
                        respond("""{"display_name":"Haru","summary":"Bio"}""", headers = json)
                    }
                }
            }
        })
        withSession(engine) { app ->
            fun open() = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            val first = open()
            first.read(0)
            assertEquals("Haru", first.state.value.name)
            first.dispatch(ProfileEdit.Name("Haru 2"))
            first.dispatch(ProfileEdit.Save)
            runCurrent()
            assertTrue(first.state.value.saving)

            // 保存の応答を待つ間に閉じて、開き直す。
            first.close()
            val editor = open()
            val load = launch { editor.read(0) }
            runCurrent()
            assertEquals(1, reads)
            saved.complete(Unit)
            runCurrent()
            assertEquals(2, reads)
            assertNull(editor.state.value.profile)
            assertEquals("", editor.state.value.name)
            assertFalse(editor.state.value.saved)
            assertFalse(editor.state.value.canSave)

            reopened.complete(Unit)
            load.join()
            assertEquals("Haru", editor.state.value.name)
            assertEquals("Bio", editor.state.value.summary)
            editor.close()
        }
    }

    @Test fun aFailedRefreshKeepsTheSavedProfileAndAllowsRetry() = runTest {
        var response = HttpStatusCode.OK
        val engine = MockEngine {
            respond("""{"display_name":"Haru","summary":"Bio"}""", status = response)
        }
        withSession(engine) { app ->
            val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            editor.read(0)
            response = HttpStatusCode.ServiceUnavailable
            editor.dispatch(ProfileEdit.Name("Draft"))
            editor.read(0)
            assertEquals("Draft", editor.state.value.name)
            assertEquals("Bio", editor.state.value.summary)
            assertTrue(editor.state.value.failed)
            assertFalse(editor.state.value.canSave)
            editor.dispatch(ProfileEdit.Retry)
            assertEquals(1, editor.state.value.attempt)

            response = HttpStatusCode.OK
            editor.read(1)
            assertEquals("Draft", editor.state.value.name)
            assertTrue(editor.state.value.canSave)
            editor.close()
        }
    }

    @Test fun offlineProfileAndSearchEngineUseOnlyTheSameAccountAndKeepEditsThroughRefresh() = runTest {
        val fresh = CompletableDeferred<Unit>()
        var phase = 0
        var reads = 0
        fun service() = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                reads++
                when (request.url.encodedPath) {
                    "/api/activitypub/profile" -> when (phase) {
                        0 -> respond("""{"display_name":"前の名前","summary":"前の紹介","private":"除外"}""")
                        1 -> {
                            fresh.await()
                            respond("""{"display_name":"今の名前","summary":""}""")
                        }
                        else -> respond("{}", HttpStatusCode.Forbidden)
                    }
                    "/api/users/me/preferences" -> if (phase == 0) respond("""{"search_engine":"duckduckgo"}""")
                        else respond("""{"search_engine":"baidu"}""", headers = headersOf("Cache-Control", "private, no-store"))
                    else -> error(request.url.encodedPath)
                }
            }
        })
        suspend fun restore(server: String = "https://zoo.test", user: String = "me", name: String?, engine: String) {
            withSession(service(), server, user, online = false) { app ->
                val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
                editor.read(0, online = false)
                app.searchPreferences.ensureLoaded()
                runCurrent()
                assertEquals(name, editor.state.value.profile?.name)
                assertFalse(editor.state.value.canSave)
                assertEquals(engine, app.searchEngine)
                editor.close()
            }
        }
        restore(name = null, engine = "google")
        withSession(service()) { app ->
            val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            editor.read(0)
            app.searchPreferences.ensureLoaded()
            runCurrent()
            assertEquals("前の名前", editor.state.value.name)
            assertEquals("duckduckgo", app.searchEngine)
            editor.close()
        }
        restore(name = "前の名前", engine = "duckduckgo")
        restore(user = "other", name = null, engine = "google")
        restore(server = "https://elsewhere.test", name = null, engine = "google")
        assertEquals(2, reads)
        phase = 1
        withSession(service()) { app ->
            val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            val job = launch { editor.read(0) }
            app.searchPreferences.ensureLoaded()
            runCurrent()
            assertEquals("前の紹介", editor.state.value.summary)
            assertFalse(editor.state.value.canSave)
            editor.dispatch(ProfileEdit.Name("入力中"))
            fresh.complete(Unit)
            job.join()
            assertEquals("入力中", editor.state.value.name)
            assertEquals("", editor.state.value.summary)
            assertTrue(editor.state.value.canSave)
            assertEquals("baidu", app.searchEngine)
            editor.close()
        }
        restore(name = "今の名前", engine = "google")
        phase = 2
        withSession(service()) { app ->
            val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            editor.read(0)
            assertNull(editor.state.value.profile)
            assertEquals("", editor.state.value.name)
            editor.close()
        }
        restore(name = null, engine = "google")
    }

    @Test fun aSharedLoadDoesNotOverwriteTypedFieldsWhenOneReaderLeaves() = runTest {
        var reads = 0
        val release = CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler {
                if (it.url.encodedPath != "/api/activitypub/profile") return@addHandler respond("[]")
                reads++
                release.await()
                respond("""{"display_name":"Haru","summary":"Bio"}""", headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        })
        withSession(engine) { app ->
            val other = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            val editor = PublicProfileStore(backgroundScope, app.scope, SessionProfile(app))
            val old = launch { other.read(0) }
            val active = launch { editor.read(0) }
            runCurrent()
            old.cancel()
            other.close()
            editor.dispatch(ProfileEdit.Name("Typed"))
            release.complete(Unit)
            active.join()
            assertEquals(1, reads)
            assertEquals("Typed", editor.state.value.name)
            assertEquals("Bio", editor.state.value.summary)
            assertNotNull(editor.state.value.profile)
            editor.close()
        }
    }

    @Test fun retryAndWriteKeepEditsMadeAfterSubmission() = runTest {
        var failed = true
        val answer = CompletableDeferred<PublicProfile>()
        val store = PublicProfileStore(backgroundScope, backgroundScope, object : PublicProfileAccess {
            override suspend fun read(online: Boolean, restore: Boolean, denied: () -> Unit,
                publish: (PublicProfile, DisplayOrigin) -> Unit) {
                if (failed) error("offline")
                publish(PublicProfile("Haru", "Bio", null), DisplayOrigin.Current)
            }
            override suspend fun save(name: String, summary: String): PublicProfile = answer.await()
        })
        store.read(0)
        assertTrue(store.state.value.failed)
        failed = false
        store.dispatch(ProfileEdit.Retry)
        store.read(store.state.value.attempt)
        store.dispatch(ProfileEdit.Name("😀".repeat(101)))
        assertFalse(store.state.value.canSave)
        store.dispatch(ProfileEdit.Name("😀".repeat(100)))
        assertTrue(store.state.value.canSave)
        store.dispatch(ProfileEdit.Save)
        store.dispatch(ProfileEdit.Summary("more"))
        answer.complete(PublicProfile("Saved", "Bio", null))
        runCurrent()
        assertEquals("Saved", store.state.value.name)
        assertEquals("more", store.state.value.summary)
        assertFalse(store.state.value.saved)
        assertTrue(store.state.value.canSave)
        store.close()
    }

    private suspend fun TestScope.withSession(
        engine: MockEngine, server: String = "https://zoo.test", user: String = "me", online: Boolean = true,
        block: suspend (Session) -> Unit,
    ) {
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config(server, "/api/shapes", user, false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(online)
        val registry = AccountReadStore.Registry(StandardTestDispatcher(testScheduler))
        val account = registry.open(activity, ShareAccount(server, user))
        val transport = object : Platform by platform {
            override val displayReads = account
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        try { block(session) }
        finally {
            session.close()
            platform.close()
            registry.logout(account, erase = false)
            activity.finish()
            http.close()
        }
    }
}
