package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject

/** 参加中のスレッドの 1 行（`GET /api/threads` の `items`）。 */
data class JoinedThread(val id: String, val channelId: String, val content: String, val replies: Int)

/**
 * チャンネル一覧の、各チャンネルの下に並べる参加中のスレッド（Web の `useThreadIndex`、iOS の `ChannelThreads`）。
 *
 * - 最初は 1 ページだけ取る。「さらに表示」で古い方へ広げる。広げたあとの更新は、広げた範囲（`through`）まで取り直す。
 * - 返信のないスレッドと、アーカイブ済みのスレッドは出さない。
 * - 取得に失敗しても直前の一覧を残す。
 */
class JoinedThreads(private val request: suspend (String) -> JsonElement) {
    var threads by mutableStateOf<List<JoinedThread>>(emptyList())
        private set
    var hasMore by mutableStateOf(false)
        private set
    var loaded by mutableStateOf(false)
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf(false)
        private set

    private val lock = Mutex()
    private var cursor: String? = null
    private var expanded = false
    /** 失敗した取得（追加ページなら true）。[retry] で同じ取得をやり直す。 */
    private var failedAppend: Boolean? = null

    fun byChannel(): Map<String, List<JoinedThread>> = threads.groupBy { it.channelId }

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

    fun clear() {
        threads = emptyList()
        loaded = false
        cursor = null
        expanded = false
        hasMore = false
        error = false
        failedAppend = null
    }

    /** [lock] の中で呼ぶ。 */
    private suspend fun fetch(append: Boolean) {
        if (append && cursor == null) return
        val rebuild = !append && expanded
        val through = if (rebuild) cursor else null
        loading = true
        try {
            var before = if (append) cursor else null
            val seen = mutableSetOf<String>()
            val rows = mutableListOf<Row>()
            do {
                before?.let(seen::add)
                val query = buildList {
                    before?.let { add("before=${it.encodeURLParameter()}") }
                    through?.let { add("through=${it.encodeURLParameter()}") }
                }.joinToString("&").let { if (it.isEmpty()) "" else "?$it" }
                val page = request("/api/threads$query").jsonObject
                rows += page.array("items").rows()
                val next = page.text("next_cursor").ifBlank { null }
                if (next != null && next in seen) throw IllegalStateException("Repeated thread cursor")
                before = next
            } while (rebuild && before != null)
            val fetched = rows.map {
                JoinedThread(it.text("id"), it.text("channel_id"), it.text("content"),
                    it.text("reply_count").toIntOrNull() ?: 0) to it.present("thread_archive_at")
            }
            // 更新中に並びが変わったスレッドは、ページの境目で重複することがある。新しい方を使う。
            val merged = LinkedHashMap<String, Pair<JoinedThread, Boolean>>()
            if (append) threads.forEach { merged[it.id] = it to false }
            fetched.forEach { merged[it.first.id] = it }
            threads = merged.values.filter { (thread, archived) -> thread.replies > 0 && !archived }.map { it.first }
            cursor = if (rebuild) through else before
            expanded = append || rebuild
            hasMore = cursor != null
            loaded = true
            error = false
            failedAppend = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            error = true
            failedAppend = append
        } finally {
            loading = false
        }
    }
}
