package zoo

import kotlinx.serialization.json.*

/** 1 回の subset snapshot で取る行数と、オフライン用の控えの行数。Web の `MESSAGE_PAGE_SIZE` と揃える。 */
const val MESSAGE_PAGE_SIZE = 50

/** 同期側が保持するスナップショットに、更新が既に含まれているかを調べる。 */
fun interface HistorySnapshot {
    fun contains(change: JsonElement): Boolean
}

sealed interface UnreadWindowResult {
    data object Unavailable : UnreadWindowResult
}

/** Stable message ID and actual lazy-list offset; neither contains display text. */
data class ConversationViewport(val messageId: String?, val offset: Int, val followTail: Boolean)

/** A contiguous history range opened at a message or at the first unread boundary. */
data class MessageHistoryWindow(
    val cursor: String?,
    val scope: PageScope,
    val anchor: Pair<String, String>,
    val readerId: String?,
    val olderCursor: Pair<String, String>?,
    val newerCursor: Pair<String, String>?,
    val records: Map<String, Row>,
    val unreadKeys: Set<String> = emptySet(),
    val snapshots: Map<String, HistorySnapshot> = emptyMap(),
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

    fun append(records: Map<String, Row>, next: Pair<String, String>?, metadata: HistorySnapshot): MessageHistoryWindow =
        copy(records = this.records + records, newerCursor = next, snapshots = snapshots + records.keys.associateWith { metadata },
            unreadKeys = if (isUnread) unreadKeys + records.keys else unreadKeys)

    fun applyChanges(batch: JsonArray): MessageHistoryWindow {
        val edits = batch.filter { change ->
            val metadata = snapshots[change.jsonObject.text("key")] ?: return@filter true
            !metadata.contains(change)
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

fun applyHistoryChanges(records: Map<String, Row>, batch: JsonArray): Map<String, Row> {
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
class MessageBatch(
    val generation: Int,
    val revision: Long,
    val confirmed: List<Row>,
    val rows: List<Row>,
    val pages: Map<PageScope, PageState>,
    val cachedMainPage: PageState?,
    val pending: Map<String, Row?>,
    /** 現在の接続で確認できた範囲だけを、別の最新の取得と組み合わせる。 */
    val connectionConfirmed: Boolean = true,
)

fun compareNewestFirst(a: Row, b: Row): Int {
    val byTime = b.text("created_at").compareTo(a.text("created_at"))
    return if (byTime != 0) byTime else b.text("id").compareTo(a.text("id"))
}

/** オフライン用の控えに残す行: チャンネル直下で、削除されていない最新のページ。 */
fun feedCacheRows(rows: List<Row>, limit: Int = MESSAGE_PAGE_SIZE): List<Row> =
    rows
        .filter { it.text("parent_id").isEmpty() && !it.present("deleted_at") }
        .sortedWith(::compareNewestFirst)
        .take(limit)

data class CachedFeed(val rows: List<Row>, val page: PageState? = null) {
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

fun cacheFeed(rows: List<Row>, page: PageState): CachedFeed {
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
