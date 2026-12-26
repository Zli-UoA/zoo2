package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.test.*
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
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

    private fun display(visible: Boolean) = AndroidScreen.SettingsDetail("表示と操作", listOf(
        SettingsGroup("外観 · この端末", listOf(
            SettingsEntry.Destination("theme", "テーマ", "端末に従う"),
            SettingsEntry.Destination("language", "言語", "日本語"),
            SettingsEntry.Toggle("home-visible", "ホームを表示", visible,
                "オフにすると、ホームと ActivityPub（連合）の機能を隠します。この端末だけの設定です。"),
            SettingsEntry.Destination("navigation-tabs", "下部ナビゲーション"),
        )),
        SettingsGroup("操作 · この端末", listOf(SettingsEntry.Toggle("swipe", "スワイプで返信", true))),
    ), settingsId = "display")

    @Test
    fun turningHomeOffRemovesTheHomeTab() {
        var visible by mutableStateOf(true)
        var detail by mutableStateOf(false)
        val toggles = mutableListOf<Pair<String, Boolean>>()
        ui.setContent {
            CompositionLocalProvider(LocalHomeVisible provides visible) {
                AndroidScreens(if (detail) display(visible) else AndroidScreen.Settings(sampleSettings(homeVisible = visible)), false, true, dispatch = { action ->
                    if (action is AndroidUiAction.OpenSetting) detail = true
                    if (action == AndroidUiAction.Back) detail = false
                    if (action is AndroidUiAction.Toggle) {
                        toggles += action.id to action.value
                        visible = action.value
                    }
                }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithText("ホーム").assertExists()
        ui.onNodeWithText("プロフィールを編集 · ログアウト").assertExists()
        ui.onNodeWithText("表示と操作").performClick()
        ui.onNodeWithText("ホームを表示").assertIsOn()

        ui.onNodeWithText("ホームを表示").performClick()
        ui.runOnIdle { assertEquals(listOf("home-visible" to false), toggles) }
        ui.onNodeWithText("ホームを表示").assertIsOff()
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithText("オフにすると、ホームと ActivityPub（連合）の機能を隠します。この端末だけの設定です。").assertExists()
        capture("settings-home-hidden-light")

        ui.runOnIdle { detail = false }
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithText("ログアウト").assertExists()
        ui.onNodeWithText("プロフィールを編集 · ログアウト").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun hiddenHomeIsLeftOutOfTheRail() {
        ui.setContent {
            CompositionLocalProvider(LocalHomeVisible provides false) {
                AndroidScreens(AndroidScreen.Settings(sampleSettings()), true, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithTag("navigation-rail").assertExists()
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithText("チャンネル").assertExists()
        capture("settings-home-hidden-tablet-dark")
    }

    @Test
    fun customizeBottomBar() = customizeTabs(rail = false)

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun customizeRail() = customizeTabs(rail = true)

    @Test
    fun movingATabKeepsTheSameFocusedControl() {
        var tabs by mutableStateOf(NavigationTabs())
        lateinit var requestKeyboardMode: () -> Unit
        ui.setContent {
            val inputMode = LocalInputModeManager.current
            requestKeyboardMode = { inputMode.requestInputMode(InputMode.Keyboard) }
            CompositionLocalProvider(LocalNavigationTabs provides tabs) {
                AndroidScreens(AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true),
                    false, true, dispatch = { if (it is AndroidUiAction.SaveTabs) tabs = it.tabs }, language = "ja") { _, _ -> }
            }
        }
        val down = ui.onNodeWithContentDescription("チャンネル を下へ移動")
        ui.runOnIdle { requestKeyboardMode() }
        down.performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
        val before = down.fetchSemanticsNode()
        val previousTop = before.positionInRoot.y
        down.performKeyInput { pressKey(Key.Enter) }.assertIsFocused()
        val after = down.fetchSemanticsNode()
        assertEquals(before.id, after.id)
        check(after.positionInRoot.y > previousTop)
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h720dp-xhdpi")
    fun navigationEditorAt320DpAndLargeText() = checkNavigationEditorLayout(1.8f, rail = false)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun navigationEditorAt600Dp() = checkNavigationEditorLayout(1f, rail = true)

    private fun checkNavigationEditorLayout(fontScale: Float, rail: Boolean) {
        val title = "下部ナビゲーションの表示順序"
        ui.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                AndroidScreens(AndroidScreen.SettingsDetail(title, emptyList(), editTabs = true),
                    dark = rail, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        val heading = ui.onNode(hasText(title) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading))
        val layouts = mutableListOf<TextLayoutResult>()
        heading.assertIsDisplayed().performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        check(!layout.isLineEllipsized(layout.lineCount - 1)) {
            "Title truncated: ${layout.layoutInput.constraints}, ${layout.size}"
        }
        if (!rail) check(layouts.single().lineCount == 2)

        val label = ui.onNode(hasText("チャンネル") and !isSelectable())
        val bounds = listOf("チャンネル を上へ移動", "チャンネル を下へ移動", "チャンネル").map {
            ui.onNodeWithContentDescription(it).assertIsDisplayed()
                .assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        }
        check(label.fetchSemanticsNode().boundsInRoot.right <= bounds.first().left)
        check(bounds.zipWithNext().all { (left, right) -> left.right <= right.left }) { bounds }
        if (rail) ui.onNodeWithTag("navigation-rail").assertIsDisplayed()
        else ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
    }

    @Test
    fun fullWidthLogoutRowRequiresConfirmation() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.SettingsDetail("アカウント", listOf(
                SettingsGroup("この端末", listOf(
                    SettingsEntry.Destination("profile", "プロフィール"),
                    SettingsEntry.Action("logout", "ログアウト", UiIcon.Logout),
                )),
            )), false, true, actions::add, language = "ja") { _, _ -> }
        }
        val logout = ui.onNodeWithText("ログアウト").assertHeightIsAtLeast(48.dp)
        val row = logout.fetchSemanticsNode().boundsInRoot
        val neighbor = ui.onNodeWithText("プロフィール").fetchSemanticsNode().boundsInRoot
        assertEquals(neighbor.left, row.left)
        assertEquals(neighbor.right, row.right)
        ui.onRoot().performTouchInput {
            click(androidx.compose.ui.geometry.Offset(row.left + 2f, row.center.y))
        }
        ui.runOnIdle { assertEquals(emptyList<AndroidUiAction>(), actions) }
        ui.onNodeWithText("キャンセル").performClick()
        ui.runOnIdle { assertEquals(emptyList<AndroidUiAction>(), actions) }
        logout.performClick()
        ui.onNode(hasText("ログアウト") and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.OpenSetting("logout")), actions) }
    }

    private fun customizeTabs(rail: Boolean) {
        var tabs by mutableStateOf(NavigationTabs())
        var detail by mutableStateOf(true)
        var dark by mutableStateOf(false)
        val layout = if (rail) "rail" else "bar"
        ui.setContent {
            CompositionLocalProvider(LocalNavigationTabs provides tabs) {
                val screen = if (detail) AndroidScreen.SettingsDetail("下部ナビゲーション", listOf(SettingsGroup("この端末", emptyList())), editTabs = true)
                    else AndroidScreen.Settings(sampleSettings(tabs))
                AndroidScreens(screen, dark, true, dispatch = {
                    if (it is AndroidUiAction.SaveTabs) tabs = it.tabs
                }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithContentDescription("チャンネル を上へ移動").performClick()
        ui.onNodeWithContentDescription("Bubble").performClick()
        ui.onNodeWithText("起動時に開くタブ").performScrollTo()
        val radio = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)
        ui.onNode(hasText("ホーム") and radio and isSelected()).assertExists()
        ui.onNode(hasText("検索") and radio and isNotSelected()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(TopPage.Search, tabs.initial(true)) }
        ui.onNodeWithContentDescription("チャンネル を上へ移動").performScrollTo().assertIsNotEnabled()
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark = theme == "dark" }
            capture("navigation-$layout-editor-$theme")
        }
        ui.runOnIdle { detail = false }
        ui.onNodeWithText("Bubble").assertDoesNotExist()
        val channels = ui.onNodeWithText("チャンネル").fetchSemanticsNode().boundsInRoot
        val home = ui.onNodeWithText("ホーム").fetchSemanticsNode().boundsInRoot
        check(if (rail) channels.top < home.top else channels.left < home.left)
        ui.onNodeWithText("Bubble Chat").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("非表示のタブを開く").assertIsDisplayed()
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark = theme == "dark" }
            capture("navigation-$layout-$theme")
        }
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


private val sampleWords by lazy {
    generateSequence(File("").absoluteFile) { it.parentFile }
        .map { File(it, "frontend/src/lib/i18n/locales/ja.json") }.first { it.isFile }
        .let { kotlinx.serialization.json.Json.parseToJsonElement(it.readText()) }
}

internal fun sampleSettingLabel(key: String) = key.split('.').fold(sampleWords) { value, part ->
    (value as kotlinx.serialization.json.JsonObject).getValue(part)
}.let { (it as kotlinx.serialization.json.JsonPrimitive).content }

internal fun sampleSettings(tabs: NavigationTabs = NavigationTabs(), homeVisible: Boolean = true) =
    settingsIndex(true, true, homeVisible, tabs.hiddenGroup(homeVisible, ::sampleSettingLabel), ::sampleSettingLabel)
