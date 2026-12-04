package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import java.io.File
import java.time.Duration
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidScreens
import zoo.android.ui.ChannelLinkBody
import zoo.android.ui.ChannelLinkCardContent
import zoo.android.ui.ChannelLinkView
import zoo.android.ui.ForwardNotice
import zoo.android.ui.LocalForwardedMessage
import zoo.android.ui.entryTextSize
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w360dp-h720dp-xxhdpi", manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ForwardedMessageCaptureTest {
    private val screen = AndroidScreen.Thread(
        "開発",
        TimelineItem("m1", "Alice", "この投稿を共有します", "10:01", forwardedIds = listOf("source")),
        listOf(
            TimelineItem("m2", "Carol", "", "10:02", forwardedIds = listOf("unavailable")),
        ),
        InputState(),
    )

    private fun capture(dark: Boolean) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val shownIds = mutableSetOf<String>()
        activity.setContent {
            CompositionLocalProvider(LocalForwardedMessage provides { id, colors, menu ->
                SideEffect { shownIds += id }
                if (id == "source") {
                    val view = ChannelLinkView.Message(
                        inlineLabel = "",
                        author = "Bob",
                        time = "09:30",
                        channel = "#お知らせ への投稿",
                        body = ChannelLinkBody("リリースの準備ができました。"),
                        parentId = null,
                    )
                    ChannelLinkCardContent(view, colors, menu = menu, textSize = entryTextSize, open = {})
                } else {
                    ForwardNotice("このメッセージは閲覧権限がないため表示できません", colors)
                }
            }) {
                AndroidScreens(screen, dark = dark, foreground = true, dispatch = {}, photo = { _, _ -> })
            }
        }
        shadowOf(Looper.getMainLooper()).idle()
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
        assertEquals(setOf("source", "unavailable"), shownIds)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        val file = File(directory, "forwarded-message-${if (dark) "dark" else "light"}.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)
    }

    @Test fun light() = capture(dark = false)
    @Test fun dark() = capture(dark = true)
}
