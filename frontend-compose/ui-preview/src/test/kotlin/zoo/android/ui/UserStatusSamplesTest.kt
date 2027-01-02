package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.layout.width
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import java.util.TimeZone
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import zoo.StatusExpiry
import zoo.UserStatus
import zoo.liveUserStatuses
import zoo.obj

/** ステータス（docs/user-status.md の段階 1）。名前の横の絵文字、本人の編集、メンバーの詳細。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class UserStatusSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    // 2026-12-27 12:00（東京）
    private val now = 1_798_340_400_000L
    private val hour = 3_600_000L
    private var zone: TimeZone? = null

    @Before fun fixZone() {
        zone = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone("Asia/Tokyo"))
    }

    @After fun restoreZone() {
        TimeZone.setDefault(zone)
    }

    private val avatar = sampleAvatar()
    private val emojiImage = sampleAvatar(0xffffe5cf.toInt(), 0xff934922.toInt())
    private val display = UserStatusDisplay(
        liveUserStatuses(listOf(
            obj("id" to "mizuki", "status_emoji" to "🍱", "status_text" to "昼休み", "status_expires_at" to "2026-12-27 04:00:00+00"),
            obj("id" to "nagi", "status_emoji" to ":party:", "status_text" to "展示の準備", "status_expires_at" to null),
            obj("id" to "yui", "status_emoji" to "🏠", "status_text" to "在宅", "status_expires_at" to "2026-12-27 02:00:00+00"),
        ), now),
    ) { code -> "fixture-emoji".takeIf { code == ":party:" } }

    private fun images(media: TimelineMedia) = when (media.key) {
        "fixture-avatar" -> avatar
        "fixture-emoji" -> emojiImage
        else -> null
    }

    @Test
    fun namesInListsShowTheLiveStatusEmoji() {
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Conversation("dev", "開発", "", listOf(
            TimelineItem("m1", "みずき", "午後の確認は13時からにします。", "11:58", authorId = "mizuki", avatar = "fixture-avatar"),
            TimelineItem("m2", "なぎ", "展示の資料を置きました。", "11:59", authorId = "nagi"),
            // 期限を過ぎたステータスは名簿に残っていても出さない。
            TimelineItem("m3", "ゆい", "了解です。", "12:00", authorId = "yui"),
        ), InputState()))
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(
                LocalUserStatusDisplay provides display,
                LocalTimelineImage provides { images(it) },
            ) {
                AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithContentDescription("ステータス: 昼休み").assertIsDisplayed()
        ui.onNodeWithContentDescription("ステータス: 展示の準備").assertIsDisplayed()
        ui.onNodeWithContentDescription("ステータス: 在宅").assertDoesNotExist()
        capture("user-status-conversation-light")
        ui.runOnIdle { dark = true }
        capture("user-status-conversation-dark")

        ui.runOnIdle {
            dark = false
            screen = AndroidScreen.Channels(listOf(ChannelSection("ダイレクトメッセージ", listOf(
                ChannelItem("dm-mizuki", "みずき", unread = true, isUserName = true, direct = true, avatar = "fixture-avatar", peerId = "mizuki"),
                ChannelItem("dm-nagi", "なぎ", isUserName = true, direct = true, peerId = "nagi"),
                ChannelItem("dm-yui", "ゆい", isUserName = true, direct = true, peerId = "yui"),
                ChannelItem("group", "展示の準備", direct = true, groupDm = true),
            ), ChannelSectionKind.DirectMessages)))
        }
        ui.onNodeWithContentDescription("ステータス: 昼休み").assertIsDisplayed()
        capture("user-status-dm-list-light")
        ui.runOnIdle { dark = true }
        capture("user-status-dm-list-dark")

        ui.runOnIdle {
            dark = false
            screen = AndroidScreen.Directory("メンバー", "", listOf(
                SelectionItem("mizuki", "みずき", "@mizuki", isUserName = true),
                SelectionItem("nagi", "なぎ", "@nagi", isUserName = true),
                SelectionItem("yui", "ゆい", "@yui", isUserName = true),
            ))
        }
        ui.onNodeWithContentDescription("ステータス: 展示の準備").assertIsDisplayed()
        capture("user-status-members-light")
        ui.runOnIdle { dark = true }
        capture("user-status-members-dark")
    }

    @Test
    fun editorSavesTheChosenExpiryAndKeepsInputOnFailure() {
        val current = UserStatus("🍱", "昼休み", now + hour)
        val editor = UserStatusEditorState(current)
        val saved = mutableListOf<UserStatus>()
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalUserStatusDisplay provides display) {
                Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
                UserStatusEditorSheet(editor, AndroidColors(dark), online = true, pickEmoji = {}, dismiss = {},
                    now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {
                    saved += it
                    editor.failed = true
                }
            }
        }
        ui.onNodeWithText("13:00 まで").assertIsDisplayed()
        capture("user-status-editor-light")
        ui.runOnIdle { dark = true }
        capture("user-status-editor-dark")

        ui.onNodeWithText("今日の終わり").performScrollTo().performClick()
        ui.onNode(hasText("保存") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(listOf(UserStatus("🍱", "昼休み", now + 12 * hour)), saved) }
        ui.onNodeWithText("保存できませんでした。もう一度お試しください。").assertExists()
        ui.onNodeWithContentDescription("ステータス").assertTextEquals("昼休み")

        ui.runOnIdle { editor.text = "あ".repeat(101) }
        ui.onNodeWithText("101 / 100").assertExists()
        ui.onNode(hasText("保存") and hasClickAction()).assertIsNotEnabled()
    }

    @Test
    fun aSpecificDateAndTimeCanBeChosenForTheExpiry() {
        // 期限なしの「昼休み」を、翌日（12/28）の 13 時までにする。
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"))
        val saved = mutableListOf<UserStatus>()
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalUserStatusDisplay provides display) {
                Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
                UserStatusEditorSheet(editor, AndroidColors(dark), online = true, pickEmoji = {}, dismiss = {},
                    now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) { saved += it }
            }
        }
        // 開いて取り消すと、元の選択（自動で解除しない）のまま。
        ui.onNodeWithText("日時を指定").performScrollTo().performClick()
        ui.onNodeWithTag("user-status-custom-date").assertExists()
        ui.onAllNodes(hasText("キャンセル") and hasClickAction()).onLast().performClick()
        ui.onNodeWithTag("user-status-custom-date").assertDoesNotExist()
        ui.onNode(hasText("自動で解除しない") and isSelectable()).assertIsSelected()
        ui.onNode(hasText("日時を指定") and isSelectable()).assertIsNotSelected()

        ui.onNodeWithText("日時を指定").performScrollTo().performClick()
        ui.onNodeWithTag("user-status-custom-date").assertExists()
        capture("user-status-editor-custom-date-light")
        ui.onNode(hasText("2026年12月28日", substring = true) and hasClickAction()).performClick()
        ui.onNode(hasText("OK") and hasClickAction()).performClick()
        ui.onNodeWithTag("user-status-custom-time").assertExists()
        capture("user-status-editor-custom-time-light")
        // 初期値は今（12:00）の次の正時の 13 時。
        ui.onNode(hasText("OK") and hasClickAction()).performClick()
        ui.onNodeWithText("12月28日 13:00 まで", substring = true).assertIsDisplayed()
        capture("user-status-editor-custom-light")
        ui.runOnIdle { dark = true }
        capture("user-status-editor-custom-dark")
        ui.onNode(hasText("保存") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(listOf(UserStatus("🍱", "昼休み", now + 25 * hour)), saved) }
    }

    @Test
    fun theDatePickerFollowsTheAppLanguageRatherThanTheDevice() {
        // 端末は日本語（ja-rJP）、アプリの表示言語は英語。
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"))
        ui.setContent {
            ProvideAppTextStyle("en") {
                UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                    now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
            }
        }
        ui.onNodeWithText("日時を指定").performScrollTo().performClick()
        // 月名・日付の読み上げ・Material の見出しと操作の説明が英語になる。
        ui.onNodeWithText("December 2026", substring = true, useUnmergedTree = true).assertExists()
        ui.onNodeWithText("2026年12月", substring = true, useUnmergedTree = true).assertDoesNotExist()
        ui.onNode(hasText("December 28, 2026", substring = true) and hasClickAction()).assertExists()
        ui.onNodeWithContentDescription("Switch to text input mode", substring = true, useUnmergedTree = true).assertExists()
        ui.onNode(hasContentDescription("Current selection", substring = true), useUnmergedTree = true).assertExists()
    }

    @Test
    @Config(qualifiers = "en-rUS-w360dp-h760dp-xhdpi")
    fun theTimePickerKeepsTheDeviceHourFormatWhenTheAppLanguageDiffers() {
        // 端末は米国英語（時刻形式は地域の既定で12時間）、アプリの表示言語は日本語。
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"))
        ui.setContent {
            ProvideAppTextStyle("ja") {
                UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                    now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
            }
        }
        ui.onNodeWithText("日時を指定").performScrollTo().performClick()
        ui.onNode(hasText("OK") and hasClickAction()).performClick()
        ui.onNodeWithTag("user-status-custom-time").assertExists()
        // 初期値の 13 時を、端末の12時間表記で午後 1 時として示す。読み上げの説明は表示言語（日本語）のまま。
        ui.onNode(hasContentDescription("1 時") and hasText("01"), useUnmergedTree = true).assertExists()
        ui.onNode(hasText("PM") and isSelected()).assertExists()
        ui.onNodeWithText("13", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun aRepeatedTimeIsResolvedWhenTheChoiceIsConfirmed() {
        // ニューヨークの夏時間が終わる 2026-11-01。1 回目の 1:30（EDT、05:30Z）の前の 1:20 に開き、1:30 を過ぎてから
        // 1:30 で決定すると、まだ来ていない 2 回目の 1:30（EST、06:30Z）を期限にする。
        val first = 1_793_511_000_000L // 2026-11-01T05:30:00Z
        val second = first + hour
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"))
        var clock = first - 10 * 60_000L
        ui.runOnIdle {
            editor.customAt = second
            editor.expiry = StatusExpiry.Custom
        }
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("America/New_York")) {}
        }
        ui.onNodeWithText("日時を指定").performScrollTo().performClick()
        ui.onNode(hasText("OK") and hasClickAction()).performClick()
        ui.onNodeWithTag("user-status-custom-time").assertExists()
        // 時刻の選択を開いたまま 1 回目の 1:30 を過ぎた。
        clock = first + 10 * 60_000L
        ui.onNode(hasText("OK") and hasClickAction()).performClick()
        ui.runOnIdle { assertEquals(second, editor.customAt) }
        ui.onNodeWithTag("user-status-past-expiry").assertDoesNotExist()
    }

    @Test
    fun aChosenDateAndTimeThatPassesWhileOpenCannotBeSavedAndIsResetByUseSaved() {
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"), baseRev = 4)
        var clock = now
        ui.mainClock.autoAdvance = false
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        // 12:30 までを指定した。
        ui.runOnIdle {
            editor.customAt = now + hour / 2
            editor.expiry = StatusExpiry.Custom
        }
        ui.mainClock.advanceTimeBy(5_000)
        ui.onNode(hasText("保存") and hasClickAction()).assertIsEnabled()
        ui.onNodeWithTag("user-status-past-expiry").assertDoesNotExist()
        // 開いたまま 12:30 を過ぎたら、保存できないことを文で示す。
        clock = now + hour / 2
        ui.mainClock.advanceTimeBy(hour / 2 + 1)
        ui.onNodeWithTag("user-status-past-expiry").assertExists()
        ui.onNode(hasText("保存") and hasClickAction()).assertIsNotEnabled()
        // 409 の今の値を入力に写すと、指定した日時も捨てる。
        ui.runOnIdle {
            editor.adopt(UserStatus("🚃", "移動中"), 5)
            editor.useSaved(clock)
            assertNull(editor.customAt)
            editor.customAt = now + 2 * hour
            editor.adoptAfterClear(UserStatus.Empty, 6, clock)
            assertNull(editor.customAt)
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h760dp-xhdpi", fontScale = 2f)
    fun aLongKeptExpiryDoesNotSqueezeTheChoiceNameAtLargeText() {
        // 翌年（2027/1/1 0:00）までの期限を、文字倍率 200%・幅 320dp で示す。
        val editor = UserStatusEditorState(UserStatus("🍱", "年末休み", now + 108 * hour))
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        val row = ui.onNode(hasText("現在の期限を維持") and isSelectable()).performScrollTo().fetchSemanticsNode().boundsInRoot
        val name = ui.onNode(hasText("現在の期限を維持") and !isSelectable(), useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        // 選択肢名は、補足の期限に押されず行の幅の大半を使える。
        assertTrue("name ${name.width} / row ${row.width}", name.width > row.width / 2)
        ui.onNodeWithText("2027年1月1日 0:00 まで", substring = true, useUnmergedTree = true).assertExists()
        capture("user-status-editor-long-expiry-large-text")
    }

    @Test
    fun aKeptExpiryThatPassedBeforeThePressIsNotSentAndTheChoicesUpdate() {
        val current = UserStatus("🍱", "昼休み", now + hour)
        val editor = UserStatusEditorState(current)
        val saved = mutableListOf<UserStatus>()
        // 描画した後、画面が描き直される前に期限が過ぎる。
        var clock = now
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) { saved += it }
        }
        ui.onNode(hasText("保存") and hasClickAction()).assertIsEnabled()
        clock = now + hour
        // 押した時点で判定し、表示と違う期限（過ぎた「現在の期限を維持」の代わりの30分後）では送らない。
        // 先に選択肢を更新し、選び直してから保存を受け付ける。
        ui.onNode(hasText("保存") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(emptyList<UserStatus>(), saved) }
        ui.onNodeWithText("現在の期限を維持").assertDoesNotExist()
        ui.onNode(hasText("30分後") and isSelectable()).assertIsSelected()

        ui.onNodeWithText("1時間後").performScrollTo().performClick()
        ui.onNode(hasText("保存") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(listOf(UserStatus("🍱", "昼休み", now + 2 * hour)), saved) }
    }

    @Test
    fun returningToTheForegroundRechecksTheExpiryWithTheCurrentClock() {
        val current = UserStatus("🍱", "昼休み", now + hour)
        val editor = UserStatusEditorState(current)
        var clock = now + hour
        var visible by mutableStateOf(true)
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo"), visible = visible) {}
        }
        ui.onNodeWithText("現在の期限を維持").assertDoesNotExist()
        ui.onNode(hasText("30分後") and isSelectable()).assertIsSelected()
        ui.onNode(hasText("保存") and hasClickAction()).assertIsEnabled()

        // 背面にいる間に端末の時計が期限前へ戻された。前面に戻ったら今の時刻で判定し直す。
        ui.runOnIdle { visible = false }
        clock = now
        ui.runOnIdle { visible = true }
        ui.onNode(hasText("現在の期限を維持") and isSelectable()).assertIsSelected()
        ui.onNode(hasText("保存") and hasClickAction()).assertIsEnabled()
    }

    @Test
    fun deadlinesUpdateWhenTheyPassWhileTheEditorIsOpen() {
        // Shape から自分の行が消えた後でも、画面が持つ期限で切り替える。
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み", now + hour), baseRev = 4)
        var clock = now
        ui.mainClock.autoAdvance = false
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        ui.runOnIdle { editor.adopt(UserStatus("🚃", "移動中", now + hour / 2), 5) }
        // シートの表示の動きを終えておき、以降の描き直しは期限の監視だけから起きるようにする。
        ui.mainClock.advanceTimeBy(5_000)
        ui.onNode(hasText("現在の期限を維持") and isSelectable()).assertIsSelected()
        ui.onNode(hasText("移動中") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertExists()

        // 競合欄の期限（12:30）を過ぎたら、競合欄だけ未設定になる。
        clock = now + hour / 2
        ui.mainClock.advanceTimeBy(hour / 2 + 1)
        ui.onNode(hasText("移動中") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertDoesNotExist()
        ui.onNode(hasText("未設定") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertExists()
        ui.onNode(hasText("現在の期限を維持") and isSelectable()).assertIsSelected()

        // 維持する期限（13:00）を過ぎたら、選択肢から消え、既定の30分後を選んだ状態になる。
        clock = now + hour
        ui.mainClock.advanceTimeBy(hour / 2 + 1)
        ui.onNodeWithText("現在の期限を維持").assertDoesNotExist()
        ui.onNode(hasText("30分後") and isSelectable()).assertIsSelected()
        ui.runOnIdle {
            assertEquals(UserStatus("🍱", "昼休み", now + hour + hour / 2),
                editor.draft.status(clock, editor.current, kotlinx.datetime.TimeZone.of("Asia/Tokyo")))
        }
    }

    @Test
    fun aConflictShowsTheSavedStatusNextToTheKeptInput() {
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み", now + hour), baseRev = 4)
        var clock = now
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalUserStatusDisplay provides display) {
                Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
                UserStatusEditorSheet(editor, AndroidColors(dark), online = true, pickEmoji = {}, dismiss = {},
                    now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
            }
        }
        ui.runOnIdle {
            editor.text = "会議中"
            editor.adopt(UserStatus("🚃", "移動中", now + 2 * hour), 5)
        }
        ui.onNodeWithText("保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。").assertExists()
        ui.onNodeWithTag("user-status-saved-now").performScrollTo()
        ui.onNodeWithText("保存されている今のステータス").assertIsDisplayed()
        ui.onNodeWithText("移動中").assertIsDisplayed()
        ui.onNodeWithText("14:00 まで").assertIsDisplayed()
        // 入力は残し、「現在の期限を維持」は編集を始めたときの期限（13:00）を指したまま。
        ui.onNodeWithContentDescription("ステータス").assertTextEquals("会議中")
        ui.onNodeWithText("13:00 まで").assertExists()
        ui.runOnIdle { assertEquals(5L, editor.baseRev) }
        capture("user-status-editor-conflict-light")
        ui.runOnIdle { dark = true }
        capture("user-status-editor-conflict-dark")

        // 押した時点で今のステータスを入力に写し、その期限を維持する。
        ui.onNode(hasText("この内容を編集する") and hasClickAction()).performScrollTo().performClick()
        ui.onNodeWithTag("user-status-saved-now").assertDoesNotExist()
        ui.onNodeWithContentDescription("ステータス").assertTextEquals("移動中")
        ui.runOnIdle {
            assertEquals("🚃", editor.emoji)
            assertEquals(StatusExpiry.Keep, editor.expiry)
            assertEquals(UserStatus("🚃", "移動中", now + 2 * hour), editor.draft.status(clock, editor.current, kotlinx.datetime.TimeZone.of("Asia/Tokyo")))
        }
        ui.onNodeWithText("14:00 まで").assertExists()
    }

    @Test
    fun theConflictCardTurnsUnsetInTheForegroundWhenEditingStartedWithoutADeadline() {
        // 編集を始めたときは期限がなく、409 で期限付きの値を受け取った。表示復帰を起こさず、前面のまま期限をまたぐ。
        val editor = UserStatusEditorState(UserStatus.Empty, baseRev = 4)
        var clock = now
        ui.mainClock.autoAdvance = false
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        ui.runOnIdle {
            editor.text = "会議中"
            editor.adopt(UserStatus("🚃", "移動中", now + hour), 5)
        }
        // シートの表示の動きを終えておき、以降の描き直しは期限の監視だけから起きるようにする。
        ui.mainClock.advanceTimeBy(5_000)
        ui.onNode(hasText("移動中") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertExists()

        clock = now + hour
        ui.mainClock.advanceTimeBy(hour)
        ui.onNode(hasText("移動中") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertDoesNotExist()
        ui.onNode(hasText("未設定") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertExists()
        ui.onNodeWithContentDescription("ステータス").assertTextEquals("会議中")
    }

    @Test
    fun theInputCannotChangeWhileTheSaveIsPending() {
        // 成功するとシートを閉じるので、応答を待つ間の変更は保存されずに消える。その間は入力を変えられないようにする。
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み", now + hour), baseRev = 4)
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        ui.runOnIdle { editor.saving = true }
        // 読み取り専用になり、文字を入れる操作を受け付けない。
        ui.onNodeWithContentDescription("ステータス")
            .assert(SemanticsMatcher.keyNotDefined(androidx.compose.ui.semantics.SemanticsActions.SetText))
        ui.runOnIdle { assertEquals("昼休み", editor.text) }
        ui.onNode(hasText("1時間後") and isSelectable()).assertIsNotEnabled()
        ui.onNodeWithContentDescription("絵文字").assertIsNotEnabled()
        ui.onNodeWithContentDescription("絵文字を外す").assertIsNotEnabled()
        ui.runOnIdle { editor.saving = false }
        ui.onNode(hasText("1時間後") and isSelectable()).assertIsEnabled()
        ui.onNodeWithContentDescription("ステータス").performTextInput("・追加")
        ui.runOnIdle { assertTrue(editor.text, "・追加" in editor.text) }
    }

    @Test
    fun aLongUnknownEmojiCodeDoesNotPushTheNameOut() {
        // API は最長 100 文字の絵文字を許す。画像にできないコードを文字で示しても、名前の幅を残す。
        val code = ":" + "a".repeat(98) + ":"
        val statuses = liveUserStatuses(listOf(obj("id" to "nagi", "status_emoji" to code, "status_text" to "",
            "status_expires_at" to null)), now)
        ui.setContent {
            CompositionLocalProvider(LocalUserStatusDisplay provides UserStatusDisplay(statuses)) {
                androidx.compose.foundation.layout.Row(Modifier.width(androidx.compose.ui.unit.Dp(240f))) {
                    androidx.compose.material3.Text("なぎ", Modifier.weight(1f, fill = false).testTag("name"), maxLines = 1)
                    UserStatusEmoji("nagi", AndroidColors(false))
                }
            }
        }
        val name = ui.onNodeWithTag("name").fetchSemanticsNode().size.width
        assertTrue("name width $name", name > 0)
        val emoji = ui.onNodeWithText(code, useUnmergedTree = true).fetchSemanticsNode().size.width
        val limit = with(ui.density) { (UserStatusDesign.nameEmoji * UserStatusDesign.textFallbackWidth).roundToPx() }
        assertTrue("emoji width $emoji > $limit", emoji <= limit)
    }

    @Test
    fun anImageThatFailedOfflineIsRetriedWhenBackOnline() {
        var online by mutableStateOf(false)
        var loads = 0
        val image = androidx.compose.ui.graphics.ImageBitmap(4, 4)
        ui.setContent {
            CompositionLocalProvider(
                LocalUserStatusDisplay provides UserStatusDisplay(image = { "https://zoo.test/party.png" }),
                LocalCachedTimelineImage provides { null },
                LocalTimelineImage provides { loads++; if (online) image else null },
                LocalTimelineImageOnline provides online,
            ) { StatusEmoji(":party:", UserStatusDesign.nameEmoji, AndroidColors(false).foreground) }
        }
        // オフラインでは取得できず、元の文字列を示す。
        ui.onNodeWithText(":party:").assertExists()
        // 同じ画面のまま接続が戻ったら、読み直して画像にする。
        ui.runOnIdle { online = true }
        ui.onNodeWithContentDescription(":party:").assertExists()
        ui.onNodeWithText(":party:").assertDoesNotExist()
        ui.runOnIdle { assertEquals(2, loads) }
    }

    @Test
    fun aConflictAfterATimedOutSaveShowsTheSameMessage() {
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"), baseRev = 1)
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        // 最初の保存は応答がなく（15 秒）失敗した。
        ui.runOnIdle { editor.failed = true }
        ui.onNodeWithText("保存できませんでした。もう一度お試しください。").assertExists()
        // 保存し直すと 409 になった（最初の保存が確定していた）。原因を断定せず、同じ競合の案内を出す。
        ui.runOnIdle {
            editor.failed = false
            editor.adopt(UserStatus("🍱", "会議中"), 2)
        }
        ui.onNodeWithText("保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。").assertExists()
        ui.onNodeWithText("保存できませんでした。もう一度お試しください。").assertDoesNotExist()
    }

    @Test
    fun memberDetailDistinguishesLoadingAndFailureFromUnset() {
        var load by mutableStateOf(MemberStatusLoad.Loading)
        var retries = 0
        ui.setContent {
            UserDetailSheet("なぎ", "@nagi", null, null, AndroidColors(false), dismiss = {}, now = now, load = load,
                retry = { retries++ })
        }
        ui.onNodeWithText("読み込み中…").assertExists()
        ui.onNodeWithText("未設定").assertDoesNotExist()
        ui.runOnIdle { load = MemberStatusLoad.Failed }
        ui.onNodeWithText("ステータスを読み込めませんでした。").assertExists()
        ui.onNodeWithText("未設定").assertDoesNotExist()
        ui.onNode(hasText("再読み込み") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle { assertEquals(1, retries) }
        ui.runOnIdle { load = MemberStatusLoad.Known }
        ui.onNodeWithText("未設定").assertExists()
        ui.onNodeWithText("再読み込み").assertDoesNotExist()
    }

    @Test
    fun aRejectedClearEmptiesTheInputAndSaysItIsAlreadyCleared() {
        val editor = UserStatusEditorState(UserStatus("🍱", "昼休み"), baseRev = 3)
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { now }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo")) {}
        }
        ui.runOnIdle { editor.adoptAfterClear(UserStatus.Empty, 5, now) }
        ui.onNodeWithText("ステータスはすでに解除されています。").assertExists()
        ui.onNodeWithTag("user-status-saved-now").assertDoesNotExist()
        // 解除した後なので、「ステータスを解除」は出さない。
        ui.onNodeWithText("ステータスを解除").assertDoesNotExist()
        ui.runOnIdle {
            assertEquals("", editor.text)
            assertEquals("", editor.emoji)
            assertEquals(5L, editor.baseRev)
        }
        // 期限切れの値が返った場合も、未設定として同じように示す。
        val other = UserStatusEditorState(UserStatus("🍱", "昼休み"), baseRev = 3)
        other.adoptAfterClear(UserStatus("🚃", "移動中", now - 1), 6, now)
        assertTrue(other.alreadyCleared)
        // 別の値が保存されていれば競合として示し、入力は空のまま。
        val third = UserStatusEditorState(UserStatus("🍱", "昼休み"), baseRev = 3)
        third.adoptAfterClear(UserStatus("🚃", "移動中"), 6, now)
        assertTrue(third.conflict)
        assertEquals("", third.text)
        assertEquals(UserStatus("🚃", "移動中"), third.savedNow)
    }

    @Test
    fun theSavedStatusIsJudgedWhenShownAndWhenCopied() {
        val editor = UserStatusEditorState(UserStatus.Empty, baseRev = 4)
        var clock = now
        var visible by mutableStateOf(true)
        ui.setContent {
            UserStatusEditorSheet(editor, AndroidColors(false), online = true, pickEmoji = {}, dismiss = {},
                now = { clock }, zone = kotlinx.datetime.TimeZone.of("Asia/Tokyo"), visible = visible) {}
        }
        ui.runOnIdle {
            editor.text = "会議中"
            editor.adopt(UserStatus("🚃", "移動中", now + hour), 5)
        }
        ui.onNodeWithText("移動中").assertExists()
        // 表示している間に期限を過ぎたら、描き直した時点で未設定と示す。
        clock = now + hour
        ui.runOnIdle { visible = false }
        ui.runOnIdle { visible = true }
        ui.onNodeWithTag("user-status-saved-now").performScrollTo()
        ui.onNodeWithText("移動中").assertDoesNotExist()
        ui.onNode(hasText("未設定") and hasAnyAncestor(hasTestTag("user-status-saved-now"))).assertExists()
        // 写すときも押した時点で判定し、期限切れなら未設定として写す。
        ui.onNode(hasText("この内容を編集する") and hasClickAction()).performScrollTo().performClick()
        ui.runOnIdle {
            assertEquals("", editor.text)
            assertEquals("", editor.emoji)
            assertEquals(StatusExpiry.Never, editor.expiry)
            assertEquals(5L, editor.baseRev)
        }
    }

    @Test
    fun memberDetailShowsTheFullStatusAndExpiry() {
        var dark by mutableStateOf(false)
        var removed = false
        ui.setContent {
            CompositionLocalProvider(
                LocalUserStatusDisplay provides display,
                LocalTimelineImage provides { images(it) },
            ) {
                Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
                UserDetailSheet("みずき", "@mizuki", "fixture-avatar", display.statuses["mizuki"], AndroidColors(dark),
                    dismiss = {}, now = now, remove = { removed = true })
            }
        }
        ui.onNodeWithText("昼休み", useUnmergedTree = true).assertIsDisplayed()
        ui.onNodeWithText("13:00 まで", useUnmergedTree = true).assertIsDisplayed()
        capture("user-status-member-detail-light")
        ui.runOnIdle { dark = true }
        capture("user-status-member-detail-dark")
        ui.onNode(hasText("チャンネルから削除") and hasClickAction()).performClick()
        ui.runOnIdle { check(removed) }
    }

    private fun capture(name: String) {
        ui.waitForIdle()
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(bitmap)
                view.draw(canvas)
                // 開いている窓（下部シートと、その上の日付・時刻の選択など）を開いた順に重ねる。
                ShadowDialog.getShownDialogs().filter { it.isShowing }.mapNotNull { it.window?.decorView }.forEach { dialog ->
                    val location = IntArray(2)
                    dialog.getLocationOnScreen(location)
                    canvas.save()
                    canvas.translate(location[0].toFloat(), location[1].toFloat())
                    dialog.draw(canvas)
                    canvas.restore()
                }
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
