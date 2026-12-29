package zoo.phone

import kotlin.time.TimeMark
import zoo.Row
import zoo.obj

/** No credentials are stored in UI state, saved state, notification extras or caches. */
data class PhoneCall(
    val id: String,
    val kind: String,
    val target: String,
    val label: String,
    val status: String,
    val peer: String = "",
    val muted: Boolean = false,
    val speaker: Boolean = false,
    val peerUserId: String? = null,
    val channelLabel: String = "",
    val connectedAt: TimeMark? = null,
    val muteRequested: Boolean? = null,
    val muteUnconfirmed: Boolean = false,
    val muteFailed: Boolean = false,
    val speakerRequested: Boolean? = null,
    val speakerFailed: Boolean = false,
) {
    val presentationLabel: String
        get() = if (status == "incoming" && channelLabel.isNotBlank()) "$label · #$channelLabel" else label
}
/**
 * 通信状況（docs/android.md）の、相手ごとの音声接続の値。WebView の音声エンジンが Web と同じ式で集計する。
 * IP・mDNS 名・TURN の URL・SDP は持たない。
 */
data class CallPeerStats(
    val connectionState: String,
    val iceState: String,
    val candidateType: String?,
    val rttMs: Double?,
    val lossRatio: Double?,
    val jitterMs: Double?,
    val inboundKbps: Double?,
    val outboundKbps: Double?,
    val outboundLossRatio: Double? = null,
)
data class SipRegistration(val lineId: String? = null, val status: String = "offline")
interface PhoneMedia {
    suspend fun command(method: String, payload: Row = obj())
    fun close()
}
interface PhoneTelecom {
    suspend fun outgoing(call: PhoneCall)
    fun incoming(call: PhoneCall)
    suspend fun startAudio(id: String)
    fun ended(id: String)
    fun speaker(id: String, enabled: Boolean)
}
