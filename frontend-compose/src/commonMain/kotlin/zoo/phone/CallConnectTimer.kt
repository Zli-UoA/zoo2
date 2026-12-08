package zoo.phone

import kotlinx.serialization.json.*
import zoo.Row

/**
 * `POST /api/telemetry` の `call_connect` に送る値（Web の `CallConnectReport` と同じ）。時間はミリ秒。
 * IP・ユーザー ID・session ID は持たない。
 */
data class CallConnectReport(
    val mode: String,
    val outcome: String,
    val mediaMs: Long? = null,
    val roomStateMs: Long? = null,
    val connectedMs: Long? = null,
    val peers: Int? = null,
    val candidateType: String? = null,
) {
    /** 送る本文。値がないものは省く。 */
    fun toTelemetryBody(platform: String = "android"): Row = buildJsonObject {
        putJsonArray("events") {
            addJsonObject {
                put("kind", "call_connect")
                put("platform", platform)
                put("mode", mode)
                put("outcome", outcome)
                mediaMs?.let { put("media_ms", it) }
                roomStateMs?.let { put("room_state_ms", it) }
                connectedMs?.let { put("connected_ms", it) }
                peers?.let { put("peers", it) }
                candidateType?.let { put("candidate_type", it) }
            }
        }
    }
}

private val CANDIDATE_TYPES = setOf("host", "srflx", "prflx", "relay")

/** 音声エンジンが返した candidate の種類を、送れる値にする（知らないものは `unknown`）。 */
fun callCandidateType(value: String?): String = value?.takeIf { it in CANDIDATE_TYPES } ?: "unknown"

/**
 * 入室 1 回について、入室の操作から最初の相手とつながるまでを測る（Web の `frontend/src/lib/call/connect-timing.ts` と同じ決まり）。
 * 送る値は `connected`・`failed`・`abandon` が返す。null なら送らない。1 入室で返すのは 1 回だけ。
 *
 * - `room_state` の時点で自分しかいない入室は送らない（相手が来るまでの待ちが混ざるため）。
 * - SFU の部屋と、つながる前に SFU へ切り替わった入室は送らない（つながったことを知る口がまだない）。[cancel]
 * - 通話全体がつながる前に失敗して終わったら `failed`（相手 1 人の接続の失敗では終えない）。
 * - つながる前に抜けたら `abandoned`。`room_state` の前に抜けたら、送らずに終える。
 */
class CallConnectTimer(private val now: () -> Long) {
    private var startedAt: Long? = null
    private var mediaAt: Long? = null
    private var roomStateAt: Long? = null
    private var peers = 0
    private var done = true

    /** 入室の操作。前の入室の測定は、送らずに捨てる。 */
    fun start() {
        startedAt = now(); mediaAt = null; roomStateAt = null; peers = 0; done = false
    }

    /** マイクが取れた。 */
    fun media() {
        if (done || mediaAt != null) return
        mediaAt = now()
    }

    /** `room_state` が届いた。`peers` は自分以外の人数。 */
    fun roomState(peers: Int, mode: String) {
        if (done || roomStateAt != null) return
        roomStateAt = now()
        this.peers = peers
        if (peers <= 0 || mode != "mesh") done = true
    }

    /** 最初の相手と `connected` になった。経路の種類は呼び出し側が後から足す。 */
    fun connected(): CallConnectReport? = finish("connected")

    /** つながる前に失敗した。 */
    fun failed(): CallConnectReport? = finish("failed")

    /** つながる前に抜けた。`room_state` の前なら、送らずに計測を終える（後から `room_state` が来ても何もしない）。 */
    fun abandon(): CallConnectReport? {
        if (roomStateAt == null) { done = true; return null }
        return finish("abandoned")
    }

    /** 送らずに計測を終える（つながる前に SFU へ切り替わったときなど）。 */
    fun cancel() { done = true }

    private fun finish(outcome: String): CallConnectReport? {
        val start = startedAt ?: return null
        val roomState = roomStateAt ?: return null
        if (done) return null
        done = true
        return CallConnectReport(
            mode = "mesh",
            outcome = outcome,
            mediaMs = mediaAt?.let { it - start },
            roomStateMs = roomState - start,
            connectedMs = if (outcome == "connected") now() - roomState else null,
            peers = peers,
        )
    }
}
