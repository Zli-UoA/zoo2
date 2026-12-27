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
import androidx.compose.ui.unit.dp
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
import zoo.ChannelLinkTarget

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h900dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChannelLinkCardTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private fun url(id: String) = "https://zoo.test/channels/dev?message=$id"
    private val reply = ChannelLinkView.Message(
        "はるさん: #開発", "はる", "11/23 16:30", "#開発 内のスレッド",
        ChannelLinkBody("明日のリリースの手順をまとめました。確認をお願いします。"), parentId = "root",
    )
    private val views = mapOf<String, ChannelLinkView>(
        "reply" to reply,
        "slack" to ChannelLinkView.Message(
            "Slackさん: #開発", "Slack", "11/23 16:35", "#開発",
            ChannelLinkBody("Appのメッセージ", UiIcon.Widgets), parentId = null,
        ),
        "locked" to reply.copy(channel = "#秘密", body = ChannelLinkBody("このメッセージは暗号化されています", UiIcon.Lock, true),
            parentId = null),
        "gone" to ChannelLinkView.Notice(UiIcon.VisibilityOff, "メッセージが見つかりません"),
        "wait" to ChannelLinkView.Loading("リンク先を読み込み中"),
        "channel" to ChannelLinkView.Channel("#お知らせ", "非公開チャンネル", "全体への連絡"),
    )
    private val opened = mutableListOf<Pair<ChannelLinkTarget, String?>>()
    private val provider = ChannelLinkProvider(
        target = { link ->
            if (link == "https://zoo.test/channels/dev") ChannelLinkTarget("dev")
            else link.substringAfter("?message=", "").takeIf { it.isNotEmpty() }?.let { ChannelLinkTarget("dev", it) }
        },
        view = { target -> views.getValue(target.messageId ?: "channel") },
        open = { target, parent -> opened += target to parent },
    )

    private fun entry(id: String, body: String, links: List<String>) =
        TimelineItem(id, "あおい", body, "10:00", channelLinks = links)

    private fun show(entries: List<TimelineItem>, dark: Boolean = false): (Boolean) -> Unit {
        var theme by mutableStateOf(dark)
        ui.setContent {
            CompositionLocalProvider(
                LocalChannelLinks provides provider,
                LocalChannelHashtags provides ChannelHashtags(mapOf("開発" to "dev")) { _, id -> provider.open(ChannelLinkTarget(id), null) },
            ) {
                AndroidScreens(AndroidScreen.Conversation("c", "general", "", entries, InputState()), dark = theme,
                    foreground = true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        return { next -> ui.runOnIdle { theme = next } }
    }

    @Test
    fun embeddedParentAndQuoteOpenMessageLinksWithoutWatchingThem() {
        val links = ChannelLinkProvider(provider.target, { error("Unexpected subscription to $it") }, provider.open)
        val parent = entry("parent", url("reply"), emptyList()).copy(
            quote = TimelineQuote("https://zoo.test/home/posts/q", "q", "はる", url("slack"), emptyList()))
        val child = entry("child", "返信", emptyList()).copy(replyTo = ReplyParent(parent))
        ui.setContent {
            CompositionLocalProvider(LocalChannelLinks provides links) {
                AndroidScreens(AndroidScreen.Home(listOf(child)), false, true, dispatch = {}) { _, _ -> }
            }
        }
        for (id in listOf("reply", "slack")) {
            ui.onNodeWithText(url(id), useUnmergedTree = true).performFirstLinkClick()
            ui.runOnIdle { assertEquals(ChannelLinkTarget("dev", id) to null, opened.last()) }
        }
    }

    @Test
    fun replyAreaFollowsTheLastVisibleCard() {
        val link = "https://example.org/article"
        show(listOf(
            entry("a", "記事", listOf(url("reply"))).copy(replyCount = 2, link = link,
                linkCard = EntryCard("記事タイトル", "", link, summaly = true)),
            entry("b", "リンク", listOf(url("slack"), "https://zoo.test/channels/dev")).copy(replyCount = 3),
            entry("c", "転送", emptyList()).copy(replyCount = 4, forwardedIds = listOf("missing")),
        ))
        fun replyTop(count: Int) = ui.onNodeWithContentDescription("$count 件の返信（スレッドを開く）")
            .getUnclippedBoundsInRoot().top
        val article = ui.onNodeWithText("記事タイトル").getUnclippedBoundsInRoot()
        assertEquals(8.dp, article.top - ui.onNodeWithText("はる").getUnclippedBoundsInRoot().bottom)
        assertEquals(article.bottom, replyTop(2))
        assertEquals(ui.onNodeWithText("Slack").getUnclippedBoundsInRoot().bottom, replyTop(3))
        val notice = ui.onNodeWithText("リンク先を読み込めませんでした").getUnclippedBoundsInRoot()
        assertEquals(notice.bottom + AndroidControlSize.compactTextInset, replyTop(4))
    }

    @Test
    fun tappingAChannelNameInTheTimelineOpensThatChannel() {
        show(listOf(entry("tag", "詳細は（#開発）へ", emptyList())))
        ui.onNodeWithText("詳細は（#開発）へ", useUnmergedTree = true)
            .performFirstLinkClick()
        ui.runOnIdle { assertEquals(listOf(ChannelLinkTarget("dev") to null), opened) }
    }

    @Test
    fun retryingAnEncryptionFailureDoesNotOpenTheOriginalMessage() {
        var retries = 0
        var opened = 0
        ui.setContent {
            val failure = ChannelLinkView.Notice(UiIcon.CloudOff, "暗号化の状態を読み込めませんでした。") { retries++ }
            ChannelLinkCardContent(failure, AndroidColors(false)) { opened++ }
        }
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle {
            assertEquals(1, retries)
            assertEquals(0, opened)
        }
    }

    @Test
    fun captureBothThemes() {
        val setDark = show(listOf(
            entry("e1", "（#開発）で相談 ${url("reply")}", listOf(url("reply"))),
            entry("slack", url("slack"), listOf(url("slack"))),
            entry("e2", "チャンネルは https://zoo.test/channels/dev", listOf("https://zoo.test/channels/dev")),
            entry("e3", "展開できないリンク: ${url("gone")}", listOf(url("gone"))),
            entry("e4", "添付のない外部リンク: https://example.com/document", emptyList())
                .copy(link = "https://example.com/document"),
        ))
        ui.onNodeWithText("Appのメッセージ").assertIsDisplayed()
        ui.onNodeWithText("#お知らせ", substring = true).assertIsDisplayed()
        ui.onNodeWithText("全体への連絡").assertDoesNotExist()
        ui.onNodeWithText(url("gone"), substring = true).assertIsDisplayed()
        ui.onNodeWithText("https://example.com/document", substring = true).assertIsDisplayed()
        for (dark in listOf(false, true)) {
            setDark(dark)
            ui.waitForIdle()
            val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/android-ui").apply { mkdirs() }
            val file = File(directory, "channel-link-${if (dark) "dark" else "light"}.png")
            ui.recordControlBounds(file.nameWithoutExtension)
            ui.runOnIdle {
                // `captureToImage` は Robolectric で待ち切れないので、ほかの画面テストと同じく View を描く。
                val view = ui.activity.findViewById<View>(android.R.id.content)
                val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                view.draw(Canvas(bitmap))
                file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                bitmap.recycle()
            }
            assertTrue(file.length() > 0)
        }
    }
}
