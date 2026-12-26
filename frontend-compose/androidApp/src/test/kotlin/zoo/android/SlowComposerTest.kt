package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlin.test.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*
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
class SlowComposerTest {
    @Test fun translationDoesNotReplaceADraftEditedBackToTheSameText() = runTest {
        val held = CompletableDeferred<Unit>()
        var requests = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when {
                        request.url.encodedPath == "/api/shapes/channels" && request.url.parameters["offset"] == "-1" ->
                            respond("""[{"key":"c","value":{"id":"c","encrypted":false},"headers":{"operation":"insert"}},
                                {"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                                "electric-handle" to listOf("rooms"), "electric-offset" to listOf("1_0"),
                                "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                                "content-type" to listOf("application/json")))
                        request.url.encodedPath == "/api/translate" -> {
                            requests++
                            held.await()
                            respond("""{"data":{"translated_text":"Hello","target_lang":"en"},"txid":null}""")
                        }
                        else -> kotlinx.coroutines.awaitCancellation()
                    }
                }
            }
        }
        val activityController = Robolectric.buildActivity(Activity::class.java).setup()
        val activity = activityController.get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readEncryptionHistory(key: String): String? = null
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
        }
        val session = Session(Repository(config, transport, http, backgroundScope), backgroundScope, Environment())
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            state.navigation.navigate("/channels/c")
            val channel = obj("id" to "c")
            val input = state.input("c", true, canTranslate = true)
            val screen = AndroidScreen.Conversation("c", "dev", "", emptyList(), input)
            fun dispatch(action: AndroidUiAction) = state.dispatch(action, screen, channel, emptyList(), null, null) {}
            assertFalse(platform.messageTranslationEnabled)
            dispatch(AndroidUiAction.Toggle("messageTranslation", true))
            fun savedTranslationEnabled(account: zoo.Config): Boolean {
                val reopened = testAndroidPlatform(activity, http, account)
                return try {
                    reopened.messageTranslationEnabled
                } finally {
                    reopened.close()
                }
            }
            assertTrue(savedTranslationEnabled(config))
            assertFalse(savedTranslationEnabled(config.copy(userId = "bob")))
            session.requirePlaintextChannel("c")
            runCurrent()
            dispatch(AndroidUiAction.TextChanged("こんにちは"))
            val job = launch { assertNull(input.current().translation!!.translate(DraftTarget.English)) }
            runCurrent()
            assertEquals(1, requests)
            dispatch(AndroidUiAction.TextChanged("別の文"))
            dispatch(AndroidUiAction.TextChanged("こんにちは"))
            held.complete(Unit)
            job.join()
            assertEquals("こんにちは", input.current().text)
            input.current().translation!!.translate(DraftTarget.English)
            assertEquals("Hello", input.current().text)
            input.current().translation!!.restore("こんにちは")
            assertEquals("こんにちは", input.current().text)
        } finally {
            state.close()
            phone.close()
            session.close()
            platform.close()
            activityController.pause().stop().destroy()
        }
    }

    @Test fun subsequentHomeDraftsAreIndependentOfHeldAcknowledgements() = runTest {
        val held = CompletableDeferred<Unit>()
        val writes = mutableListOf<JsonObject>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val response = if (request.method == HttpMethod.Post && request.url.encodedPath == "/api/home") {
                    writes += Json.parseToJsonElement((request.body as TextContent).text).jsonObject
                    held.await()
                    """{"id":"post-${writes.size}"}"""
                } else "[]"
                respond(response, headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        })
        val http = HttpClient(engine)
        val activityController = Robolectric.buildActivity(Activity::class.java).setup()
        val activity = activityController.get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            val settingsKey = homePreferenceKey(session, "zoo-home-post-settings:v1:")
            val saved = obj("channel_id" to "general", "apub" to true).toString()
            writeHomePreference(session, settingsKey, saved)
            state.restorePostSettings()
            val screen = AndroidScreen.NewPost(InputState(), emptyList(), false)
            runCurrent()
            assertFalse(session.repo.channels.loading.value)
            assertFalse(session.repo.members.loading.value)
            assertTrue(state.postChannelPending(emptyList(), initialSyncSucceeded = false))
            assertFalse(state.postChannelPending(emptyList(), initialSyncSucceeded = true))
            assertTrue(state.federationPending)
            state.dispatch(AndroidUiAction.OpenSetting("toggle-federation"), screen, null, emptyList(), null, null) {}
            assertFalse(state.federationPending)
            state.postDraft = "同期前の投稿"
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
            runCurrent()
            assertEquals("同期前の投稿", state.postDraft)
            assertEquals("general", state.postChannelId)
            assertEquals(saved, readHomePreference(session, settingsKey))
            assertTrue(writes.isEmpty())
            val federationOnly = ConnectedScreenState(session, platform, phone.controller)
            try {
                federationOnly.restorePostSettings()
                federationOnly.dispatch(AndroidUiAction.SelectPostChannel(null), screen, null, emptyList(), null, null) {}
                federationOnly.postDraft = "配信設定確認前の投稿"
                federationOnly.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
                runCurrent()
                assertEquals("配信設定確認前の投稿", federationOnly.postDraft)
                assertTrue(writes.isEmpty())
                assertEquals(saved, readHomePreference(session, settingsKey))
            } finally {
                federationOnly.close()
            }
            state.dispatch(AndroidUiAction.SelectPostChannel(null), screen, null, emptyList(), null, null) {}
            val original = obj("id" to "https://social.example/notes/1", "visibility" to "unlisted",
                "user_id" to "https://actor.example/users/nagi", "user_name" to "nagi",
                "apub" to true, "remote" to true, "content" to "展示のお知らせ")
            val entry = TimelineEntryMapper(config.apiBaseUrl, "me", { "12:05" }, { "2026/11/21" }, mediaName = testMediaName)
                .entry(original, emptyMap())
            state.dispatch(AndroidUiAction.SelectPostVisibility("public"), screen, null, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.QuoteRenote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            assertEquals("new-post", state.overlay)
            assertEquals("unlisted", state.postVisibility)
            for ((text, audience) in listOf("一件目" to "public", "二件目" to "followers")) {
                state.postDraft = text
                state.dispatch(AndroidUiAction.SelectPostVisibility(audience), screen, null, emptyList(), null, null) {}
                state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
                assertEquals("", state.postDraft)
            }
            state.postDraft = "三件目を編集中"
            runCurrent()
            assertEquals(listOf("一件目"), writes.map { it.text("content") })
            assertEquals(saved, readHomePreference(session, settingsKey))
            val pending = state.withOutgoing("/home", emptyList())
            assertEquals(listOf("一件目", "二件目"), pending.map { it.body })
            assertEquals("11/21 12:05", pending.first().quote?.dateTime)
            assertEquals("@nagi@actor.example", pending.first().quote?.handle)
            assertEquals("actor.example", pending.first().quote?.remoteHost)
            assertTrue(pending.all {
                it.delivery == EntryDelivery.Sending && it.authorId == "me" && it.time.isNotBlank() && it.postHeader != null
            })
            held.complete(Unit)
            runCurrent()
            assertEquals(listOf("一件目", "二件目"), writes.map { it.text("content") })
            assertEquals(entry.id, writes.first().text("quote_post_id"))
            assertFalse(writes.last().present("quote_post_id"))
            assertEquals(listOf("unlisted", "followers"), writes.map { it.text("visibility") })
            val reopened = ConnectedScreenState(session, platform, phone.controller)
            try {
                reopened.restorePostSettings()
                assertEquals("followers", reopened.postVisibility)
            } finally {
                reopened.close()
            }
            assertEquals("三件目を編集中", state.postDraft)
        } finally {
            state.close()
            phone.close()
            session.close()
            platform.close()
            activityController.pause().stop().destroy()
        }
    }
}
