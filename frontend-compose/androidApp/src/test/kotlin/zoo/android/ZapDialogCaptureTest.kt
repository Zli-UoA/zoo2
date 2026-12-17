package zoo.android

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.io.File
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.util.concurrent.TimeUnit
import org.robolectric.shadows.ShadowDialog
import zoo.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ZapDialogCaptureTest {
    @Test fun captureZapCatalog() {
        val http = HttpClient(MockEngine {
            respond(
                """{"items":[{"id":"board","name":"予定ボード","description":"みんなの予定を確認します"}]}""",
                headers = headersOf(HttpHeaders.ContentType, "application/json"),
            )
        })
        try {
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
            val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
                {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
            platform.online(false)
            val transport = object : Platform by platform {
                override suspend fun headers() = emptyMap<String, String>()
            }
            val api = ZooApi(config, transport, http)
            render("zap-catalog") { ZapDialog(api, false, "ja") {} }
        } finally {
            http.close()
        }
    }

    private fun render(name: String, content: @Composable () -> Unit) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        activity.setContent { content() }
        shadowOf(Looper.getMainLooper()).idle()
        val root = checkNotNull(ShadowDialog.getLatestDialog()?.window).decorView
        val width = activity.resources.displayMetrics.widthPixels
        val height = activity.resources.displayMetrics.heightPixels
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, width, height)
        shadowOf(Looper.getMainLooper()).idle()
        fun find(view: View): ViewRootForTest? = view as? ViewRootForTest
            ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        val owner = checkNotNull(find(root)).semanticsOwner
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (owner.getAllSemanticsNodes(mergingEnabled = false).none { node ->
                node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == "予定ボード" } == true
            }) {
            check(System.nanoTime() < deadline) { "ZAP catalog did not load" }
            shadowOf(Looper.getMainLooper()).idleFor(16, TimeUnit.MILLISECONDS)
            Thread.yield()
        }
        shadowOf(Looper.getMainLooper()).idleFor(100, TimeUnit.MILLISECONDS)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        root.draw(Canvas(bitmap))
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        val file = File(directory, "$name.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)
    }
}
