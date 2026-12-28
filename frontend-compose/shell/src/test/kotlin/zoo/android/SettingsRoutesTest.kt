package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.ShareDestinationListState

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsRoutesTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val activity = Robolectric.buildActivity(ComponentActivity::class.java)
    private val navigation = NavigationHistory("/settings")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val config = zoo.Config("https://settings.test", "/api/shapes", "me", false)
    private val channel = obj("id" to "room", "channel_name" to "開発", "encrypted" to false)
    private val body = "Please review the changes before tomorrow."
    private val http = HttpClient(MockEngine { request ->
        if (request.url.encodedPath != "/api/shapes/channels" || request.url.parameters["handle"] != null) awaitCancellation()
        respond("""[{"key":"room","value":$channel,"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
            headers = headersOf("content-type" to listOf("application/json"), "electric-handle" to listOf("channels"),
                "electric-offset" to listOf("1_0"), "electric-cursor" to listOf("channels"), "electric-schema" to listOf("{}")))
    })
    private lateinit var platform: AndroidPlatform
    private lateinit var phone: AndroidPhoneHost
    private lateinit var session: Session

    @BeforeTest fun openSettings() {
        platform = testAndroidPlatform(activity.setup().get(), http, config)
        platform.online(true)
        platform.enableMessageTranslation(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readEncryptionHistory(key: String): String? = null
            override suspend fun readCache(key: String): String? =
                if (key == shapeCacheKey(config, "messages", mapOf("channel_id" to "room"), onDemand = true)) {
                    CachedFeed(listOf(obj("id" to "original", "channel_id" to "room", "content" to body,
                        "user_id" to "alice", "created_at" to "2026-01-05T13:00:00Z")), PageState(loaded = true)).encode()
                } else null
        }
        val repo = Repository(config, transport, http, scope, initialChannels = listOf(channel),
            initialMembers = listOf(obj("channel_id" to "room", "user_id" to "me")))
        session = Session(repo, scope, platform.env)
        phone = AndroidPhoneHost(activity.get(), session, http) {}
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        activity.get().setContent {
            SessionTranslation(session) {
                ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    navigation = navigation, homeScroll = home, shareList = share)
            }
        }
    }

    @AfterTest fun close() {
        activity.pause().stop().destroy()
        phone.close()
        session.close()
        platform.close()
        scope.cancel()
        http.close()
    }

    private fun back() = ui.runOnIdle { activity.get().onBackPressedDispatcher.onBackPressed() }
    private fun label(key: String) = ui.onNodeWithText(session.t(key))

    @Test fun deviceSettingsOpenTheUpdaterAndReturnToTheDevicePage() {
        label("settings.device").performScrollTo().performClick()
        label("androidUpdate.title").performScrollTo().performClick()
        label("android.update.downloadLatest").performScrollTo().assertIsDisplayed()
        back()
        label("android.update.downloadLatest").assertDoesNotExist()
        label("androidNavigationCache.title").assertIsDisplayed()
    }

    @Test fun theLabsSwitchControlsTranslationOnTheSameMessage() {
        val option = "labs.features.messageTranslation.name"
        fun toggle() {
            label("labs.tab").performScrollTo().performClick()
            label(option).performScrollTo().performClick()
            back()
            ui.runOnIdle { navigation.navigate("/channels/room") }
            ui.waitUntil(5_000) { ui.onAllNodesWithText(body).fetchSemanticsNodes().isNotEmpty() }
        }
        toggle()
        ui.waitUntil(5_000) { ui.onAllNodesWithText(session.t("translation.suggest")).fetchSemanticsNodes().isNotEmpty() }
        label("translation.suggest").assertIsDisplayed()
        ui.runOnIdle { navigation.navigate("/settings") }
        toggle()
        ui.onNodeWithText(body).assertIsDisplayed()
        label("translation.suggest").assertDoesNotExist()
        ui.onNodeWithText(body).performTouchInput { longClick() }
        label("translation.translateMessage").assertDoesNotExist()
    }
}
