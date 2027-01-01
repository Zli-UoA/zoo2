package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.verticalScroll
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
import zoo.Presence

/** 在席のランプと本人のメニュー（docs/user-status.md の段階 2）。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PresenceSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val avatar = sampleAvatar()
    /** 表示中のランプが照会の対象に加えた数（同じ相手を複数の場所に出せば、その数）。 */
    private val retains = mutableMapOf<String, Int>()
    private val retained get() = retains.filterValues { it > 0 }.keys
    private val display = PresenceDisplay(
        mapOf("mizuki" to Presence.Active, "nagi" to Presence.Away, "me" to Presence.Active),
        retain = { id, _ ->
            retains[id] = (retains[id] ?: 0) + 1
            ({ retains[id] = retains.getValue(id) - 1 })
        },
    )

    private fun images(media: TimelineMedia) = if (media.key == "fixture-avatar") avatar else null

    @Test
    fun avatarsShowTheLampOfShownUsersOnly() {
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Conversation("dev", "開発", "", listOf(
            TimelineItem("m1", "みずき", "午後の確認は13時からにします。", "11:58", authorId = "mizuki", avatar = "fixture-avatar"),
            TimelineItem("m2", "なぎ", "展示の資料を置きました。", "11:59", authorId = "nagi"),
            // 照会の結果がない（未取得・失敗）相手にはランプを出さない。
            TimelineItem("m3", "ゆい", "了解です。", "12:00", authorId = "yui"),
        ), InputState()))
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(
                LocalPresenceDisplay provides display,
                LocalTimelineImage provides { images(it) },
            ) {
                AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithContentDescription("アクティブ", useUnmergedTree = true).assertIsDisplayed()
        ui.onNodeWithContentDescription("離席中", useUnmergedTree = true).assertIsDisplayed()
        assertEquals(2, ui.onAllNodesWithTag("presence-lamp", useUnmergedTree = true).fetchSemanticsNodes().size)
        // 表示中の発言者を共有の照会に加える。
        ui.runOnIdle { assertEquals(setOf("mizuki", "nagi", "yui"), retained) }
        capture("presence-conversation-light")
        ui.runOnIdle { dark = true }
        capture("presence-conversation-dark")

        ui.runOnIdle {
            dark = false
            screen = AndroidScreen.Channels(listOf(ChannelSection("ダイレクトメッセージ", listOf(
                ChannelItem("dm-mizuki", "みずき", unread = true, isUserName = true, direct = true, avatar = "fixture-avatar", peerId = "mizuki"),
                ChannelItem("dm-nagi", "なぎ", isUserName = true, direct = true, peerId = "nagi"),
                ChannelItem("group", "展示の準備", direct = true, groupDm = true),
            ), ChannelSectionKind.DirectMessages)))
        }
        ui.onNodeWithContentDescription("アクティブ", useUnmergedTree = true).assertExists()
        // 読み上げでは、アバターの画像の子として隠さず、押せる行の一部として在席の状態名を読む。
        ui.onNodeWithContentDescription("アクティブ", substring = true).assertHasClickAction()
        // 会話を閉じたら、会話だけに出ていた相手は照会から外す。
        ui.runOnIdle { assertEquals(setOf("mizuki", "nagi"), retained) }
        capture("presence-dm-list-light")
        ui.runOnIdle { dark = true }
        capture("presence-dm-list-dark")

        ui.runOnIdle {
            dark = false
            screen = AndroidScreen.Directory("メンバー", "", listOf(
                SelectionItem("mizuki", "みずき", "@mizuki", isUserName = true, showAvatar = true, avatar = "fixture-avatar"),
                SelectionItem("nagi", "なぎ", "@nagi", isUserName = true, showAvatar = true),
                SelectionItem("yui", "ゆい", "@yui", isUserName = true, showAvatar = true),
            ))
        }
        ui.onNodeWithContentDescription("離席中", useUnmergedTree = true).assertExists()
        capture("presence-members-light")
        ui.runOnIdle { dark = true }
        capture("presence-members-dark")
    }

    @Test
    fun aLampHiddenBehindAConversationStopsQueryingItsUser() {
        // 1ペインで会話を開くと、背後に残した DM 一覧の行は LocalHomeRowVisible が false になる。
        var visible by mutableStateOf<Boolean?>(null)
        ui.setContent {
            CompositionLocalProvider(LocalPresenceDisplay provides display, LocalHomeRowVisible provides visible) {
                PresenceLamp("mizuki", AndroidColors(false), 40.dp)
            }
        }
        ui.runOnIdle { assertEquals(setOf("mizuki"), retained) }
        ui.runOnIdle { visible = false }
        ui.runOnIdle { assertEquals(emptySet<String>(), retained) }
        assertEquals(0, ui.onAllNodesWithTag("presence-lamp", useUnmergedTree = true).fetchSemanticsNodes().size)
        // 会話を閉じて一覧に戻ったら、また照会の対象に加える。
        ui.runOnIdle { visible = null }
        ui.runOnIdle { assertEquals(setOf("mizuki"), retained) }
    }

    @Test
    fun aLampRegisteredBeforeTheRosterLeavesTheQueryWhenItsUserTurnsOutToBeABot() {
        // 名簿が届く前は Bot か分からないので登録する。名簿で Bot と分かったら、その行だけ外し、ほかの行は登録し直さない。
        var registrations = 0
        var bots by mutableStateOf(emptySet<String>())
        val retain = { id: String, _: String? ->
            registrations++
            retains[id] = (retains[id] ?: 0) + 1
            ({ retains[id] = retains.getValue(id) - 1 })
        }
        ui.setContent {
            val counting = PresenceDisplay(retain = retain, bots = bots)
            CompositionLocalProvider(LocalPresenceDisplay provides counting) {
                PresenceLamp("helper-bot", AndroidColors(false), 40.dp)
                PresenceLamp("mizuki", AndroidColors(false), 40.dp)
            }
        }
        ui.runOnIdle { assertEquals(setOf("helper-bot", "mizuki"), retained) }
        ui.runOnIdle { bots = setOf("helper-bot") }
        ui.runOnIdle {
            assertEquals(setOf("mizuki"), retained)
            assertEquals(2, registrations)
        }
    }

    @Test
    fun aLampWithoutItsOwnChannelRegistersTheShownChannel() {
        val channels = mutableMapOf<String, String?>()
        val registering = PresenceDisplay(retain = { id, channel -> channels[id] = channel; ({}) })
        ui.setContent {
            // 会話の発言者・メンバー一覧のランプは、表示しているチャンネルを登録する。表示箇所が渡したチャンネルは優先する。
            CompositionLocalProvider(LocalPresenceDisplay provides registering, LocalPresenceChannel provides "shown") {
                PresenceLamp("mizuki", AndroidColors(false), 40.dp)
                PresenceLamp("nagi", AndroidColors(false), 40.dp, channelId = "dm")
            }
        }
        ui.runOnIdle { assertEquals(mapOf("mizuki" to "shown", "nagi" to "dm"), channels) }
    }

    @Test
    fun aLampReportsWhetherItIsOnScreenEvenWhileItsPresenceIsUnknown() {
        val shown = mutableMapOf<String, Boolean>()
        val tracking = PresenceDisplay(mapOf("mizuki" to Presence.Active), { _, _ -> {} }) { id, _, visible -> shown[id] = visible }
        val scroll = androidx.compose.foundation.ScrollState(0)
        ui.setContent {
            CompositionLocalProvider(LocalPresenceDisplay provides tracking) {
                // 高さ 100dp の枠の中で、みずきは見えていて、ゆい（在席が不明でランプを描かない）は 1000dp 下にある。
                androidx.compose.foundation.layout.Column(Modifier.height(100.dp).verticalScroll(scroll)) {
                    PresenceLamp("mizuki", AndroidColors(false), 40.dp)
                    Box(Modifier.height(1000.dp))
                    PresenceLamp("yui", AndroidColors(false), 40.dp)
                }
            }
        }
        ui.runOnIdle { assertEquals(mapOf("mizuki" to true), shown.filterValues { it }) }
        assertEquals(false, shown["yui"] ?: false)
        // スクロールでゆいが見えてきて、みずきは外に出た。
        ui.runOnIdle { kotlinx.coroutines.runBlocking { scroll.scrollTo(scroll.maxValue) } }
        ui.runOnIdle {
            assertEquals(true, shown["yui"])
            assertEquals(false, shown["mizuki"])
        }
    }

    @Test
    fun ownMenuShowsTheLampTheManualToggleAndPausedNotifications() {
        var dark by mutableStateOf(false)
        val opened = mutableListOf<String>()
        val screen = AndroidScreen.SettingsDetail("アカウント", listOf(
            SettingsGroup("このアカウント", listOf(
                SettingsEntry.Destination("user-status", "ステータスを更新する", "🍱 昼休み", wrapValue = true),
                SettingsEntry.Command("presence:away", "ログイン状態を離席中に変更", strongMarkup("ログイン状態を<strong>離席中</strong>に変更")),
                SettingsEntry.Destination("notification-pause", "通知", "オフ · 14:30 まで"),
                SettingsEntry.Destination("public-profile", "公開プロフィールを編集"),
            )),
        ), settingsId = "account", header = OwnAccountSummary("かしゅう", "@kashu", "fixture-avatar", "me"))
        ui.setContent {
            CompositionLocalProvider(
                LocalPresenceDisplay provides display,
                LocalTimelineImage provides { images(it) },
            ) {
                AndroidScreens(screen, dark, true, dispatch = { action ->
                    if (action is AndroidUiAction.OpenSetting) opened += action.id
                }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithText("かしゅう").assertIsDisplayed()
        ui.onNodeWithContentDescription("アクティブ", useUnmergedTree = true).assertIsDisplayed()
        capture("presence-own-menu-light")
        ui.runOnIdle { dark = true }
        capture("presence-own-menu-dark")
        ui.onNodeWithText("ログイン状態を離席中に変更").performClick()
        ui.onNodeWithText("通知").performClick()
        ui.runOnIdle { assertEquals(listOf("presence:away", "notification-pause"), opened) }
    }

    @Test
    fun pauseSheetOffersDurationsAndResume() {
        var dark by mutableStateOf(false)
        val chosen = mutableListOf<Int?>()
        ui.setContent {
            Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
            NotificationPauseSheet("14:30 まで", AndroidColors(dark), enabled = true, choose = { chosen += it }, dismiss = {})
        }
        ui.onNodeWithText("オフ · 14:30 まで").assertIsDisplayed()
        capture("presence-notification-pause-light")
        ui.runOnIdle { dark = true }
        capture("presence-notification-pause-dark")
        ui.onNodeWithText("1時間").performClick()
        ui.onNodeWithText("通知を再開").performClick()
        ui.runOnIdle { assertEquals(listOf(60, null), chosen) }
        assertTrue(ui.onAllNodesWithText("2時間").fetchSemanticsNodes().isNotEmpty())
    }

    private fun capture(name: String) {
        ui.waitForIdle()
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(bitmap)
                view.draw(canvas)
                ShadowDialog.getLatestDialog()?.takeIf { it.isShowing }?.window?.decorView?.let { dialog ->
                    val location = IntArray(2)
                    dialog.getLocationOnScreen(location)
                    canvas.translate(location[0].toFloat(), location[1].toFloat())
                    dialog.draw(canvas)
                }
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
