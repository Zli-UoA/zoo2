package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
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

    @Test fun conversationKeepsTheGroupNameWhileMembershipIsUnconfirmed() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val config = zoo.Config("https://group.test", "/api/shapes", "me", false)
        val dispatcher = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val invalidate = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                this.dispatcher = dispatcher
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/channel_users") awaitCancellation()
                    val params = request.url.parameters
                    if (params["handle"] == "new") awaitCancellation()
                    if (params["live_sse"] == "true" || params["live"] == "true") {
                        invalidate.await()
                        respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                    } else {
                        val inserts = listOf("me", "alice", "bob").joinToString(",") {
                            """{"key":"$it","value":{"channel_id":"group","user_id":"$it"},"headers":{"operation":"insert"}}"""
                        }
                        respond("""[$inserts,{"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                            "electric-handle" to listOf("old"), "electric-offset" to listOf("1_0"),
                            "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                            "content-type" to listOf("application/json"),
                        ))
                    }
                }
            }
        }
        val platform = testAndroidPlatform(activity, http, config)
        val navigation = NavigationHistory("/channels/group")
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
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
        try {
            dispatcher.scheduler.runCurrent()
            activity.setContent {
                SessionTranslation(session) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        navigation = navigation, homeScroll = homeScroll, shareList = shareList)
                }
            }
            ui.onNodeWithText("Alice, Bob").assertIsDisplayed()
            invalidate.complete(Unit)
            dispatcher.scheduler.runCurrent()
            assertTrue(repo.members.rows.value.isEmpty())
            ui.onNodeWithText("Alice, Bob").assertIsDisplayed()
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            scope.cancel()
            http.close()
        }
    }
}
