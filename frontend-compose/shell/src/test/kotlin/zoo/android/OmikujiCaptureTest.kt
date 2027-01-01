package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import java.io.File
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import zoo.Omikuji
import zoo.android.ui.AndroidColors
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.OmikujiDialog

/** 元旦のおみくじを固定データで描き、ライト・ダークのキャプチャを `build/reports/ui` に残す。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class OmikujiCaptureTest {
    @get:Rule val ui = createEmptyComposeRule()

    private fun capture(dark: Boolean, name: String) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
            val activity = controller.setup().get()
            val rank = Omikuji.rank("alice", 2027)
            activity.setContent {
                CompositionLocalProvider(LocalAndroidTranslation provides { key, _ -> key }) {
                    OmikujiDialog(AndroidColors(dark), 2027, rank) {}
                }
            }
            ui.waitForIdle()
            ui.onNodeWithText("大吉").assertIsDisplayed()
            ui.onNodeWithText("閉じる").assertIsDisplayed()
            ui.runOnIdle {
                val root = checkNotNull(ShadowDialog.getLatestDialog()?.window).decorView
                val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
                root.draw(Canvas(bitmap))
                val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
                val file = File(directory, "$name.png")
                file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                assertTrue(file.length() > 0)
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun light() = capture(dark = false, name = "omikuji-light")

    @Test fun dark() = capture(dark = true, name = "omikuji-dark")
}
