package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.onNodeWithText
import org.junit.Rule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.io.File
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import zoo.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ZapDialogCaptureTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun captureZapCatalog() {
        val http = HttpClient(MockEngine {
            respond(
                """{"items":[{"id":"board","name":"予定ボード","description":"みんなの予定を確認します"}]}""",
                headers = headersOf(HttpHeaders.ContentType, "application/json"),
            )
        })
        withCatalog(http) {
            ui.waitUntil(timeoutMillis = 10_000) {
                ui.onAllNodesWithText("予定ボード").fetchSemanticsNodes().isNotEmpty()
            }
            ui.onNodeWithText("予定ボード").assertIsDisplayed()
            ui.runOnIdle {
                val root = checkNotNull(ShadowDialog.getLatestDialog()?.window).decorView
                val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
                root.draw(Canvas(bitmap))
                val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
                val file = File(directory, "zap-catalog.png")
                file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                assertTrue(file.length() > 0)
            }
        }
    }

    @Test fun retryAndConsentUpdateTheNextCatalogLaunch() {
        val runs = java.util.concurrent.CopyOnWriteArrayList<String>()
        val headers = headersOf(HttpHeaders.ContentType, "application/json")
        val http = HttpClient(MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/zap" -> respond(
                    """{"items":[{"id":"board","name":"予定ボード","version":"old","consented":true}]}""",
                    headers = headers,
                )
                "/api/zap/board" -> respond(
                    """{"id":"board","name":"予定ボード","version":"new","consented":false}""",
                    headers = headers,
                )
                "/api/zap/board/consent" -> respond("{}", headers = headers)
                "/api/zap/board/run" -> {
                    runs.add(request.body.toByteArray().decodeToString())
                    // Keep the viewer closed so the test can exercise the catalog without a WebView.
                    respond("{}", HttpStatusCode.Forbidden, headers)
                }
                else -> error("Unexpected request: ${request.url}")
            }
        })
        withCatalog(http) {
            fun waitFor(label: String) {
                ui.waitUntil(timeoutMillis = 10_000) {
                    ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty()
                }
            }
            waitFor("予定ボード")
            ui.onNodeWithText("予定ボード").performClick()
            waitFor("再試行")
            ui.onNodeWithText("再試行").performClick()
            waitFor("許可する")
            ui.onNodeWithText("許可する").performClick()
            waitFor("再試行")
            ui.onNodeWithContentDescription("閉じる").performClick()
            ui.onNodeWithText("予定ボード").performClick()
            waitFor("再試行")
            assertEquals(listOf("old", "new", "new"), runs.map { json.parseToJsonElement(it).objectOrEmpty().text("version") })
        }
    }

    private fun withCatalog(http: HttpClient, test: () -> Unit) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
            val activity = controller.setup().get()
            val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
            val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
                {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
            platform.online(false)
            val transport = object : Platform by platform {
                override suspend fun headers() = emptyMap<String, String>()
            }
            val api = ZooApi(config, transport, http)
            activity.setContent { ZapDialog(api, false, "ja") {} }
            test()
        } finally {
            controller.pause().stop().destroy()
            http.close()
        }
    }
}
