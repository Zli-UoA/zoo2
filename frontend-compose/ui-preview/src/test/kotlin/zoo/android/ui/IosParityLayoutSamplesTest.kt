package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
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

/** iOS にあって Android になかった画面（PDF の表示、公開プロフィールの編集、タブレット向けの配置）。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class IosParityLayoutSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val messages = listOf(
        TimelineItem("m1", "みずき", "リリースノートの下書きを置きました。", "11:02", dateDivider = "今日",
            attachments = listOf("a1" to "release-notes.pdf")),
        TimelineItem("m2", "なぎ", "確認します。", "11:05"),
    )

    private val channels = AndroidScreen.Channels(listOf(
        ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営")), ChannelSectionKind.Pinned),
        ChannelSection("参加中", listOf(
            ChannelItem("dev", "開発", threads = listOf(ChannelThreadItem("t1", "リリース手順の見直し", 12))),
            ChannelItem("random", "雑談", unread = true),
        )),
        ChannelSection("ダイレクトメッセージ", listOf(ChannelItem("dm", "みずき", isUserName = true)), ChannelSectionKind.DirectMessages),
    ), selected = "dev")

    /** 文字と罫線を描いた、PDF のページの代わり。 */
    private fun fakePage(index: Int, width: Int): Bitmap {
        val height = (width * 1.414f).toInt()
        return Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply {
            eraseColor(android.graphics.Color.WHITE)
            val canvas = Canvas(this)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xff202020.toInt(); textSize = width / 14f }
            canvas.drawText("リリースノート p.${index + 1}", width * 0.08f, height * 0.1f, paint)
            paint.color = 0xffbdbdbd.toInt()
            for (line in 0 until 14) canvas.drawRect(width * 0.08f, height * (0.16f + line * 0.05f),
                width * (if (line % 4 == 3) 0.6f else 0.92f), height * (0.16f + line * 0.05f) + width / 60f, paint)
        }
    }

    @Test
    fun pdfOpensFullScreenWithPagesAndSave() {
        var saved = 0
        var dark by mutableStateOf(false)
        ui.setContent {
            DocumentViewer("release-notes.pdf", dark, DocumentViewerState.Ready(3), ratio = { 1.414f },
                page = { index, width -> fakePage(index, width).asImageBitmap() }, save = { saved++ }, retry = {}, dismiss = {})
        }
        ui.onNodeWithContentDescription("release-notes.pdf 1 / 3").assertExists()
        ui.onNodeWithTag("document-page-number").assertTextEquals("1")
        ui.onNodeWithText("/ 3").assertExists()
        capture("document-pdf-light", dialog = true)
        ui.runOnIdle { dark = true }
        capture("document-pdf-dark", dialog = true)
        ui.onNodeWithTag("document-save").performClick()
        ui.runOnIdle { assertEquals(1, saved) }
    }

    /** 2 本指で拡大すると、ページを拡大して見せ、指を離したらその倍率に合う解像度で描き直す（iOS の PDFView と同じ）。 */
    @Test
    fun pdfPagesZoomWithAPinchAndRerenderSharper() {
        val widths = mutableListOf<Int>()
        val zoom = DocumentZoom()
        ui.setContent {
            DocumentViewer("release-notes.pdf", false, DocumentViewerState.Ready(3), ratio = { 1.414f },
                page = { index, width -> synchronized(widths) { widths += width }; fakePage(index, width).asImageBitmap() },
                save = {}, retry = {}, dismiss = {}, zoom = zoom)
        }
        ui.waitUntil(5_000) { synchronized(widths) { widths.isNotEmpty() } }
        val viewport = synchronized(widths) { widths.first() }
        val pageBefore = ui.onNodeWithContentDescription("release-notes.pdf 1 / 3").fetchSemanticsNode().size
        ui.onNodeWithTag("document-zoom").performTouchInput {
            pinch(center - androidx.compose.ui.geometry.Offset(40f, 0f), centerLeft + androidx.compose.ui.geometry.Offset(10f, 0f),
                center + androidx.compose.ui.geometry.Offset(40f, 0f), centerRight - androidx.compose.ui.geometry.Offset(10f, 0f))
        }
        ui.runOnIdle {
            assertTrue("scale ${zoom.scale}", zoom.scale > 1.5f)
            assertTrue(zoom.renderScale >= zoom.scale)
        }
        // 拡大の中心を保つため縦にもずれるので、見えているページの幅で比べる。
        val pageAfter = ui.onAllNodesWithContentDescription("release-notes.pdf", substring = true)
            .fetchSemanticsNodes().first().size
        assertTrue("$pageBefore -> $pageAfter", pageAfter.width > pageBefore.width * 1.4f)
        // 描き直しは、拡大した倍率の段階に合う幅で頼む。
        ui.waitUntil(5_000) { synchronized(widths) { widths.any { it >= viewport * 1.5f } } }
        capture("document-pdf-zoomed-light", dialog = true)
        // ダブルタップで等倍に戻す。
        ui.onNodeWithTag("document-zoom").performTouchInput { doubleClick() }
        ui.runOnIdle { assertEquals(1f, zoom.scale) }
    }

    /** 裏に回ってビューアーを外しても、呼び出し側が持つ拡大率と横の位置で、戻ったときに読んでいた所から続ける。 */
    @Test
    fun pdfZoomAndHorizontalPositionSurviveLeavingTheScreen() {
        val zoom = DocumentZoom(2f)
        val horizontal = androidx.compose.foundation.ScrollState(0)
        var shown by mutableStateOf(true)
        ui.setContent {
            if (shown) DocumentViewer("release-notes.pdf", false, DocumentViewerState.Ready(3), ratio = { 1.414f },
                page = { index, width -> fakePage(index, width).asImageBitmap() }, save = {}, retry = {}, dismiss = {},
                zoom = zoom, horizontal = horizontal)
        }
        ui.waitForIdle()
        ui.runOnIdle { horizontal.dispatchRawDelta(horizontal.maxValue / 2f) }
        ui.waitForIdle()
        val position = horizontal.value
        assertTrue(position > 0)
        ui.runOnIdle { shown = false }
        ui.waitForIdle()
        ui.runOnIdle { shown = true }
        ui.waitForIdle()
        ui.runOnIdle {
            assertEquals(2f, zoom.scale)
            assertEquals(position, horizontal.value)
        }
        capture("document-pdf-zoom-restored-light", dialog = true)
    }

    @Test
    fun zoomRendersInStepsAndStaysWithinTheLimit() {
        assertEquals(1f, DocumentZoom.renderStep(1f))
        assertEquals(1.5f, DocumentZoom.renderStep(1.2f))
        assertEquals(3f, DocumentZoom.renderStep(2.4f))
        assertEquals(4f, DocumentZoom.renderStep(9f))
        val zoom = DocumentZoom()
        zoom.zoomBy(10f)
        assertEquals(DocumentZoom.MAX_ZOOM, zoom.scale)
        zoom.zoomBy(0.01f)
        assertEquals(1f, zoom.scale)
        assertEquals(2160, DocumentZoom.renderWidth(1080, 2f))
    }

    @Test
    fun pdfFailureOffersRetry() {
        var retried = false
        ui.setContent {
            DocumentViewer("broken.pdf", false, DocumentViewerState.Failed, ratio = { null }, page = { _, _ -> null },
                save = {}, retry = { retried = true }, dismiss = {}, share = {}, canShare = true)
        }
        // プレビューできなくても、共有はできる。
        ui.onNodeWithTag("document-share").assertIsEnabled()
        capture("document-failed-share-light", dialog = true)
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle { assertTrue(retried) }
    }

    @Test
    fun aPageThatFailsToRenderCanBeRetried() {
        var calls = 0
        ui.setContent {
            DocumentViewer("release-notes.pdf", false, DocumentViewerState.Ready(1), ratio = { 1.414f },
                page = { index, width -> if (calls++ == 0) null else fakePage(index, width).asImageBitmap() },
                save = {}, retry = {}, dismiss = {})
        }
        ui.onNodeWithTag("document-page-failed", useUnmergedTree = true).assertExists()
        capture("document-page-failed-light", dialog = true)
        ui.onNodeWithText("再試行").performClick()
        ui.waitUntil(5_000) { ui.onAllNodesWithTag("document-page-failed", useUnmergedTree = true).fetchSemanticsNodes().isEmpty() }
        ui.runOnIdle { assertEquals(2, calls) }
    }

    @Test
    fun extremePagesStayWithinTheFrameAndFailuresShowRetry() {
        var shared = 0
        ui.setContent {
            DocumentViewer("long.pdf", false, DocumentViewerState.Ready(2), ratio = { if (it == 0) 1000f else 0.025f },
                page = { index, width -> if (index == 0) fakePage(index, width).asImageBitmap() else null },
                save = {}, retry = {}, dismiss = {}, share = { shared++ })
        }
        // 縦長のページの枠は、幅の 4 倍まで。
        val frame = ui.onNodeWithContentDescription("long.pdf 1 / 2").fetchSemanticsNode().boundsInRoot
        assertTrue("${frame.width} x ${frame.height}", frame.height <= frame.width * MAX_FRAME_RATIO + 1)
        // 横長のページで描画に失敗しても、再試行まで見える。
        ui.onNodeWithTag("document-pages").performScrollToIndex(1)
        ui.onNodeWithText("再試行").assertIsDisplayed()
        capture("document-wide-page-failed-light", dialog = true)
        ui.onNodeWithTag("document-share").performClick()
        ui.runOnIdle { assertEquals(1, shared) }
    }

    @Test
    fun attachmentRowShowsItsSizeOnlyWhenKnown() {
        var size by mutableStateOf<String?>("1.5 MB")
        ui.setContent { TimelineAttachmentRow("archive.zip", AndroidColors(false), true, preview = {}, download = {}, size = size) }
        ui.onNodeWithTag("timeline-attachment-size", useUnmergedTree = true).assertTextEquals("1.5 MB")
        ui.runOnIdle { size = null }
        ui.onNodeWithTag("timeline-attachment-size", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun sensitiveAttachmentRowHidesItsSizeUntilRevealed() {
        ui.setContent {
            TimelineAttachmentRow("secret.zip", AndroidColors(false), true, preview = {}, download = {}, size = "1.5 MB", sensitive = true)
        }
        ui.onNodeWithTag("timeline-attachment-size", useUnmergedTree = true).assertDoesNotExist()
        ui.onNodeWithText("センシティブな添付を表示").performClick()
        ui.onNodeWithTag("timeline-attachment-size", useUnmergedTree = true).assertTextEquals("1.5 MB")
    }

    @Test
    fun pdfPagesMoveWithTheButtonsAndThePageNumber() {
        ui.setContent {
            DocumentViewer("release-notes.pdf", false, DocumentViewerState.Ready(3), ratio = { 1.414f },
                page = { index, width -> fakePage(index, width).asImageBitmap() }, save = {}, retry = {}, dismiss = {})
        }
        ui.onNodeWithTag("document-page-previous").assertIsNotEnabled()
        ui.onNodeWithTag("document-page-next").performClick()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("2").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("document-page-number").assertTextEquals("2")
        ui.onNodeWithTag("document-page-number").performTextReplacement("3")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("3").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("document-page-next").assertIsNotEnabled()
        // 範囲外や数字でない入力は、確定したときに欄を有効な番号へ戻す。
        ui.onNodeWithTag("document-page-number").performTextReplacement("0")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("1").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("document-page-number").assertTextEquals("1")
        ui.onNodeWithTag("document-page-number").performTextReplacement("1.5")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.onNodeWithTag("document-page-number").assertTextEquals("1")
        ui.onNodeWithTag("document-page-number").performTextReplacement("-1")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.onNodeWithTag("document-page-number").assertTextEquals("1")
        ui.onNodeWithTag("document-page-number").performTextReplacement("2147483648")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("3").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("document-page-number").assertTextEquals("3")
        ui.onNodeWithTag("document-page-number").performTextReplacement("0")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("1").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("document-page-number").performTextReplacement("12345678x")
        ui.onNodeWithTag("document-page-number").performImeAction()
        ui.onNodeWithTag("document-page-number").assertTextEquals("1")
    }

    @Test
    fun shareWaitsForTheDownload() {
        ui.setContent {
            DocumentViewer("release-notes.pdf", false, DocumentViewerState.Loading, ratio = { null }, page = { _, _ -> null },
                save = {}, retry = {}, dismiss = {}, share = {}, canShare = false)
        }
        ui.onNodeWithTag("document-share").assertIsNotEnabled()
        // 暗号化した PDF も、押した時点でこの読み込み中の画面を開き、復号が終わるまで待つ。
        capture("document-loading-light", dialog = true)
    }

    @Test
    fun decryptingPdfWaitsBeforeDownloadAndShare() {
        var saved = 0
        ui.setContent {
            DocumentViewer("secret.pdf", false, DocumentViewerState.Loading, ratio = { null }, page = { _, _ -> null },
                save = { saved++ }, retry = {}, dismiss = {}, share = {}, canShare = false, canSave = false)
        }
        // 暗号化した PDF は、復号が終わるまで保存するものがないので「ダウンロード」も押せない。
        ui.onNodeWithTag("document-save").assertIsNotEnabled()
        ui.onNodeWithTag("document-share").assertIsNotEnabled()
        capture("document-decrypting-light", dialog = true)
        ui.runOnIdle { assertEquals(0, saved) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
    fun postOpenedFromAConversationKeepsChannelsSelected() {
        val post = TimelineItem("p1", "みずき", "リリースノートの下書きを置きました。", "11:02")
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Post(post, emptyList(), InputState(), parent = TopPage.Channels))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}, language = "ja") { _, _ -> } }
        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertDoesNotExist()
        capture("tablet-post-from-channel-light")
        // 読み込み中も同じタブのまま。
        screen = AndroidScreen.PostLoading(online = true, failed = false, parent = TopPage.Channels)
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        // ホームから開いたときはホーム。
        screen = AndroidScreen.Post(post, emptyList(), InputState())
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertExists()
    }

    @Test
    fun publicProfileLoadFailureOffersRetry() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.EditChannel("プロフィールを編集", "", "", "保存", false, loadFailed = true,
                nameLabel = "APub表示名", descriptionLabel = "自己紹介", parent = TopPage.Settings),
                false, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithContentDescription("APub表示名").assertDoesNotExist()
        capture("public-profile-load-failed-light")
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.RetryPublicProfile, actions.last()) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
    fun publicProfileEditorKeepsSettingsSelected() {
        ui.setContent {
            AndroidScreens(AndroidScreen.EditChannel("プロフィールを編集", "", "", "保存", true, parent = TopPage.Settings),
                false, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("設定") and isSelected(), useUnmergedTree = false).assertExists()
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertDoesNotExist()
    }

    /** チャンネルの投稿の詳細から開いたプロフィールと投稿の編集は、レールでチャンネルを選択中のままにする。 */
    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
    fun profileAndEditFromAChannelPostKeepChannelsSelected() {
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Profile("はる", "Zoo の開発をしています。", emptyList(),
            handle = "@haru", parent = TopPage.Channels))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}, language = "ja") { _, _ -> } }
        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertDoesNotExist()
        capture("profile-from-channel-post-rail-light")
        screen = AndroidScreen.EditEntry(InputState("編集中", expanded = true), parent = TopPage.Channels)
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        // ホームから開いたプロフィールは、これまでどおりホームを選択中にする。
        screen = AndroidScreen.Profile("はる", "", emptyList(), handle = "@haru")
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertExists()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
    fun sharedPagesSelectTheTabTheyWereOpenedFrom() {
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Directory("ユーザーを検索", "", emptyList(), parent = TopPage.Home))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}, language = "ja") { _, _ -> } }
        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertExists()
        capture("people-search-rail-home-light")
        screen = AndroidScreen.Directory("参加者", "", emptyList(), parent = TopPage.Bubble)
        ui.onNode(rail and hasText("Bubble", substring = true) and isSelected()).assertExists()
        screen = AndroidScreen.SettingsDetail("スレッド設定", emptyList(), parent = TopPage.Channels)
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        ui.onNode(rail and hasText("設定") and isSelected()).assertDoesNotExist()
        screen = AndroidScreen.EditEntry(InputState("編集中", expanded = true), parent = TopPage.Home)
        ui.onNode(rail and hasText("ホーム") and isSelected()).assertExists()
        capture("entry-edit-rail-home-light")
        screen = AndroidScreen.EditEntry(InputState("編集中", expanded = true))
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        capture("entry-edit-rail-channels-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
    fun startupNavigationRailFollowsTheRestoredTab() {
        // ログイン復元中のキャッシュ表示でも、会話を開いている間はレールで親のタブを選択中にする。
        var allowRail by mutableStateOf(true)
        ui.setContent {
            StartupNavigation(null, false, "ja", {}, { key, _ -> key }, section = TopPage.Channels, allowRail = allowRail) {}
        }
        val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
        ui.onNode(rail and hasText("チャンネル") and isSelected()).assertExists()
        // 接続先の設定ではレールを出さない。
        allowRail = false
        ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
    }

    @Test
    fun publicProfileEditorShowsOfflineInsteadOfLoading() {
        ui.setContent {
            AndroidScreens(AndroidScreen.EditChannel("プロフィールを編集", "", "", "保存", false, offline = true,
                nameLabel = "APub表示名", parent = TopPage.Settings), false, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithTag("editor-offline").assertExists()
        capture("public-profile-offline-light")
        ui.onNodeWithContentDescription("APub表示名").assertDoesNotExist()
    }

    @Test
    fun publicProfileEditorUsesTheProfileLabels() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(AndroidScreen.EditChannel("プロフィールを編集", "", "Zoo の開発をしています。", "保存", true,
                nameLabel = "APub表示名", descriptionLabel = "自己紹介", nameHint = "はる",
                description2 = "連合先で使う表示名を設定します。\n100文字以内。空欄にすると通常の表示名を使用します。",
                notice = "保存しました"), dark, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("はる").assertExists()
        ui.onNodeWithTag("editor-notice").assertTextEquals("保存しました")
        capture("profile-edit-light")
        ui.runOnIdle { dark = true }
        capture("profile-edit-dark")
        ui.onNodeWithText("保存").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.SubmitChannel, actions.last()) }
    }

    @Test
    fun settingsListTheProfileEntries() {
        ui.setContent {
            AndroidScreens(AndroidScreen.Settings(listOf(
                SettingsGroup("プロフィール", listOf(
                    SettingsEntry.Destination("public-profile", "プロフィールを編集"),
                    SettingsEntry.Destination("account-profile", "名前・アイコンを編集"),
                    SettingsEntry.Destination("public-page", "公開ページを見る"),
                )),
                SettingsGroup("外観", listOf(SettingsEntry.Destination("theme", "テーマ", "system"))),
            )), false, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("名前・アイコンを編集").assertExists()
        capture("settings-profile-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun tabletShowsTheRailAndTheListBesideTheConversation() {
        val actions = mutableListOf<AndroidUiAction>()
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages, InputState()), dark, true,
                dispatch = { actions += it }, language = "ja", sidebar = channels) { _, _ -> }
        }
        ui.onNodeWithTag("navigation-rail").assertExists()
        ui.onNodeWithTag("channel-list-pane").assertExists()
        ui.onAllNodesWithText("開発").assertCountEquals(2) // 横の一覧と、会話のヘッダー
        ui.onAllNodesWithText("チャンネル").onFirst().assertExists()
        capture("tablet-conversation-light")
        ui.runOnIdle { dark = true }
        capture("tablet-conversation-dark")
        ui.onNodeWithText("雑談").performClick()
        ui.onNodeWithText("ホーム").performClick()
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenChannel("random"), AndroidUiAction.Navigate(TopPage.Home)), actions.takeLast(2))
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun tabletChannelListAsksToPickAChannel() {
        ui.setContent {
            AndroidScreens(channels.copy(selected = null), false, true, dispatch = {}, language = "ja", sidebar = channels.copy(selected = null)) { _, _ -> }
        }
        ui.onNodeWithText("左のリストからチャンネルを選択すると、メッセージのやり取りを表示します。").assertExists()
        capture("tablet-channels-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w700dp-h900dp-xhdpi")
    fun mediumWidthUsesTheRailWithoutTheList() {
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages, InputState()), false, true,
                dispatch = {}, language = "ja", sidebar = channels) { _, _ -> }
        }
        ui.onNodeWithTag("navigation-rail").assertExists()
        ui.onNodeWithTag("channel-list-pane").assertDoesNotExist()
        capture("medium-conversation-light")
    }

    @Test
    fun phoneKeepsTheBottomNavigation() {
        ui.setContent {
            AndroidScreens(channels, false, true, dispatch = {}, language = "ja", sidebar = null) { _, _ -> }
        }
        ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
        ui.onNodeWithTag("channel-list-pane").assertDoesNotExist()
        ui.onNodeWithText("ホーム").assertExists()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w800dp-h360dp-xhdpi")
    fun landscapePhoneCanScrollTheRailToEveryTab() {
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages, InputState()), false, true,
                dispatch = { actions += it }, language = "ja", sidebar = null) { _, _ -> }
        }
        ui.onNodeWithTag("navigation-rail").assertExists()
        ui.onNodeWithText("設定").performScrollTo().performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.Navigate(TopPage.Settings), actions.last()) }
        capture("landscape-rail-scrolled-light")
    }

    private fun capture(name: String, dialog: Boolean = false) {
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(bitmap)
                view.draw(canvas)
                if (dialog) checkNotNull(ShadowDialog.getLatestDialog()?.window).decorView.draw(canvas)
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
