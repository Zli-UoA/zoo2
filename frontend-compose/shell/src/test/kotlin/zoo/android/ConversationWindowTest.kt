package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.Test
import kotlin.test.assertTrue
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ConversationWindowTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun theNewChannelTitleWaitsForTheMessagePage() = checkFrames(headingFirst = true)
    @Test fun theNewMessagePageWaitsForTheChannelTitle() = checkFrames(headingFirst = false)

    private fun checkFrames(headingFirst: Boolean) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val config = zoo.Config("https://chat.test", "/api/shapes", "me", false)
        val dispatcher = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val heading = CompletableDeferred<Unit>()
        val messages = CompletableDeferred<Unit>()
        val started = mutableSetOf<String>()
        val cached = obj("id" to "m", "channel_id" to "room", "user_id" to "me",
            "content" to "保存した本文", "created_at" to "2026-12-01T00:00:00Z")
        val updated = kotlinx.serialization.json.JsonObject(cached + obj("content" to "更新した本文"))
        val membership = obj("channel_id" to "room", "user_id" to "me")
        fun channel(title: String) = obj("id" to "room", "channel_name" to title, "encrypted" to false)
        fun headers(name: String) = headersOf(
            "electric-handle" to listOf(name), "electric-offset" to listOf("1_0"),
            "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
            "content-type" to listOf("application/json"),
        )
        fun insert(row: Row) = """{"key":"m","value":$row,"headers":{"operation":"insert"}}"""
        val ready = """{"headers":{"control":"up-to-date"}}"""
        val http = HttpClient(MockEngine) {
            engine {
                this.dispatcher = dispatcher
                addHandler { request ->
                    val name = request.url.encodedPath.substringAfterLast("/")
                    val params = request.url.parameters
                    if (params["live"] == "true" || params["live_sse"] == "true") awaitCancellation()
                    when (name) {
                        "channels", "channel_users" -> {
                            started.add(name)
                            heading.await()
                            val row = if (name == "channels") channel("新しい部屋") else membership
                            respond("""[${insert(row)},$ready]""", headers = headers(name))
                        }
                        "messages" -> if (params["subset__where"] != null) {
                            started.add(name)
                            messages.await()
                            respond("""{"metadata":{"xmin":"1","xmax":"1","xip_list":[],"snapshot_mark":1,"database_lsn":"1"},"data":[${insert(updated)}]}""",
                                headers = headers(name))
                        } else respond("[$ready]", headers = headers(name))
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val platform = testAndroidPlatform(activity, http, config)
        val messageCache = shapeCacheKey(config, "messages", mapOf("channel_id" to "room"), onDemand = true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String) = if (key == messageCache) "[$cached]" else null
        }
        val repo = Repository(config, transport, http, scope, initialChannels = listOf(channel("前の部屋")),
            initialMembers = listOf(membership))
        val session = Session(repo, scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate),
            session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/channels/room", conversation = "room")
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        fun visible(text: String) = ui.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        fun waitFor(ready: () -> Boolean) = ui.waitUntil(5_000) {
            dispatcher.scheduler.runCurrent()
            ready()
        }
        try {
            dispatcher.scheduler.runCurrent()
            activity.setContent {
                CompositionLocalProvider(LocalConversationWindow provides true) {
                    SessionTranslation(session) {
                        ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                            navigation = navigation, homeScroll = scroll, shareList = share)
                    }
                }
            }
            waitFor { started.size == 3 && visible("保存した本文") }
            ui.onNodeWithText("前の部屋").assertIsDisplayed()
            if (headingFirst) {
                heading.complete(Unit)
                waitFor { repo.conversationDirectory.value.byId["room"]?.text("channel_name") == "新しい部屋" }
            } else {
                messages.complete(Unit)
                waitFor { repo.messages("room").messageBatch.value.pages[PageScope.Main]?.loaded == true }
            }
            ui.waitForIdle()
            ui.onNodeWithText("前の部屋").assertIsDisplayed()
            ui.onNodeWithText("保存した本文").assertIsDisplayed()
            ui.onNodeWithText("新しい部屋").assertDoesNotExist()
            ui.onNodeWithText("更新した本文").assertDoesNotExist()
            messages.complete(Unit)
            heading.complete(Unit)
            waitFor { visible("更新した本文") }
            ui.onNodeWithText("新しい部屋").assertIsDisplayed()
            ui.onNodeWithText("前の部屋").assertDoesNotExist()
            ui.onNodeWithText("保存した本文").assertDoesNotExist()
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            platform.close()
            scope.cancel()
        }
    }
}
