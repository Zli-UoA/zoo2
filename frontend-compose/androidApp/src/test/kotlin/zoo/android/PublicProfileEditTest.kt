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
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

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
        withState(engine) { state ->
            fun dispatch(action: AndroidUiAction) =
                state.dispatch(action, AndroidScreen.Settings(emptyList()), null, emptyList(), null, null) {}
            dispatch(AndroidUiAction.OpenSetting("public-profile"))
            state.loadPublicProfile()
            assertEquals("Haru", state.channelName)

            dispatch(AndroidUiAction.ChannelNameChanged("Haru 2"))
            dispatch(AndroidUiAction.SubmitChannel)
            runCurrent()
            assertTrue(state.saving)

            // 保存の応答を待つ間に閉じて、開き直す。
            state.overlay = null
            dispatch(AndroidUiAction.OpenSetting("public-profile"))
            val load = launch { state.loadPublicProfile() }
            runCurrent()
            assertEquals(1, reads)
            saved.complete(Unit)
            runCurrent()
            assertEquals(2, reads)
            assertNull(state.publicProfile)
            assertEquals("", state.channelName)
            assertFalse(state.publicProfileSaved)

            // 開き直した画面の読み込みは入る。
            reopened.complete(Unit)
            load.join()
            assertEquals("Haru", state.channelName)
            assertEquals("Bio", state.channelDescription)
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
        withState(engine) { state ->
            state.dispatch(AndroidUiAction.OpenSetting("public-profile"), AndroidScreen.Settings(emptyList()), null, emptyList(), null, null) {}
            val old = launch { state.loadPublicProfile() }
            val active = launch { state.loadPublicProfile() }
            runCurrent()
            old.cancel()
            state.dispatch(AndroidUiAction.ChannelNameChanged("Typed"), AndroidScreen.Settings(emptyList()), null, emptyList(), null, null) {}
            release.complete(Unit)
            active.join()
            assertEquals(1, reads)
            assertEquals("Typed", state.channelName)
            assertEquals("Bio", state.channelDescription)
            assertNotNull(state.publicProfile)
        }
    }

    private suspend fun TestScope.withState(engine: MockEngine, block: suspend (ConnectedScreenState) -> Unit) {
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try { block(state) }
        finally {
            state.close()
            phone.close()
            http.close()
        }
    }
}
