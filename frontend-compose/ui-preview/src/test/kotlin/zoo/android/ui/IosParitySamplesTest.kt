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
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog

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
    fun homeOpensParentQuoteAndReplySeparatelyAtLargeText() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var scale by mutableStateOf(1f)
        val avatars = mapOf(
            "mizuki" to sampleAvatar(),
            "nagi" to sampleAvatar(0xffdbeafe.toInt(), 0xff345887.toInt()),
            "sora" to sampleAvatar(0xffffe5cf.toInt(), 0xff934922.toInt()),
        )
        val parent = messages.first().copy(
            avatar = "mizuki", canReact = true, canRepost = true,
            dateDivider = null, postHeader = PostHeaderData("@mizuki", "11:02", null, null, null),
            quote = TimelineQuote("https://example.org/posts/q", "q", "はる", "新機能の紹介をお願いします。", emptyList(),
                handle = "@haru", dateTime = "10:50"),
        )
        val posts = listOf(
            messages.last().copy(avatar = "nagi", canReact = true, canRepost = true,
                replyTo = ReplyParent(parent), postHeader = PostHeaderData("@nagi", "11:05", null, null, null)),
            TimelineItem("m3", "そら", "ありがとうございます！", "11:10", avatar = "sora", canReact = true, canRepost = true,
                replyTo = ReplyParent(null),
                postHeader = PostHeaderData("@sora", "11:10", null, null, null)),
        )
        ui.setContent {
            CompositionLocalProvider(
                LocalDensity provides Density(LocalDensity.current.density, scale),
                LocalTimelineImage provides { avatars[it.key] },
            ) {
                AndroidScreens(AndroidScreen.Home(posts, "home"), dark, true,
                    dispatch = { actions += it }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithText("投稿を表示できません").assertIsDisplayed().assertHasNoClickAction().performTouchInput { click() }
        ui.onNodeWithTag("timeline-entry-m2").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "みずきさんに返信"))
        capture("home-reply-context-light")
        ui.runOnIdle { dark = true }
        capture("home-reply-context-dark")
        ui.runOnIdle { scale = 2f }
        ui.onNodeWithText(parent.body, useUnmergedTree = true).performScrollTo().performTouchInput { click() }
        ui.onNodeWithText(parent.quote!!.body, useUnmergedTree = true).performScrollTo().performTouchInput { click() }
        ui.onNodeWithText(posts.first().body, useUnmergedTree = true).performScrollTo().performTouchInput { click() }
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenPost("m1"), AndroidUiAction.OpenPost("m2")),
                actions.filterIsInstance<AndroidUiAction.OpenPost>())
            assertEquals(AndroidUiAction.ActOnEntry(parent, EntryOperation.Quote), actions.filterIsInstance<AndroidUiAction.ActOnEntry>().single())
        }
    }

    @Test
    fun profileOpensTheAttachmentOnTheParent() {
        val actions = mutableListOf<AndroidUiAction>()
        val parent = messages.first().copy(body = "", dateDivider = null, attachments = listOf("notes" to "release-notes.pdf"))
        val reply = messages.last().copy(replyTo = ReplyParent(parent))
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(AndroidScreen.Profile("なぎ", "", listOf(reply)), dark, true,
                dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        val file = ui.onNodeWithText("release-notes.pdf")
        file.assertIsDisplayed()
        capture("profile-reply-attachments-light")
        ui.runOnIdle { dark = true }
        capture("profile-reply-attachments-dark")
        file.performTouchInput { click() }
        ui.runOnIdle { assertEquals(AndroidUiAction.ActOnEntry(parent, EntryOperation.AttachmentPreview, "notes"), actions.filterIsInstance<AndroidUiAction.ActOnEntry>().single()) }
    }

    @Test
    fun replyCountOpensTheParentThread() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var scale by mutableStateOf(1f)
        val avatar = sampleAvatar()
        val participants = listOf(
            ReplyParticipant("なぎ", "fixture-avatar"), ReplyParticipant("そら", null), ReplyParticipant("はる", null),
        )
        val entries = listOf(messages.first().copy(replyCount = 3, replyParticipants = participants),
            messages.last().copy(replyCount = 2))
        ui.setContent {
            CompositionLocalProvider(
                LocalDensity provides Density(LocalDensity.current.density, scale),
                LocalCachedTimelineImage provides { if (it.url == "fixture-avatar") avatar else null },
                LocalTimelineImage provides { error("返信者の画像はキャッシュだけを使う") },
            ) {
                AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", entries, InputState()),
                    dark, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
            }
        }
        val button = ui.onNodeWithContentDescription("3 件の返信（スレッドを開く）")
        button.assertHeightIsAtLeast(48.dp)
        // 返信が未同期の行には親投稿者のアバターやその余白を置かない。
        val unsynced = ui.onNodeWithContentDescription("2 件の返信（スレッドを開く）")
        val count = ui.onNodeWithText("2 件の返信", useUnmergedTree = true)
        assertEquals(AndroidControlSize.compactTextInset,
            count.getUnclippedBoundsInRoot().left - unsynced.getUnclippedBoundsInRoot().left)
        capture("conversation-replies-light")
        ui.runOnIdle { dark = true }
        capture("conversation-replies-dark")
        ui.runOnIdle { scale = 2f }
        val layouts = mutableListOf<TextLayoutResult>()
        ui.onNodeWithText("3 件の返信", useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        assertEquals(1, layout.lineCount)
        assertEquals(layout.layoutInput.text.length, layout.getLineEnd(0, visibleEnd = true))
        assertEquals(false, layout.didOverflowHeight)
        button.assertIsDisplayed().performTouchInput { click(percentOffset(0.95f, 0.05f)) }
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.OpenThread("m1")), actions.filterIsInstance<AndroidUiAction.OpenThread>()) }
    }

    @Test
    fun longPressOnReplyBarOpensMessageMenuWithoutOpeningThread() {
        val actions = mutableListOf<AndroidUiAction>()
        val entries = listOf(messages.first().copy(replyCount = 3), messages.last())
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", entries, InputState()),
                false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithContentDescription("3 件の返信（スレッドを開く）")
            .performTouchInput { longClick(percentOffset(0.95f, 0.5f)) }
        ui.onNodeWithText("スレッドを開く").assertIsDisplayed()
        ui.runOnIdle { assertEquals(emptyList<AndroidUiAction.OpenThread>(), actions.filterIsInstance<AndroidUiAction.OpenThread>()) }
        ui.onNodeWithText("スレッドを開く").performClick()
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.OpenThread("m1")), actions.filterIsInstance<AndroidUiAction.OpenThread>()) }
    }

    @Test
    fun replyTapAreaStartsImmediatelyAfterLastAttachment() {
        val entry = messages.first().copy(replyCount = 3, attachments = listOf("a" to "a.pdf", "b" to "b.pdf"))
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", listOf(entry), InputState()),
                false, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val first = ui.onNodeWithText("a.pdf").getUnclippedBoundsInRoot()
        val last = ui.onNodeWithText("b.pdf").assertHeightIsAtLeast(48.dp).getUnclippedBoundsInRoot()
        val replies = ui.onNodeWithContentDescription("3 件の返信（スレッドを開く）")
        assertEquals(8.dp, last.top - first.bottom)
        assertEquals(last.bottom, replies.assertHeightIsAtLeast(48.dp).getUnclippedBoundsInRoot().top)
    }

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
    fun themeFolderTogglesAndOpensItsOriginalChannelAndThread() = checkThemeFolder(captureSamples = true)

    private fun checkThemeFolder(captureSamples: Boolean) {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        var fontScale by mutableStateOf(1f)
        lateinit var requestKeyboardMode: () -> Unit
        val preferences = ui.activity.getSharedPreferences("preferences", Context.MODE_PRIVATE)
        val primaryKey = "https://zoo.example:alice:theme-topic-folders:v1"
        var folderState by mutableStateOf(ThemeTopicFolderState(preferences, primaryKey))
        var selected by mutableStateOf<String?>(null)
        var folderName by mutableStateOf("開発部")
        val screen = AndroidScreen.Channels(listOf(
            ChannelSection("参加中", listOf(
                ChannelItem("dev", "開発-api", unread = true, threads = listOf(
                    ChannelThreadItem("t1", "リリース手順", 2),
                    ChannelThreadItem("t3", "次回のリリースに向けた動作確認と日程の相談", 123),
                )),
                ChannelItem("design", "開発-design", threads = listOf(ChannelThreadItem("t2", "コンポーネントの整理", 1))),
                ChannelItem("random", "雑談"),
            )),
        ))
        ui.setContent {
            val density = LocalDensity.current
            val inputModeManager = LocalInputModeManager.current
            requestKeyboardMode = { inputModeManager.requestInputMode(InputMode.Keyboard) }
            CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale)) {
                AndroidScreens(screen.copy(selected = selected, themeTopics = listOf(ThemeTopic("開発-", folderName))), dark, true,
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
        ui.runOnIdle { selected = "t1" }
        ui.onNodeWithText("リリース手順").assertIsSelected().assertHeightIsAtLeast(48.dp)
        ui.onNodeWithText("開発-api").assertIsNotSelected()
        if (captureSamples) capture("channels-thread-selected-light")
        ui.runOnIdle { dark = true }
        if (captureSamples) capture("channels-thread-selected-dark")
        ui.runOnIdle { selected = null }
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
