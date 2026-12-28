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
            override suspend fun read(): PublicProfile {
                if (failed) error("offline")
                return PublicProfile("Haru", "Bio", null)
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

    private suspend fun TestScope.withSession(engine: MockEngine, block: suspend (Session) -> Unit) {
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        try { block(session) }
        finally {
            session.close()
            platform.close()
            activity.finish()
            http.close()
        }
    }
}
