package zoo.phone

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import zoo.Row
import zoo.obj

/**
 * 通話のマイクにかける音声処理の設定。Web の `frontend/src/lib/call/call-audio-processing.ts` と同じ項目・既定値。
 * WebView の通話エンジンには保存先がないので、通話開始（rtc.start）と変更時（audio.processing）に毎回渡す。
 */
data class CallAudioProcessing(
    /** AI ノイズ除去。"off" か "rnnoise"（軽量）。 */
    val denoise: String = "rnnoise",
    val echoCancellation: Boolean = true,
    /** AI ノイズ除去と重ねると声が劣化しやすいので、既定はオフ。 */
    val noiseSuppression: Boolean = false,
    val autoGainControl: Boolean = true,
) {
    fun toRow(): Row = obj(
        "denoise" to denoise,
        "echoCancellation" to echoCancellation,
        "noiseSuppression" to noiseSuppression,
        "autoGainControl" to autoGainControl,
    )

    companion object {
        val DENOISE_MODES = listOf("off", "rnnoise")

        /** 保存値を検証して埋める。壊れた項目は既定値にする。 */
        fun parse(row: JsonObject?): CallAudioProcessing {
            val defaults = CallAudioProcessing()
            if (row == null) return defaults
            fun flag(key: String, fallback: Boolean) =
                runCatching { row[key]?.jsonPrimitive?.booleanOrNull }.getOrNull() ?: fallback
            val denoise = runCatching { row["denoise"]?.jsonPrimitive?.contentOrNull }.getOrNull()
            return CallAudioProcessing(
                denoise = denoise?.takeIf { it in DENOISE_MODES } ?: defaults.denoise,
                echoCancellation = flag("echoCancellation", defaults.echoCancellation),
                noiseSuppression = flag("noiseSuppression", defaults.noiseSuppression),
                autoGainControl = flag("autoGainControl", defaults.autoGainControl),
            )
        }
    }
}
