package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.setValue
import io.ktor.http.encodeURLParameter
import kotlin.coroutines.EmptyCoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

/** 参加中のスレッドの 1 行（`GET /api/threads` の `items`）。 */
data class JoinedThread(val id: String, val channelId: String, val content: String, val replies: Int)

const val joinedThreadsCacheKey = "zoo-joined-threads:v1"
private const val JOINED_THREADS_PROJECTION_LIMIT = 100

/** Server excerpts and activity cursors are deliberately absent from the local sidebar projection. */
fun encodeJoinedThreads(threads: List<JoinedThread>): String = buildJsonArray {
    threads.take(JOINED_THREADS_PROJECTION_LIMIT).forEach { thread ->
        add(buildJsonObject {
            put("id", thread.id)
            put("channel_id", thread.channelId)
            put("reply_count", thread.replies)
        })
    }
}.toString()

fun decodeJoinedThreads(raw: String): List<JoinedThread> =
    json.parseToJsonElement(raw).jsonArray.take(JOINED_THREADS_PROJECTION_LIMIT).mapNotNull {
        val row = it as? JsonObject ?: return@mapNotNull null
        val id = row.text("id")
        val channel = row.text("channel_id")
        val replies = row.text("reply_count").toIntOrNull() ?: return@mapNotNull null
        if (id.isNotBlank() && channel.isNotBlank() && replies > 0) JoinedThread(id, channel, "", replies) else null
    }.distinctBy { it.id }

/**
 * チャンネル一覧の、各チャンネルの下に並べる参加中のスレッド（Web の `useThreadIndex`、iOS の `ChannelThreads`）。
 *
 * - 最初は 1 ページだけ取る。「さらに表示」で古い方へ広げる。広げたあとの更新は、広げた範囲（`through`）まで取り直す。
 * - 返信のないスレッドと、アーカイブ済みのスレッドは出さない。
 * - 取得に失敗しても直前の一覧を残す。
 */
class JoinedThreads(
    initial: List<JoinedThread>? = null,
    private val save: suspend (List<JoinedThread>, () -> Boolean) -> Unit = { _, _ -> },
    private val delete: suspend (String) -> Unit = {},
    private val excluded: (String) -> Boolean = { false },
    private val restore: (suspend () -> List<JoinedThread>?)? = null,
    private val revoke: suspend () -> Unit = {},
    private val connection: () -> Int = { 0 },
    private val dispatcher: CoroutineDispatcher? = null,
    private val request: suspend (String) -> JsonElement,
) {
    var threads by mutableStateOf(initial.orEmpty(), referentialEqualityPolicy())
        private set
    var hasMore by mutableStateOf(false)
        private set
    var loaded by mutableStateOf(initial != null)
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf(false)
        private set

    private val lock = Mutex()
    private val revision = MutableStateFlow(0L)
    private var cursor: String? = null
    internal var confirmedConnection by mutableStateOf<Int?>(null)
        private set
    private var expanded = false
    /** 失敗した取得（追加ページなら true）。[retry] で同じ取得をやり直す。 */
    private var failedAppend: Boolean? = null

    fun byChannel(): Map<String, List<JoinedThread>> = threads.groupBy { it.channelId }

    /** 起動時に控えがない場合だけ。同時に走る同期、退室、スレッド削除を巻き戻さない。 */
    internal suspend fun restoreSaved() {
        if (loaded || restore == null) return
        val current = revision.value
        val saved = try {
            val value = restore.invoke() ?: return
            withContext(dispatcher ?: EmptyCoroutineContext) { value.filterNot { excluded(it.channelId) } }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { return }
        if (!loaded && current == revision.value) {
            threads = saved
            loaded = true
        }
    }

    suspend fun refresh() = lock.withLock { fetch(append = false) }

    /** 押した時点の続きを 1 ページだけ取る。続けて押しても、取得中の分と同じページなら取り直さない。 */
    suspend fun loadMore() {
        val requested = cursor ?: return
        lock.withLock { if (cursor == requested) fetch(append = true) }
    }

    /**
     * 失敗した取得をやり直す（直前の一覧は残したまま）。続けて押しても 1 件にまとめる:
     * 追加ページかどうかはロックの中で決め、先の再試行が成功していれば何もしない。
     */
    suspend fun retry() = lock.withLock {
        val append = failedAppend ?: return@withLock
        fetch(append)
    }

    fun removeChannels(ids: Set<String>) {
        revision.value++
        threads = threads.filterNot { it.channelId in ids }
    }

    suspend fun removeThread(id: String) {
        revision.value++
        threads = threads.filterNot { it.id == id }
        withContext(NonCancellable) { delete(id) }
    }

    private suspend fun persist() {
        val current = revision.value
        try {
            save(threads) { revision.value == current }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The request succeeded. Storage failure must not replace the live list with an error.
        }
    }

    fun clear() {
        revision.value++
        threads = emptyList()
        loaded = false
        confirmedConnection = null
        cursor = null
        expanded = false
        hasMore = false
        error = false
        failedAppend = null
    }

    private class Page(val threads: List<JoinedThread>, val cursor: String?)

    /** 次のページには直前の応答にあるカーソルが必要。展開範囲を全部作り直すまで行を替えない。 */
    private suspend fun readPage(append: Boolean, rebuild: Boolean, current: () -> Boolean): Page {
        val through = if (rebuild) cursor else null
        var before = if (append) cursor else null
        val seen = mutableSetOf<String>()
        val rows = mutableListOf<Row>()
        val context = dispatcher ?: EmptyCoroutineContext
        do {
            before?.let(seen::add)
            val query = buildList {
                before?.let { add("before=${it.encodeURLParameter()}") }
                through?.let { add("through=${it.encodeURLParameter()}") }
            }.joinToString("&").let { if (it.isEmpty()) "" else "?$it" }
            val page = request("/api/threads$query").jsonObject
            currentCoroutineContext().ensureActive()
            check(current())
            rows += withContext(context) { page.getValue("items").confirmedRows() }
            val next = page.text("next_cursor").ifBlank { null }
            check(next == null || next !in seen) { "Repeated thread cursor" }
            before = next
        } while (rebuild && before != null)
        val previous = threads
        return withContext(context) {
            val merged = linkedMapOf<String, JoinedThread>()
            if (append) previous.associateByTo(merged) { it.id }
            for (row in rows) {
                val id = row.text("id")
                val channel = row.text("channel_id")
                val replies = requireNotNull(row.text("reply_count").toIntOrNull())
                require(id.isNotBlank() && channel.isNotBlank() && replies >= 0)
                if (replies == 0 || row.present("thread_archive_at")) merged.remove(id)
                else merged[id] = JoinedThread(id, channel, row.text("content"), replies)
            }
            Page(merged.values.filterNot { excluded(it.channelId) }, if (rebuild) through else before)
        }
    }

    /** [lock] の中で呼ぶ。 */
    private suspend fun fetch(append: Boolean) {
        if (append && cursor == null) return
        val started = revision.value
        val network = connection()
        val rebuild = !append && expanded
        fun current() = revision.value == started && network == connection()
        loading = true
        try {
            DisplayRead { readPage(append, rebuild, ::current) }.collect(::current, onDenied = {
                clear()
                withContext(NonCancellable) { revoke() }
            }) { page, _ ->
                revision.value++
                threads = page.threads
                cursor = page.cursor
                expanded = append || rebuild
                hasMore = cursor != null
                loaded = true
                confirmedConnection = network
                error = false
                failedAppend = null
                persist()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            if (!current()) return
            error = true
            failedAppend = append
        } finally {
            loading = false
        }
    }
}
