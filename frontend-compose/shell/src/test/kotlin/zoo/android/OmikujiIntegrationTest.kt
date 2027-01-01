package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.WindowInfo
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowLooper
import org.robolectric.util.ReflectionHelpers
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.ShareDestinationListState
import zoo.phone.PhoneCall

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class OmikujiIntegrationTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java)
    private lateinit var activity: ComponentActivity
    private lateinit var platform: AndroidPlatform
    private lateinit var session: Session
    private lateinit var phone: AndroidPhoneHost
    private lateinit var http: HttpClient
    private val focusedWindow = object : WindowInfo {
        override val isWindowFocused = true
    }

    private val notice = """{"id":"local","user_id":"me","actor_id":"other","channel_id":"room",
        "message_id":"message","notification_type":"mention","created_at":"2026-12-01T00:00:00Z"}"""

    private fun shapeHeaders() = headersOf(
        "electric-handle" to listOf("h"),
        "electric-offset" to listOf("1_0"),
        "electric-cursor" to listOf("1"),
        "electric-schema" to listOf("{}"),
        "content-type" to listOf("application/json"),
    )

    private fun connect(
        config: zoo.Config,
        notificationsShape: Boolean = false,
        handler: (String) -> Unit = {},
    ) {
        activity = controller.setup().get()
        http = HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            when {
                path == "/api/notifications/read" -> {
                    handler(path)
                    respond("{}", headers = headersOf("content-type", "application/json"))
                }
                notificationsShape && path == "/api/shapes/notifications" &&
                    request.url.parameters["live"] != "true" -> respond(
                    """[{"key":"local","value":$notice,"headers":{"operation":"insert"}},
                        {"headers":{"control":"up-to-date"}}]""",
                    headers = shapeHeaders(),
                )
                notificationsShape && path == "/api/shapes/users" &&
                    request.url.parameters["live"] != "true" -> respond(
                    """[{"key":"other","value":{"id":"other","display_name":"Other"},
                        "headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
                    headers = shapeHeaders(),
                )
                notificationsShape && path == "/api/activitypub/notifications" ->
                    respond("""{"items":[],"unread_count":0}""",
                        headers = headersOf("content-type", "application/json"))
                else -> awaitCancellation()
            }
        })
        platform = testAndroidPlatform(activity, http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
        }
        val repository = Repository(config, transport, http, scope, synchronize = notificationsShape)
        session = Session(repository, scope, platform.env)
        phone = AndroidPhoneHost(activity, session, http) {}
    }

    @After fun close() {
        if (::phone.isInitialized) phone.close()
        if (::session.isInitialized) session.close()
        if (::platform.isInitialized) platform.close()
        if (::http.isInitialized) http.close()
        scope.cancel()
        if (::activity.isInitialized) controller.pause().stop().destroy()
    }

    private fun advance(milliseconds: Long) {
        ui.mainClock.advanceTimeByFrame()
        ui.waitForIdle()
        ui.mainClock.advanceTimeBy(milliseconds)
        ui.waitForIdle()
    }

    private fun compose(navigation: NavigationHistory) {
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        activity.setContent {
            CompositionLocalProvider(LocalWindowInfo provides focusedWindow) {
                SessionTranslation(session) {
                    ConnectedScreens(
                        session = session,
                        platform = platform,
                        phone = phone.controller,
                        registry = registry,
                        enableNotifications = {},
                        background = {},
                        navigation = navigation,
                        homeScroll = home,
                        shareList = share,
                        omikujiYear = 2027,
                    )
                }
            }
        }
    }

    @Test
    fun fullScreenCallDefersTheOmikujiAndItsSeenRecordUntilItEnds() {
        val config = zoo.Config("https://omikuji-call.test", "/api/shapes", "me", false)
        connect(config)
        val navigation = NavigationHistory("/")
        fun setCall(call: PhoneCall?) = ui.runOnIdle {
            ReflectionHelpers.callInstanceMethod<Unit>(
                phone.controller,
                "setCall",
                ReflectionHelpers.ClassParameter.from(PhoneCall::class.java, call),
            )
        }
        val title = session.t("omikuji.title", "year" to "2027")
        setCall(PhoneCall("incoming", "dm", "alice", "Alice", "incoming"))
        compose(navigation)
        ui.waitForIdle()
        assertNull(platform.omikujiSeenYear())
        ui.onNodeWithText(title).assertDoesNotExist()

        setCall(null)
        ui.waitUntil(5_000) {
            runCatching { ui.onNodeWithText(title).fetchSemanticsNode() }.isSuccess
        }
        assertEquals("2027", platform.omikujiSeenYear())
        ui.onNodeWithText(title).assertExists()
    }

    @Test
    fun omikujiSuppressesNotificationReadsUntilItCloses() {
        val config = zoo.Config("https://omikuji-notifications.test", "/api/shapes", "me", false)
        val requests = ConcurrentLinkedQueue<String>()
        connect(config, notificationsShape = true) { requests.add(it) }
        val navigation = NavigationHistory("/notifications")
        val title = session.t("omikuji.title", "year" to "2027")
        try {
            ui.runOnIdle { session.start() }
            ui.mainClock.autoAdvance = false
            compose(navigation)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (System.nanoTime() < deadline) {
                ShadowLooper.idleMainLooper()
                ui.mainClock.advanceTimeByFrame()
                ui.waitForIdle()
                if (ui.onAllNodesWithText("Other").fetchSemanticsNodes().isNotEmpty() &&
                    ui.onAllNodesWithText(title).fetchSemanticsNodes().isNotEmpty()
                ) break
                Thread.sleep(10)
            }
            ui.onNodeWithText("Other").assertExists()
            ui.onNodeWithText(title).assertExists()
            advance(800)
            assertTrue(requests.isEmpty(), "おみくじを表示している間に通知を既読にしない")

            ui.onNodeWithText(session.t("common.close")).performClick()
            advance(800)
            ShadowLooper.idleMainLooper(200, TimeUnit.MILLISECONDS)
            ui.mainClock.autoAdvance = true
            ui.waitUntil(5_000) { requests.isNotEmpty() }
            assertEquals("/api/notifications/read", requests.first())
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }
}
