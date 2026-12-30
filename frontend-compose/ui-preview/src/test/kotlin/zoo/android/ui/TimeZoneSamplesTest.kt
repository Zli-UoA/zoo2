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
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import java.time.ZoneId
import java.util.Locale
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
import zoo.UserStatus

/** タイムゾーンの設定と相手の現地時刻（docs/user-status.md の段階 4）。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TimeZoneSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    // 2026-01-15 21:00（東京）。
    private val now = 1_768_478_400_000L
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private var zone: TimeZone? = null
    private val avatar = sampleAvatar()

    @Before fun fixZone() {
        zone = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone("Asia/Tokyo"))
    }

    @After fun restoreZone() {
        TimeZone.setDefault(zone)
    }

    @Test
    fun theLocalTimeKeepsTheOffsetAndAddsTheDateWhenItDiffers() {
        val ja = Locale.JAPANESE
        val kathmandu = localTimeParts(now, "Asia/Kathmandu", ja, tokyo)!!
        assertEquals("17:45", kathmandu.time)
        assertEquals("UTC+05:45", kathmandu.offset)
        // 夏時間の前後でずれが変わる。
        assertEquals("UTC-05:00", localTimeParts(now, "America/New_York", ja, tokyo)!!.offset)
        assertEquals("UTC-04:00", localTimeParts(1_784_116_800_000L, "America/New_York", ja, tokyo)!!.offset)
        // 日付変更線の向こうは翌日。閲覧者と日付が違えば日付と曜日も添える。
        val kiritimati = localTimeParts(now, "Pacific/Kiritimati", ja, tokyo)!!
        assertTrue(kiritimati.time, kiritimati.time.contains("1月16日") && kiritimati.time.contains("2:00"))
        assertEquals("UTC+14:00", kiritimati.offset)
        // 英語では 12 時間表記に従う。
        assertTrue(localTimeParts(now, "Asia/Tokyo", Locale.US, tokyo)!!.time.contains("PM"))
        // 端末が知らない名前は識別子だけを示す。
        assertNull(localTimeParts(now, "Mars/Olympus", ja, tokyo))
    }

    @Test
    fun memberDetailShowsTheirLocalTime() {
        var dark by mutableStateOf(false)
        var zone by mutableStateOf<String?>("Asia/Kathmandu")
        var zoneLoad by mutableStateOf(MemberStatusLoad.Known)
        var retries = 0
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { if (it.key == "fixture-avatar") avatar else null }) {
                Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
                UserDetailSheet("なぎ", "@nagi", "fixture-avatar", UserStatus("🏔️", "登山中"), AndroidColors(dark),
                    dismiss = {}, now = now, timeZone = zone, clock = { now }, zoneLoad = zoneLoad, retry = { retries++ })
            }
        }
        ui.onNodeWithText("現地時刻", useUnmergedTree = true).assertIsDisplayed()
        ui.onNode(hasText("17:45（Asia/Kathmandu、UTC+05:45）", substring = true), useUnmergedTree = true).assertIsDisplayed()
        capture("time-zone-member-detail-light")
        ui.runOnIdle { dark = true }
        capture("time-zone-member-detail-dark")
        // 日付変更線の向こうの相手は日付も示す。
        ui.runOnIdle {
            dark = false
            zone = "Pacific/Kiritimati"
        }
        ui.onNode(hasText("1月16日", substring = true), useUnmergedTree = true).assertIsDisplayed()
        // 端末が解釈できない名前は識別子だけ。未設定なら行を出さない。
        ui.runOnIdle { zone = "Mars/Olympus" }
        ui.onNodeWithText("Mars/Olympus", useUnmergedTree = true).assertIsDisplayed()
        ui.runOnIdle { zone = null }
        ui.onNodeWithTag("user-detail-local-time").assertDoesNotExist()
        // 名簿のステータスを先に示し、タイムゾーンを読む間は読み込み中、失敗なら再読み込みを示す。
        ui.runOnIdle { zoneLoad = MemberStatusLoad.Loading }
        ui.onNodeWithText("読み込み中…", useUnmergedTree = true).assertIsDisplayed()
        ui.onNodeWithText("登山中", useUnmergedTree = true).assertIsDisplayed()
        ui.runOnIdle { zoneLoad = MemberStatusLoad.Failed }
        ui.onNodeWithText("現地時刻を読み込めませんでした。", useUnmergedTree = true).assertIsDisplayed()
        capture("time-zone-member-detail-failed-light")
        ui.onNode(hasText("再読み込み") and hasClickAction()).performClick()
        assertEquals(1, retries)
    }

    private val publicNote = "タイムゾーンと現地時刻は zoo の全員に表示され、住んでいる地域を推測できます。" +
        "自動で設定すると端末のタイムゾーンを使い、位置情報は使いません。"

    private fun account(automatic: Boolean) = AndroidScreen.SettingsDetail("アカウントとプロフィール", listOf(
        SettingsGroup("このアカウント", listOf(
            SettingsEntry.Destination("user-status", "ステータスを更新する", "🍱 昼休み", wrapValue = true),
            SettingsEntry.Destination("public-profile", "公開プロフィールを編集"),
        )),
        SettingsGroup("タイムゾーン", if (automatic) listOf(
            SettingsEntry.Toggle("time-zone:automatic", "自動で設定する", true, "Asia/Tokyo"),
        ) else listOf(
            SettingsEntry.Toggle("time-zone:automatic", "自動で設定する", false),
            SettingsEntry.Destination("time-zone", "タイムゾーン", "Asia/Kolkata"),
        ), description = publicNote),
    ), settingsId = "account", header = OwnAccountSummary("かしゅう", "@kashu", "fixture-avatar", "me"))

    @Test
    fun settingsShowTheAutomaticToggleWithTheDetectedZoneAndThePublicNote() {
        var dark by mutableStateOf(false)
        var automatic by mutableStateOf(true)
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { if (it.key == "fixture-avatar") avatar else null }) {
                AndroidScreens(account(automatic), dark, true, dispatch = { actions += it }, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithText("自動で設定する").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("Asia/Tokyo").assertIsDisplayed()
        ui.onNodeWithText(publicNote).assertIsDisplayed()
        capture("time-zone-settings-automatic-light")
        ui.runOnIdle { dark = true }
        capture("time-zone-settings-automatic-dark")
        ui.onNodeWithText("自動で設定する").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.Toggle("time-zone:automatic", false), actions.last()) }

        ui.runOnIdle {
            dark = false
            automatic = false
        }
        ui.onNodeWithText("Asia/Kolkata").performScrollTo().assertIsDisplayed()
        capture("time-zone-settings-manual-light")
        ui.onNodeWithText("Asia/Kolkata").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.OpenSetting("time-zone"), actions.last()) }
    }

    @Test
    fun settingsShowAFailedReadWithARetry() {
        val actions = mutableListOf<AndroidUiAction>()
        val failed = AndroidScreen.SettingsDetail("アカウントとプロフィール", listOf(
            SettingsGroup("タイムゾーン", listOf(
                SettingsEntry.Information("time-zone:state", "タイムゾーン", "タイムゾーンの設定を読み込めませんでした。"),
                SettingsEntry.Command("time-zone:retry", "再試行"),
            ), description = publicNote),
        ), settingsId = "account")
        ui.setContent { AndroidScreens(failed, false, true, dispatch = { actions += it }, language = "ja") { _, _ -> } }
        ui.onNodeWithText("タイムゾーンの設定を読み込めませんでした。").performScrollTo().assertIsDisplayed()
        capture("time-zone-settings-failed-light")
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.OpenSetting("time-zone:retry"), actions.last()) }
    }

    @Test
    fun thePickerStartsAtTheCurrentZoneAndFilters() {
        var dark by mutableStateOf(false)
        val chosen = mutableListOf<String>()
        ui.setContent {
            Box(Modifier.fillMaxSize().background(AndroidColors(dark).background))
            TimeZonePickerSheet("Asia/Kolkata", AndroidColors(dark), enabled = true, choose = { chosen += it }, dismiss = {},
                now = now)
        }
        ui.onNode(hasText("Asia/Kolkata") and isSelectable()).assertIsSelected()
        ui.onNodeWithText("UTC+05:30").assertIsDisplayed()
        capture("time-zone-picker-light")
        ui.runOnIdle { dark = true }
        capture("time-zone-picker-dark")
        ui.onNodeWithContentDescription("タイムゾーンを検索").performTextInput("kathmandu")
        ui.onNode(hasText("Asia/Kolkata") and isSelectable()).assertDoesNotExist()
        ui.onNode(hasText("Asia/Kathmandu") and isSelectable()).performClick()
        ui.runOnIdle { assertEquals(listOf("Asia/Kathmandu"), chosen) }
    }

    @Test
    fun theChoicesLeaveOutFixedOffsetsAndAliases() {
        val zones = timeZoneChoices("Asia/Tokyo", setOf("Asia/Tokyo", "Etc/GMT-9", "SystemV/EST5", "US/Pacific",
            "America/Argentina/Buenos_Aires", "UTC", "GMT"))
        assertEquals(listOf("Asia/Tokyo", "UTC", "America/Argentina/Buenos_Aires"), zones)
        assertEquals(listOf("America/Argentina/Buenos_Aires"), filterTimeZones(zones, "buenos aires"))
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
