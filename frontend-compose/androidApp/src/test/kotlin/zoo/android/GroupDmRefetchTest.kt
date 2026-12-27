package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.junit4.createEmptyComposeRule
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
class GroupDmRefetchTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun reopeningABubbleKeepsTheGroupNameAndPrivateDraftWhileMembershipIsUnconfirmed() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val config = zoo.Config("https://group.test", "/api/shapes", "me", false)
        val dispatcher = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val invalidate = CompletableDeferred<Unit>()
        val rejoined = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                this.dispatcher = dispatcher
                addHandler { request ->
                    val channels = request.url.encodedPath == "/api/shapes/channels"
                    if (!channels && request.url.encodedPath != "/api/shapes/channel_users") awaitCancellation()
                    val params = request.url.parameters
                    val replacement = params["handle"] == "new"
                    if (replacement) rejoined.await()
                    if (params["live_sse"] == "true" || params["live"] == "true") {
                        if (channels || replacement) awaitCancellation()
                        invalidate.await()
                        respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                    } else {
                        val inserts = if (channels) {
                            """{"key":"group","value":{"id":"group","channel_name":"dm:group:test","is_dm":true},"headers":{"operation":"insert"}}"""
                        } else listOf("me", "alice", "bob").joinToString(",") {
                            """{"key":"$it","value":{"channel_id":"group","user_id":"$it"},"headers":{"operation":"insert"}}"""
                        }
                        respond("""[$inserts,{"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                            "electric-handle" to listOf(if (replacement) "new" else "old"), "electric-offset" to listOf("1_0"),
                            "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                            "content-type" to listOf("application/json"),
                        ))
                    }
                }
            }
        }
        val platform = testAndroidPlatform(activity, http, config)
        val navigation = NavigationHistory("/channels/group", conversation = "group")
        val messageCache = shapeCacheKey(config, "messages", mapOf("channel_id" to "group"), onDemand = true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String) = if (key == messageCache)
                """[{"id":"before","channel_id":"group","user_id":"me","content":"前の投稿","created_at":"2026-12-01T00:00:00Z"}]"""
            else null
        }
        val repo = Repository(config, transport, http, scope,
            initialChannels = listOf(obj("id" to "group", "is_dm" to true, "channel_name" to "dm:group:test")),
            initialUsers = listOf(obj("id" to "alice", "display_name" to "Alice"), obj("id" to "bob", "display_name" to "Bob")))
        val session = Session(repo, scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate),
            session.api, platform.folders, MutableStateFlow(0L))
        val homeScroll = HomeScrollState()
        val shareList = ShareDestinationListState()
        val bubble = BubbleStore(scope, object : BubbleAccess<Session> {
            override suspend fun observe(emit: (Session?) -> Unit) {
                repo.members.connectionRows.collect { if (it != null) emit(session) }
            }
            override fun canRetain(session: Session) = "group" !in repo.channelsWithoutAccess.value
            override fun current(session: Session) = canRetain(session) && repo.members.connectionRows.value != null
            override fun open(channel: String) = error("Unexpected link")
            override fun finish() = error("The bubble lost its session")
        })
        fun visibility(visible: Boolean) {
            navigation.visible = visible
            bubble.dispatch(BubbleIntent.Visibility(visible))
            dispatcher.scheduler.runCurrent()
        }
        try {
            dispatcher.scheduler.runCurrent()
            visibility(true)
            activity.setContent {
                val current = bubble.sessionForDisplay(bubble.state.collectAsState().value) ?: return@setContent
                CompositionLocalProvider(LocalConversationWindow provides true) {
                    SessionTranslation(current) {
                        ConnectedScreens(current, platform, phone.controller, registry, {}, {},
                            navigation = navigation, homeScroll = homeScroll, shareList = shareList)
                    }
                }
            }
            ui.onNodeWithText("Alice, Bob").assertIsDisplayed()
            val draft = "このウィンドウだけの下書き"
            ui.onNode(hasSetTextAction()).performTextInput(draft)
            val send = ui.onNodeWithContentDescription(session.t("messages.send"))
            send.assertIsEnabled()
            ui.runOnIdle { visibility(false) }
            invalidate.complete(Unit)
            dispatcher.scheduler.runCurrent()
            assertTrue(repo.members.rows.value.isEmpty())
            ui.runOnIdle { visibility(true) }
            ui.onNodeWithText("Alice, Bob").assertIsDisplayed()
            ui.onNodeWithText(draft).assertIsDisplayed()
            send.assertIsNotEnabled()
            ui.waitUntil(5_000) {
                dispatcher.scheduler.runCurrent()
                ui.onAllNodesWithText("前の投稿").fetchSemanticsNodes().isNotEmpty()
            }
            ui.onNodeWithText("前の投稿").performTouchInput { longClick() }
            ui.onNodeWithText(session.t("messages.edit")).assertIsDisplayed()
            ui.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
            rejoined.complete(Unit)
            dispatcher.scheduler.runCurrent()
            ui.onNodeWithText(draft).assertIsDisplayed()
            send.assertIsEnabled()
        } finally {
            bubble.close()
            controller.pause().stop().destroy()
            phone.close()
            scope.cancel()
            http.close()
        }
    }
}
