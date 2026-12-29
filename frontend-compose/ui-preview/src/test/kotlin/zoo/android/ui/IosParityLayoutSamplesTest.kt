package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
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
    fun htmlSwitchesBetweenRenderedAndOriginalSource() {
        val source = "<h1>リリースノート</h1>\n<p>更新内容を確認してください。</p>"
        var dark by mutableStateOf(false)
        ui.setContent {
            HtmlViewer("notes.html", dark, source, false, true, {}, {}, {}, {}) {
                // Robolectric は Chromium を描画しないので、本文だけを固定データで代用する。
                Column(Modifier.padding(PopupDesign.inset)) {
                    Text("リリースノート", color = AndroidColors(dark).foreground, fontSize = PopupDesign.titleSize,
                        fontWeight = AndroidWeights.emphasis)
                    Text("更新内容を確認してください。", color = AndroidColors(dark).foreground)
                }
            }
        }
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark = theme == "dark" }
            val rendered = ui.onNodeWithText("表示").assertIsSelected().getUnclippedBoundsInRoot()
            val original = ui.onNodeWithText("ソース").assertIsNotSelected().getUnclippedBoundsInRoot()
            assertEquals(rendered.right - rendered.left, original.right - original.left)
            assertEquals(rendered.top, original.top)
            assertEquals(8.dp, original.left - rendered.right)
            ui.onNodeWithText(source).assertDoesNotExist()
            capture("document-html-rendered-$theme", dialog = true)
            ui.onNodeWithText("ソース").performClick().assertIsSelected()
            ui.onNodeWithText(source).assertIsDisplayed()
            capture("document-html-source-$theme", dialog = true)
            ui.onNodeWithText("表示").performClick()
        }
    }

    @Test
    fun htmlRestoresSourceAndScrollAfterBackgrounding() {
        val source = (1..500).joinToString("\n") { "<p>更新内容 $it</p>" }
        var active by mutableStateOf(true)
        ui.setContent {
            HtmlViewer("notes.html", false, source, false, true, {}, {}, {}, {}, active = active) {}
        }
        ui.onNodeWithText("ソース").performClick()
        ui.onNode(hasScrollToIndexAction()).performScrollToIndex(2)
        val at = ui.onNode(hasScrollToIndexAction()).fetchSemanticsNode().config[
            androidx.compose.ui.semantics.SemanticsProperties.VerticalScrollAxisRange].value()
        assertTrue(at > 0)
        ui.runOnIdle { active = false }
        ui.onNodeWithText("ソース").assertDoesNotExist()
        ui.runOnIdle { active = true }
        ui.onNodeWithText("ソース").assertIsSelected()
        assertEquals(at, ui.onNode(hasScrollToIndexAction()).fetchSemanticsNode().config[
            androidx.compose.ui.semantics.SemanticsProperties.VerticalScrollAxisRange].value())
    }

    @Test
    fun htmlLoadFailureOffersRetryBeforeExportIsAvailable() {
        var failed by mutableStateOf(true)
        ui.setContent {
            HtmlViewer("slow.html", false, null, failed, false, {}, {}, {}, retry = { failed = false }) {}
        }
        ui.onNodeWithTag("document-share").assertIsNotEnabled()
        ui.onNodeWithText("再試行").performClick()
        ui.onNodeWithText("再試行").assertDoesNotExist()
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
