package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** チャンネル一覧のフィルターと代表状態。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChannelUnreadOnlyTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val sections = listOf(
        ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営", unread = true), ChannelItem("news", "お知らせ")),
            ChannelSectionKind.Pinned),
        ChannelSection("参加中", listOf(
            ChannelItem("dev", "開発", unread = true, threads = listOf(ChannelThreadItem("t1", "リリース手順の見直し", 12))),
            ChannelItem("chat", "雑談"),
            ChannelItem("design", "デザイン"),
        )),
        ChannelSection("ダイレクトメッセージ", listOf(
            ChannelItem(SelfDmPendingId, "はる（自分）", isUserName = true, direct = true),
            ChannelItem("dm", "みずき", unread = true, isUserName = true, direct = true),
            ChannelItem("read-dm", "ゆい", isUserName = true, direct = true),
        ), ChannelSectionKind.DirectMessages),
    )

    private val mentionSections = listOf(
        ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営", unread = true, unreadMentions = 3)),
            ChannelSectionKind.Pinned),
        ChannelSection("参加中", listOf(
            ChannelItem("news", "お知らせ"),
            ChannelItem("chat", "雑談", unread = true),
            ChannelItem("dev", "開発", unread = true, unreadMentions = 103,
                threads = listOf(ChannelThreadItem("t1", "リリース手順の見直し", 12))),
        )),
        sections.last(),
    )

    @Test
    fun showsMentionsUntilTheNotificationIsRead() {
        var dark by mutableStateOf(false)
        var screen by mutableStateOf(AndroidScreen.Channels(mentionSections))
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithContentDescription("運営, メンション, 未読 3").assertIsDisplayed()
        ui.onNodeWithContentDescription("開発, メンション, 未読 103").assertIsDisplayed()
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.StateDescription))
        ui.onNodeWithText("99+", useUnmergedTree = true).assertIsDisplayed()
        ui.onNodeWithText("0", useUnmergedTree = true).assertDoesNotExist()
        capture("channels-mentions-light")
        ui.runOnIdle { dark = true }
        capture("channels-mentions-dark")
        ui.runOnIdle {
            screen = AndroidScreen.Channels(mentionSections.map { section ->
                section.copy(channels = section.channels.map { it.copy(unreadMentions = 0) })
            })
        }
        ui.onNodeWithContentDescription("メンション", substring = true).assertDoesNotExist()
    }

    @Test
    fun collapsedFolderKeepsChannelsWithOnlyUnreadMentions() {
        val section = ChannelSection("参加中", listOf(
            ChannelItem("announcements", "お知らせ"),
            ChannelItem("general", "全体連絡", unread = true),
            ChannelItem("api", "開発-api", unreadMentions = 1),
            ChannelItem("design", "開発-design", isPrivate = true),
            ChannelItem("mobile", "開発-mobile"),
            ChannelItem("chat", "雑談"),
            ChannelItem("showcase", "つくったもの"),
            ChannelItem("release", "運用-リリース", unread = true),
            ChannelItem("infra", "運用-インフラ", isPrivate = true),
            ChannelItem("monitoring", "運用-監視"),
        ) + listOf("読書会", "質問・相談", "イベント案内", "技術共有", "もくもく会", "新歓", "広報", "備品管理",
            "発表の相談", "部室", "制作メモ", "制作物のレビュー", "勉強会", "小さな改善", "写真共有",
            "会計", "作業予定", "振り返り", "展示会", "アーカイブ案内",
        ).mapIndexed { index, name -> ChannelItem("other-$index", name) })
        val screen = AndroidScreen.Channels(
            listOf(mentionSections.first(), section, sections.last()),
            themeTopics = listOf(ThemeTopic("開発-", "開発部"), ThemeTopic("運用-", "サービス運用")),
        )
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val folder = ui.onNodeWithText("開発部")
        ui.onNodeWithText("開発-design").assertIsDisplayed()
        val general = ui.onNodeWithText("全体連絡").getUnclippedBoundsInRoot()
        check(general.bottom < folder.getUnclippedBoundsInRoot().top)
        capture("channels-folder-overview-light")
        ui.runOnIdle { dark = true }
        folder.performClick()
        folder.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "未読"))
        ui.onNodeWithText("開発-api").assertIsDisplayed()
        ui.onNodeWithText("開発-design").assertDoesNotExist()
        ui.onNodeWithText("雑談").assertIsDisplayed()
        capture("channels-folder-collapsed-unread-dark")
        val list = ui.onNodeWithTag("channel-list")
        list.performScrollToKey("theme-topic:運用-")
        capture("channels-folder-overview-scrolled-dark")
    }

    @Test
    fun filteringOutFirstChildrenDoesNotSwapFolders() {
        val channels = listOf("展示-準備", "受付-当日", "記録-日誌", "受付-連絡", "展示-作品").mapIndexed { i, title ->
            ChannelItem("c$i", title, unread = i >= 3)
        }
        val screen = AndroidScreen.Channels(
            listOf(ChannelSection("参加中", channels)),
            themeTopics = listOf("展示", "受付", "記録").map { ThemeTopic("$it-", it) },
        )
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}, language = "ja") { _, _ -> } }
        val first = ui.onNodeWithText("展示")
        val second = ui.onNodeWithText("受付")
        fun checkOrder() {
            check(first.getUnclippedBoundsInRoot().bottom <= second.getUnclippedBoundsInRoot().top)
        }
        second.performClick()
        checkOrder()
        ui.onNodeWithText("未読").performClick()
        ui.onNodeWithText("記録").assertDoesNotExist()
        ui.onNodeWithText("受付-連絡").assertIsDisplayed()
        checkOrder()
        val list = ui.onNodeWithTag("channel-list")
        list.performTouchInput { swipeRight(startX = width * .2f, endX = width * .8f) }
        ui.onNodeWithText("受付-当日").assertDoesNotExist()
        ui.onNodeWithText("記録").assertIsDisplayed()
        checkOrder()
        list.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
        checkOrder()
    }

    @Test
    fun switchesBetweenAllAndUnread() {
        var dark by mutableStateOf(false)
        var screen by mutableStateOf(AndroidScreen.Channels(sections))
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val toggle = ui.onNodeWithTag("channel-unread-only")
        toggle.assertTextEquals("未読").assertIsNotSelected()
        ui.onNodeWithText("雑談").assertExists()
        capture("channels-unread-only-off-light")

        toggle.performClick()
        toggle.assertIsSelected()
        ui.onNodeWithText("運営").assertExists()
        ui.onNodeWithText("開発").assertExists()
        ui.onNodeWithText("リリース手順の見直し").assertExists()
        ui.onNodeWithText("みずき").assertExists()
        ui.onNodeWithText("雑談").assertDoesNotExist()
        ui.onNodeWithText("お知らせ").assertDoesNotExist()
        ui.onNodeWithText("ゆい").assertDoesNotExist()
        ui.onNodeWithText("はる（自分）").assertDoesNotExist()
        capture("channels-unread-only-light")
        ui.runOnIdle { dark = true }
        capture("channels-unread-only-dark")

        // すべて読むと、空であることを伝える。
        ui.runOnIdle {
            screen = AndroidScreen.Channels(sections.map { section ->
                section.copy(channels = section.channels.map { it.copy(unread = false) })
            })
        }
        ui.onNodeWithTag("channels-unread-empty").assertTextEquals("未読の会話はありません")
        ui.onNodeWithText("ピン留め").assertDoesNotExist()
        capture("channels-unread-only-empty-dark")

        ui.onNodeWithTag("channel-filter-All").performClick().assertIsSelected()
        toggle.assertIsNotSelected()
        ui.onNodeWithText("雑談").assertExists()
        ui.onNodeWithTag("channels-unread-empty").assertDoesNotExist()
    }

    @Test
    fun waitsForUnreadStateBeforeFiltering() {
        val filter = mutableStateOf(ChannelListFilter.Unread)
        var screen by mutableStateOf(AndroidScreen.Channels(sections, unreadReady = false))
        ui.setContent {
            AndroidScreens(screen, false, true, dispatch = {}, language = "ja", channelListFilter = filter) { _, _ -> }
        }
        // 既読位置の取得前は未読が分からないので、絞り込まずに全件を出し、切り替えも押せない。
        ui.onNodeWithTag("channel-unread-only").assertIsNotEnabled().assertIsNotSelected()
        ui.onNodeWithText("雑談").assertExists()
        ui.onNodeWithTag("channels-unread-empty").assertDoesNotExist()
        ui.runOnIdle { screen = screen.copy(unreadReady = true) }
        ui.onNodeWithTag("channel-unread-only").assertIsEnabled().assertIsSelected()
        ui.onNodeWithText("雑談").assertDoesNotExist()
    }

    @Test
    fun fallsBackToAllUntilTheRestoredThreadFilterCanBeUsed() {
        val filter = mutableStateOf(ChannelListFilter.JoinedThreads)
        var screen by mutableStateOf(AndroidScreen.Channels(sections, threadsLoaded = false))
        ui.setContent {
            AndroidScreens(screen, false, true, dispatch = {}, language = "ja", channelListFilter = filter) { _, _ -> }
        }

        val threads = ui.onNodeWithTag("channel-filter-JoinedThreads")
        threads.assertIsNotEnabled().assertIsNotSelected()
        ui.onNodeWithTag("channel-filter-All").assertIsSelected()
        ui.onNodeWithText("雑談").assertIsDisplayed()

        ui.runOnIdle { screen = screen.copy(threadsLoaded = true) }

        threads.assertIsEnabled().assertIsSelected()
        ui.onNodeWithText("雑談").assertDoesNotExist()
        ui.onNodeWithText("リリース手順の見直し").assertIsDisplayed()
    }

    @Test
    fun hidesChannelThreadFooterWhenOnlyDirectMessagesRemain() {
        // ピン留めした DM も、チャンネルのスレッドの対象にしない。
        val pinnedDm = ChannelItem("pinned-dm", "なぎ", unread = true, isUserName = true, direct = true)
        val dmOnly = sections.map { section ->
            when (section.kind) {
                ChannelSectionKind.DirectMessages -> section
                ChannelSectionKind.Pinned -> section.copy(channels = section.channels.map { it.copy(unread = false) } + pinnedDm)
                else -> section.copy(channels = section.channels.map { it.copy(unread = false) })
            }
        }
        val filter = mutableStateOf(ChannelListFilter.Unread)
        ui.setContent {
            AndroidScreens(AndroidScreen.Channels(dmOnly, moreThreads = true, threadsFailed = true), false, true,
                dispatch = {}, language = "ja", channelListFilter = filter) { _, _ -> }
        }
        ui.onNodeWithText("みずき").assertExists()
        ui.onNodeWithText("なぎ").assertExists()
        ui.onNodeWithTag("threads-error").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun tabletKeepsTheOpenConversationAndListActions() {
        val messages = listOf(TimelineItem("m1", "みずき", "確認します。", "11:05", dateDivider = "今日"))
        // 横で開いている「雑談」は既読でも残し、一覧側で絞り込みと作成を続けられる。
        val joined = sections[1].copy(channels = sections[1].channels.map { it.copy(threads = emptyList()) })
        val list = AndroidScreen.Channels(
            listOf(mentionSections.first(), joined, sections.last()), selected = "chat", openChannelId = "chat",
        )
        val filter = mutableStateOf(ChannelListFilter.Unread)
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("chat", "雑談", "", messages, InputState()), false, true,
                dispatch = {}, language = "ja", sidebar = list, channelListFilter = filter) { _, _ -> }
        }
        ui.onNodeWithTag("channel-list-pane").assertExists()
        ui.onNodeWithContentDescription("運営, メンション, 未読 3").assertIsDisplayed()
        ui.onAllNodesWithText("雑談").assertCountEquals(2)
        ui.onNode(isSelected() and hasText("雑談")).assertIsDisplayed()
        ui.onNodeWithText("デザイン").assertDoesNotExist()
        assertEqualFilterTargets()
        capture("channels-unread-only-tablet-light")
        ui.onNodeWithTag("channel-filter-JoinedThreads").performClick().assertIsSelected()
        ui.onNode(isSelected() and hasText("雑談")).assertIsDisplayed()
        ui.onNodeWithText("表示できる参加中のスレッドはありません").assertIsDisplayed()
        capture("channels-threads-empty-tablet-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h720dp-xhdpi")
    fun narrowLayoutKeepsActionsAndFiltersReachableAtLargeText() {
        ui.setContent {
            val density = androidx.compose.ui.platform.LocalDensity.current
            androidx.compose.runtime.CompositionLocalProvider(
                androidx.compose.ui.platform.LocalDensity provides androidx.compose.ui.unit.Density(density.density, 2f),
            ) {
                AndroidScreens(AndroidScreen.Channels(sections), true, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        val bar = hasAnyAncestor(hasTestTag("navigation-bar"))
        for (page in TopPage.entries) {
            ui.onNode(bar and hasContentDescription(page.title)).assertIsDisplayed().assertHasClickAction()
                .assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
        }
        assertEqualFilterTargets()
        listOf("すべて", "未読", "スレッド").forEach { label ->
            val layout = mutableListOf<TextLayoutResult>()
            ui.onNodeWithText(label, useUnmergedTree = true)
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layout) }
            val text = layout.single()
            assertFalse("$label: ${text.size}, paragraph=${text.multiParagraph.width}", text.hasVisualOverflow)
        }
        capture("channels-320-large-text-dark")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun joinedThreadsUseTheExistingRowsAndKeepPaginationWhenNoneMatch() {
        val channel = sections[1].channels.first().copy(unread = false)
        val joined = sections[1].copy(channels = listOf(channel) + sections[1].channels.drop(1))
        var screen by mutableStateOf(AndroidScreen.Channels(
            listOf(sections.first(), joined, sections.last()), moreThreads = true,
            themeTopics = listOf(ThemeTopic("開発", "プロジェクト")),
        ))
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(screen, false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        val filter = ui.onNodeWithTag("channel-filter-JoinedThreads")
        val list = ui.onNodeWithTag("channel-list")
        assertEqualFilterTargets()
        ui.onNodeWithText("プロジェクト").performClick()
        ui.onNodeWithText("リリース手順の見直し").assertDoesNotExist()
        // システムの戻る領域から始めたスワイプはフィルターを変更しない。
        list.performTouchInput { swipeLeft(startX = width - 2f, endX = width * .2f) }
        ui.onNodeWithTag("channel-unread-only").assertIsNotSelected()
        list.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
        ui.onNodeWithTag("channel-unread-only").assertIsSelected()
        list.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
        filter.assertIsSelected()
        list.performTouchInput { swipeRight(startX = width * .2f, endX = width * .8f) }
        ui.onNodeWithTag("channel-unread-only").assertIsSelected()
        filter.performTouchInput { click(Offset(right - 1f, centerY)) }.assertIsSelected()
        ui.onNodeWithTag("navigation-rail").assertIsDisplayed()
        ui.onNodeWithText("開発").assertIsDisplayed()
        ui.onNodeWithText("雑談").assertDoesNotExist()
        ui.onNodeWithText("みずき").assertDoesNotExist()
        capture("channels-600-joined-threads-light")
        ui.onNodeWithTag("channel-filter-All").performClick().assertIsSelected()
        ui.onNodeWithText("リリース手順の見直し").assertDoesNotExist()
        filter.performClick().assertIsSelected()
        ui.onNodeWithText("リリース手順の見直し").performClick()
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenChannelThread("dev", "t1")), actions)
            screen = screen.copy(sections = sections.take(1))
        }
        ui.onNodeWithText("さらに表示").assertIsEnabled().performClick()
        ui.runOnIdle {
            assertEquals(AndroidUiAction.LoadMoreThreads, actions.last())
            screen = screen.copy(moreThreads = false, threadsFailed = true)
        }
        ui.onNodeWithText("再試行").assertIsEnabled().performClick()
        ui.runOnIdle {
            assertEquals(AndroidUiAction.RetryThreads, actions.last())
            screen = screen.copy(threadsFailed = false)
        }
        ui.onNodeWithText("表示できる参加中のスレッドはありません").assertIsDisplayed()
    }

    private fun assertEqualFilterTargets() {
        val targets = listOf("channel-filter-All", "channel-unread-only", "channel-filter-JoinedThreads").map { tag ->
            ui.onNodeWithTag(tag).assertIsDisplayed().assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        }
        val list = ui.onNodeWithTag("channel-list").fetchSemanticsNode().boundsInRoot
        val actions = listOf("チャンネルを探す", "チャンネルを作成").map { label ->
            ui.onNodeWithContentDescription(label).assertIsDisplayed()
                .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp).fetchSemanticsNode().boundsInRoot
        }
        // ホームと同じく先頭からタブを並べ、右端の操作を独立させる。
        assertEquals(list.left, targets.first().left, 1f)
        assertEquals(list.right - with(ui.density) { 4.dp.toPx() }, actions.last().right, 1f)
        assertEquals(actions.first().left, targets.last().right, 2f)
        val width = (actions.first().left - targets.first().left) / 3
        targets.forEach { assertEquals(width, it.width, 1f) }
        targets.zipWithNext().forEach { (left, right) -> assertEquals(left.right, right.left, 0f) }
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
