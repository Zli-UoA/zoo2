package zoo.android.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import kotlinx.serialization.json.*
import zoo.GlobalSearchType
import zoo.SearchPeriod

/** iOS にあって Android になかった表示（入力中、添付ごとのセンシティブ、参加中のスレッド、検索の期間）。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class IosParitySamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val messages = listOf(
        TimelineItem("m1", "みずき", "リリースノートの下書きを置きました。", "11:02", dateDivider = "今日"),
        TimelineItem("m2", "なぎ", "スクリーンショットも追加します。", "11:05"),
    )

    @Test
    fun conversationShowsWhoIsTypingAndSensitiveAttachments() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var input by mutableStateOf(InputState("スクショを添付します", files = listOf("f1" to "screen.png", "f2" to "draft.pdf"),
            sensitiveFiles = setOf("f1"), typing = "みずき、なぎが入力中…"))
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages, input), dark, true, dispatch = { action ->
                actions += action
                if (action is AndroidUiAction.ToggleFileSensitive) {
                    val current = input.sensitiveFiles.orEmpty()
                    input = input.copy(sensitiveFiles = if (action.id in current) current - action.id else current + action.id)
                }
            }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithTag("typing-indicator").assertTextEquals("みずき、なぎが入力中…")
        ui.onNodeWithContentDescription("screen.png: センシティブ").assertHeightIsAtLeast(48.dp).assertIsOn()
        capture("conversation-typing-sensitive-light")
        ui.runOnIdle { dark = true }
        capture("conversation-typing-sensitive-dark")
        ui.onNodeWithContentDescription("draft.pdf: センシティブ").assertIsOff().performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.ToggleFileSensitive("f2"), actions.last()) }
        ui.onNodeWithContentDescription("draft.pdf: センシティブ").assertIsOn()
    }

    @Test
    fun nsfwChannelsKeepEveryAttachmentSensitive() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("art", "イラスト", "", messages,
                InputState("", files = listOf("f1" to "screen.png", "f2" to "draft.pdf"), sensitiveFiles = setOf("f1", "f2"),
                    sensitiveLocked = true)), false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        // チャンネルの設定で全添付がセンシティブになるので、オンのまま操作できない。
        ui.onNodeWithContentDescription("screen.png: センシティブ").assertIsOn().assertIsNotEnabled()
        ui.onNodeWithContentDescription("draft.pdf: センシティブ").assertIsOn().assertIsNotEnabled().performClick()
        ui.runOnIdle { assertTrue(actions.none { it is AndroidUiAction.ToggleFileSensitive }) }
        capture("conversation-nsfw-sensitive-locked-light")
    }

    @Test
    fun encryptedConversationsOfferNoPerFileToggle() {
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages,
                InputState("", files = listOf("f1" to "screen.png"), sensitiveFiles = null)), false, true, dispatch = {},
                language = "ja") { _, _ -> }
        }
        ui.onAllNodesWithTag("file-sensitive").assertCountEquals(0)
        ui.onNodeWithTag("typing-indicator").assertDoesNotExist()
    }

    @Test
    fun joinedThreadsSitUnderTheirChannel() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        val screen = AndroidScreen.Channels(listOf(
            ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営")), ChannelSectionKind.Pinned),
            ChannelSection("参加中", listOf(
                ChannelItem("dev", "開発", unread = true, threads = listOf(
                    ChannelThreadItem("t1", "リリース手順の見直し", 12),
                    ChannelThreadItem("t2", "無題のスレッド", 3),
                )),
                ChannelItem("random", "雑談", threads = listOf(ChannelThreadItem("t3", "週末の予定", 5))),
            )),
            ChannelSection("ダイレクトメッセージ", listOf(ChannelItem("dm", "みずき", isUserName = true)), ChannelSectionKind.DirectMessages),
        ), moreThreads = true)
        ui.setContent { AndroidScreens(screen, dark, true, dispatch = { actions += it }, language = "ja") { _, _ -> } }
        capture("channels-threads-light")
        ui.runOnIdle { dark = true }
        capture("channels-threads-dark")
        ui.onNodeWithText("リリース手順の見直し").assertHeightIsAtLeast(48.dp).performClick()
        ui.onNodeWithText("さらに表示").performClick()
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenChannelThread("dev", "t1"), AndroidUiAction.LoadMoreThreads), actions.takeLast(2))
        }
        ui.onNodeWithText("ピン留め").performClick()
        ui.onNodeWithText("参加中").performClick()
        ui.onNodeWithText("さらに表示").assertIsDisplayed()
        ui.onNodeWithText("ダイレクトメッセージ").performClick()
        ui.onNodeWithText("さらに表示").assertDoesNotExist()
        ui.onNodeWithText("参加中").performClick()
        ui.onNodeWithText("さらに表示").assertIsDisplayed()
    }

    @Test
    fun themeFolderTogglesAndOpensItsOriginalChannelAndThread() = checkThemeFolder(captureSamples = true)

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun themeFolderOnNarrowScreen() = checkThemeFolder(captureSamples = false)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun themeFolderOnWideScreen() = checkThemeFolder(captureSamples = false)

    @Test
    fun themeFolderUsesChannelReadAppearanceWhenExpandedAndCollapsed() {
        val channels = listOf(
            ChannelItem("public-read", "お知らせ"),
            ChannelItem("public-unread", "雑談", unread = true),
            ChannelItem("private-read", "運営", isPrivate = true),
            ChannelItem("private-unread", "世話役", unread = true, isPrivate = true),
            ChannelItem("encrypted", "暗号化連絡", isPrivate = true, encrypted = true),
            ChannelItem("folder-public-read", "展示-資料"),
            ChannelItem("folder-public-unread", "展示-準備", unread = true),
            ChannelItem("folder-private-unread", "展示-運営", unread = true, isPrivate = true),
            ChannelItem("folder-private-read", "展示-予算", isPrivate = true),
        )
        var dark by mutableStateOf(false)
        val initiallyUnread = channels.filter { it.unread }.map { it.id }.toSet()
        val folderUnread = setOf("folder-public-unread", "folder-private-unread")
        var unread by mutableStateOf(initiallyUnread)
        var conversationOpen by mutableStateOf(false)
        val preferences = ui.activity.getSharedPreferences("preferences", Context.MODE_PRIVATE)
        val folderState = ThemeTopicFolderState(preferences, "theme-topic-folder-read-test")
        ui.setContent {
            val screen = if (conversationOpen) AndroidScreen.Conversation(
                "folder-private-unread", "展示-運営", "", messages, InputState(),
            ) else AndroidScreen.Channels(
                listOf(ChannelSection("参加中", channels.map { it.copy(unread = it.id in unread) })),
                themeTopics = listOf(ThemeTopic("展示-", "展示企画")),
            )
            AndroidScreens(screen, dark, true, dispatch = { action ->
                if (action == AndroidUiAction.OpenChannel("folder-private-unread")) conversationOpen = true
                if (action == AndroidUiAction.Back) conversationOpen = false
            }, language = "ja", themeTopicFolderState = folderState) { _, _ -> }
        }
        fun titleNode(title: String) = ui.onNodeWithText(title, useUnmergedTree = true)
        fun titleLayout(title: String) = mutableListOf<TextLayoutResult>().also { layouts ->
            titleNode(title).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        }.single()
        val folderName = "展示企画"
        val folder = ui.onNodeWithText(folderName)
        val folderTitleWidth = titleLayout(folderName).layoutInput.constraints.maxWidth
        val status = SemanticsProperties.StateDescription
        fun assertFolder(unread: Boolean) {
            val channelName = if (unread) "雑談" else "お知らせ"
            val reference = titleLayout(channelName)
            val layout = titleLayout(folderName)
            assertEquals(reference.layoutInput.style, layout.layoutInput.style)
            assertEquals(reference.firstBaseline, layout.firstBaseline)
            assertEquals(folderTitleWidth, layout.layoutInput.constraints.maxWidth)
            val folderTextBounds = titleNode(folderName).getUnclippedBoundsInRoot()
            val channelTextBounds = titleNode(channelName).getUnclippedBoundsInRoot()
            assertEquals(channelTextBounds.left, folderTextBounds.left)
            assertEquals(
                channelTextBounds.top - ui.onNodeWithText(channelName).getUnclippedBoundsInRoot().top,
                folderTextBounds.top - folder.getUnclippedBoundsInRoot().top,
            )
            folder.assert(
                if (unread) SemanticsMatcher.expectValue(status, "未読")
                else SemanticsMatcher.keyNotDefined(status),
            )
        }
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle {
                dark = theme == "dark"
                unread = initiallyUnread
            }
            assertFolder(unread = true)
            for ((outer, inner) in listOf("お知らせ" to "展示-資料", "雑談" to "展示-準備",
                "運営" to "展示-予算", "世話役" to "展示-運営")) {
                assertEquals(titleLayout(outer).layoutInput.style, titleLayout(inner).layoutInput.style)
            }
            for ((readName, unreadName) in listOf("お知らせ" to "雑談", "展示-資料" to "展示-準備")) {
                val readTitle = titleLayout(readName).layoutInput
                val unreadTitle = titleLayout(unreadName).layoutInput
                assertEquals(readTitle.constraints.maxWidth, unreadTitle.constraints.maxWidth)
                assertEquals(AndroidWeights.body, readTitle.style.fontWeight)
                assertEquals(AndroidWeights.unreadConversation, unreadTitle.style.fontWeight)
                assertEquals(AndroidColors(dark).readConversationName, readTitle.style.color)
                assertEquals(AndroidColors(dark).unreadConversationName, unreadTitle.style.color)
                ui.onNodeWithText(readName).assert(SemanticsMatcher.keyNotDefined(status))
                ui.onNodeWithText(unreadName).assert(SemanticsMatcher.expectValue(status, "未読"))
            }
            ui.onNodeWithText("運営").assert(SemanticsMatcher.expectValue(status, "非公開チャンネル"))
            ui.onNodeWithText("展示-運営").assert(SemanticsMatcher.expectValue(status, "未読, 非公開チャンネル"))
            ui.onNodeWithText("暗号化連絡").assert(SemanticsMatcher.expectValue(status, "非公開チャンネル, 暗号化"))
            capture("channels-folder-mixed-$theme")

            ui.runOnIdle { unread = initiallyUnread - folderUnread }
            assertFolder(unread = false)
            ui.onNodeWithText("展示-準備").assertIsDisplayed().assert(SemanticsMatcher.keyNotDefined(status))
            capture("channels-folder-read-$theme")
            ui.runOnIdle { unread = initiallyUnread }
            folder.performClick()
            folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
                .assert(SemanticsMatcher.keyNotDefined(SemanticsActions.Collapse))
            val firstUnread = ui.onNodeWithText("展示-準備").assertIsDisplayed()
            val lastUnread = ui.onNodeWithText("展示-運営").assertIsDisplayed()
            assertEquals(folder.getUnclippedBoundsInRoot().bottom, firstUnread.getUnclippedBoundsInRoot().top)
            assertEquals(firstUnread.getUnclippedBoundsInRoot().bottom, lastUnread.getUnclippedBoundsInRoot().top)
            ui.onNodeWithText("展示-資料").assertDoesNotExist()
            ui.onNodeWithText("展示-予算").assertDoesNotExist()
            assertFolder(unread = true)
            capture("channels-folder-mixed-collapsed-$theme")
            ui.runOnIdle { unread = unread - "folder-public-unread" }
            firstUnread.assertDoesNotExist()
            assertEquals(folder.getUnclippedBoundsInRoot().bottom, lastUnread.getUnclippedBoundsInRoot().top)
            assertFolder(unread = true)
            ui.runOnIdle { unread = unread - "folder-private-unread" }
            lastUnread.assertDoesNotExist()
            folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
            assertFolder(unread = false)
            capture("channels-folder-read-collapsed-$theme")

            folder.performClick()
            ui.onNodeWithText("展示-準備").assertIsDisplayed().assert(SemanticsMatcher.keyNotDefined(status))
            assertFolder(unread = false)
        }
        ui.runOnIdle { unread = setOf("folder-private-unread") }
        folder.performSemanticsAction(SemanticsActions.Collapse)
        ui.onNodeWithText("展示-運営").performClick()
        val message = ui.onNodeWithText(messages.first().body)
        message.assertIsDisplayed()
        ui.runOnIdle { unread = emptySet() }
        message.assertIsDisplayed()
        ui.onNodeWithContentDescription("戻る").performClick()
        folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
        ui.onNodeWithText("展示-運営").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w900dp-h760dp-xhdpi")
    fun collapsedThemeFolderKeepsOpenConversationAndThread() {
        val primary = ChannelItem("planning", "展示-準備", threads = listOf(ChannelThreadItem("t1", "展示の日程", 1)))
        val otherUnread = ChannelItem("ops", "展示-運営", unread = true)
        val outside = ChannelItem("general", "雑談")
        val hidden = ChannelItem("archive", "展示-資料")
        var openChannel by mutableStateOf<ChannelItem?>(null)
        var threadOpen by mutableStateOf(false)
        var home by mutableStateOf(false)
        var unread by mutableStateOf(setOf(primary.id, otherUnread.id))
        var dark by mutableStateOf(false)
        val preferences = ui.activity.getSharedPreferences("preferences", Context.MODE_PRIVATE)
        var folderState by mutableStateOf(ThemeTopicFolderState(preferences, "split-theme-topic-folder"))
        ui.setContent {
            val current = openChannel
            val list = AndroidScreen.Channels(
                listOf(ChannelSection("参加中", listOf(primary, otherUnread, hidden, outside).map { it.copy(unread = it.id in unread) })),
                selected = if (threadOpen) "t1" else current?.id,
                themeTopics = listOf(ThemeTopic("展示-", "展示企画")),
                openChannelId = current?.id,
            )
            val screen = when {
                home -> AndroidScreen.Home(emptyList())
                current == null -> list
                threadOpen -> AndroidScreen.Thread(current.title, messages.first(), messages.drop(1), InputState())
                else -> AndroidScreen.Conversation(current.id, current.title, "", messages, InputState())
            }
            AndroidScreens(screen, dark, true, dispatch = { action ->
                when (action) {
                    is AndroidUiAction.OpenChannel -> {
                        openChannel = listOf(primary, outside).first { it.id == action.id }
                        threadOpen = false
                    }
                    is AndroidUiAction.OpenChannelThread -> threadOpen = true
                    AndroidUiAction.Back -> if (threadOpen) threadOpen = false else openChannel = null
                    AndroidUiAction.Navigate(TopPage.Home) -> {
                        home = true
                        openChannel = null
                    }
                    AndroidUiAction.Navigate(TopPage.Channels) -> home = false
                    else -> Unit
                }
            }, language = "ja", sidebar = list.takeUnless { home }, themeTopicFolderState = folderState) { _, _ -> }
        }
        val pane = hasAnyAncestor(hasTestTag("channel-list-pane"))
        fun row(title: String) = ui.onNode(pane and hasText(title))
        val folder = row("展示企画")
        val selected = row(primary.title)
        val unreadSibling = row(otherUnread.title)
        val thread = row("展示の日程")
        val back = ui.onNodeWithContentDescription("戻る")
        val status = SemanticsProperties.StateDescription
        folder.performSemanticsAction(SemanticsActions.Collapse)
        selected.performClick()
        selected.assertIsSelected().assert(SemanticsMatcher.expectValue(status, "未読"))
        ui.runOnIdle { unread = setOf(otherUnread.id) }

        selected.assertIsSelected().assert(SemanticsMatcher.keyNotDefined(status))
        unreadSibling.assert(SemanticsMatcher.expectValue(status, "未読"))
        folder.assert(SemanticsMatcher.expectValue(status, "未読"))
        folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
        row(hidden.title).assertDoesNotExist()
        assertEquals(folder.getUnclippedBoundsInRoot().bottom, selected.getUnclippedBoundsInRoot().top)
        assertEquals(selected.getUnclippedBoundsInRoot().bottom, thread.getUnclippedBoundsInRoot().top)
        assertEquals(thread.getUnclippedBoundsInRoot().bottom, unreadSibling.getUnclippedBoundsInRoot().top)
        capture("channels-folder-current-collapsed-light")
        ui.runOnIdle { dark = true }
        capture("channels-folder-current-collapsed-dark")

        thread.performClick().assertIsSelected()
        selected.assertIsNotSelected()
        ui.runOnIdle { unread = emptySet() }
        folder.assert(SemanticsMatcher.keyNotDefined(status))
        selected.assertIsDisplayed()
        back.performClick()
        selected.assertIsSelected()
        back.performClick()
        selected.assertDoesNotExist()
        folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))

        ui.runOnIdle { unread = setOf(primary.id) }
        selected.performClick()
        row(outside.title).performClick().assertIsSelected()
        selected.assertIsNotSelected().assertIsDisplayed()
        selected.performClick()
        ui.runOnIdle { unread = emptySet() }
        selected.assertIsSelected().assert(SemanticsMatcher.keyNotDefined(status))

        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("ホーム")).performClick()
        ui.onNodeWithTag("channel-list-pane").assertDoesNotExist()
        ui.runOnIdle { folderState = ThemeTopicFolderState(preferences, "split-theme-topic-folder") }
        ui.onNode(rail and hasText("チャンネル")).performClick()
        folder.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
        selected.assertDoesNotExist()
        folder.performSemanticsAction(SemanticsActions.Expand)
        selected.assertIsDisplayed().assertIsNotSelected()
    }

    private fun checkThemeFolder(captureSamples: Boolean) {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var fontScale by mutableStateOf(1f)
        lateinit var requestKeyboardMode: () -> Unit
        val preferences = ui.activity.getSharedPreferences("preferences", Context.MODE_PRIVATE)
        val primaryKey = "https://zoo.example:alice:theme-topic-folders:v1"
        var folderState by mutableStateOf(ThemeTopicFolderState(preferences, primaryKey))
        var folderName by mutableStateOf("開発部")
        val screen = AndroidScreen.Channels(listOf(
            ChannelSection("参加中", listOf(
                ChannelItem("dev", "開発-api", unread = true, threads = listOf(ChannelThreadItem("t1", "リリース手順", 2))),
                ChannelItem("design", "開発-design", threads = listOf(ChannelThreadItem("t2", "コンポーネントの整理", 1))),
                ChannelItem("random", "雑談"),
            )),
        ))
        ui.setContent {
            val density = LocalDensity.current
            val inputModeManager = LocalInputModeManager.current
            requestKeyboardMode = { inputModeManager.requestInputMode(InputMode.Keyboard) }
            CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale)) {
                AndroidScreens(screen.copy(themeTopics = listOf(ThemeTopic("開発-", folderName))), dark, true,
                    dispatch = { actions += it }, language = "ja", themeTopicFolderState = folderState) { _, _ -> }
            }
        }
        val folder = { ui.onNodeWithText(folderName) }
        val general = ui.onNodeWithText("雑談")
        fun rowFontSize(title: String) = mutableListOf<TextLayoutResult>().also { layouts ->
            ui.onNodeWithText(title, useUnmergedTree = true)
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        }.single().layoutInput.style.fontSize
        fun assertFolderRowSize() {
            val generalBounds = general.getUnclippedBoundsInRoot()
            folder().assertHeightIsEqualTo(generalBounds.bottom - generalBounds.top)
            assertEquals(rowFontSize("雑談"), rowFontSize(folderName))
            assertEquals(ui.onNodeWithText("参加中").getUnclippedBoundsInRoot().bottom, folder().getUnclippedBoundsInRoot().top)
        }
        folder().assertHeightIsAtLeast(48.dp).assert(
            SemanticsMatcher.expectValue(androidx.compose.ui.semantics.SemanticsProperties.StateDescription, "未読"),
        )
        assertFolderRowSize()
        if (captureSamples) capture("channels-theme-topics-light")
        ui.runOnIdle { dark = true }
        ui.runOnIdle { requestKeyboardMode() }
        folder().performSemanticsAction(SemanticsActions.RequestFocus)
        folder().assertIsFocused().performKeyInput { pressKey(Key.Enter) }
        folder().assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
        ui.onNodeWithText("開発-api").assertIsDisplayed()
        ui.onNodeWithText("開発-design").assertDoesNotExist()
        ui.onNodeWithText("リリース手順").assertIsDisplayed()
        ui.onNodeWithText("コンポーネントの整理").assertDoesNotExist()
        general.assertIsDisplayed()
        assertFolderRowSize()
        if (captureSamples) capture("channels-theme-topics-collapsed-dark")
        ui.onNodeWithText("開発-api").performClick()
        ui.onNodeWithText("リリース手順").performClick()
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.OpenChannel("dev"), AndroidUiAction.OpenChannelThread("dev", "t1")), actions) }
        ui.runOnIdle {
            folderName = "技術部の設計資料とリリースに向けた長いフォルダ名"
            folderState = ThemeTopicFolderState(preferences, primaryKey)
            fontScale = 1.8f
        }
        folder().assertIsDisplayed()
        ui.onNodeWithText("開発-api").assertIsDisplayed()
        ui.onNodeWithText("開発-design").assertDoesNotExist()
        assertFolderRowSize()
        for (otherKey in listOf("https://zoo.example:bob", "https://other.example:alice")) {
            ui.runOnIdle { folderState = ThemeTopicFolderState(preferences, "$otherKey:theme-topic-folders:v1") }
            ui.onNodeWithText("開発-design").assertIsDisplayed()
        }
        ui.runOnIdle { folderState = ThemeTopicFolderState(preferences, primaryKey) }
        ui.onNodeWithText("開発-design").assertDoesNotExist()
        folder().performClick()
        ui.runOnIdle { folderState = ThemeTopicFolderState(preferences, primaryKey) }
        ui.onNodeWithText("開発-api").assertIsDisplayed()
        ui.onNodeWithText("開発-design").assertIsDisplayed()
        assertFolderRowSize()
        if (captureSamples) capture("channels-theme-topics-large-text-dark")
    }

    @Test
    fun aFailedThreadLoadOffersRetry() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("dev", "開発")))),
                moreThreads = true, threadsFailed = true), false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithTag("threads-error").assertExists()
        ui.onNodeWithText("さらに表示").assertDoesNotExist()
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.RetryThreads, actions.last()) }
        ui.onNodeWithText("参加中").performClick()
        ui.onNodeWithTag("threads-error").assertDoesNotExist()
    }

    @Test
    fun theRetryIsDisabledWhileThreadsLoad() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("dev", "開発")))),
                moreThreads = true, threadsFailed = true, threadsLoading = true), false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("再試行").assertIsNotEnabled().performClick()
        ui.runOnIdle { assertTrue(actions.none { it == AndroidUiAction.RetryThreads }) }
        capture("channels-threads-retrying-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w640dp-h360dp-xhdpi")
    fun theCustomPeriodCanBeAppliedOnALowScreen() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Search(SearchScreenState("会議", "会議", GlobalSearchType.All, loaded = true,
                filters = SearchFilterState(period = SearchPeriod.Custom, after = "1999-01-05", endDay = "2026-11-20", today = "2026-11-28"))),
                false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithTag("search-filter-period").performScrollTo().performClick()
        ui.onNodeWithTag("search-period-apply").performScrollTo().performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.SelectSearchPeriod("1999-01-05", "2026-11-21"), actions.last()) }
    }

    @Test
    fun searchPeriodIsPickedInASheet() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var filters by mutableStateOf(SearchFilterState(today = "2026-11-28"))
        ui.setContent {
            AndroidScreens(AndroidScreen.Search(SearchScreenState("会議", "会議", GlobalSearchType.All, loaded = true, filters = filters)),
                dark, true, dispatch = { action ->
                    actions += action
                    if (action is AndroidUiAction.SelectSearchPeriod) filters = filters.copy(
                        period = if (action.after == "2026-11-22" && action.before == null) SearchPeriod.Last7 else SearchPeriod.Custom,
                        after = action.after, endDay = action.before)
                }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithTag("search-filter-period").assertIsNotSelected().performScrollTo().performClick()
        ui.onNodeWithTag("search-period-last7").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.SelectSearchPeriod("2026-11-22", null), actions.last()) }
        ui.onNodeWithTag("search-filter-period").assertIsSelected()
        ui.onNodeWithTag("search-filter-reset").assertExists()
        capture("search-period-chip-light")
        ui.onNodeWithTag("search-filter-period").performScrollTo().performClick()
        ui.onNodeWithTag("search-period-custom").performClick()
        capture("search-period-sheet-light", withSheet = true)
        ui.runOnIdle { dark = true }
        capture("search-period-sheet-dark", withSheet = true)
    }

    @Test
    fun recentCustomEmojiComeFirstInTheCustomTab() {
        val image = Bitmap.createBitmap(48, 48, Bitmap.Config.ARGB_8888).apply { eraseColor(AndroidColor.rgb(255, 128, 0)) }
        ui.setContent {
            EmojiPicker(
                "絵文字", AndroidColors(false), unicode = emptyList(),
                custom = listOf(
                    EmojiChoice(":party:", "", "party", "fixture", category = "お祝い"),
                    EmojiChoice(":zoo:", "", "zoo", "fixture", category = "Zoo"),
                ),
                recent = listOf(":zoo:"),
                loadKitchen = { null }, loadImage = { image.asImageBitmap() }, dismiss = {}, select = {},
            )
        }
        ui.onNodeWithText("カスタム").performClick()
        ui.onNodeWithText("最近使った絵文字").assertIsDisplayed()
        ui.onAllNodesWithContentDescription("zoo").assertCountEquals(2)
        capture("emoji-picker-recent-custom-light", withSheet = true)
    }

    @Test
    fun aRestoredSendThatCouldNotBeCheckedOffersOnlyARecheck() {
        var rechecks = 0
        val pending = TimelineItem("p1", "あなた", "昨日の議事録です", "11:10", delivery = EntryDelivery.Sending,
            retryDelivery = { rechecks++ })
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages + pending, InputState()), false, true,
                dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("届いたかを確認できませんでした").assertExists()
        ui.onNodeWithText("下書きに戻す").assertDoesNotExist()
        capture("conversation-restored-send-recheck-light")
        ui.onNodeWithText("確認し直す").performClick()
        ui.runOnIdle { assertEquals(1, rechecks) }
    }

    /** 英語設定では、届いたかを確かめられなかった状態と「確認し直す」も辞書（`android.message.*`）の英語で出す。 */
    @Test
    @Config(qualifiers = "en-rUS-w360dp-h760dp-xhdpi")
    fun aRestoredSendThatCouldNotBeCheckedIsTranslatedInEnglish() {
        val dictionary = Json.parseToJsonElement(File("../../frontend/src/lib/i18n/locales/en.json").readText()).jsonObject
        fun translate(key: String): String =
            key.split('.').fold<String, JsonElement?>(dictionary) { node, part -> (node as? JsonObject)?.get(part) }
                ?.jsonPrimitive?.contentOrNull ?: key
        var rechecks = 0
        val english = listOf(
            TimelineItem("m1", "Mizuki", "I put the release notes draft up.", "11:02", dateDivider = "Today"),
            TimelineItem("p1", "You", "Here are yesterday's meeting notes", "11:10", delivery = EntryDelivery.Sending,
                retryDelivery = { rechecks++ }),
        )
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, _ -> translate(key) }) {
                AndroidScreens(AndroidScreen.Conversation("dev", "Development", "", english, InputState()), false, true,
                    dispatch = {}, language = "en") { _, _ -> }
            }
        }
        ui.onNodeWithText("Couldn't confirm delivery").assertExists()
        capture("conversation-restored-send-recheck-en-light")
        ui.onNodeWithText("Check again").assertHeightIsAtLeast(48.dp).performClick()
        ui.runOnIdle { assertEquals(1, rechecks) }
    }

    /** 実行されたかを確かめられない、前回のスラッシュコマンド。二度実行させないよう「下書きに戻す」も「確認し直す」も出さない。 */
    @Test
    fun aRestoredSlashCommandOffersNoResend() {
        val command = TimelineItem("p1", "あなた", "/deploy production", "11:10", delivery = EntryDelivery.Failed)
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages + command, InputState()), false, true,
                dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("送信を確認できませんでした").assertExists()
        ui.onNodeWithText("下書きに戻す").assertDoesNotExist()
        ui.onNodeWithText("確認し直す").assertDoesNotExist()
        capture("conversation-restored-command-light")
    }

    /** 開いたまま送ったスラッシュコマンドが、コマンドの API を呼んだあとに失敗したとき。前回のアプリの分と同じく本文を戻させない。 */
    @Test
    fun aLiveSlashCommandFailureOffersNoResend() {
        val command = TimelineItem("p1", "あなた", "/deploy production", "11:12", delivery = EntryDelivery.Failed)
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages + command, InputState()), false, true,
                dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("送信を確認できませんでした").assertExists()
        ui.onNodeWithText("下書きに戻す").assertDoesNotExist()
        capture("conversation-live-command-failed-light")
    }

    private fun capture(name: String, withSheet: Boolean = false) {
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(bitmap)
                view.draw(canvas)
                if (withSheet) {
                    val dialog = checkNotNull(ShadowDialog.getLatestDialog()?.window).decorView
                    canvas.translate((view.width - dialog.width) / 2f, (view.height - dialog.height).toFloat())
                    dialog.draw(canvas)
                }
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
