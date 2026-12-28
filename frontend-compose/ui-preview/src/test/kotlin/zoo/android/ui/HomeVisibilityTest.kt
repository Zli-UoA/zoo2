package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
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

/** ホームは下部タブやレールから隠しても、設定から表示を戻せる。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class HomeVisibilityTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test fun cachedPostPaintsBeforeMediaAndOnlyTheForegroundViewportLoads() {
        val requests = mutableListOf<String>()
        var foreground by mutableStateOf(false)
        var downloadedImage by mutableStateOf<ImageBitmap?>(null)
        val cachedAvatar = ImageBitmap(24, 24)
        val posts = List(10) { index ->
            val id = "cached-$index"
            TimelineItem(id, "Alice", "Saved post $index", "12:00",
                avatar = "https://image.test/avatar-$index",
                media = listOf(TimelineMedia(id, id, TimelineMediaKind.Image, url = "https://image.test/$id")),
                link = "https://article.test/$id")
        }
        ui.setContent {
            val result = downloadedImage
            CompositionLocalProvider(
                LocalCachedTimelineImage provides { media ->
                    cachedAvatar.takeIf { media.url == "https://image.test/avatar-0" }
                },
                LocalTimelineImage provides { media ->
                    requests.add(media.key)
                    result
                },
                LocalRestoreLinkPreview provides { url -> requests.add(url) },
            ) {
                AndroidScreens(AndroidScreen.Home(posts, timeline = "local"), false, foreground, dispatch = {}) { _, _ -> }
            }
        }
        ui.onNodeWithText("Saved post 0").assertIsDisplayed()
        ui.onNodeWithTag("timeline-avatar", useUnmergedTree = true).assertIsDisplayed()
        val firstImage = ui.onAllNodesWithTag("apub-image-grid", useUnmergedTree = true).onFirst()
        val initialBounds = firstImage.getUnclippedBoundsInRoot()
        ui.runOnIdle {
            assertEquals(emptyList<String>(), requests)
            foreground = true
        }
        ui.runOnIdle {
            assertEquals(listOf("cached-0", "https://article.test/cached-0"), requests.filter { it.endsWith("cached-0") }.sorted())
            assertEquals(emptyList<String>(), requests.filter { it.endsWith("cached-9") })
            assertEquals(emptyList<String>(), requests.filter { it.endsWith("avatar-0") || it.endsWith("avatar-9") })
            downloadedImage = ImageBitmap(60, 80)
        }
        ui.onNodeWithContentDescription("cached-0", useUnmergedTree = true).assertIsDisplayed()
        assertEquals(initialBounds, firstImage.getUnclippedBoundsInRoot())
    }

    @Test fun loadedAvatarRemainsOnHomeWhenCacheLookupAndConnectivityChange() {
        var online by mutableStateOf(true)
        val cached = { _: TimelineMedia -> null }
        val image = ImageBitmap(24, 24)
        val load: suspend (TimelineMedia) -> ImageBitmap? = { if (online) image else null }
        val post = TimelineItem("cached", "Alice", "Saved post", "12:00", avatar = "https://image.test/avatar")
        ui.setContent {
            val initialLookup = if (online) cached else { _: TimelineMedia -> null }
            CompositionLocalProvider(LocalTimelineImage provides load, LocalCachedTimelineImage provides initialLookup,
                LocalTimelineImageOnline provides online) {
                AndroidScreens(AndroidScreen.Home(listOf(post), timeline = "home"), false, online, dispatch = {}) { _, _ -> }
            }
        }
        val avatar = ui.onNodeWithTag("timeline-avatar", useUnmergedTree = true)
        avatar.assertIsDisplayed()
        ui.runOnIdle { online = false }
        avatar.assertIsDisplayed()
    }

    @Test fun missingCustomEmojiLoadsWhenTheVisiblePostReconnects() {
        var online by mutableStateOf(false)
        val image = ImageBitmap(24, 24)
        val load: suspend (TimelineMedia) -> ImageBitmap? = { if (online) image else null }
        val post = TimelineItem("emoji", "Alice", "Saved post :party:", "12:00",
            emoji = mapOf(":party:" to TimelineMedia("emoji-image", "party", TimelineMediaKind.Image)))
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides load, LocalTimelineImageOnline provides online) {
                AndroidScreens(AndroidScreen.Home(listOf(post), timeline = "home"), false, true, dispatch = {}) { _, _ -> }
            }
        }
        val emoji = ui.onNodeWithContentDescription(":party:", useUnmergedTree = true)
        emoji.assertDoesNotExist()
        ui.runOnIdle { online = true }
        emoji.assertIsDisplayed()
    }

    @Test fun aVisibleParentDoesNotLoadItsOffscreenReply() {
        val requests = mutableListOf<String>()
        val parent = TimelineItem("parent", "Parent", (1..42).joinToString("\n") { "Parent line $it" }, "12:00",
            link = "https://article.test/parent")
        val reply = TimelineItem("reply", "Reply", "Reply body", "12:01",
            link = "https://article.test/reply", replyTo = ReplyParent(parent))
        ui.setContent {
            CompositionLocalProvider(LocalRestoreLinkPreview provides { requests.add(it) }) {
                AndroidScreens(AndroidScreen.Home(listOf(reply), timeline = "home"), false, true, dispatch = {}) { _, _ -> }
            }
        }
        ui.runOnIdle { assertEquals(listOf("https://article.test/parent"), requests.distinct()) }
        ui.onNodeWithText("Reply body", useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        ui.runOnIdle {
            assertEquals(listOf("https://article.test/parent", "https://article.test/reply"), requests.distinct())
        }
    }

    @Test fun cachedPortraitUsesItsRatioInTheFirstHomeFrame() {
        val bitmap = ImageBitmap(60, 80)
        val post = TimelineItem("photo", "Author", "Saved photo", "12:00",
            media = listOf(TimelineMedia("photo", "Portrait", TimelineMediaKind.Image)))
        ui.setContent {
            CompositionLocalProvider(LocalCachedTimelineImage provides { bitmap }) {
                AndroidScreens(AndroidScreen.Home(listOf(post), timeline = "home"), false, true, dispatch = {}) { _, _ -> }
            }
        }
        val frame = ui.onNodeWithTag("apub-image-grid", useUnmergedTree = true).getUnclippedBoundsInRoot()
        check(kotlin.math.abs((frame.right - frame.left).value / (frame.bottom - frame.top).value - .75f) < .01f)
    }

    @Test fun hiddenHomeCanBeShownAgainFromTheTabEditor() = restoreHomeFromEditor(rail = false)

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun hiddenHomeCanBeShownAgainOnTheRail() = restoreHomeFromEditor(rail = true)

    private fun restoreHomeFromEditor(rail: Boolean) {
        var tabs by mutableStateOf(NavigationTabs(hidden = setOf(TopPage.Home)))
        var editing by mutableStateOf(false)
        var dark by mutableStateOf(false)
        val actions = mutableListOf<AndroidUiAction>()
        val layout = if (rail) "rail" else "bar"
        ui.setContent {
            CompositionLocalProvider(LocalNavigationTabs provides tabs) {
                val screen = if (editing) AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true,
                    scopeNote = "この端末") else AndroidScreen.Settings(sampleSettings(tabs))
                AndroidScreens(screen, dark, true, dispatch = { action ->
                    if (action is AndroidUiAction.SaveTabs) tabs = action.tabs
                    else actions.add(action)
                }, language = "ja") { _, _ -> }
            }
        }
        val homeLabel = if (rail) hasText("ホーム") else hasContentDescription("ホーム")
        val homeTab = ui.onNode(homeLabel and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
        homeTab.assertDoesNotExist()
        val hiddenHome = ui.onNode(hasText(sampleSettingLabel("home.title")) and hasClickAction())
        hiddenHome.performScrollTo().assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.OpenSetting("open-tab:Home")), actions) }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("settings-home-shortcut-$layout-${if (night) "dark" else "light"}")
        }
        ui.onNodeWithText("プロフィールを編集 · ログアウト").assertExists()
        ui.runOnIdle { editing = true }
        val homeSwitch = ui.onNodeWithContentDescription("ホーム").assertIsOff()
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("navigation-home-hidden-$layout-${if (night) "dark" else "light"}")
        }
        homeSwitch.performClick().assertIsOn()
        ui.runOnIdle { editing = false }
        homeTab.assertIsDisplayed()
    }

    @Test
    fun customizeBottomBar() = customizeTabs(rail = false)

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun customizeRail() = customizeTabs(rail = true)

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun arrowsMoveFocusAndShiftArrowsReorderOnlyWhenPossible() {
        var tabs by mutableStateOf(NavigationTabs())
        val updates = mutableListOf<NavigationTabs>()
        lateinit var requestKeyboardMode: () -> Unit
        ui.setContent {
            val inputMode = LocalInputModeManager.current
            requestKeyboardMode = { inputMode.requestInputMode(InputMode.Keyboard) }
            CompositionLocalProvider(LocalNavigationTabs provides tabs) {
                AndroidScreens(AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true, scopeNote = "この端末"),
                    false, true, dispatch = { action ->
                        if (action is AndroidUiAction.SaveTabs) {
                            tabs = action.tabs
                            updates += action.tabs
                        }
                    },
                    language = "ja") { _, _ -> }
            }
        }
        val handle = ui.onNodeWithContentDescription("チャンネル の並べ替え")
        val first = ui.onNodeWithContentDescription("ホーム の並べ替え")
        ui.runOnIdle { requestKeyboardMode() }
        first.performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
        first.performKeyInput {
            keyDown(Key.ShiftLeft)
            pressKey(Key.DirectionUp)
            keyUp(Key.ShiftLeft)
        }.assertIsNotFocused()
        first.performSemanticsAction(SemanticsActions.RequestFocus)
            .performKeyInput { pressKey(Key.DirectionDown) }
        handle.assertIsFocused()
        ui.runOnIdle { assertEquals(emptyList<NavigationTabs>(), updates) }
        val before = handle.fetchSemanticsNode()
        val previousTop = before.positionInRoot.y
        handle.performKeyInput {
            keyDown(Key.ShiftLeft)
            pressKey(Key.DirectionDown)
            keyUp(Key.ShiftLeft)
        }.assertIsFocused()
        val after = handle.fetchSemanticsNode()
        assertEquals(before.id, after.id)
        check(after.positionInRoot.y > previousTop)
        handle.performCustomAccessibilityActionWithLabel("チャンネル を上へ移動").assertIsFocused()
        assertEquals(previousTop, handle.fetchSemanticsNode().positionInRoot.y)
        ui.runOnIdle { assertEquals(2, updates.size) }
    }

    @Test
    fun theLabelAndSwitchScrollWhileACancelledHandleDragKeepsTheOrder() {
        val updates = mutableListOf<NavigationTabs>()
        ui.setContent {
            AndroidScreens(AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true),
                false, true, dispatch = { if (it is AndroidUiAction.SaveTabs) updates += it.tabs },
                language = "ja") { _, _ -> }
        }
        val root = ui.onRoot()
        val handle = ui.onNodeWithContentDescription("チャンネル の並べ替え")
        val initialY = handle.fetchSemanticsNode().positionInRoot.y
        val label = ui.onNode(hasText("チャンネル") and !isSelectable()).fetchSemanticsNode().boundsInRoot.center
        root.performTouchInput { swipe(label, label - Offset(0f, 100f)) }
        check(handle.fetchSemanticsNode().positionInRoot.y < initialY)
        val switch = ui.onNodeWithContentDescription("チャンネル").assertIsOn()
        val switchCenter = switch.fetchSemanticsNode().boundsInRoot.center
        root.performTouchInput { swipe(switchCenter, switchCenter - Offset(0f, 80f)) }
        switch.assertIsOn()
        ui.runOnIdle { assertEquals(emptyList<NavigationTabs>(), updates) }

        val first = ui.onNodeWithContentDescription("ホーム の並べ替え").performScrollTo()
        val start = first.fetchSemanticsNode().boundsInRoot.center
        val end = handle.fetchSemanticsNode().boundsInRoot.center + Offset(0f, 24f)
        root.performTouchInput {
            down(start)
            moveTo(start + Offset(0f, 32f))
            moveTo(end)
            cancel()
        }
        check(first.fetchSemanticsNode().positionInRoot.y < handle.fetchSemanticsNode().positionInRoot.y)
        ui.runOnIdle { assertEquals(emptyList<NavigationTabs>(), updates) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h500dp-xhdpi")
    fun draggingNearTheBottomCanMoveATabPastRowsBelowTheViewport() {
        var tabs by mutableStateOf(NavigationTabs())
        ui.setContent {
            CompositionLocalProvider(
                LocalNavigationTabs provides tabs,
                LocalDensity provides Density(LocalDensity.current.density, 1.8f),
            ) {
                AndroidScreens(AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true),
                    false, true, dispatch = { if (it is AndroidUiAction.SaveTabs) tabs = it.tabs },
                    language = "ja") { _, _ -> }
            }
        }
        val root = ui.onRoot()
        val home = ui.onNodeWithContentDescription("ホーム の並べ替え")
        ui.onNodeWithContentDescription("Bubble の並べ替え").assertIsNotDisplayed()
        val start = home.fetchSemanticsNode().boundsInRoot.center
        ui.mainClock.autoAdvance = false
        try {
            root.performTouchInput {
                down(start)
                moveTo(Offset(start.x, height - 24f))
            }
            repeat(25) {
                ui.mainClock.advanceTimeByFrame()
                ui.waitForIdle()
            }
            assertEquals(TopPage.Home, tabs.order.first())
            root.performTouchInput { up() }
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.runOnIdle { assertEquals(TopPage.Home, tabs.order.last()) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h720dp-xhdpi")
    fun navigationEditorAt320DpAndLargeText() = checkNavigationEditorLayout(1.8f, rail = false)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun navigationEditorAt600Dp() = checkNavigationEditorLayout(1f, rail = true)

    private fun checkNavigationEditorLayout(fontScale: Float, rail: Boolean) {
        val title = "下部ナビゲーションの表示順序"
        val longLabel = "参加中のチャンネルとダイレクトメッセージ"
        ui.setContent {
            CompositionLocalProvider(
                LocalDensity provides Density(LocalDensity.current.density, fontScale),
                LocalAndroidTranslation provides { key, _ -> if (key == "channels.title") longLabel else key },
            ) {
                AndroidScreens(AndroidScreen.SettingsDetail(title, emptyList(), editTabs = true, scopeNote = "この端末"),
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

        val label = ui.onNode(hasText(longLabel) and !isSelectable())
        val rowLayouts = mutableListOf<TextLayoutResult>()
        label.assertIsDisplayed().performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(rowLayouts) }
        if (!rail) check(rowLayouts.single().lineCount > 1)
        check(rowLayouts.single().let { it.getLineEnd(it.lineCount - 1) == longLabel.length })
        val bounds = listOf("$longLabel の並べ替え", longLabel).map {
            ui.onNode(hasContentDescription(it) and !hasAnyAncestor(hasTestTag("navigation-rail"))).assertIsDisplayed()
                .assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        }
        val labelBounds = label.fetchSemanticsNode().boundsInRoot
        check(bounds.first().right <= labelBounds.left && labelBounds.right <= bounds.last().left)
        ui.onNodeWithContentDescription("設定 の並べ替え").assertDoesNotExist()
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
                val screen = if (detail) AndroidScreen.SettingsDetail("下部ナビゲーション", emptyList(), editTabs = true, scopeNote = "この端末")
                    else AndroidScreen.Settings(sampleSettings(tabs))
                AndroidScreens(screen, dark, true, dispatch = {
                    if (it is AndroidUiAction.SaveTabs) tabs = it.tabs
                }, language = "ja") { _, _ -> }
            }
        }
        val channelsHandle = ui.onNodeWithContentDescription("チャンネル の並べ替え")
        val homeHandle = ui.onNodeWithContentDescription("ホーム の並べ替え")
        val start = channelsHandle.fetchSemanticsNode().boundsInRoot.center
        val end = homeHandle.fetchSemanticsNode().boundsInRoot.center - Offset(0f, 24f)
        val root = ui.onRoot()
        root.performTouchInput { click(start) }
        ui.runOnIdle { assertEquals(TopPage.Home, tabs.order.first()) }
        root.performTouchInput { swipe(start, end) }
        ui.runOnIdle { assertEquals(TopPage.Channels, tabs.order.first()) }
        ui.onNodeWithContentDescription("Bubble").performClick()
        ui.onNodeWithText("起動時に開くタブ").performScrollTo()
        val radio = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)
        ui.onNode(hasText("ホーム") and radio and isSelected()).assertExists()
        ui.onNode(hasText("検索") and radio and isNotSelected()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(TopPage.Search, tabs.initial()) }
        channelsHandle.performScrollTo()
        assertEquals(listOf("チャンネル を下へ移動"),
            channelsHandle.fetchSemanticsNode().config[SemanticsActions.CustomActions].map { it.label })
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark = theme == "dark" }
            capture("navigation-$layout-editor-$theme")
        }
        ui.runOnIdle { detail = false }
        fun tab(label: String) = ui.onNode(
            (if (rail) hasText(label) else hasContentDescription(label)) and
                SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab),
        )
        tab("Bubble").assertDoesNotExist()
        val channels = tab("チャンネル").fetchSemanticsNode().boundsInRoot
        val home = tab("ホーム").fetchSemanticsNode().boundsInRoot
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

internal fun sampleSettings(tabs: NavigationTabs = NavigationTabs()) =
    settingsIndex(true, true, tabs.hiddenGroup(::sampleSettingLabel), ::sampleSettingLabel)
