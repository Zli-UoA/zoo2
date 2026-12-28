package zoo.android

import zoo.Session
import zoo.android.phone.CallAudio
import zoo.android.phone.CallIntent
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.SettingsEntry
import zoo.android.ui.SettingsGroup
import zoo.phone.CallAudioProcessing
import zoo.phone.DeepFilterStatus
import zoo.phone.PhoneController

private const val CALL_NOISE_SUPPRESSION = "call-noise-suppression"
private const val CALL_ECHO_CANCELLATION = "call-echo-cancellation"
private const val CALL_AUTO_GAIN_CONTROL = "call-auto-gain-control"
private const val CALL_AUDIO_RETRY = "call-audio-retry"
private const val CALL_DEEPFILTER_RETRY = "call-deepfilter-retry"

internal fun callCategory(app: Session, processing: CallAudioProcessing, fullScreenAllowed: Boolean?): AndroidScreen.SettingsDetail {
    val denoise = when (processing.denoise) {
        "rnnoise" -> app.t("call.denoiseRnnoise")
        "deepfilter" -> app.t("call.denoiseDeepFilter")
        else -> app.t("call.denoiseOff")
    }
    return AndroidScreen.SettingsDetail(app.t("call.settingsTab"), listOf(
        SettingsGroup(app.t("settings.scopeDevice"), buildList {
            add(SettingsEntry.Destination("call-audio", app.t("call.audioProcessingTitle"), denoise))
            if (fullScreenAllowed != null) add(SettingsEntry.Destination("incoming-screen", app.t("androidPhone.incomingScreenSettings"),
                if (fullScreenAllowed) app.t("android.settings.allowed") else app.t("android.settings.permissionNeeded")))
        }),
        SettingsGroup(app.t("settings.scopeAccount"), listOf(SettingsEntry.Destination("sip", app.t("sip.title")))),
    ), settingsId = "call")
}

/**
 * 高品質を選んでいるときの案内（取得の進み具合、取得の失敗、エンジンが軽量で代わりをしている理由）。
 * [engineNotices] が false なら（エンジンで使えないことを案内しているとき）、軽量で代わりをしている前提の案内は出さない。
 */
private fun MutableList<SettingsEntry>.addDeepFilterNotices(app: Session, audio: CallAudio, engineNotices: Boolean) {
    val download = audio.download
    when {
        download == null || download.status == DeepFilterStatus.Failed -> {
            // 失敗の文言は「今は軽量で除去しています」と続くので、エンジンで使えないとき（その案内を出している）は再試行だけを出す
            if (engineNotices) add(SettingsEntry.Information("call-deepfilter-failed", app.t("call.denoiseDeepFilterDownloadFailed")))
            if (download != null) add(SettingsEntry.Destination(CALL_DEEPFILTER_RETRY, app.t("call.denoiseDeepFilterRetry")))
        }
        download.status != DeepFilterStatus.Ready -> {
            val percent = "percent" to (download.progress * 100).toInt().coerceIn(0, 100).toString()
            // 「終わるまでは軽量で除去します」は、エンジンで使えないとき（その案内を出している）は言えないので、進み具合だけを出す
            add(SettingsEntry.Information("call-deepfilter-downloading",
                if (engineNotices) app.t("call.denoiseDeepFilterDownloading", percent)
                else app.t("call.denoiseDeepFilterDownloadingOnly", percent)))
        }
        !engineNotices -> {}
        // 取得済みでも初期化に時間がかかると、準備ができるまで軽量で送っている
        audio.denoiseStatus == "loading" ->
            add(SettingsEntry.Information("call-deepfilter-loading", app.t("call.denoiseDeepFilterLoading")))
        audio.denoiseStatus == "fallback" ->
            add(SettingsEntry.Information("call-deepfilter-fallback", app.t("call.denoiseDeepFilterFallback")))
        audio.denoiseStatus == "overloaded" ->
            add(SettingsEntry.Information("call-deepfilter-overloaded", app.t("call.denoiseDeepFilterOverloaded")))
    }
}

/**
 * 通話の音声処理の項目。設定の子画面と、通話中の三点メニューから開くシートで同じものを使う
 * （Web の CallAudioProcessingSwitches と同じ項目と文言）。
 */
internal fun callAudioGroups(app: Session, audio: CallAudio): List<SettingsGroup> {
    val current = audio.processing
    return listOf(
        SettingsGroup(app.t("call.denoiseLabel"), buildList {
            add(SettingsEntry.Choice("call-denoise:off", app.t("call.denoiseOff"), current.denoise == "off"))
            add(SettingsEntry.Choice("call-denoise:rnnoise", app.t("call.denoiseRnnoise"), current.denoise == "rnnoise",
                app.t("call.denoiseDescription")))
            add(SettingsEntry.Choice("call-denoise:deepfilter", app.t("call.denoiseDeepFilter"), current.denoise == "deepfilter",
                app.t("call.denoiseDeepFilterDescription")))
            val unavailable = audio.denoiseStatus == "unavailable" && current.denoise != "off"
            if (unavailable) add(SettingsEntry.Information("call-denoise-unavailable", app.t("call.denoiseUnavailable")))
            // ダウンロードの失敗と再試行は、エンジンで使えるかとは別に出す（軽量も使えない端末でも、取り直せるように）
            if (current.denoise == "deepfilter") addDeepFilterNotices(app, audio, engineNotices = !unavailable)
            // 通話中の変更を反映できなかったら知らせ、同じ設定をもう一度反映できるようにする
            if (audio.failed) {
                add(SettingsEntry.Information("call-audio-failed",
                    app.t(if (audio.unconfirmed) "call.audioProcessingUnconfirmed" else "call.audioProcessingFailed")))
                add(SettingsEntry.Destination(CALL_AUDIO_RETRY, app.t("call.audioProcessingRetry")))
            }
        }),
        SettingsGroup("", listOf(
            SettingsEntry.Toggle(CALL_NOISE_SUPPRESSION, app.t("call.noiseSuppressionLabel"), current.noiseSuppression),
            SettingsEntry.Toggle(CALL_ECHO_CANCELLATION, app.t("call.echoCancellationLabel"), current.echoCancellation),
            SettingsEntry.Toggle(CALL_AUTO_GAIN_CONTROL, app.t("call.autoGainControlLabel"), current.autoGainControl),
        ), description = app.t("call.audioProcessingHint")),
    )
}

internal fun AndroidUiAction.callSetting(): CallIntent? = when (this) {
    is AndroidUiAction.Toggle -> when (id) {
        CALL_NOISE_SUPPRESSION, CALL_ECHO_CANCELLATION, CALL_AUTO_GAIN_CONTROL -> CallIntent.Audio(id, value)
        else -> null
    }
    is AndroidUiAction.OpenSetting -> when {
        id in setOf("call-audio", "incoming-screen", "sip") -> CallIntent.Setting(id)
        id == CALL_AUDIO_RETRY || id == CALL_DEEPFILTER_RETRY || id.startsWith("call-denoise:") -> CallIntent.Audio(id)
        else -> null
    }
    else -> null
}

internal fun PhoneController.applyCallAudio(intent: CallIntent.Audio) {
    val current = audioProcessing
    when (intent.id) {
        CALL_AUDIO_RETRY -> retryAudioProcessing()
        CALL_DEEPFILTER_RETRY -> if (current.denoise == "deepfilter" && deepFilter?.state?.status == DeepFilterStatus.Failed)
            deepFilter?.ensure()
        CALL_NOISE_SUPPRESSION -> updateAudioProcessing(current.copy(noiseSuppression = intent.value ?: return))
        CALL_ECHO_CANCELLATION -> updateAudioProcessing(current.copy(echoCancellation = intent.value ?: return))
        CALL_AUTO_GAIN_CONTROL -> updateAudioProcessing(current.copy(autoGainControl = intent.value ?: return))
        else -> intent.id.removePrefix("call-denoise:").takeIf { it in CallAudioProcessing.DENOISE_MODES }
            ?.let { updateAudioProcessing(current.copy(denoise = it)) }
    }
}
