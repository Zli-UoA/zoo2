package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import zoo.android.ui.UiGlyph
import zoo.android.ui.UiIcon
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.io.File
import java.time.Duration
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidScreens
import zoo.android.ui.CallCamera

/**
 * 通話のカメラの操作と、映像がある通話の画面（docs/calls.md「ビデオと画面共有」）。
 * 映像タイルは通話エンジンの WebView が描くので、ここでは同じ大きさの仮のタイルで置き換える。
 * キャプチャを `build/reports/ui` に残す（PR の確認用。画像の差分判定はしない）。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xxhdpi", manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CallVideoCaptureTest {
    private val tiles: @androidx.compose.runtime.Composable () -> Unit = {
        Column(Modifier.fillMaxSize().padding(0.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Tile("はる", Color(0xff3b4a5a), Modifier.weight(1f))
                Tile("あき の画面", Color(0xff2d3b2d), Modifier.weight(1f))
            }
            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Tile("自分", Color(0xff4a3b3b), Modifier.weight(1f), switcher = true)
            }
        }
    }

    @androidx.compose.runtime.Composable
    private fun Tile(name: String, fill: Color, modifier: Modifier, switcher: Boolean = false) {
        Box(modifier.fillMaxSize().clip(RoundedCornerShape(12.dp)).background(fill)) {
            // エンジンが自分の映像の右上に描く切り替えボタン（48px の範囲に 36px の円）
            if (switcher) Box(Modifier.align(Alignment.TopEnd).padding(6.dp).size(36.dp).background(Color.Black.copy(alpha = .55f), CircleShape),
                contentAlignment = Alignment.Center) {
                UiGlyph(UiIcon.CameraSwitch, Color.White, 20.dp)
            }
            Text(name, Modifier.padding(8.dp).background(Color.Black.copy(alpha = .55f), RoundedCornerShape(8.dp)).padding(horizontal = 8.dp, vertical = 2.dp),
                color = Color.White, fontSize = 13.sp)
        }
    }

    private fun call(variant: String) = when (variant) {
        "audio" -> AndroidScreen.Call("はる", incoming = false, active = true, hasUser = true,
            camera = CallCamera(on = false, busy = false, enabled = true))
        "sfu" -> AndroidScreen.Call("雑談", incoming = false, active = true, channelRoom = true, participantCount = 8,
            camera = CallCamera(on = false, busy = false, enabled = false, disabledReason = "大人数の通話では映像を使えません"))
        "failed" -> AndroidScreen.Call("はる", incoming = false, active = true, hasUser = true,
            camera = CallCamera(on = false, busy = false, enabled = true, error = true))
        else -> AndroidScreen.Call("雑談", incoming = false, active = true, channelRoom = true, participantCount = 3,
            camera = CallCamera(on = true, busy = false, enabled = true), video = tiles)
    }

    private fun capture(variant: String, dark: Boolean, suffix: String = "") {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        activity.setContent { AndroidScreens(call(variant), dark = dark, foreground = true, dispatch = {}, photo = { _, _ -> }) }
        val view = activity.window.decorView
        val width = activity.resources.displayMetrics.widthPixels
        val height = activity.resources.displayMetrics.heightPixels
        val mainLooper = shadowOf(Looper.getMainLooper())
        repeat(5) {
            view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            view.layout(0, 0, width, height)
            mainLooper.idleFor(Duration.ofMillis(32))
        }
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        val file = File(directory, "call-video-$variant$suffix-${if (dark) "dark" else "light"}.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)
    }

    @Test fun audioLight() = capture("audio", dark = false)
    @Test fun audioDark() = capture("audio", dark = true)
    @Test fun videoLight() = capture("video", dark = false)
    @Test fun videoDark() = capture("video", dark = true)
    @Test fun sfuLight() = capture("sfu", dark = false)
    @Test fun failedLight() = capture("failed", dark = false)
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xxhdpi")
    @Test fun video320Light() = capture("video", dark = false, suffix = "-320dp")
    /** 低い画面（横向き・分割画面）と大きい文字でも、終了ボタンの高さが残る。 */
    @Config(qualifiers = "ja-rJP-w640dp-h200dp-xxhdpi", fontScale = 1.5f)
    @Test fun videoShortLargeTextLight() = capture("video", dark = false, suffix = "-short")

}
