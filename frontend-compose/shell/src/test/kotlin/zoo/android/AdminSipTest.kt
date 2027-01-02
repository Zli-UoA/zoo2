package zoo.android

import android.graphics.Bitmap
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.core.view.drawToBitmap
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.io.File
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AdminSipTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java)
    private val activity get() = controller.get()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val http = HttpClient(MockEngine { request ->
        val key = "${request.method.value} ${request.url.encodedPath}"
        val body = when (key) {
            "GET /api/sip/lines" -> """{"enabled":true,"lines":[{"id":"office","name":"受付","shared":true,"can_manage":true,"can_connect":true,"member_ids":["me"]},{"id":"personal","name":"個人","shared":false,"can_manage":true,"can_connect":true}]}"""
            else -> error(key)
        }
        respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
    })
    private lateinit var platform: AndroidPlatform
    private lateinit var app: Session

    @BeforeTest fun setup() {
        controller.setup()
        val config = zoo.Config("https://admin.test", "/api/shapes", "me", true)
        platform = testAndroidPlatform(activity, http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        app = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
    }

    @AfterTest fun close() {
        controller.pause().stop().destroy()
        scope.cancel()
        http.close()
    }

    @Test fun sharedLineIsUsableInCallsButEditableOnlyInAdministration() {
        val phone = zoo.android.phone.AndroidPhoneHost(activity, app, http) {}
        var shared by mutableStateOf(false)
        val users = listOf(obj("id" to "me", "display_name" to "はる"), obj("id" to "alice", "display_name" to "あかり"))
        try {
            activity.setContent {
                key(shared) {
                    SessionTranslation(app) {
                        val members = remember(users) { zoo.DisplaySources(current = users) }
                        SipRoute(app, phone.controller, members, {}, shared) {}
                    }
                }
            }
            // 通信の終了後、表示用の回線一覧は別のスレッドで用意される。
            ui.waitUntil(5000) { ui.onAllNodesWithText("受付").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithText("受付").assertExists()
            ui.onNodeWithText("個人").assertExists()
            ui.onAllNodesWithText(app.t("sip.edit")).assertCountEquals(1)
            ui.runOnIdle { shared = true }
            ui.waitUntil(5000) {
                ui.onAllNodesWithText("個人").fetchSemanticsNodes().isEmpty() &&
                    ui.onAllNodes(hasText(app.t("sip.edit")) and isEnabled()).fetchSemanticsNodes().size == 1
            }
            ui.onNodeWithText("個人").assertDoesNotExist()
            ui.onNodeWithText(app.t("sip.connect")).assertDoesNotExist()
            ui.onNodeWithText(app.t("sip.edit")).performClick()
            ui.onNodeWithText("はる").performScrollTo().assertIsOn()
            ui.onNodeWithText("あかり").assertIsOff()
            ui.onNodeWithText(app.t("sip.save")).performScrollTo().assertIsDisplayed()
            capture("admin-shared-sip-light")
            ui.runOnIdle { app.env = app.env.copy(dark = true) }
            capture("admin-shared-sip-dark")
        } finally {
            phone.close()
        }
    }

    private fun capture(name: String) = ui.runOnIdle {
        val bitmap = activity.findViewById<View>(android.R.id.content).drawToBitmap()
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }
}
