package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.phone.CallPeerStats

data class CallPeer(
    val name: String,
    val state: String?,
    val muted: Boolean = false,
    /** 通信状況のシートを開いている間だけ入る（WebView の音声エンジンが 2 秒ごとに集計する）。 */
    val stats: CallPeerStats? = null,
    /** false なら測れない（SFU に移ってメッシュの接続がない）ので、品質と数値の行を出さない。 */
    val measured: Boolean = true,
)

/** 通信状況（Web の CallStatusPanel と同じ項目）。IP・mDNS 名・TURN の URL は持たない。 */
data class CallConnection(
    val serverConnected: Boolean,
    val peers: List<CallPeer>,
    val callConnected: Boolean = serverConnected,
    val micTrackState: String? = null,
    /** 最後に heartbeat が成功してからの秒数。まだなければ null。 */
    val heartbeatAgeSeconds: Long? = null,
    val heartbeatFailures: Int = 0,
    /** `stun`・`turn`・`turns`。 */
    val iceServerKinds: List<String> = emptyList(),
    val videoQuality: String? = null,
)

data class CallInviteOption(val id: String, val name: String)
data class CallInvites(
    val candidates: List<CallInviteOption>,
    val pending: List<CallInviteOption>,
    val slots: Int,
    val busy: Boolean,
    val error: Boolean,
)
