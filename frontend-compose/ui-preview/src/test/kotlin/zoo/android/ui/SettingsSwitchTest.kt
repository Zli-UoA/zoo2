package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsSwitchTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun equalRowSkipsRecompositionAndUsesTheLatestDispatch() {
        var haptics by mutableStateOf(true)
        var swipeCompositions = 0
        val actions = mutableListOf<Pair<String, Boolean>>()
        // この翻訳はスワイプ行のコンポジション中だけに一度呼ばれる。
        val translate: (String, Array<out Pair<String, String>>) -> String = { key, _ ->
            if (key == "android.settings.swipeTry") swipeCompositions++
            key
        }
        ui.setContent {
            val current = haptics
            val screen = AndroidScreen.Settings(listOf(SettingsGroup("操作", listOf(
                SettingsEntry.Toggle("swipe", "スワイプで返信", true),
                SettingsEntry.Toggle("haptics", "振動", current),
            ))))
            CompositionLocalProvider(LocalAndroidTranslation provides translate) {
                AndroidScreens(screen, dark = false, foreground = true,
                    interaction = AndroidInteractionSettings(haptics = current),
                    dispatch = {
                        if (it is AndroidUiAction.Toggle) {
                            actions += it.id to current
                            if (it.id == "haptics") haptics = it.value
                        }
                    },
                ) { _, _ -> }
            }
        }
        val initial = ui.runOnIdle { swipeCompositions }
        check(initial > 0)
        ui.onNodeWithText("振動").performClick().assertIsOff()
        ui.runOnIdle { assertEquals(initial, swipeCompositions) }
        ui.onNodeWithText("スワイプで返信").performClick()
        ui.runOnIdle { assertEquals(listOf("haptics" to true, "swipe" to false), actions) }
    }

    @Test
    fun largeTextRowExposesOneLabeledSwitch() {
        val label = "メッセージの翻訳を有効にする"
        var checked by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 2f)) {
                AndroidScreens(
                    AndroidScreen.Settings(listOf(SettingsGroup("Labs", listOf(
                        SettingsEntry.Toggle("messageTranslation", label, checked),
                    )))),
                    dark = true, foreground = true,
                    dispatch = { if (it is AndroidUiAction.Toggle) checked = it.value },
                ) { _, _ -> }
            }
        }
        ui.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
            .assertTextEquals(label).assertHeightIsAtLeast(48.dp).assertIsOff().performClick().assertIsOn()
    }

    @Test
    fun toggleAnnouncesImmediatelyAndReversesFromAnIntermediateFrame() {
        var checked by mutableStateOf(false)
        ui.setContent {
            AndroidShell(null, dark = true, onSelect = {}) {
                SettingsSwitch(checked, { checked = it }, Modifier.testTag("switch"))
            }
        }
        val control = ui.onNodeWithTag("switch").assertHeightIsAtLeast(48.dp).assertIsOff()
        val bounds = control.fetchSemanticsNode().boundsInRoot
        // つまみや枠に重ならない、トラック上端の内側の色を調べる。
        fun track(checkContrast: Boolean = false) = ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(bitmap))
                if (checkContrast) {
                    // ダークテーマでつまみと背景の明るさが交差する途中でも、輪郭を見分けられる。
                    val y = bounds.center.y.toInt()
                    fun luminance(x: Int) = Color.luminance(bitmap.getPixel(x, y))
                    val margin = (6 * ui.density.density).toInt()
                    val end = bounds.right.toInt() - margin
                    val background = luminance(end)
                    val brightest = (bounds.left.toInt() + margin until end).maxOf(::luminance)
                    val ratio = (brightest + 0.05f) / (background + 0.05f)
                    assertTrue("thumb contrast = $ratio", ratio >= 3f)
                }
                bitmap.getPixel(bounds.center.x.toInt(), (bounds.center.y - 13 * ui.density.density).toInt())
            } finally { bitmap.recycle() }
        }
        val off = track()
        ui.mainClock.autoAdvance = false
        control.performClick()
        repeat(4) { ui.mainClock.advanceTimeByFrame(); ui.waitForIdle() }
        control.assertIsOn()
        val moving = track(checkContrast = true)
        assertNotEquals(off, moving)
        control.performClick()
        ui.mainClock.advanceTimeByFrame()
        control.assertIsOff()
        assertNotEquals(off, track())
        repeat(10) { ui.mainClock.advanceTimeByFrame(); ui.waitForIdle() }
        assertEquals(off, track())
        ui.mainClock.autoAdvance = true
        control.performClick().assertIsOn()
        assertNotEquals(moving, track())
    }
}
