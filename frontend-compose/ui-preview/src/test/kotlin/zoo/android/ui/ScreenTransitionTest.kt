package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ScreenTransitionTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun tabsAndDetailsCoverTheWindowThroughoutTheTransition() {
        val settings = AndroidScreen.Settings(emptyList())
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Channels(emptyList()))
        ui.setContent { AndroidScreens(screen, dark = true, foreground = true, dispatch = {}) { _, _ -> } }
        ui.waitForIdle()
        ui.mainClock.autoAdvance = false
        val view = ui.activity.findViewById<View>(android.R.id.content)
        val frame = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        val pixels = IntArray(frame.width)
        fun transitionTo(destination: AndroidScreen, frames: Int = 16) {
            ui.runOnIdle { screen = destination }
            repeat(frames) { index ->
                ui.mainClock.advanceTimeByFrame()
                ui.runOnIdle {
                    // 端末がライト、アプリがダークのときのウィンドウに描く。
                    frame.eraseColor(Color.WHITE)
                    view.draw(Canvas(frame))
                    frame.getPixels(pixels, 0, frame.width, 0, frame.height / 2, frame.width, 1)
                    assertEquals("${destination::class.simpleName} frame $index に背景が透けた位置",
                        -1, pixels.indexOfFirst { it != Color.BLACK })
                }
            }
        }
        try {
            val detail = AndroidScreen.SettingsDetail("詳細", emptyList())
            transitionTo(settings)
            transitionTo(detail)
            transitionTo(settings)
            transitionTo(detail, frames = 5)
            transitionTo(settings)
        } finally {
            frame.recycle()
            ui.mainClock.autoAdvance = true
        }
    }
}
