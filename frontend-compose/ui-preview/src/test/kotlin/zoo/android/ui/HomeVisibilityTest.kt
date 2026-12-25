package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** 設定の「ホームを表示」。オフにすると、下のタブ（幅の広い画面ではレール）からホームを外す。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class HomeVisibilityTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private fun settings(visible: Boolean) = AndroidScreen.Settings(listOf(
        SettingsGroup("外観", listOf(
            SettingsEntry.Destination("theme", "テーマ", "端末に従う"),
            SettingsEntry.Destination("language", "言語", "日本語"),
            SettingsEntry.Toggle("home-visible", "ホームを表示", visible,
                "オフにすると、ホームと ActivityPub（連合）の機能を隠します。この端末だけの設定です。"),
        )),
        SettingsGroup("操作", listOf(SettingsEntry.Toggle("swipe", "スワイプで返信", true))),
    ))

    @Test
    fun turningHomeOffRemovesTheHomeTab() {
        var visible by mutableStateOf(true)
        val toggles = mutableListOf<Pair<String, Boolean>>()
        ui.setContent {
            CompositionLocalProvider(LocalHomeVisible provides visible) {
                AndroidScreens(settings(visible), false, true, dispatch = { action ->
                    if (action is AndroidUiAction.Toggle) {
                        toggles += action.id to action.value
                        visible = action.value
                    }
                }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithText("ホーム").assertExists()
        ui.onNodeWithText("ホームを表示").assertIsOn()

        ui.onNodeWithText("ホームを表示").performClick()
        ui.runOnIdle { assertEquals(listOf("home-visible" to false), toggles) }
        ui.onNodeWithText("ホームを表示").assertIsOff()
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithText("チャンネル").assertExists()
        ui.onNodeWithText("オフにすると、ホームと ActivityPub（連合）の機能を隠します。この端末だけの設定です。").assertExists()
        capture("settings-home-hidden-light")

        ui.onNodeWithText("ホームを表示").performClick()
        ui.onNodeWithText("ホーム").assertExists()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun hiddenHomeIsLeftOutOfTheRail() {
        ui.setContent {
            CompositionLocalProvider(LocalHomeVisible provides false) {
                AndroidScreens(settings(false), true, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithTag("navigation-rail").assertExists()
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithText("チャンネル").assertExists()
        capture("settings-home-hidden-tablet-dark")
    }

    private fun capture(name: String) {
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(bitmap))
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
