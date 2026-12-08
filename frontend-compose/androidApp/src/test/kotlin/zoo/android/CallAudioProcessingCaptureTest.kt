package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import java.io.File
import java.time.Duration
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidScreens
import zoo.android.ui.AudioProcessingSheetContent
import zoo.android.ui.SettingsEntry
import zoo.android.ui.SettingsGroup

/**
 * 通話の音声処理を、設定の子画面と、通話中の三点メニューから開くシートで描く。
 * キャプチャを `build/reports/ui` に残す（PR の確認用。画像の差分判定はしない）。
 * Robolectric ではシート（別の窓）を描けないので、シートの中身を通話画面の下端に重ねて描く。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xxhdpi", manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CallAudioProcessingCaptureTest {
    private val groups = listOf(
        SettingsGroup("AI ノイズ除去", listOf(
            SettingsEntry.Choice("call-denoise:off", "オフ", false),
            SettingsEntry.Choice("call-denoise:rnnoise", "軽量（RNNoise）", true,
                "キーボードの音や空調などの雑音を消します。周りの人の話し声は消えません。"),
            SettingsEntry.Choice("call-denoise:deepfilter", "高品質（DeepFilterNet3）", false, DEEPFILTER_DESCRIPTION),
        )),
        SettingsGroup("", listOf(
            SettingsEntry.Toggle("call-noise-suppression", "ノイズ抑制（標準）", false),
            SettingsEntry.Toggle("call-echo-cancellation", "エコー除去", true),
            SettingsEntry.Toggle("call-auto-gain-control", "自動音量調整", true),
            SettingsEntry.Information("call-audio-hint",
                "音楽や楽器を流すときは、AI ノイズ除去・ノイズ抑制・自動音量調整をオフにすると音が自然になります。スピーカーで話すときは、エコー除去をオンのままにしてください。"),
        )),
    )

    /** 通話中の変更を反映できなかったとき。失敗の案内と「もう一度反映する」を出す。 */
    private val failedGroups = listOf(
        groups[0].copy(entries = groups[0].entries + listOf(
            SettingsEntry.Information("call-audio-failed", "音声処理の変更を反映できませんでした。今は変更前の設定で通話しています"),
            SettingsEntry.Destination("call-audio-retry", "もう一度反映する"),
        )),
        groups[1],
    )

    /** 通話中の変更が待ち時間を過ぎ、反映できたか分からないとき。 */
    private val unconfirmedGroups = listOf(
        groups[0].copy(entries = groups[0].entries + listOf(
            SettingsEntry.Information("call-audio-failed", "音声処理の変更を反映できたか確認できませんでした。反映できたら、この表示は消えます"),
            SettingsEntry.Destination("call-audio-retry", "もう一度反映する"),
        )),
        groups[1],
    )

    /** 高品質を選び、ダウンロードしている間。終わるまでは軽量で除去することを知らせる。 */
    private val deepFilterGroups = listOf(
        SettingsGroup("AI ノイズ除去", listOf(
            SettingsEntry.Choice("call-denoise:off", "オフ", false),
            SettingsEntry.Choice("call-denoise:rnnoise", "軽量（RNNoise）", false,
                "キーボードの音や空調などの雑音を消します。周りの人の話し声は消えません。"),
            SettingsEntry.Choice("call-denoise:deepfilter", "高品質（DeepFilterNet3）", true, DEEPFILTER_DESCRIPTION),
            SettingsEntry.Information("call-deepfilter-downloading",
                "高品質のノイズ除去をダウンロードしています（42%）。終わるまでは軽量で除去します"),
        )),
        groups[1],
    )

    /** 高品質のダウンロードに失敗し、軽量も使えない端末。使えない案内と、ダウンロードの再試行を出す。 */
    private val deepFilterUnavailableGroups = listOf(
        deepFilterGroups[0].copy(entries = deepFilterGroups[0].entries.dropLast(1) + listOf(
            SettingsEntry.Information("call-denoise-unavailable", "この環境では AI ノイズ除去を使えません"),
            SettingsEntry.Destination("call-deepfilter-retry", "もう一度ダウンロードする"),
        )),
        groups[1],
    )

    /** 取得済みの高品質の初期化に時間がかかり、準備ができるまで軽量で送っている間。 */
    private val deepFilterLoadingGroups = listOf(
        deepFilterGroups[0].copy(entries = deepFilterGroups[0].entries.dropLast(1) + listOf(
            SettingsEntry.Information("call-deepfilter-loading", "高品質のノイズ除去を準備しています。準備ができるまでは軽量で除去します"),
        )),
        groups[1],
    )

    /** 軽量も使えない端末で、高品質のダウンロードをやり直している間。進み具合だけを出す。 */
    private val deepFilterUnavailableDownloadingGroups = listOf(
        deepFilterGroups[0].copy(entries = deepFilterGroups[0].entries.dropLast(1) + listOf(
            SettingsEntry.Information("call-denoise-unavailable", "この環境では AI ノイズ除去を使えません"),
            SettingsEntry.Information("call-deepfilter-downloading", "高品質のノイズ除去をダウンロードしています（42%）"),
        )),
        groups[1],
    )

    private fun capture(dark: Boolean, inCall: Boolean, variant: String = "default") {
        val groups = when (variant) {
            "failed" -> failedGroups
            "unconfirmed" -> unconfirmedGroups
            "deepfilter", "deepfilter-in-call" -> deepFilterGroups
            "deepfilter-loading" -> deepFilterLoadingGroups
            "deepfilter-unavailable" -> deepFilterUnavailableGroups
            "deepfilter-unavailable-downloading" -> deepFilterUnavailableDownloadingGroups
            else -> groups
        }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val screen = if (inCall) AndroidScreen.Call("Alice", incoming = false, active = true, hasUser = true, audioProcessing = groups)
            else AndroidScreen.SettingsDetail("音声処理", groups)
        activity.setContent {
            AndroidScreens(screen, dark = dark, foreground = true, dispatch = {}, photo = { _, _ -> })
            if (inCall) {
                val colors = AndroidColors(dark)
                // アプリの画面（AndroidShell）と同じ色の割り当て
                val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
                    primary = colors.accent, onPrimary = Color.Black, background = colors.background,
                    surface = colors.background, onSurface = colors.foreground, surfaceVariant = colors.quietSurface,
                    onSurfaceVariant = colors.secondary, outline = colors.inputHint, outlineVariant = colors.inputBoundary,
                )
                MaterialTheme(colorScheme = scheme) {
                    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.32f)), contentAlignment = Alignment.BottomCenter) {
                        Box(Modifier.fillMaxWidth().background(colors.background, RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)).padding(top = 24.dp)) {
                            AudioProcessingSheetContent(groups, colors, {}, {})
                        }
                    }
                }
            }
        }
        val view = activity.window.decorView
        val width = activity.resources.displayMetrics.widthPixels
        val height = activity.resources.displayMetrics.heightPixels
        val mainLooper = shadowOf(Looper.getMainLooper())
        repeat(5) {
            view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            view.layout(0, 0, width, height)
            mainLooper.idleFor(Duration.ofMillis(32))
        }
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(bitmap))
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        val name = if (variant != "default") variant else if (inCall) "in-call" else "settings"
        val file = File(directory, "call-audio-$name-${if (dark) "dark" else "light"}.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)
    }

    @Test fun settingsLight() = capture(dark = false, inCall = false)
    @Test fun settingsDark() = capture(dark = true, inCall = false)
    @Test fun inCallLight() = capture(dark = false, inCall = true)
    @Test fun inCallDark() = capture(dark = true, inCall = true)
    @Test fun failedLight() = capture(dark = false, inCall = true, variant = "failed")
    @Test fun failedDark() = capture(dark = true, inCall = true, variant = "failed")
    @Test fun deepFilterLight() = capture(dark = false, inCall = false, variant = "deepfilter")
    @Test fun deepFilterDark() = capture(dark = true, inCall = false, variant = "deepfilter")
    @Test fun deepFilterInCallLight() = capture(dark = false, inCall = true, variant = "deepfilter-in-call")
    @Test fun deepFilterLoadingInCallLight() = capture(dark = false, inCall = true, variant = "deepfilter-loading")
    @Test fun deepFilterUnavailableInCallLight() = capture(dark = false, inCall = true, variant = "deepfilter-unavailable")
    @Test fun deepFilterUnavailableDownloadingInCallLight() = capture(dark = false, inCall = true, variant = "deepfilter-unavailable-downloading")
    @Test fun unconfirmedLight() = capture(dark = false, inCall = true, variant = "unconfirmed")
}

private const val DEEPFILTER_DESCRIPTION =
    "高品質は声がより自然に残りますが、端末の負荷が大きく、初回に約 10MB をダウンロードします。"
