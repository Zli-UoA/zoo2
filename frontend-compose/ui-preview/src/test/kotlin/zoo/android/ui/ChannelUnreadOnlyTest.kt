package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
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

/** チャンネル一覧の「未読のみ」（iOS の ConversationDirectory と同じ絞り込み）。 */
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

    @Test
    fun keepsOnlyUnreadConversationsInEverySection() {
        val filtered = unreadOnlySections(sections, emptySet())
        assertEquals(listOf(listOf("ops"), listOf("dev"), listOf("dm")), filtered.map { section -> section.channels.map { it.id } })
        // 未読がない区分は見出しごと出さない。
        val readOnly = listOf(sections[0].copy(channels = listOf(ChannelItem("news", "お知らせ"))), sections[1])
        assertEquals(listOf(ChannelSectionKind.Joined), unreadOnlySections(readOnly, emptySet()).map { it.kind })
        // 横に並べて開いている会話は、読んだあとも残す。
        assertEquals(listOf("dev", "chat"), unreadOnlySections(listOf(sections[1]), setOf("chat")).single().channels.map { it.id })
    }

    @Test
    fun togglesUnreadOnlyFromTheHeader() {
        var dark by mutableStateOf(false)
        var screen by mutableStateOf(AndroidScreen.Channels(sections))
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val toggle = ui.onNodeWithTag("channel-unread-only")
        toggle.assertContentDescriptionEquals("未読のみ").assertIsNotSelected()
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

        toggle.performClick()
        toggle.assertIsNotSelected()
        ui.onNodeWithText("雑談").assertExists()
        ui.onNodeWithTag("channels-unread-empty").assertDoesNotExist()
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
