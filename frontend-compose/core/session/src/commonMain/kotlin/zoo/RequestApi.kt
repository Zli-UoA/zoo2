package zoo

import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import kotlinx.serialization.json.*

val Headers.prohibitsStorage: Boolean get() = getAll(HttpHeaders.CacheControl).orEmpty().any { line ->
    line.split(',').any { it.substringBefore('=').trim().equals("no-store", ignoreCase = true) }
}

class ApiException(val status: Int, val body: JsonObject? = null) : Exception("HTTP $status")

private const val THREAD_JOIN_REQUIRED_CODE = "THREAD_JOIN_REQUIRED"
private const val THREAD_JOIN_REQUIRED_MESSAGE = "Join the thread before replying"

/**
 * 参加行があるスレッドへ、未参加・退出済みのまま返信したときの 403（backend の `create_message_impl`）。
 * 参加すれば同じ返信を送れる。投稿権限がないなど、ほかの 403 は含まない。`code` を優先し、`code` が
 * ない応答（コードを返す前のサーバー）だけ、本文で判定する。
 */
val ApiException.requiresThreadJoin: Boolean
    get() {
        if (status != 403) return false
        val code = (body?.get("code") as? JsonPrimitive)?.contentOrNull
        if (code != null) return code == THREAD_JOIN_REQUIRED_CODE
        val message = (body?.get("error") as? JsonPrimitive)?.contentOrNull
        return message?.contains(THREAD_JOIN_REQUIRED_MESSAGE) == true
    }

private const val CHANNEL_JOIN_REQUIRED_CODE = "CHANNEL_JOIN_REQUIRED"

/** 公開チャンネルのメンバーでない人がスレッドへ返信したときの 403。先にチャンネルへ参加すれば送れる。 */
val ApiException.requiresChannelJoin: Boolean
    get() = status == 403 && (body?.get("code") as? JsonPrimitive)?.contentOrNull == CHANNEL_JOIN_REQUIRED_CODE

/** 通信の呼び出し側で共有する契約。認証情報は要求ごとに解決する。 */
interface RequestApi {
    val config: Config
    val platform: Platform

    suspend fun request(
        path: String,
        method: String = "GET",
        body: JsonElement? = null,
        /** 追加のヘッダー（E2EE の直前の再認証の `X-Zoo-Reauth` など）。 */
        extraHeaders: Map<String, String> = emptyMap(),
        /**
         * 認証ヘッダーを得たあと、HTTP の要求を始める直前に呼ぶ。ここで投げると要求は送らない（送ったかどうかを呼び出し側が区別するため）。
         */
        beforeSend: (suspend () -> Unit)? = null,
        /** 条件付きGET。`If-None-Match` を送り、304 は失敗にせず `JsonNull` で返す。 */
        ifNoneMatch: String? = null,
        onNoStore: (() -> Unit)? = null,
        /** 応答のステータスと ETag を受け取る。 */
        onResponse: ((status: Int, etag: String?) -> Unit)? = null,
        /** この要求だけの上限（ミリ秒）。null ならクライアントの既定（Android は 120 秒）。超えると失敗として投げる。 */
        timeoutMillis: Long? = null,
    ): JsonElement
    /**
     * Audio-call signaling is a call-owned stream, independent of screen visibility. `sfu=1`: the engine can move to the SFU (docs/calls-sfu.md).
     * `video=1`: the engine can carry mesh video (docs/calls.md「ビデオと画面共有」).
     */
    suspend fun streamCall(channelId: String, sessionId: String, event: suspend (String, Row) -> Unit, video: Boolean = false)
    suspend fun streamPhone(sessionId: String, event: suspend (String, Row) -> Unit)
    /**
     * 署名付きの URL（S3 の presign）に `bytes` を PUT する。認証ヘッダーは付けない（S3 に渡さないため）。
     * 暗号化した添付（#364）の暗号文を上げるのに使う。
     */
    suspend fun putBytes(url: String, bytes: ByteArray, contentType: String)
    /** Content-Length がない場合も、プレビューの上限を超えた時点で読み込みを止める。 */
    suspend fun getBytes(url: String, maxBytes: Long): ByteArray
    /** 署名付きの URL（S3 の presign）から取得する。認証ヘッダーは付けない。 */
    suspend fun getBytes(url: String): ByteArray
}
