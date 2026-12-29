package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlin.test.*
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
            state.composer.restorePostSettings()
            val screen = AndroidScreen.NewPost(InputState(), emptyList(), false)
            runCurrent()
            assertFalse(session.repo.channels.loading.value)
            assertFalse(session.repo.members.loading.value)
            assertTrue(state.composer.postChannelPending(emptyList(), initialSyncSucceeded = false))
            assertFalse(state.composer.postChannelPending(emptyList(), initialSyncSucceeded = true))
            assertTrue(state.composer.federationPending)
            state.dispatch(AndroidUiAction.OpenSetting("toggle-federation"), screen, null, emptyList(), null, null) {}
            assertFalse(state.composer.federationPending)
            state.composer.postDraft = "同期前の投稿"
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
            runCurrent()
            assertEquals("同期前の投稿", state.composer.postDraft)
            assertEquals("general", state.composer.postChannelId)
            assertEquals(saved, readHomePreference(session, settingsKey))
            assertTrue(writes.isEmpty())
            val federationOnly = ConnectedScreenState(session, platform, phone.controller)
            try {
                federationOnly.composer.restorePostSettings()
                federationOnly.dispatch(AndroidUiAction.SelectPostChannel(null), screen, null, emptyList(), null, null) {}
                federationOnly.composer.postDraft = "配信設定確認前の投稿"
                federationOnly.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
                runCurrent()
                assertEquals("配信設定確認前の投稿", federationOnly.composer.postDraft)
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
            assertEquals("unlisted", state.composer.postVisibility)
            for ((text, audience) in listOf("一件目" to "public", "二件目" to "followers")) {
                state.composer.postDraft = text
                state.dispatch(AndroidUiAction.SelectPostVisibility(audience), screen, null, emptyList(), null, null) {}
                state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
                assertEquals("", state.composer.postDraft)
            }
            state.composer.postDraft = "三件目を編集中"
            runCurrent()
            assertEquals(listOf("一件目"), writes.map { it.text("content") })
            assertEquals(saved, readHomePreference(session, settingsKey))
            val pending = state.composer.withOutgoing(emptyList())
            assertEquals(listOf("二件目", "一件目"), pending.map { it.body })
            assertEquals("11/21 12:05", pending.last().quote?.dateTime)
            assertEquals("@nagi@actor.example", pending.last().quote?.handle)
            assertEquals("actor.example", pending.last().quote?.remoteHost)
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
                reopened.composer.restorePostSettings()
                assertEquals("followers", reopened.composer.postVisibility)
            } finally {
                reopened.close()
            }
            assertEquals("三件目を編集中", state.composer.postDraft)
        } finally {
            state.close()
            phone.close()
            session.close()
            platform.close()
            activityController.pause().stop().destroy()
        }
    }
}
