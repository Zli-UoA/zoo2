package zoo

import electric4k.*
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.client.plugins.timeout
import io.ktor.utils.io.readRemaining
import io.ktor.utils.io.readUTF8Line
import kotlinx.io.readByteArray
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource

class ApiException(val status: Int, val body: JsonObject? = null) : Exception("HTTP $status")

internal fun Throwable.deniesChannelShapeAccess(): Boolean =
    this is ShapeHttpException && status in setOf(403, 404, 410)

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

/** REST is the only write path. Authentication is resolved again for every request. */
class ZooApi(val config: Config, val platform: Platform, private val http: HttpClient) {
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
    ): JsonElement {
        val decoding = platform.dataDispatcher ?: EmptyCoroutineContext
        // 権限を再確認する beforeSend と送信の間に、本文の変換や別スレッドの待ちを挟まない。
        val encoded = body?.let { withContext(decoding) { it.toString() } }
        val auth = platform.headers() + extraHeaders
        beforeSend?.invoke()
        val (response, raw) =
            try {
                val result =
                    http.request(endpoint(config.apiBaseUrl, path)) {
                        this.method = HttpMethod.parse(method)
                        headers {
                            auth.forEach { (key, value) -> append(key, value) }
                            if (ifNoneMatch != null) append("If-None-Match", ifNoneMatch)
                        }
                        if (encoded != null) {
                            contentType(ContentType.Application.Json)
                            setBody(encoded)
                        }
                    }
                result to withContext(decoding) { result.bodyAsText() }
            } catch (failure: Throwable) {
                // Wasm fetch rejects with kotlin.Error. Feature effects catch Exception;
                // letting an Error escape cancels the composition before cached rows paint.
                if (failure is Exception) throw failure
                throw IllegalStateException("HTTP transport failed", failure)
            }
        if (onNoStore != null && response.headers.getAll(HttpHeaders.CacheControl).orEmpty().any { line ->
                line.split(',').any { it.substringBefore('=').trim().equals("no-store", ignoreCase = true) }
            }) onNoStore()
        onResponse?.invoke(response.status.value, response.headers["ETag"])
        if (response.status.value == 304 && ifNoneMatch != null) return JsonNull
        if (response.status.value !in 200..299)
            throw ApiException(
                response.status.value,
                try {
                    withContext(decoding) { json.parseToJsonElement(raw) as? JsonObject }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                },
            )
        return withContext(decoding) { if (raw.isBlank()) JsonNull else json.parseToJsonElement(raw) }
    }

    /**
     * Audio-call signaling is a call-owned stream, independent of screen visibility. `sfu=1`: the engine can move to the SFU (docs/calls-sfu.md).
     * `video=1`: the engine can carry mesh video (docs/calls.md「ビデオと画面共有」).
     */
    suspend fun streamCall(channelId: String, sessionId: String, event: suspend (String, Row) -> Unit, video: Boolean = false) =
        streamEvents("/api/channels/${channelId.encodeURLPathPart()}/call/stream", HttpMethod.Get,
            mapOf("session_id" to sessionId, "sfu" to "1") + (if (video) mapOf("video" to "1") else emptyMap()), event)
    suspend fun streamPhone(sessionId: String, event: suspend (String, Row) -> Unit) =
        streamEvents("/api/phone/sessions/${sessionId.encodeURLPathPart()}/stream", HttpMethod.Post, emptyMap(), event)
    private suspend fun streamEvents(path: String, method: HttpMethod, parameters: Map<String, String>, event: suspend (String, Row) -> Unit) {
        val auth = platform.headers()
        http.prepareRequest(endpoint(config.apiBaseUrl, path)) {
            this.method = method
            parameters.forEach { (key, value) -> parameter(key, value) }
            headers { auth.forEach { (key, value) -> append(key, value) } }
            timeout {
                requestTimeoutMillis = io.ktor.client.plugins.HttpTimeoutConfig.INFINITE_TIMEOUT_MS
                socketTimeoutMillis = 45_000
            }
        }.execute { response ->
            if (response.status.value !in 200..299) throw ApiException(response.status.value)
            val source = response.bodyAsChannel()
            var name = "message"
            val data = StringBuilder()
            while (true) {
                val line = source.readUTF8Line(65_536) ?: break
                if (line.isEmpty()) {
                    if (data.isNotEmpty()) {
                        val row = withContext(platform.dataDispatcher ?: EmptyCoroutineContext) {
                            json.parseToJsonElement(data.toString()).jsonObject
                        }
                        event(name, row)
                    }
                    name = "message"; data.clear()
                } else if (line.startsWith("event:")) name = line.substringAfter(':').trim()
                else if (line.startsWith("data:")) {
                    if (data.isNotEmpty()) data.append('\n')
                    data.append(line.substringAfter(':').trimStart())
                    check(data.length <= 65_536) { "Call event too large" }
                }
            }
        }
    }

    /**
     * 署名付きの URL（S3 の presign）に `bytes` を PUT する。認証ヘッダーは付けない（S3 に渡さないため）。
     * 暗号化した添付（#364）の暗号文を上げるのに使う。
     */
    suspend fun putBytes(url: String, bytes: ByteArray, contentType: String) {
        val response =
            http.request(url) {
                method = HttpMethod.Put
                setBody(io.ktor.http.content.ByteArrayContent(bytes, ContentType.parse(contentType)))
            }
        if (response.status.value !in 200..299) throw ApiException(response.status.value)
    }

    /** Content-Length がない場合も、プレビューの上限を超えた時点で読み込みを止める。 */
    suspend fun getBytes(url: String, maxBytes: Long): ByteArray =
        http.prepareGet(url).execute { response ->
            if (response.status.value !in 200..299) throw ApiException(response.status.value)
            require((response.contentLength() ?: 0) <= maxBytes)
            response.bodyAsChannel().readRemaining(maxBytes + 1).readByteArray().also {
                require(it.size <= maxBytes)
            }
        }

    /** 署名付きの URL（S3 の presign）から取得する。認証ヘッダーは付けない。 */
    suspend fun getBytes(url: String): ByteArray {
        val response = http.request(url) { method = HttpMethod.Get }
        if (response.status.value !in 200..299) throw ApiException(response.status.value)
        return response.readRawBytes()
    }
}

/** 1 回の subset snapshot で取る行数と、オフライン用の控えの行数。Web の `MESSAGE_PAGE_SIZE` と揃える。 */
const val MESSAGE_PAGE_SIZE = 50
private const val INITIAL_MESSAGE_PAGE_IDLE_TIMEOUT_MILLIS = 30_000L
/** 先読みで 1 チャンネルの最新ページ（と控えの書き込み）を待つ上限。 */
private const val PREFETCH_PAGE_TIMEOUT_MILLIS = 12_000L
/** 保存した控えがこれより古く、未読があるチャンネルは、先読みで取り直す。 */
internal val PREFETCH_STALE_AFTER = 60.seconds

sealed interface UnreadWindowResult {
    data object Unavailable : UnreadWindowResult
}

/** Stable message ID and actual lazy-list offset; neither contains display text. */
data class ConversationViewport(val messageId: String?, val offset: Int, val followTail: Boolean)

/** A contiguous history range opened at a message or at the first unread boundary. */
data class MessageHistoryWindow internal constructor(
    val cursor: String?,
    val scope: PageScope,
    internal val anchor: Pair<String, String>,
    internal val readerId: String?,
    internal val olderCursor: Pair<String, String>?,
    internal val newerCursor: Pair<String, String>?,
    internal val records: Map<String, Row>,
    internal val unreadKeys: Set<String> = emptySet(),
    internal val snapshots: Map<String, SnapshotMetadata> = emptyMap(),
    private val restoredTarget: String? = null,
    val threadRoot: Row? = null,
    val replyHistoryGeneration: Long = 0,
) : UnreadWindowResult {
    val rows: List<Row> = records.values.toList()
    val isUnread: Boolean get() = readerId != null
    val hasOlder: Boolean get() = olderCursor != null
    val hasNewer: Boolean get() = newerCursor != null
    val targetId: String? = restoredTarget ?: if (readerId == null) anchor.second else records.entries.firstOrNull { (key, row) ->
        key in unreadKeys && row.text("user_id") != readerId
    }?.value?.text("id")

    val displayPage: PageState get() = PageState(loaded = true, hasOlder = hasOlder,
        oldest = rows.firstOrNull()?.let { it.text("created_at") to it.text("id") })

    fun belongsToReader(userId: String) = readerId == userId

    fun belongsToScope(): Boolean {
        val parent = (scope as? PageScope.Replies)?.rootId.orEmpty()
        return rows.all { it.text("parent_id") == parent && !it.present("deleted_at") }
    }

    internal fun append(records: Map<String, Row>, next: Pair<String, String>?, metadata: SnapshotMetadata): MessageHistoryWindow =
        copy(records = this.records + records, newerCursor = next, snapshots = snapshots + records.keys.associateWith { metadata },
            unreadKeys = if (isUnread) unreadKeys + records.keys else unreadKeys)

    internal fun applyChanges(batch: JsonArray): MessageHistoryWindow {
        val edits = batch.filter { change ->
            val metadata = snapshots[change.jsonObject.text("key")] ?: return@filter true
            !historyChangeInSnapshot(change, metadata)
        }
        val amended = applyHistoryChanges(records, JsonArray(edits))
        return if (amended === records) this else copy(records = amended)
    }
}

/** A bounded slice of a displayed history, with the tuple cursors needed on either side. */
fun MessageHistoryWindow.encodeDisplayHistory(viewportId: String? = null, threadRoot: Row? = null): String {
    val ordered = records.entries.toList()
    val center = ordered.indexOfFirst { it.value.text("id") == viewportId }.takeIf { it >= 0 }
        ?: ordered.indexOfFirst { it.value.text("id") == targetId }.coerceAtLeast(0)
    val start = (center - MESSAGE_PAGE_SIZE / 2).coerceIn(0, (ordered.size - MESSAGE_PAGE_SIZE).coerceAtLeast(0))
    val retained = ordered.drop(start).take(MESSAGE_PAGE_SIZE)
    fun Row.cursor() = text("created_at") to text("id")
    val root = threadRoot?.takeIf {
        it.text("id") == (scope as? PageScope.Replies)?.rootId &&
            it.text("parent_id").isEmpty() && !it.present("deleted_at")
    }
    return buildJsonObject {
        // Keep the parent in rows so it passes through the same projection and
        // reverse member index as the replies.
        put("rows", JsonArray(listOfNotNull(root) + retained.map { it.value }))
        put("history", buildJsonObject {
            fun tuple(name: String, cursor: Pair<String, String>?) {
                cursor?.let { put(name, JsonArray(listOf(JsonPrimitive(it.first), JsonPrimitive(it.second)))) }
            }
            tuple("anchor", anchor)
            tuple("before", if (start > 0) retained.first().value.cursor() else olderCursor)
            tuple("after", if (start + retained.size < ordered.size) retained.last().value.cursor() else newerCursor)
            put("keys", JsonArray(retained.map { JsonPrimitive(it.key) }))
            targetId?.let { put("target", it) }
            cursor?.let { put("cursor", it) }
            readerId?.let { put("reader", it) }
            (scope as? PageScope.Replies)?.rootId?.let { put("parent", it) }
            put("unread", JsonArray(retained.filter { it.key in unreadKeys }.map { JsonPrimitive(it.key) }))
        })
    }.toString()
}

fun decodeDisplayHistory(raw: String): MessageHistoryWindow? = runCatching {
    val body = json.parseToJsonElement(raw).jsonObject
    val history = body.getValue("history").jsonObject
    fun tuple(name: String): Pair<String, String>? = history[name]?.jsonArray?.let {
        require(it.size == 2)
        it[0].jsonPrimitive.content to it[1].jsonPrimitive.content
    }
    val parent = history.text("parent")
    val allRows = body.getValue("rows").jsonArray
    val root = allRows.firstOrNull()?.jsonObject?.takeIf {
        parent.isNotEmpty() && it.text("id") == parent &&
            it.text("parent_id").isEmpty() && !it.present("deleted_at")
    }
    val rows = if (root == null) allRows else allRows.drop(1)
    val keys = history.getValue("keys").jsonArray
    require(rows.size == keys.size && rows.size <= MESSAGE_PAGE_SIZE)
    val records = keys.zip(rows).associate { (key, row) -> key.jsonPrimitive.content to row.jsonObject }
    require(records.size == rows.size)
    val target = history.text("target").takeIf(String::isNotEmpty)
    MessageHistoryWindow(
        history.text("cursor").takeIf(String::isNotEmpty),
        parent.takeIf(String::isNotEmpty)?.let(PageScope::Replies) ?: PageScope.Main,
        requireNotNull(tuple("anchor")),
        history.text("reader").takeIf(String::isNotEmpty), tuple("before"), tuple("after"), records,
        history.getValue("unread").jsonArray.map { it.jsonPrimitive.content }.toSet(),
        restoredTarget = target,
        threadRoot = root,
    )
}.getOrNull()

/** Use a confirmed page containing the requested message until its range can be checked online. */
fun focusFromCachedPage(raw: String, parentId: String?, targetId: String): String? {
    val (saved, page) = decodeCachedMessagePage(raw)
    val root = if (parentId == null) null else saved.firstOrNull()?.takeIf { it.text("id") == parentId } ?: return null
    val rows = saved.filter { it.text("parent_id") == parentId.orEmpty() && !it.present("deleted_at") }
        .sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
    val target = rows.firstOrNull { it.text("id") == targetId } ?: return null
    val anchor = target.text("created_at") to targetId
    val older = page?.oldest?.takeIf { page.hasOlder }
    val scope = parentId?.let(PageScope::Replies) ?: PageScope.Main
    return MessageHistoryWindow(null, scope, anchor, null, older, null,
        rows.associateBy { it.text("id") }).encodeDisplayHistory(threadRoot = root)
}

private fun applyHistoryChanges(records: Map<String, Row>, batch: JsonArray): Map<String, Row> {
    var amended: MutableMap<String, Row>? = null
    for (message in batch) {
        val change = message.jsonObject
        val key = change.text("key")
        val row = (amended ?: records)[key] ?: continue
        val operation = change["headers"]?.jsonObject?.text("operation")
        val changed = when (operation) {
            "delete" -> null
            "insert", "update" -> {
                val value = change["value"] as? JsonObject ?: continue
                JsonObject(row + value).takeUnless { it.present("deleted_at") }
            }
            else -> continue
        }
        val target = amended ?: records.toMutableMap().also { amended = it }
        if (changed == null) target.remove(key) else target[key] = changed
    }
    return amended ?: records
}

private fun historyChangeInSnapshot(change: JsonElement, metadata: SnapshotMetadata): Boolean {
    val txids = change.jsonObject["headers"]?.jsonObject?.get("txids") as? JsonArray
    val xmax = metadata.xmax.toULong()
    // Electric may transmit 32-bit transaction IDs. Normalize against the snapshot epoch.
    val delta = txids.orEmpty().mapNotNull {
        it.jsonPrimitive.content.toULongOrNull()?.let { xid -> (xid - xmax).toUInt().toInt().toLong() }
    }.maxOrNull() ?: return false
    if (delta >= 0L) return false
    return (-delta).toULong() > xmax || isVisibleInSnapshot(xmax - (-delta).toULong(), metadata)
}

/** on-demand の messages で、1 ページずつ読む範囲。 */
sealed interface PageScope {
    /** チャンネル直下（`parent_id IS NULL`）。 */
    data object Main : PageScope

    /** `rootId` への返信。 */
    data class Replies(val rootId: String) : PageScope
}

/**
 * 範囲ごとの読み込み状態。`loaded` は最初のページが画面の行に反映済みであること、`hasOlder` は直前のページが
 * 満杯（= まだ古い行があるかもしれない）であること。
 */
data class PageState(
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val hasOlder: Boolean = false,
    /** 取得済みの範囲の古い端（`created_at` と `id`）。 */
    val oldest: Pair<String, String>? = null,
)

/**
 * 1 回の反映を終えた時点の会話。確定行に楽観更新を混ぜず、表示する行とページの端を同時に渡す。
 * revision は行と表示範囲の版。ページの通信中フラグだけが変わるときは、本文を変換し直さない。
 */
class MessageBatch internal constructor(
    val generation: Int,
    val revision: Long,
    val confirmed: List<Row>,
    val rows: List<Row>,
    val pages: Map<PageScope, PageState>,
    val cachedMainPage: PageState?,
    internal val pending: Map<String, Row?>,
)

private fun mergePending(rows: List<Row>, pending: Map<String, Row?>): List<Row> {
    if (pending.isEmpty()) return rows
    val merged = rows.associateByTo(linkedMapOf(), ::rowKey)
    pending.forEach { (key, row) ->
        if (row == null) merged.remove(key) else merged[key] = row
    }
    return merged.values.toList()
}

/** `created_at` の降順に、同じ時刻でも順序が決まるよう `id` を足した並び。 */
/**
 * 再接続のあと、今の接続の応答で追いついたか。追いついた応答（200 の up-to-date・204）は `lastSyncedAt` を進めるので、
 * 再接続を始めたときの値（[syncedBefore]）から進み、追いついた位置（offset）までの行を受け入れていれば確定する。
 * 再接続の前に受け取った応答の行が、遅れて受け入れられても、`lastSyncedAt` は進まないので確定しない。
 */
internal fun reconnectAnswered(status: StreamStatus, syncedBefore: Long?, acceptedOffset: String?): Boolean =
    status.lastSyncedAt != null && status.lastSyncedAt != syncedBefore &&
        !status.paused && status.error == null && status.isUpToDate && status.offset == acceptedOffset

/** 呼ぶたびに前より大きい値を返す時計（同じミリ秒に呼んでも 1 ずつ進める）。 */
internal fun strictlyIncreasing(clock: () -> Long): () -> Long {
    val last = MutableStateFlow(Long.MIN_VALUE)
    return { val now = clock(); last.updateAndGet { maxOf(it + 1, now) } }
}

internal fun compareNewestFirst(a: Row, b: Row): Int {
    val byTime = b.text("created_at").compareTo(a.text("created_at"))
    return if (byTime != 0) byTime else b.text("id").compareTo(a.text("id"))
}

/** オフライン用の控えに残す行: チャンネル直下で、削除されていない最新のページ。 */
internal fun feedCacheRows(rows: List<Row>, limit: Int = MESSAGE_PAGE_SIZE): List<Row> =
    rows
        .filter { it.text("parent_id").isEmpty() && !it.present("deleted_at") }
        .sortedWith(::compareNewestFirst)
        .take(limit)

internal data class CachedFeed(val rows: List<Row>, val page: PageState? = null) {
    fun encode(): String = buildJsonObject {
        put("rows", JsonArray(rows))
        page?.let { coverage ->
            put("has_older", coverage.hasOlder)
            coverage.oldest?.let { (time, id) ->
                put("oldest_time", time)
                put("oldest_id", id)
            }
        }
    }.toString()

    companion object {
        fun decode(value: JsonElement): CachedFeed {
            if (value is JsonArray) return CachedFeed(value.map { it.jsonObject })
            val item = value.jsonObject
            val page = (item["has_older"] as? JsonPrimitive)?.booleanOrNull?.let { hasOlder ->
                val time = item.text("oldest_time")
                val id = item.text("oldest_id")
                PageState(loaded = true, hasOlder = hasOlder,
                    oldest = if (time.isNotEmpty() && id.isNotEmpty()) time to id else null)
            }
            return CachedFeed(item.getValue("rows").jsonArray.map { it.jsonObject }, page)
        }
    }
}

fun decodeCachedMessagePage(raw: String): Pair<List<Row>, PageState?> =
    CachedFeed.decode(json.parseToJsonElement(raw)).let { it.rows to it.page }

internal fun cacheFeed(rows: List<Row>, page: PageState): CachedFeed {
    val window = feedCacheRows(rows, MESSAGE_PAGE_SIZE + 1)
    val retained = window.take(MESSAGE_PAGE_SIZE)
    val trimmed = retained.size < window.size
    val retainedOldest = retained.lastOrNull()?.let { it.text("created_at") to it.text("id") }
    // A focused-message snapshot outside the page history cannot extend its contiguous range.
    val oldest = if (trimmed && retainedOldest != null) {
        listOfNotNull(page.oldest, retainedOldest).maxWith(compareBy({ it.first }, { it.second }))
    } else page.oldest
    return CachedFeed(retained, page.copy(loading = false, hasOlder = page.hasOlder || trimmed, oldest = oldest))
}

/** 取得済みの行の中で、対象が `created_at`・`id` の並びで [oldest] 以降（古い側の端を含む）か。 */
fun pageCovers(oldest: Pair<String, String>?, createdAt: String, id: String): Boolean {
    if (oldest == null) return false
    val byTime = oldest.first.compareTo(createdAt)
    return byTime < 0 || (byTime == 0 && oldest.second <= id)
}

fun mainViewportOutsideLatest(rows: List<Row>, position: ConversationViewport?): Boolean {
    val id = position?.messageId ?: return false
    val anchor = rows.firstOrNull { it.text("id") == id && !it.present("deleted_at") } ?: return false
    return rows.asSequence().filter {
        it.text("parent_id").isEmpty() && !it.present("deleted_at") && compareNewestFirst(it, anchor) < 0
    }.take(MESSAGE_PAGE_SIZE).count() == MESSAGE_PAGE_SIZE
}

fun encodeDisplayMain(rows: List<Row>, page: PageState, viewport: ConversationViewport): String {
    val ordered = rows.filter { it.text("parent_id").isEmpty() && !it.present("deleted_at") &&
        pageCovers(page.oldest, it.text("created_at"), it.text("id")) }.sortedWith(::compareNewestFirst)
    val anchor = ordered.indexOfFirst { it.text("id") == viewport.messageId }
    val start = if (anchor < 0) 0 else
        (anchor - MESSAGE_PAGE_SIZE / 2).coerceIn(0, (ordered.size - MESSAGE_PAGE_SIZE).coerceAtLeast(0))
    val retained = ordered.drop(start).take(MESSAGE_PAGE_SIZE)
    val oldest = retained.lastOrNull()?.let { it.text("created_at") to it.text("id") } ?: page.oldest
    return CachedFeed(retained, page.copy(
        hasOlder = page.hasOlder || start + retained.size < ordered.size, oldest = oldest,
    )).encode()
}

fun encodeDisplayReplies(
    rows: List<Row>, rootId: String, page: PageState, viewportId: String?, followTail: Boolean = false,
): String? {
    return encodeReplyWindow(rows, rootId, page, viewportId, followTail, MESSAGE_PAGE_SIZE)
}

/** Keep at most two adjacent pages from the verified replies range. */
fun encodeAcceptedReplies(rows: List<Row>, rootId: String, page: PageState): String? =
    encodeReplyWindow(rows, rootId, page, null, true, MESSAGE_PAGE_SIZE * 2)

private fun encodeReplyWindow(
    rows: List<Row>, rootId: String, page: PageState, viewportId: String?, followTail: Boolean, limit: Int,
): String? {
    val root = rows.firstOrNull { it.text("id") == rootId && it.text("parent_id").isEmpty() } ?: return null
    if (root.present("deleted_at")) return null
    val complete = page.loaded && page.oldest == null && !page.hasOlder
    val ordered = rows.filter { it.text("parent_id") == rootId && !it.present("deleted_at") &&
        (complete || pageCovers(page.oldest, it.text("created_at"), it.text("id"))) }.sortedWith(::compareNewestFirst)
    // Replies open at their root. Keep the older edge when there is no viewport yet.
    val anchor = ordered.indexOfFirst { it.text("id") == viewportId }
    val start = if (followTail) 0 else if (anchor < 0) (ordered.size - limit).coerceAtLeast(0)
        else (anchor - limit / 2).coerceIn(0, (ordered.size - limit).coerceAtLeast(0))
    val retained = ordered.drop(start).take(limit)
    val oldest = retained.lastOrNull()?.let { it.text("created_at") to it.text("id") } ?: page.oldest
    return CachedFeed(listOf(root) + retained, page.copy(
        hasOlder = page.hasOlder || start + retained.size < ordered.size, oldest = oldest,
    )).encode()
}

fun shapeCacheKey(config: Config, name: String, params: Map<String, String> = emptyMap(), onDemand: Boolean = false): String =
    "zoo-compose:${if (onDemand) "v3" else "v2"}:${config.apiBaseUrl}:${config.shapeProxyPath}:${config.shapeMode}:${config.electricShapeUrl}:${config.userId}:$name:${params.entries.sortedBy { it.key }}"

internal data class SavedMessagePage(val savedAt: TimeMark, val newestOtherMessageAt: Long?)

/**
 * One Shape per resource/channel; its owner closes the HTTP stream on navigation or logout.
 *
 * `onDemand` の表は `log=changes_only` で購読し、行は subset snapshot（[loadOlder] / [loadAround]）で
 * 1 ページずつ取る。新着・編集・削除は、取得済みの行についてだけ live で届く。
 */
class SyncedTable(
    private val name: String,
    private val config: Config,
    private val platform: Platform,
    private val http: HttpClient,
    scope: CoroutineScope,
    private val params: Map<String, String> = emptyMap(),
    private val streamOptions: ShapeStreamOptions = ShapeStreamOptions(liveSse = true),
    private val synchronize: Boolean = true,
    private val persist: Boolean = true,
    private val onDemand: Boolean = false,
    initialRows: List<Row> = emptyList(),
    initialCachedPage: PageState? = null,
    private val cacheClock: TimeSource = TimeSource.Monotonic,
    private val onCiphertext: (() -> Unit)? = null,
    private val onAccessDenied: (suspend () -> Unit)? = null,
) {
    private val tableScope =
        CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
    private val messageContext = (if (onDemand) platform.messageDispatcher else platform.dataDispatcher)
        ?: EmptyCoroutineContext
    private val serverRows = MutableStateFlow(initialRows)
    val replicatedRows: StateFlow<List<Row>> = serverRows.asStateFlow()
    private val navigationCache = MutableStateFlow<CachedFeed?>(null)
    internal val navigationFeed get() = navigationCache.value
    private val savedMessagePage = MutableStateFlow<SavedMessagePage?>(null)
    internal val lastSavedMessagePage get() = savedMessagePage.value

    internal suspend fun awaitSavedMessagePage() {
        savedMessagePage.first { it != null }
    }
    private val cachedPage = MutableStateFlow(initialCachedPage)
    val cachedMainPage: StateFlow<PageState?> = cachedPage.asStateFlow()
    private val successfulSnapshot = MutableStateFlow<List<Row>?>(null)
    /** Only committed network snapshots; cache loads, resets and failures never publish here. */
    val synchronizedRows: StateFlow<List<Row>?> = successfulSnapshot.asStateFlow()
    private val optimistic = MutableStateFlow<Map<String, Row?>>(emptyMap())
    val optimisticChanges = optimistic.asStateFlow()
    private fun withOptimisticChanges(source: StateFlow<List<Row>>) =
        MutableStateFlow(source.value).also { output ->
            tableScope.launch {
                combine(source, optimistic) { rows, pending ->
                    // 通常の同期結果はそのまま表示に渡す。送信待ちがある場合だけ一覧を作り直す。
                    if (pending.isEmpty()) rows else withContext(messageContext) { mergePending(rows, pending) }
                }.collect { output.value = it }
            }
        }
    private val visibleRows = if (onDemand) MutableStateFlow(initialRows) else withOptimisticChanges(serverRows)
    val rows = visibleRows.asStateFlow()
    // 409 で同期用の行を消しても、一覧と本文の参照表示には直前の名簿を使う。
    private val listSnapshot = if (!onDemand && (name == "channels" || name == "channel_users" || name == "users"))
        MutableStateFlow(initialRows) else null
    /** 表示専用。今の接続での参加確認には connectionRows を使う。 */
    val displayRows = listSnapshot?.let { withOptimisticChanges(it).asStateFlow() } ?: rows
    val loading = MutableStateFlow(onDemand || initialRows.isEmpty())
    val error = MutableStateFlow<Throwable?>(null)
    private val initialSyncCompleted = MutableStateFlow(false)
    val initialSyncReady: StateFlow<Boolean> = initialSyncCompleted.asStateFlow()
    private val connectionSnapshot = MutableStateFlow<List<Row>?>(null)
    /**
     * 今の接続でサーバーに追いついた行（on-demand でない表だけ）。追いつくまでは null。
     * 再接続（`refresh(reconnect = true)`）を始めたとき・Shape が取り直し（must-refetch）を求めたとき・同期が失敗したときに
     * null へ戻し、その接続（取り直しならその世代）で追いついたら入れる。
     * 切断前の行を「今の状態」として使ってはいけない判定（送信待ちの照合など）に使う。
     */
    val connectionRows: StateFlow<List<Row>?> = connectionSnapshot.asStateFlow()
    /**
     * 再接続（`refresh(reconnect = true)`）で、まだ今の接続の応答を受け取っていない間の印。再接続を始めたときの
     * `lastSyncedAt` を持つ。`forceDisconnectAndRefresh()` は、受け取らなかった応答（期限切れの handle の stale-retry など）
     * でも戻るので、戻ったことではなく、この接続の応答で追いつき、その位置までの行を受け入れたことで確定する（[reconnectAnswered]）。
     */
    private class ReconnectSync(val syncedBefore: Long?)
    private val reconnectSync = MutableStateFlow<ReconnectSync?>(null)
    /** 最後に受け入れた行の位置（Shape の offset）。追いついた位置と同じなら、その位置までの行は受け入れ済み。 */
    private val acceptedOffset = MutableStateFlow<String?>(null)
    private val initialPageFailure = MutableStateFlow(false)
    val initialPageFailed: StateFlow<Boolean> = initialPageFailure.asStateFlow()
    val persistenceError = MutableStateFlow(false)
    private val seenTxids = MutableStateFlow<Set<String>>(emptySet())
    /** 取得した subset snapshot の可視範囲。snapshot に含まれて捨てられた変更の txid を、確認済みとして扱う。 */
    private val snapshotMetas = MutableStateFlow<List<SnapshotMetadata>>(emptyList())

    suspend fun awaitTxId(txid: String, timeout: Long = 15_000) {
        val id = txid.toULongOrNull()
        withTimeout(timeout) {
            combine(seenTxids, snapshotMetas) { seen, metas ->
                    txid in seen || (id != null && metas.any { isVisibleInSnapshot(id, it) })
                }
                .first { it }
        }
    }

    /** 取得済みの範囲。取り直し（must-refetch）のとき、この単位でやり直す。`scope` か `aroundId` のどちらか。 */
    private class Requested(val scope: PageScope?, val aroundId: String?)

    /** 範囲ごとの読み込み状態（on-demand のみ）。 */
    private val pages = MutableStateFlow<Map<PageScope, PageState>>(emptyMap())
    val pageStates: StateFlow<Map<PageScope, PageState>> = pages.asStateFlow()
    /** 最初のページが画面の行に反映済みか。それまでは、控えの行を live の行で上書きしない。 */
    private val accepting = MutableStateFlow(false)
    private val requested = MutableStateFlow<List<Requested>>(emptyList())
    private var refetchPending = false
    /** must-refetch で消えた範囲を取り直している間。この間は古いページを足さない（`oldest` が先に進むのを防ぐ）。 */
    private val refetching = MutableStateFlow(false)
    /** must-refetch のたびに増える。取り直し前に始めた `loadOlder` の結果を捨てるのに使う。 */
    private var refetchEpoch = 0
    private val generation = MutableStateFlow(0)
    val pageGeneration: StateFlow<Int> = generation.asStateFlow()
    private val batches = MutableStateFlow(
        if (onDemand) MessageBatch(0, 0, initialRows, initialRows, emptyMap(), initialCachedPage, emptyMap())
        else MessageBatch(0, 0, emptyList(), emptyList(), emptyMap(), null, emptyMap())
    )
    val messageBatch = batches.asStateFlow()

    /** セッション上で同期、取り直し、楽観更新を確定した箇所からだけ呼ぶ。 */
    private fun publishMessages(loadingOnly: Boolean = false) {
        if (!onDemand) return
        val previous = batches.value
        val confirmed = serverRows.value
        val pending = optimistic.value
        val rowsChanged = previous.confirmed !== confirmed || previous.pending !== pending
        if (!rowsChanged && previous.pages === pages.value && previous.cachedMainPage === cachedPage.value &&
            previous.generation == generation.value) return
        val displayed = if (rowsChanged) mergePending(confirmed, pending) else previous.rows
        val revision = if (loadingOnly && !rowsChanged && previous.cachedMainPage === cachedPage.value &&
            previous.generation == generation.value) previous.revision else previous.revision + 1
        batches.value = MessageBatch(generation.value, revision, confirmed, displayed,
            pages.value, cachedPage.value, pending)
        visibleRows.value = displayed
    }
    /** 取り直しのジョブと、まだ取り直していない範囲。must-refetch が続いても、範囲を引き継ぐ。 */
    private var refetchJob: Job? = null
    private var refetchTargets = emptyList<Requested>()
    private var streamReady = CompletableDeferred<ShapeStream>()
    private var acceptNow: () -> Unit = {}
    private data class EmptyReplyPage(
        val snapshot: SnapshotMetadata? = null,
        val inserts: Map<String, JsonElement> = emptyMap(),
    )
    private val liveRepliesAfterEmpty = MutableStateFlow(emptyMap<String, EmptyReplyPage>())

    private fun acceptedReplyRows(rows: List<Row>, root: String, emptyPage: EmptyReplyPage?): List<Row> =
        emptyPage?.let { tracked ->
            rows.filter { it.text("id") == root || it.text("id") in tracked.inserts }
        } ?: rows

    private var saveRepliesCache: (Set<String>) -> Unit = {}
    private val replyRevisions = MutableStateFlow(emptyMap<String, Long>())
    private val mainDisplayRevision = MutableStateFlow(0L)

    private fun displayRevision(scope: PageScope): Long = when (scope) {
        PageScope.Main -> mainDisplayRevision.value
        is PageScope.Replies -> replyRevisions.value[scope.rootId] ?: 0L
    }

    private var stream: ShapeStream? = null
    private var refreshJob: Job? = null
    private val subsetRequests = ShapeSubsetRequests()
    private val cacheKey = shapeCacheKey(config, name, params, onDemand)
    /** on-demand に移す前の、全件入りの控え（添付・リアクションの別 Shape の分も）。読まずに消す。 */
    private val legacyCacheKeys =
        listOf(name, "attachments", "message_reactions").map { shapeCacheKey(config, it, params) }
    // Pages belong to a reader. All readers still receive changes from this table's single subscription.
    class HistoryReader(val restoresViewport: Boolean = false) {
        internal val history = MutableStateFlow<MessageHistoryWindow?>(null)
        val window = history.asStateFlow()
        internal val viewport = MutableStateFlow<ConversationViewport?>(null)
        internal val visit = MutableStateFlow(0L)
        fun clear() {
            visit.update { it + 1 }
            history.value = null
            viewport.value = null
        }
    }
    private val defaultReader = HistoryReader()
    private val readers = MutableStateFlow(setOf(defaultReader))
    val messageHistory = defaultReader.window

    fun attachHistory(reader: HistoryReader): () -> Unit {
        readers.update { it + reader }
        return { readers.update { it - reader } }
    }

    // Labs や表示中のページに関係なく、暗号文が履歴から外れる前に記録する。
    private var observedCiphertext = false
    private fun observeMessage(row: Row) {
        if (onCiphertext != null && !observedCiphertext && (row.present("ciphertext") || row.present("epoch"))) {
            observedCiphertext = true
            onCiphertext.invoke()
        }
    }

    init {
        if (onCiphertext != null) initialRows.forEach(::observeMessage)
    }

    private fun observeSnapshot(snapshot: SubsetSnapshot) {
        if (onCiphertext != null && !observedCiphertext) snapshot.data.forEach {
            (it.jsonObject["value"] as? JsonObject)?.let(::observeMessage)
        }
    }

    private var cacheAccessGeneration: Long? = null

    fun displayCacheGeneration(syncGeneration: Int): Long? =
        cacheAccessGeneration?.takeIf { persist && synchronize && syncGeneration == refetchEpoch && tableScope.isActive }

    suspend fun retainOlderViewport(scope: PageScope, position: ConversationViewport, page: PageState) {
        val epoch = refetchEpoch
        val access = displayCacheGeneration(epoch) ?: return
        val caller = currentCoroutineContext()
        val id = position.messageId ?: return
        val parent = (scope as? PageScope.Replies)?.rootId
        val channel = params.getValue("channel_id")
        val historyGeneration = parent?.let { platform.replyHistoryGeneration(channel, it) } ?: 0
        val revision = displayRevision(scope)
        val rows = serverRows.value
        fun isCurrent() = caller.isActive && displayCacheGeneration(epoch) == access &&
            pages.value[scope] == page && displayRevision(scope) == revision && serverRows.value === rows
        if (!isCurrent()) return
        val raw = withContext(Dispatchers.Default) {
            if (parent == null) {
                if (mainViewportOutsideLatest(rows, position)) encodeDisplayMain(rows, page, position) else null
            } else encodeDisplayReplies(acceptedReplyRows(rows, parent, liveRepliesAfterEmpty.value[parent]), parent, page, id)
        } ?: return
        platform.saveResumeDisplay(channel, parent, raw, position, access, historyGeneration, ::isCurrent)
    }

    private val historyPage = Mutex()

    private var worker = startSync(readCache = true)

    private fun pageSubset(
        scope: PageScope,
        anchor: Pair<String, String>?,
        newer: Boolean = false,
        limit: Int = MESSAGE_PAGE_SIZE,
        includeAnchor: Boolean = false,
    ): SubsetParams {
        val conditions = mutableListOf<String>()
        val values = linkedMapOf<String, JsonPrimitive>()
        when (scope) {
            PageScope.Main -> conditions += "parent_id IS NULL"
            is PageScope.Replies -> {
                values["1"] = JsonPrimitive(scope.rootId)
                conditions += "parent_id = \$1"
            }
        }
        conditions += "deleted_at IS NULL"
        if (anchor != null) {
            val timeOrder = if (newer) ">" else "<"
            val idOrder = if (includeAnchor) ">=" else timeOrder
            val a = values.size + 1
            val b = a + 1
            values["$a"] = JsonPrimitive(anchor.first)
            values["$b"] = JsonPrimitive(anchor.second)
            conditions += "(created_at $timeOrder \$$a OR (created_at = \$$a AND id $idOrder \$$b))"
        }
        val order = if (newer) "ASC" else "DESC"
        return SubsetParams(
            where = conditions.joinToString(" AND "),
            params = values,
            limit = limit,
            orderBy = "created_at $order, id $order",
        )
    }

    private suspend fun fetchSubset(subset: SubsetParams, idleTimeoutMillis: Long? = null): SubsetSnapshot {
        val source = streamReady.await()
        val snapshot = try {
            subsetRequests.request { withContext(messageContext) { source.requestSnapshot(subset, idleTimeoutMillis) } }
        } catch (failure: ShapeHttpException) {
            if (failure.deniesChannelShapeAccess()) onAccessDenied?.invoke()
            throw failure
        }
        observeSnapshot(snapshot)
        snapshotMetas.update { (it + snapshot.metadata).takeLast(32) }
        return snapshot
    }

    /**
     * 次の 1 ページを取る。最初の呼び出し（`loaded` が偽）は、最新のページ。取得済みの範囲や、同じ範囲を取っている
     * 最中は何もせず偽を返す。取り直し（must-refetch 後）の間は、終わるまで待ってから取る。
     */
    suspend fun loadOlder(scope: PageScope): Boolean {
        if (!onDemand || !synchronize) return false
        while (true) {
            refetching.first { !it }
            val epoch = refetchEpoch
            val result = loadPage(scope)
            // 取り直しが始まって、この結果が捨てられたときは、取り直しの後にやり直す。
            if (epoch == refetchEpoch) return result
        }
    }

    private suspend fun loadPage(scope: PageScope): Boolean {
        val current = pages.value[scope] ?: PageState()
        if (current.loading || (current.loaded && !current.hasOlder)) return false
        if (requested.value.none { it.scope == scope }) requested.update { it + Requested(scope, null) }
        pages.update { it + (scope to current.copy(loading = true)) }
        publishMessages(loadingOnly = true)
        val epoch = refetchEpoch
        val firstReplies = (scope as? PageScope.Replies)?.rootId?.takeUnless { current.loaded }
        if (firstReplies != null) liveRepliesAfterEmpty.update { it + (firstReplies to EmptyReplyPage()) }
        try {
            val idleTimeout = INITIAL_MESSAGE_PAGE_IDLE_TIMEOUT_MILLIS.takeIf { scope == PageScope.Main && !current.loaded }
            val snapshot = fetchSubset(pageSubset(scope, current.oldest), idleTimeout)
            // 取り直しが始まった: 範囲の状態は取り直しが作り直す。この結果では進めない。
            if (epoch != refetchEpoch) return false
            val values = snapshot.data.mapNotNull { it.jsonObject["value"] as? JsonObject }
            val oldest = values.lastOrNull()?.let { it.text("created_at") to it.text("id") } ?: current.oldest
            if (firstReplies != null && snapshot.data.isEmpty()) {
                liveRepliesAfterEmpty.update { tracked ->
                    val pending = tracked[firstReplies] ?: return@update tracked
                    tracked + (firstReplies to EmptyReplyPage(snapshot.metadata, pending.inserts.filterValues { change ->
                        !historyChangeInSnapshot(change, snapshot.metadata)
                    }))
                }
                val access = displayCacheGeneration(epoch)
                if (access != null) {
                    val channel = params.getValue("channel_id")
                    val root = serverRows.value.firstOrNull { it.text("id") == firstReplies }
                    val raw = root?.let {
                        withContext(messageContext) { encodeAcceptedReplies(listOf(it), firstReplies, PageState(loaded = true)) }
                    }
                    platform.confirmEmptyReplies(channel, firstReplies, raw, access) {
                        displayCacheGeneration(epoch) == access
                    }
                }
                if (epoch != refetchEpoch) return false
            } else if (firstReplies != null) {
                liveRepliesAfterEmpty.update { it - firstReplies }
            }
            pages.update {
                it + (scope to PageState(
                    loaded = true,
                    loading = false,
                    hasOlder = snapshot.data.size >= MESSAGE_PAGE_SIZE,
                    oldest = oldest,
                ))
            }
            if (scope == PageScope.Main) {
                initialPageFailure.value = false
                accepting.value = true
                acceptNow()
            } else if (scope is PageScope.Replies) {
                if (accepting.value) acceptNow() else publishMessages()
                saveRepliesCache(setOf(scope.rootId))
            }
            return true
        } catch (e: CancellationException) {
            if (epoch == refetchEpoch) pages.update { it + (scope to current) }
            publishMessages(loadingOnly = true)
            throw e
        } catch (_: Exception) {
            if (epoch == refetchEpoch) {
                pages.update { it + (scope to current) }
                publishMessages(loadingOnly = true)
                if (scope == PageScope.Main && !current.loaded) initialPageFailure.value = true
            }
            return false
        }
    }

    /** 1 行を取る。通信の失敗は `Result.failure`、行がなかったときは `success(false)`。 */
    private suspend fun fetchAround(id: String): Result<Boolean> {
        if (requested.value.none { it.aroundId == id }) requested.update { it + Requested(null, id) }
        return try {
            val subset =
                SubsetParams(
                    where = "id = \$1",
                    params = mapOf("1" to JsonPrimitive(id)),
                    limit = 1,
                    orderBy = "created_at DESC, id DESC",
                )
            val result = fetchSubset(subset)
            if (accepting.value) acceptNow()
            Result.success(result.data.isNotEmpty())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /** 通知・リンク・検索の対象や、スレッドの親を、1 行だけ取る。窓の外でもよく、削除済みの行も取る。 */
    suspend fun loadAround(id: String): Boolean = lookupMessage(id).getOrDefault(false)

    suspend fun lookupMessage(id: String): Result<Boolean> =
        if (onDemand && synchronize) fetchAround(id) else Result.success(false)

    /** Unread uses the server's verified cursor, then the same history window as a message link. */
    suspend fun unreadWindow(
        cursor: String?, readerId: String, reader: HistoryReader = defaultReader,
        viewport: Row? = null, savedBoundary: String? = null,
    ): UnreadWindowResult? {
        if (!onDemand || !synchronize) return null
        val epoch = refetchEpoch
        val channel = params.getValue("channel_id").encodeURLPathPart()
        val state = try {
            ZooApi(config, platform, http).request("/api/channels/$channel/read-state?boundary=1").jsonObject
        } catch (failure: ApiException) {
            if (failure.status in setOf(403, 404, 410)) onAccessDenied?.invoke()
            throw failure
        }
        if (epoch != refetchEpoch || state.text("last_read_at").ifEmpty { null } != cursor) return null
        val target = when (val boundary = state["unread_boundary"]) {
            JsonNull -> return UnreadWindowResult.Unavailable
            is JsonObject -> boundary
            else -> return null
        }
        val anchor = viewport?.takeIf { savedBoundary == target.text("id") } ?: target
        val boundary = target.text("created_at") to target.text("id")
        var missingAnchor = false
        val history = openHistory(anchor, PageScope.Main, reader, cursor, readerId, boundary,
            onMissingAnchor = { missingAnchor = true })
        return if (missingAnchor && anchor !== target && epoch == refetchEpoch) {
            openHistory(target, PageScope.Main, reader, cursor, readerId, boundary)
        } else history
    }

    suspend fun openMessageHistory(
        target: Row, reader: HistoryReader = defaultReader, focusedId: String? = null,
        onMissingAnchor: suspend () -> Unit = {},
    ): MessageHistoryWindow? {
        if (!onDemand || !synchronize || target.present("deleted_at")) return null
        val scope = target.text("parent_id").takeIf { it.isNotEmpty() }?.let(PageScope::Replies) ?: PageScope.Main
        return openHistory(target, scope, reader, focusedId = focusedId, onMissingAnchor = onMissingAnchor)
    }

    private data class HistoryPage(val records: Map<String, Row>, val next: Pair<String, String>?, val metadata: SnapshotMetadata) {
        val snapshots get() = records.keys.associateWith { metadata }
    }

    /**
     * Keep these pages separate from the latest feed. Replay edits received while fetching
     * only if they are newer than the snapshot that supplied the affected row.
     */
    private suspend fun fetchHistory(subsets: List<SubsetParams>): List<HistoryPage>? {
        val epoch = refetchEpoch
        val source = streamReady.await()
        val pending = MutableStateFlow<List<JsonElement>?>(emptyList())
        val unsubscribe = source.subscribe({ batch ->
            val edits = batch.filter {
                val operation = it.jsonObject["headers"]?.jsonObject?.text("operation")
                operation == "update" || operation == "delete"
            }
            if (edits.isNotEmpty()) pending.update { changes ->
                changes?.takeIf { it.size + edits.size <= 256 }?.plus(edits)
            }
        }, {})
        try {
            // 未読境界の前後など、複数の範囲は並べて取る（応答の順は subsets の順のまま）。
            // 片側の応答が遅い場合も、先に届いた側の暗号文をすぐ記録する。
            val snapshots = coroutineScope {
                subsets.map { async { withContext(messageContext) { source.fetchSnapshot(it) }.also(::observeSnapshot) } }.awaitAll()
            }
            if (epoch != refetchEpoch) return null
            val changes = pending.value ?: return null
            return snapshots.zip(subsets).map { (snapshot, subset) ->
                val records = snapshot.data.associate {
                    it.jsonObject.text("key") to it.jsonObject.getValue("value").jsonObject
                }
                val next = records.values.lastOrNull()?.takeIf { records.size >= (subset.limit ?: MESSAGE_PAGE_SIZE) }
                    ?.let { it.text("created_at") to it.text("id") }
                val relevantChanges = changes.filter { change ->
                    change.jsonObject.text("key") in records && !historyChangeInSnapshot(change, snapshot.metadata)
                }
                HistoryPage(applyHistoryChanges(records, JsonArray(relevantChanges)), next, snapshot.metadata)
            }
        } catch (failure: ShapeHttpException) {
            if (failure.deniesChannelShapeAccess()) onAccessDenied?.invoke()
            throw failure
        } finally {
            unsubscribe()
        }
    }

    fun saveHistoryViewport(reader: HistoryReader, window: MessageHistoryWindow, position: ConversationViewport) {
        if (reader.history.value !== window || reader.viewport.value == position) return
        reader.viewport.value = position
        persistHistory(reader, window)
    }

    private fun persistHistory(reader: HistoryReader, window: MessageHistoryWindow) {
        val position = reader.viewport.value
        val epoch = refetchEpoch
        val access = displayCacheGeneration(epoch) ?: return
        val channel = params.getValue("channel_id")
        tableScope.launch {
            val parent = (window.scope as? PageScope.Replies)?.rootId
            val root = parent?.let { id -> serverRows.value.firstOrNull { it.text("id") == id && !it.present("deleted_at") } }
            if (parent != null && root == null) return@launch
            platform.saveHistoryDisplay(channel, window, root, reader.restoresViewport, position, access) {
                displayCacheGeneration(epoch) == access && reader.history.value === window && reader.viewport.value == position
            }
        }
    }

    private suspend fun openHistory(
        target: Row,
        scope: PageScope,
        reader: HistoryReader,
        cursor: String? = null,
        readerId: String? = null,
        boundary: Pair<String, String>? = null,
        focusedId: String? = null,
        onMissingAnchor: suspend () -> Unit = {},
    ): MessageHistoryWindow? {
        val anchor = target.text("created_at") to target.text("id")
        if (anchor.first.isEmpty() || anchor.second.isEmpty()) return null
        val visit = reader.visit.value
        historyPage.lock()
        try {
            val parent = (scope as? PageScope.Replies)?.rootId
            val displayGeneration = parent?.let { platform.replyHistoryGeneration(params.getValue("channel_id"), it) } ?: 0L
            val (older, newer) = fetchHistory(listOf(
                pageSubset(scope, anchor, newer = false, limit = MESSAGE_PAGE_SIZE / 2),
                pageSubset(scope, anchor, newer = true, limit = MESSAGE_PAGE_SIZE / 2, includeAnchor = true),
            )) ?: return null
            if (reader.visit.value != visit) return null
            val records = older.records.toList().asReversed().toMap() + newer.records
            val alternateAnchor = boundary != null && boundary != anchor
            val unreadKeys = when {
                alternateAnchor -> records.filterValues { pageCovers(boundary, it.text("created_at"), it.text("id")) }.keys
                readerId != null -> newer.records.keys
                else -> emptySet()
            }
            val window = MessageHistoryWindow(
                cursor, scope, anchor, readerId, older.next, newer.next, records,
                unreadKeys, older.snapshots + newer.snapshots,
                restoredTarget = focusedId ?: boundary?.second?.takeIf { alternateAnchor },
                replyHistoryGeneration = displayGeneration,
            )
            val required = if (alternateAnchor || focusedId != null) anchor.second else window.targetId
            if ((readerId == null || alternateAnchor) && window.rows.none { it.text("id") == anchor.second }) {
                onMissingAnchor()
                return null
            }
            if (window.targetId == null || window.rows.none { it.text("id") == required }) return null
            reader.viewport.value = null
            reader.history.value = window
            reader.history.value?.let { persistHistory(reader, it) }
            // StateFlow can retain the previous equal window. Paging checks its anchor by identity.
            return reader.history.value
        } finally {
            historyPage.unlock()
        }
    }

    suspend fun loadMessageHistoryPage(window: MessageHistoryWindow, newer: Boolean, reader: HistoryReader = defaultReader) {
        val history = reader.history
        val cursor = (if (newer) window.newerCursor else window.olderCursor) ?: return
        if (!synchronize) return
        historyPage.lock()
        try {
            val current = history.value ?: return
            if (current.anchor !== window.anchor ||
                (if (newer) current.newerCursor else current.olderCursor) != cursor
            ) return
            val page = fetchHistory(listOf(pageSubset(window.scope, cursor, newer, MESSAGE_PAGE_SIZE)))
                ?.single() ?: return
            history.update { current ->
                if (current == null || current.anchor !== window.anchor) current
                else if (newer) current.append(page.records, page.next, page.metadata)
                else current.copy(
                    records = page.records.toList().asReversed().toMap() + current.records,
                    olderCursor = page.next,
                    snapshots = page.snapshots + current.snapshots,
                )
            }
            reader.history.value?.let { persistHistory(reader, it) }
        } finally {
            historyPage.unlock()
        }
    }

    private fun startSync(readCache: Boolean): Job {
        liveRepliesAfterEmpty.value = emptyMap()
        readers.value.forEach { it.clear() }
        initialSyncCompleted.value = false
        connectionSnapshot.value = null
        // 新しい接続は、最初に追いついたときに確定する（前の接続の再接続の印は使わない）。
        reconnectSync.value = null
        acceptedOffset.value = null
        initialPageFailure.value = false
        streamReady = CompletableDeferred()
        val ready = streamReady
        accepting.value = false
        refetchPending = false
        refetching.value = false
        refetchEpoch++
        replyRevisions.value = emptyMap()
        refetchJob = null
        refetchTargets = emptyList()
        requested.value = emptyList()
        pages.value = emptyMap()
        generation.value = refetchEpoch
        publishMessages()
        cacheAccessGeneration = null
        return tableScope.launch {
            if (!synchronize) {
                loading.value = false
                return@launch
            }
            val epoch = if (onDemand && persist) platform.channelGeneration(params.getValue("channel_id")) else 0L
            if (onDemand && persist) cacheAccessGeneration = epoch
            if (onDemand && persist && readCache) {
                try {
                    legacyCacheKeys.forEach { platform.removeCache(it) }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {}
            }
            try {
                (if (persist && readCache && serverRows.value.isEmpty()) platform.readCache(cacheKey) else null)?.let { raw ->
                    if (onDemand) {
                        val cache = withContext(messageContext) { CachedFeed.decode(json.parseToJsonElement(raw)) }
                        cache.rows.forEach(::observeMessage)
                        serverRows.value = cache.rows
                        cachedPage.value = cache.page
                        publishMessages()
                    } else {
                        serverRows.value = withContext(messageContext) {
                            json.parseToJsonElement(raw).jsonArray.map { it.jsonObject }
                        }
                        listSnapshot?.value = serverRows.value
                    }
                    loading.value = false
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                persistenceError.value = true
            }
            val direct = config.shapeMode == "direct"
            val path =
                if (direct) config.electricShapeUrl
                else endpoint(config.apiBaseUrl, "${config.shapeProxyPath}/$name")
            // channel_users は channel_user、channel_notification_settings は
            // user_channel_notification_settings をそれぞれの条件で配る。設定ごとに REST を
            // 増やさず、Shape の更新を画面へ反映する。
            val table =
                when (name) {
                    "channel_users" -> "channel_user"
                    "channel_notification_settings" -> "user_channel_notification_settings"
                    else -> name
                }
            // キャッシュキーと購読数は保ったまま、端末での通知抑制に対応していることを伝える。
            val shapeParams =
                if (!direct && name == "notifications") params + ("include_in_app_only" to "true")
                else if (!direct) params
                else
                    buildMap {
                        put("table", table)
                        params["channel_id"]?.let { channelId ->
                            put(
                                "where",
                                if (name == "message_reactions")
                                    "message_id IN (SELECT id FROM messages WHERE channel_id = $1 AND deleted_at IS NULL)"
                                else "channel_id = $1",
                            )
                            put("params[1]", channelId)
                        }
                        if (name == "notifications" || name == "channel_notification_settings") {
                            put("where", "user_id = $1")
                            put("params[1]", config.userId)
                        }
                    }
            // 別スレッドで開始する購読が、最初の受信より前にすべての購読先を登録できるようにする。
            val subscribed = CompletableDeferred<Unit>()
            val ownerContext = coroutineContext.minusKey(Job)
            val shapeClient =
                ShapeClient(
                    path,
                    httpClient = http,
                    headers = { subscribed.await(); if (direct) emptyMap() else platform.headers() },
                    queryParams = { shapeParams },
                )
            val source =
                ShapeStream(
                    shapeClient,
                    request =
                        if (onDemand) ShapeRequest(log = LogMode.ChangesOnly) else ShapeRequest(),
                    scope = this + messageContext,
                    // 応答ごとに lastSyncedAt が変わるようにする（同じミリ秒の応答でも、再接続の前後を区別できる）。
                    options = streamOptions.copy(clock = strictlyIncreasing(streamOptions.clock)),
                )
            stream = source
            val notificationRows = if (name == "notifications") NotificationRows() else null
            val materialized = if (notificationRows == null) Shape(source) else null
            fun currentValue() = notificationRows?.currentValue ?: checkNotNull(materialized).currentValue
            fun isUpToDate() = notificationRows?.isUpToDate ?: checkNotNull(materialized).isUpToDate
            suspend fun awaitValue(): Map<String, Row> {
                if (materialized != null) return materialized.awaitValue()
                source.awaitDelivery()
                return currentValue()
            }
            val pendingTxids = mutableSetOf<String>()
            fun acceptTxids() {
                seenTxids.value = (seenTxids.value.toList() + pendingTxids).takeLast(512).toSet()
                pendingTxids.clear()
            }
            val snapshots = Channel<CachedFeed>(Channel.CONFLATED)
            var queuedMain: CachedFeed? = null
            val pendingDeletes = MutableStateFlow(emptySet<String>())
            // Keep the cached rows and their verified page coverage in the same write.
            val cacheWriter = launch {
                for (queued in snapshots) {
                    // Keep tombstones visible to reply writes until this write commits.
                    val deleted = pendingDeletes.value
                    try {
                        if (persist) {
                            if (!onDemand) {
                                val raw = withContext(messageContext) { JsonArray(queued.rows).toString() }
                                platform.writeCache(cacheKey, raw)
                                continue
                            }
                            val (snapshot, encoded, newestOtherMessageAt) = withContext(messageContext) {
                                val selected = cacheFeed(queued.rows, checkNotNull(queued.page))
                                val retained = if (deleted.isEmpty()) selected else
                                    selected.copy(rows = selected.rows.filterNot { it.text("id") in deleted })
                                val latest = retained.rows.asSequence()
                                    .filter { it.text("user_id") != config.userId }
                                    .mapNotNull { timestampMillis(it.text("created_at")) }
                                    .maxOrNull()
                                Triple(retained, retained.encode(), latest)
                            }
                            if (!platform.saveChannel(cacheKey, encoded, epoch, deleted)) {
                                if (queuedMain === queued) queuedMain = null
                                continue
                            }
                            pendingDeletes.update { it - deleted }
                            if (queued.rows === serverRows.value && queued.page == pages.value[PageScope.Main]) {
                                navigationCache.value = snapshot.takeIf { encoded.length <= 2 * 1024 * 1024 }
                                savedMessagePage.value = SavedMessagePage(cacheClock.markNow(), newestOtherMessageAt)
                            }
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        if (queuedMain === queued) queuedMain = null
                        persistenceError.value = true
                    }
                }
            }
            fun saveMainCache() {
                val page = pages.value[PageScope.Main]?.takeIf { persist && it.loaded } ?: return
                // 直後に届く up-to-date は、同じ行・同じ範囲の保存を繰り返さない。
                // 範囲外の削除は、表示する行に変化がなくても保存窓から取り除く。
                val previous = queuedMain
                if (previous?.rows === serverRows.value && previous.page === page && pendingDeletes.value.isEmpty()) return
                navigationCache.value = null
                val next = CachedFeed(serverRows.value, page)
                queuedMain = next
                snapshots.trySend(next)
            }
            val repliesToSave = MutableStateFlow(emptySet<String>())
            val replyWrites = Channel<Unit>(Channel.CONFLATED)
            saveRepliesCache = { roots ->
                if (onDemand && persist && roots.isNotEmpty()) {
                    repliesToSave.update { it + roots }
                    replyWrites.trySend(Unit)
                }
            }
            launch {
                for (ignored in replyWrites) {
                    val roots = repliesToSave.getAndUpdate { emptySet() }
                    val currentEpoch = refetchEpoch
                    val access = displayCacheGeneration(currentEpoch) ?: continue
                    val confirmed = pages.value
                    val revisions = replyRevisions.value
                    val deleted = pendingDeletes.value
                    val liveReplies = liveRepliesAfterEmpty.value
                    val byRoot = withContext(Dispatchers.Default) {
                        currentValue().values.asSequence().mapNotNull { row ->
                            val root = row.text("parent_id").ifEmpty { row.text("id") }
                            if (root in roots) root to row else null
                        }.groupBy({ it.first }, { it.second })
                    }
                    for ((root, rows) in byRoot) {
                        val scope = PageScope.Replies(root)
                        val page = confirmed[scope]?.takeIf { it.loaded } ?: continue
                        val (confirmedRows, raw) = withContext(Dispatchers.Default) {
                            val surviving = rows.filterNot { it.text("id") in deleted }
                            val accepted = acceptedReplyRows(surviving, root, liveReplies[root])
                            accepted to encodeAcceptedReplies(accepted, root, page)
                        }
                        if (raw == null) continue
                        platform.saveReplyDisplay(params.getValue("channel_id"), root, raw, access, deleted, confirmedRows) {
                            displayCacheGeneration(currentEpoch) == access && pages.value[scope] == page &&
                                displayRevision(scope) == (revisions[root] ?: 0L)
                        }
                    }
                }
            }
            fun acceptSnapshot(rows: List<Row>) {
                val before = serverRows.value
                serverRows.value = rows
                if (onDemand) {
                    cachedPage.value = null
                    if (before !== serverRows.value) mainDisplayRevision.update { it + 1 }
                }
                listSnapshot?.value = rows
                error.value = null
                loading.value = false
                if (onDemand) {
                    publishMessages()
                    saveMainCache()
                } else {
                    successfulSnapshot.value = rows
                    // 今の接続で追いついたあとの変更だけ反映する（再接続中は null のまま）。
                    connectionSnapshot.update { synced -> if (synced != null) successfulSnapshot.value else null }
                    // 応答の状態は行を渡す前に更新されるので、ここで読む位置は、いま受け入れた行の位置。
                    acceptedOffset.value = source.status.value.offset
                    snapshots.trySend(CachedFeed(rows))
                }
            }
            // 同じ一括応答の行とページ境界を受理する際に、Main で全行をリストに戻さない。
            var preparedRows: Pair<Map<String, Row>, List<Row>>? = null
            fun receivedRows(): List<Row> {
                val current = currentValue()
                return preparedRows?.takeIf { it.first === current }?.second ?: current.values.toList()
            }
            acceptNow = { acceptSnapshot(receivedRows()) }
            fun control(message: JsonElement): String? =
                message.jsonObject["headers"]?.jsonObject?.get("control")?.jsonPrimitive?.content
            // 通知は行と閲覧条件を同じ購読先で処理し、どの経路でも閲覧できる行だけを受理する。
            val unsubscribeTx =
                source.subscribe(
                    { batch ->
                        val upToDate = batch.any { control(it) == "up-to-date" }
                        val changed = batch.any { it.jsonObject["headers"]?.jsonObject?.containsKey("operation") == true }
                        val refetch = batch.any { control(it) == "must-refetch" }
                        val subset = batch.any { control(it) == "subset-end" }
                        val txids = batch.flatMap { message ->
                            (message.jsonObject["headers"]?.jsonObject?.get("txids") as? JsonArray)
                                ?.map { it.jsonPrimitive.content }.orEmpty()
                        }
                        // 通常の Shape はここで不変の一覧を用意し、受理と保存の両方へ同じ参照を渡す。
                        notificationRows?.apply(batch)
                        val fullRows = if (!onDemand && isUpToDate()) currentValue().values.toList() else null
                        val changes = if (onDemand && changed) {
                            MessageChanges(currentValue(), serverRows.value, batch, persist, subset)
                        } else null
                        val histories = if (changes == null) emptyMap() else readers.value.associateWith { reader ->
                            val before = reader.history.value
                            before to before?.applyChanges(batch)
                        }
                        withContext(ownerContext) {
                            if (!tableScope.isActive) return@withContext
                            if (refetch) {
                                readers.value.forEach { it.clear() }
                                pendingTxids.clear()
                                refetchEpoch++
                                refetchPending = true
                                if (onDemand) {
                                    // 表示中の行は、取り直した範囲で置き換わるまで残す。
                                    accepting.value = false
                                    refetching.value = true
                                    // 先に世代を進めてから、進行中の取り直しを止める。止めたジョブの結果は、範囲にも
                                    // `refetching` にも触れない。まだ取っていない範囲は、次の取り直しへ引き継ぐ。
                                    refetchJob?.cancel()
                                    refetchJob = null
                                    liveRepliesAfterEmpty.value = emptyMap()
                                    refetchTargets = (refetchTargets + requested.value).distinctBy { it.scope to it.aroundId }
                                    requested.value = emptyList()
                                    pages.value = emptyMap()
                                    generation.value = refetchEpoch
                                    publishMessages()
                                    if (serverRows.value.isEmpty()) loading.value = true
                                } else {
                                    serverRows.value = emptyList()
                                    loading.value = true
                                    // 取り直しが追いつくまで、直前の行を「今の接続で追いついたもの」として使わせない（再接続と同じ）。
                                    connectionSnapshot.value = null
                                }
                            }
                            pendingTxids.addAll(txids)
                            if (onDemand) {
                                if (changes != null) {
                                    changes.encrypted?.let(::observeMessage)
                                    preparedRows = changes.current to changes.rows
                                    if (liveRepliesAfterEmpty.value.isNotEmpty()) {
                                        for (reply in changes.insertedReplies) {
                                            liveRepliesAfterEmpty.update { tracked ->
                                                val emptyPage = tracked[reply.parent] ?: return@update tracked
                                                if (emptyPage.snapshot?.let { historyChangeInSnapshot(reply.change, it) } == true) return@update tracked
                                                val inserts = (emptyPage.inserts + (reply.id to reply.change)).toList()
                                                    .takeLast(MESSAGE_PAGE_SIZE * 2).toMap()
                                                tracked + (reply.parent to emptyPage.copy(inserts = inserts))
                                            }
                                        }
                                    }
                                    val loadedReplies = pages.value.filterValues { it.loaded }.keys.filterIsInstance<PageScope.Replies>()
                                    // A deletion of a row outside the materialized range can still affect a saved window.
                                    val dirty = loadedReplies.filter { it.rootId in changes.changedRoots || changes.unresolvedDeletion }
                                        .mapTo(mutableSetOf()) { it.rootId }
                                    replyRevisions.update { revisions ->
                                        revisions + dirty.associateWith { (revisions[it] ?: 0) + 1 }
                                    }
                                    if (changes.deletes.isNotEmpty()) pendingDeletes.update { it + changes.deletes }
                                    // subset の行は loadPage で範囲と一緒に、単一行は fetchAround で反映する。
                                    if (accepting.value && !subset) acceptSnapshot(changes.rows)
                                    saveRepliesCache(dirty)
                                    readers.value.forEach { reader ->
                                        val prepared = histories[reader]
                                        var before = reader.history.value ?: return@forEach
                                        var after = if (prepared != null && prepared.first === before) prepared.second else null
                                        // 別のウィンドウが履歴を追加した場合は現在の範囲でやり直す。
                                        while (after == null || reader.history.value !== before) {
                                            before = reader.history.value ?: return@forEach
                                            after = withContext(messageContext) { before.applyChanges(batch) }
                                        }
                                        if (reader !in readers.value) return@forEach
                                        reader.history.value = after
                                        val parent = (after.scope as? PageScope.Replies)?.rootId
                                        if (after !== before || parent in changes.changedRoots) persistHistory(reader, after)
                                    }
                                }
                                if (accepting.value && upToDate && !changed) acceptSnapshot(receivedRows())
                                if (upToDate || (accepting.value && changed)) acceptTxids()
                            } else if (fullRows != null) {
                                acceptSnapshot(fullRows)
                                acceptTxids()
                            }
                        }
                    },
                    {
                        reportShapeError(it)
                        loading.value = false
                        connectionSnapshot.value = null
                    },
                )
            materialized?.subscribe {
                val failure = materialized.error
                if (failure != null) {
                    reportShapeError(failure)
                    loading.value = false
                }
            }
            subscribed.complete(Unit)
            // 再接続の確定。今の接続の応答を受け取り（204 を含む）、追いついた位置までの行を受け入れてから、今の接続の行として出す。
            if (!onDemand) launch {
                combine(source.status, reconnectSync, acceptedOffset) { status, pending, offset ->
                    pending?.takeIf { reconnectAnswered(status, it.syncedBefore, offset) }
                }.collect { pending ->
                    if (pending != null && reconnectSync.compareAndSet(pending, null)) markConnectionSynced()
                }
            }
            // Catch-up can complete with HTTP 204 or a replayed control message.
            // Electric updates the stream status in both cases without delivering an up-to-date batch.
            val refetchWatcher = launch {
                source.status.collect {
                    val status = source.status.value
                    if (!status.isUpToDate || status.paused || status.error != null) return@collect
                    // 通知では通常の再接続でも「途中の行、続いて 204」になる。行を渡す前に
                    // status だけが進むので、今の接続が追いつき、購読先が処理を終えるのを待つ。
                    val reconnect = reconnectSync.value
                    val notificationsCaughtUp = notificationRows != null && reconnect != null &&
                        status.lastSyncedAt != null && status.lastSyncedAt != reconnect.syncedBefore
                    if (!refetchPending && !notificationsCaughtUp) return@collect
                    if (!onDemand) {
                        val epoch = refetchEpoch
                        val rows = try {
                            withContext(messageContext) { awaitValue().values.toList() }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            return@collect // The stream and materializer subscribers report the failure.
                        }
                        if (epoch != refetchEpoch) return@collect
                        if (!refetchPending && (reconnect !== reconnectSync.value || status != source.status.value)) return@collect
                        if (!isUpToDate()) {
                            acceptSnapshot(rows)
                            acceptTxids()
                        } else if (notificationsCaughtUp) {
                            // 空の 204 で行に変更がないまま offset だけが進む場合もある。
                            acceptedOffset.value = status.offset
                        }
                        // 通常の再接続は上の reconnectAnswered で offset まで確認して確定する。
                        if (refetchPending) {
                            refetchPending = false
                            markConnectionSynced()
                        }
                        return@collect
                    }
                    refetchPending = false
                    val targets = (refetchTargets + requested.value).distinctBy { it.scope to it.aroundId }
                    refetchTargets = targets
                    requested.value = emptyList()
                    pages.value = emptyMap()
                    publishMessages()
                    val epoch = refetchEpoch
                    refetchJob =
                        launch {
                            var attempt = 0
                            // 取り直しが済むまで、`loadOlder` は何もしない。失敗したら、成功するまで
                            // 間隔を空けて（最大 10 秒）やり直す。画面を離れる・ログアウト・次の
                            // must-refetch で取り消される。
                            suspend fun retry(block: suspend () -> Boolean) {
                                while (!block()) {
                                    attempt++
                                    delay(minOf(1_000L * attempt, 10_000L))
                                }
                            }
                            val scopes = (targets.mapNotNull { it.scope } + PageScope.Main).distinct()
                            scopes.forEach { scope -> retry { loadPage(scope) } }
                            // 対象行は、通信の失敗だけやり直す（行がなくなっていた場合は、そのまま終える）。
                            targets.mapNotNull { it.aroundId }.forEach { id ->
                                retry { fetchAround(id).isSuccess }
                            }
                            // 取り消しは協調的なので、世代も確かめる。次の取り直しが始まっていたら、解除しない。
                            if (epoch == refetchEpoch) {
                                refetchTargets = emptyList()
                                refetching.value = false
                            }
                        }
                }
            }
            // changes_only の最初の up-to-date は空なので、待たずに最新ページの subset snapshot を送る（往復を 1 回減らす）。
            // handle のない最初の要求でも、Electric は handle と offset を返し、live はその位置から続く。
            // 行は subset snapshot が届くまで反映しない。
            val firstPage = if (onDemand) {
                ready.complete(source)
                // 最初のページが取れるまで、間隔を空けて（最大 10 秒）やり直す。遅い応答は待つ。
                launch {
                    var attempt = 0
                    while (pages.value[PageScope.Main]?.loaded != true) {
                        refetching.first { !it }
                        if (pages.value[PageScope.Main]?.loaded == true || loadPage(PageScope.Main)) break
                        attempt++
                        delay(minOf(1_000L * attempt, 10_000L))
                    }
                }
            } else null
            try {
                val initial = withContext(messageContext) {
                    val value = awaitValue()
                    if (onDemand) null else value to value.values.toList()
                }
                initialSyncCompleted.value = true
                if (initial != null) {
                    if (currentValue() === initial.first) acceptSnapshot(initial.second)
                    markConnectionSynced()
                }
                awaitCancellation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                reportShapeError(e)
                loading.value = false
            } finally {
                ready.completeExceptionally(IllegalStateException("Shape stream closed"))
                firstPage?.cancel()
                acceptNow = {}
                saveRepliesCache = {}
                cacheWriter.cancel()
                refetchWatcher.cancel()
                unsubscribeTx()
                materialized?.close()
                source.close()
                shapeClient.close()
            }
        }
    }

    suspend fun write(
        api: ZooApi,
        path: String,
        method: String,
        body: JsonElement? = null,
        row: Row? = null,
        key: String? = row?.let(::rowKey),
        onAccepted: (() -> Unit)? = null,
        /** 初回の同期と認証ヘッダーを待ったあと、HTTP の要求を始める直前に呼ぶ（[ZooApi.request] の `beforeSend`）。 */
        beforeSend: (suspend () -> Unit)? = null,
    ): JsonElement {
        // changes_only は購読を始めた時点より前の変更を送らない。最初のページが反映されるまで待つ。
        // 待った後で、キーの保留を検査してから登録する（間に中断点を置かない）。
        if (onDemand && synchronize) withTimeoutOrNull(10_000) { accepting.first { it } }
        check(key == null || !optimistic.value.containsKey(key)) { "Write already pending" }
        if (key != null) {
            optimistic.update { it + (key to row) }
            publishMessages()
        }
        try {
            val result = api.request(path, method, body, beforeSend = beforeSend)
            // Android renders a server-acknowledged row until replicatedRows confirms its ID.
            if (onAccepted != null) {
                onAccepted()
                return result
            }
            val txid = (result as? JsonObject)?.get("txid")?.jsonPrimitive?.contentOrNull
            if (txid == null && config.txidMode != "awaitMatch") return result
            if (txid != null && config.txidMode == "awaitTxId") {
                awaitTxId(txid)
                // The materializer may receive the same batch after the txid subscriber.
                yield()
            } else if (config.txidMode == "awaitMatch") {
                val saved = (result as? JsonObject)?.get("data") as? JsonObject
                // The server may normalize parent_id (thread migration), so match the saved value.
                val savedParent = saved?.get("parent_id") as? JsonPrimitive
                val expected =
                    if (row != null && savedParent != null)
                        JsonObject(row + ("parent_id" to savedParent))
                    else row ?: saved
                val matchKey = key ?: expected?.let(::rowKey)
                if (matchKey != null)
                    withTimeout(15_000) {
                        serverRows.first { rows ->
                            if (method == "DELETE") rows.none { rowKey(it) == matchKey }
                            else
                                rows.any { current ->
                                    rowKey(current) == matchKey &&
                                        expected
                                            .orEmpty()
                                            .filterKeys { field ->
                                                field !in
                                                    setOf("created_at", "updated_at", "joined_at")
                                            }
                                            .all { (field, value) ->
                                                current[field] == value ||
                                                    (current[field] as? JsonPrimitive)
                                                        ?.contentOrNull ==
                                                        (value as? JsonPrimitive)?.contentOrNull
                                            }
                                }
                        }
                    }
            }
            return result
        } finally {
            if (key != null) {
                optimistic.update { it - key }
                publishMessages()
            }
        }
    }

    fun close() {
        tableScope.cancel()
    }

    private fun reportShapeError(failure: Throwable) {
        error.value = failure
        if (failure.deniesChannelShapeAccess()) tableScope.launch { onAccessDenied?.invoke() }
    }

    internal fun discardMessageDisplay() {
        close()
        accepting.value = false
        serverRows.value = emptyList()
        visibleRows.value = emptyList()
        optimistic.value = emptyMap()
        navigationCache.value = null
        cachedPage.value = null
        savedMessagePage.value = null
        pages.value = emptyMap()
        publishMessages()
        readers.value.forEach { it.clear() }
    }

    internal suspend fun awaitClosed() {
        tableScope.coroutineContext.job.join()
    }

    /** 今の接続で追いついた行を入れる。入れたあとに届いた変更も取りこぼさないよう、もう一度読み直す。 */
    private fun markConnectionSynced() {
        if (onDemand) return
        val rows = successfulSnapshot.value ?: return
        connectionSnapshot.value = rows
        if (successfulSnapshot.value !== rows) connectionSnapshot.update { synced -> if (synced != null) successfulSnapshot.value else null }
    }

    fun refresh(reconnect: Boolean = false) {
        val previous = refreshJob
        if (!reconnect && previous?.isActive == true) return
        // 再接続を呼んだ時点で、切断前の行は「今の接続で追いついたもの」ではなくなる。
        if (reconnect) {
            connectionSnapshot.value = null
            reconnectSync.value = null
        }
        refreshJob = tableScope.launch {
            if (reconnect) {
                previous?.cancelAndJoin()
                // 止めた前回の更新が入れた行も消す。
                connectionSnapshot.value = null
            }
            val source = stream
            if (synchronize && (source?.error != null || !worker.isActive)) {
                // A terminal Electric4k runner cannot be restarted by forceDisconnectAndRefresh.
                worker.cancelAndJoin()
                stream = null
                loading.value = true
                error.value = null
                worker = startSync(readCache = false)
                return@launch
            }
            // A subset read pauses live and resumes it when the read is retried.
            if (reconnect && subsetRequests.reconnect()) return@launch
            if (source == null || source.isPaused() || (!reconnect && loading.value)) return@launch
            try {
                // 確定は startSync の監視が行う（この接続の応答を受け入れてから。下の戻りだけでは決めない）。
                if (reconnect) reconnectSync.value = ReconnectSync(source.status.value.lastSyncedAt)
                source.forceDisconnectAndRefresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Visibility may pause the stream between the check and the refresh call.
                if (!source.isPaused() || source.error != null) {
                    reportShapeError(e)
                    loading.value = false
                }
            }
        }
    }
}

class Repository(
    val config: Config,
    val platform: Platform,
    private val http: HttpClient,
    private val scope: CoroutineScope,
    private val synchronize: Boolean = true,
    initialChannels: List<Row> = emptyList(),
    initialUsers: List<Row> = emptyList(),
    initialMembers: List<Row> = emptyList(),
    private val restoreChannelAccess: suspend (Set<String>, List<Row>, List<Row>) -> Unit = { _, _, _ -> },
) {
    internal val encryptedChannels by lazy { EncryptedChannelHistory(platform, config) }

    /** 保存を待つ前に全画面の平文経路を閉じる。要求や履歴画面が消えても保存は続ける。 */
    internal fun observeEncryption(id: String) {
        if (encryptedChannels.contains(id)) return
        encryptedChannels.observe(id)
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                encryptedChannels.remember()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // メモリの記録は残し、次の remember（送信直前など）で保存を再試行する。
            }
        }
    }

    val api = ZooApi(config, platform, http)
    val channels = SyncedTable("channels", config, platform, http, scope, synchronize = synchronize, initialRows = initialChannels)
    val users = SyncedTable("users", config, platform, http, scope, synchronize = synchronize, initialRows = initialUsers)
    val members = SyncedTable("channel_users", config, platform, http, scope, synchronize = synchronize, initialRows = initialMembers)
    val notificationSettings = SyncedTable("channel_notification_settings", config, platform, http, scope, synchronize = synchronize)
    val notifications = SyncedTable("notifications", config, platform, http, scope, synchronize = synchronize)
    private val dynamic = mutableMapOf<Pair<String, String>, SyncedTable>()
    private val recentMessages = linkedMapOf<String, CachedFeed>()
    /** ディスクに保存した最新ページ。メモリから本文を追い出しても先読みの判定に使う。 */
    private val savedMessagePages = mutableMapOf<String, SavedMessagePage>()
    val channelsWithoutAccess: StateFlow<Set<String>> get() = linkedMessages.deniedChannels
    private val accessStore = Mutex()
    private val confirmedChannels = mutableSetOf<String>()
    private var recheckDeniedAccess = emptySet<String>()
    internal var clock: TimeSource = TimeSource.Monotonic
    var navigationCacheLimit: Int = 8
        set(value) {
            field = value.coerceIn(0, 16)
            if (field == 0) savedMessagePages.clear()
            trimRecentMessages()
        }

    private fun trimRecentMessages() {
        while (recentMessages.size > navigationCacheLimit) recentMessages.remove(recentMessages.keys.first())
    }


    /** Read an existing subscription without starting a channel stream for an OS notification. */
    fun cachedMessages(channelId: String): List<Row> =
        dynamic["messages" to channelId]?.replicatedRows?.value.orEmpty()

    private val linked = lazy {
        LinkedMessages(
            scope,
            openRows = { channelId -> dynamic["messages" to channelId]?.replicatedRows },
            openSource = { channelId -> LinkedChannelTable(channelId, config, platform, http, scope,
                onAccessDenied = { invalidateChannel(channelId) }) },
        )
    }
    /** 本文のリンクが指すメッセージ（開いていないチャンネルの 1 件を取る）。 */
    val linkedMessages: LinkedMessages get() = linked.value

    init {
        scope.launch {
            fun joinedByMe(rows: List<Row>): Set<String> = rows.asSequence()
                .filter { it.text("user_id") == config.userId }.map { it.text("channel_id") }.toSet()
            // 起動時の控えは前回の状態。今の接続で確認できた一覧と照合してから閲覧不可にする。
            var lastChannels = initialChannels
            var knownJoined = joinedByMe(initialMembers)
            var previouslyAccessible = emptySet<String>()
            var lostMembership = emptySet<String>()
            var refusedByDirectory = emptySet<String>()
            combine(channels.connectionRows, members.connectionRows, ::Pair).collect { (current, memberships) ->
                // 再同期中は直前の確定行を使う。起動時の控えは、今の接続の応答と照合するために使う。
                val listed = current ?: lastChannels
                val joined = memberships?.let(::joinedByMe)
                val departures = if (joined == null) emptySet() else knownJoined - joined
                if (memberships != null && joined != null) {
                    accessStore.withLock { confirmSidebarMemberships(memberships, joined - knownJoined) }
                    lostMembership = (lostMembership + (knownJoined - joined)) - joined
                    knownJoined = joined
                }
                val deleted = listed.filter { it.present("deleted_at") }.mapTo(mutableSetOf()) { it.text("id") }
                val present = listed.mapTo(mutableSetOf()) { it.text("id") } - deleted
                val privateChannels = listed.filter { it.isDmChannel() || it.text("is_private") !in setOf("false", "0", "f") }
                    .mapTo(mutableSetOf()) { it.text("id") }
                val left = privateChannels.intersect(lostMembership)
                val removed = if (current == null) emptySet() else lastChannels.map { it.text("id") }.toSet() - present
                val refused = removed + left + deleted.takeIf { current != null }.orEmpty()
                invalidateChannels(refused)
                val publicDepartures = departures - refused
                if (publicDepartures.isNotEmpty()) {
                    for (id in publicDepartures) if (id !in departedMemberships) departedMemberships[id] = null
                    onSidebarChannelsChanged(publicDepartures)
                    withContext(NonCancellable) { accessStore.withLock { platform.forgetChannelMemberships(publicDepartures) } }
                }
                refusedByDirectory += refused
                if (current != null) lastChannels = current
                if (current != null && memberships != null && joined != null) {
                    val accessible = present - (privateChannels - joined)
                    // 一覧と参加がそろってから保存先の失効を解除する。
                    val restored = (refusedByDirectory + recheckDeniedAccess + (accessible - previouslyAccessible))
                        .intersect(accessible)
                    val awaitingConfirmation = channelsWithoutAccess.value - restored
                    confirmChannels(accessible - awaitingConfirmation) { granted ->
                        restoreChannelAccess(granted, current, memberships)
                    }
                    recheckDeniedAccess -= restored
                    refusedByDirectory -= restored
                    previouslyAccessible = accessible
                }
            }
        }
    }

    /** リンク、開いている会話、画面遷移用のキャッシュを、購読を始めずに調べる。 */
    fun hasLoadedCiphertext(channelId: String): Boolean =
        linkedMessages.hasCiphertext(channelId) || recentMessages[channelId]?.rows?.any { it.present("ciphertext") } == true

    fun table(name: String, channelId: String = ""): SyncedTable =
        when (name) {
            "channels" -> channels
            "users" -> users
            "channel_users" -> members
            "channel_notification_settings" -> notificationSettings
            "notifications" -> notifications
            "messages" ->
                dynamic.getOrPut(name to channelId) {
                    require(channelId.isNotBlank())
                    val cached = recentMessages.remove(channelId)
                    SyncedTable(
                        name,
                        config,
                        platform,
                        http,
                        scope,
                        mapOf("channel_id" to channelId),
                        synchronize = synchronize && channelId !in channelsWithoutAccess.value,
                        persist = channelId !in channelsWithoutAccess.value,
                        onDemand = true,
                        initialRows = cached?.rows.orEmpty(),
                        initialCachedPage = cached?.page,
                        cacheClock = clock,
                        onCiphertext = { observeEncryption(channelId) },
                        onAccessDenied = { invalidateChannel(channelId) },
                    )
                }
            else -> error("Unknown Shape resource")
        }

    var onSidebarChannelsChanged: (Set<String>) -> Unit = {}
    private val departedMemberships = mutableMapOf<String, String?>()

    fun sidebarChannelExcluded(id: String): Boolean =
        id in channelsWithoutAccess.value || id in departedMemberships

    fun membershipJoinedAt(id: String): String? =
        (members.connectionRows.value ?: members.replicatedRows.value).firstOrNull {
            it.text("user_id") == config.userId && it.text("channel_id") == id
        }?.text("joined_at")?.ifBlank { null }

    suspend fun forgetChannelMembership(id: String, priorJoinedAt: String?) {
        withContext(NonCancellable) {
            accessStore.withLock {
                departedMemberships[id] = priorJoinedAt
                onSidebarChannelsChanged(setOf(id))
                platform.forgetChannelMemberships(setOf(id))
                // The new membership may have reached the Shape while the leave request was in flight.
                confirmSidebarMemberships(members.connectionRows.value.orEmpty(), emptySet())
            }
        }
    }

    private fun confirmSidebarMemberships(memberships: List<Row>, newlyJoined: Set<String>) {
        var restored = false
        for (row in memberships) {
            if (row.text("user_id") != config.userId) continue
            val id = row.text("channel_id")
            if (id !in departedMemberships) continue
            val joinedAt = row.text("joined_at")
            val previous = departedMemberships[id]
            if (id in newlyJoined || (previous != null && joinedAt.isNotBlank() && joinedAt != previous)) {
                departedMemberships.remove(id)
                restored = true
            }
        }
        if (restored) onSidebarChannelsChanged(emptySet())
    }

    /** A server denial also removes the previous confirmation, even if membership did not change. */
    suspend fun confirmChannels(current: Set<String>, restore: suspend (Set<String>) -> Unit = {}): Set<String> {
        confirmedChannels.retainAll(current)
        val granted = current - confirmedChannels
        confirmedChannels.addAll(granted)
        if (granted.isNotEmpty()) {
            accessStore.withLock { restore(granted intersect confirmedChannels) }
            val stillConfirmed = granted intersect confirmedChannels
            val hadDenied = stillConfirmed.any { it in channelsWithoutAccess.value }
            if (linked.isInitialized()) linkedMessages.allow(stillConfirmed)
            if (hadDenied) onSidebarChannelsChanged(emptySet())
        }
        return granted
    }

    suspend fun invalidateChannel(channelId: String) = invalidateChannels(setOf(channelId))

    suspend fun invalidateChannels(ids: Set<String>) {
        if (ids.isEmpty()) return
        val newlyDenied = ids - channelsWithoutAccess.value
        if (newlyDenied.isEmpty()) return
        confirmedChannels.removeAll(newlyDenied)
        onSidebarChannelsChanged(newlyDenied)
        linkedMessages.invalidate(newlyDenied)
        for (id in newlyDenied) {
            dynamic.remove("messages" to id)?.discardMessageDisplay()
            recentMessages.remove(id)
            savedMessagePages.remove(id)
        }
        withContext(NonCancellable) { accessStore.withLock { platform.revokeChannels(newlyDenied) } }
    }

    private val channelReaders = mutableMapOf<String, Int>()

    /** 表示中の画面ごとに購読を保持し、最後の画面が離れたときだけ関連テーブルを閉じる。 */
    fun retainChannel(channelId: String): () -> Unit {
        if (channelId !in channelReaders) scope.launch { platform.showChannel(channelId, true) }
        channelReaders[channelId] = (channelReaders[channelId] ?: 0) + 1
        var released = false
        return release@{
            if (released) return@release
            released = true
            val remaining = channelReaders.getValue(channelId) - 1
            if (remaining == 0) {
                channelReaders.remove(channelId)
                scope.launch { platform.showChannel(channelId, false) }
                closeChannel(channelId)
            } else channelReaders[channelId] = remaining
        }
    }

    /**
     * チャンネルの購読を閉じる。`keepInMemory` が偽なら、最新ページをメモリの控え（[recentMessages]）に残さない
     * （ディスクの控えは書き込み済みのまま残り、次に開いたときに読む）。
     */
    private fun closeChannel(channelId: String, keepInMemory: Boolean = true) {
        dynamic.keys
            .filter { it.second == channelId }
            .toList()
            .forEach { key ->
                val table = dynamic.remove(key) ?: return@forEach
                if (navigationCacheLimit > 0) {
                    table.lastSavedMessagePage?.let { savedMessagePages[channelId] = it }
                }
                if (keepInMemory && navigationCacheLimit > 0 && table.error.value == null &&
                    table.pageStates.value[PageScope.Main]?.loaded == true
                ) {
                    val cached = table.navigationFeed
                    if (cached != null && cached.rows.isNotEmpty()) {
                        recentMessages[channelId] = cached
                        trimRecentMessages()
                    }
                }
                table.close()
            }
    }

    fun messages(channelId: String) = table("messages", channelId)

    /**
     * 先読みしてよいか。`unreadSince` は未読があるときの既読位置（ミリ秒。未読がなければ null）。
     * 保存済みのチャンネルは、未読があり、控えに他の利用者の未読投稿が 1 件も入っていないか、
     * 控えが [PREFETCH_STALE_AFTER] より古いときだけ取り直す（既読状態 API は最新メッセージの時刻を返さないので、時間で補う）。
     */
    internal fun canPrefetchChannel(channelId: String, unreadSince: Long? = null): Boolean {
        if (channelId in channelsWithoutAccess.value) return false
        if (!synchronize || navigationCacheLimit <= 0 || ("messages" to channelId) in dynamic) return false
        val cached = savedMessagePages[channelId] ?: return true
        if (unreadSince == null) return false
        val newest = cached.newestOtherMessageAt
        if (newest == null || newest <= unreadSince) return true
        return cached.savedAt.elapsedNow() >= PREFETCH_STALE_AFTER
    }

    /**
     * 最新ページを書き込んだら購読を閉じる。その間に画面がこのチャンネルを開いたら、閉じずに引き継ぐ。
     */
    suspend fun prefetchChannel(
        channelId: String,
        unreadSince: Long? = null,
        keepInMemory: Boolean = true,
        activeChannel: () -> String?,
    ) {
        val key = "messages" to channelId
        if (!canPrefetchChannel(channelId, unreadSince) || activeChannel() == channelId) return
        val table = messages(channelId)
        try {
            val loaded = withTimeoutOrNull(PREFETCH_PAGE_TIMEOUT_MILLIS) {
                table.pageStates.first { it[PageScope.Main]?.loaded == true }
            } != null
            if (loaded) withTimeoutOrNull(PREFETCH_PAGE_TIMEOUT_MILLIS) { table.awaitSavedMessagePage() }
        } finally {
            if (activeChannel() != channelId && channelId !in channelReaders) {
                if (dynamic[key] === table) closeChannel(channelId, keepInMemory)
                withContext(NonCancellable) { table.awaitClosed() }
            }
        }
    }

    fun refresh(reconnect: Boolean = false, activeChannelId: String? = null) {
        if (reconnect) recheckDeniedAccess = channelsWithoutAccess.value
        val active = activeChannelId?.let { dynamic["messages" to it] }
        active?.refresh(reconnect)
        (listOf(channels, users, members, notificationSettings, notifications) + dynamic.values)
            .filterNot { it === active }.forEach { it.refresh(reconnect) }
        if (reconnect && linked.isInitialized()) linked.value.refresh()
    }

    fun close() {
        if (linked.isInitialized()) linked.value.close()
        (listOf(channels, users, members, notificationSettings, notifications) + dynamic.values).forEach { it.close() }
        dynamic.clear()
        recentMessages.clear()
        savedMessagePages.clear()
        http.close()
    }
}
