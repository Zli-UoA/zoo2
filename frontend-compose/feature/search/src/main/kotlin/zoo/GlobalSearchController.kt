package zoo

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.datetime.plus

/**
 * Server-side search (`GET /api/search`, docs/search.md) for the `/search` screen.
 *
 * One request at a time: a newer query or kind waits for the running request and its
 * stale result is dropped. Older pages are only read on request (`loadOlder`), because the
 * server scans at most 12 months per request and may return fewer items with a cursor.
 * Android's ConnectedScreenState owns one controller per window. Returning from a
 * result keeps the loaded pages without changing the search in another window.
 */
class GlobalSearchController(
    private val app: Session,
    private val scope: CoroutineScope = app.scope,
    initiallyVisible: Boolean = true,
) {
    var query by mutableStateOf("")
        private set

    var type by mutableStateOf(GlobalSearchType.All)
        private set

    var filters by mutableStateOf(GlobalSearchFilters())
        private set

    var items by mutableStateOf<List<Row>>(emptyList(), referentialEqualityPolicy())
        private set

    var nextCursor by mutableStateOf<String?>(null)
        private set

    var searchedUntil by mutableStateOf<String?>(null)
        private set

    /** The first page of the current query is pending. */
    var loading by mutableStateOf(false)
        private set

    var loadingOlder by mutableStateOf(false)
        private set

    var error by mutableStateOf(false)
        private set

    /** The current query has a first page (possibly empty). */
    var loaded by mutableStateOf(false)
        private set

    private data class Request(
        val generation: Int,
        val query: String,
        val type: GlobalSearchType,
        val filters: GlobalSearchFilters,
        val cursor: String?,
    )

    private var generation = 0
    private var pending: Request? = null
    private var running: Request? = null
    private var visible = initiallyVisible
    private var failed: Request? = null
    private var worker: Job? = null
    private val requests = Mutex()

    /** When the current first page arrived (epoch ms); `null` until then. */
    private var fetchedAt: Long? = null

    private val deletedMessages = linkedSetOf<Pair<String, String>>()
    private var deletion = 0L

    fun removeDeletedMessage(channelId: String, messageId: String) {
        if (messageId.isBlank()) return
        val key = channelId to messageId
        if (!deletedMessages.add(key)) return
        deletion++
        if (deletedMessages.size > 512) deletedMessages.remove(deletedMessages.first())
        items = items.filterNot { messageKey(it, type) == key }
    }

    private fun messageKey(row: Row, kind: GlobalSearchType): Pair<String, String>? {
        val id = when {
            isGlobalSearchFile(row, kind) -> row.text("message_id")
            row.text("kind") == "note" -> return null
            else -> row.text("id")
        }
        return row.text("channel_id") to id
    }

    fun search(text: String, kind: GlobalSearchType = type, filter: GlobalSearchFilters = filters) {
        val next = text.trim()
        val normalized = filter.normalized()
        if (next == query && kind == type && normalized == filters) return
        start(next, kind, normalized)
    }

    /**
     * Follows the words, kind and filters of a `/search` route (`globalSearchRoute`). Returns the words for
     * the field when the route changed them (a link or a restored route); our own `replace` already matches.
     */
    fun followRoute(route: GlobalSearchRoute): String? {
        if (route.query.trim() == query && route.type == type && route.filters.normalized() == filters) return null
        search(route.query, route.type, route.filters)
        return route.query
    }

    /** Searches the same words again from the newest month (the IME search key, or a stale reopen). */
    fun refresh() {
        if (query.isNotEmpty()) start(query, type, filters)
    }

    /** On reopening the screen: reuse the loaded pages for [REUSE_MS] (as Web), then search again. */
    fun refreshIfStale(now: Long = nowMillis()) {
        val at = fetchedAt ?: return
        if (!loading && !loadingOlder && now - at >= REUSE_MS) refresh()
    }

    private fun start(next: String, kind: GlobalSearchType, filter: GlobalSearchFilters) {
        query = next
        type = kind
        filters = filter
        generation++
        items = emptyList()
        nextCursor = null
        searchedUntil = null
        error = false
        failed = null
        loaded = false
        loadingOlder = false
        fetchedAt = null
        // The server rejects these with 400 and a retry cannot pass, so the screen explains them instead.
        if (next.isEmpty() || searchQueryProblem(next) != null) {
            pending = null
            loading = false
            return
        }
        loading = true
        enqueue(Request(generation, next, kind, filter, null))
    }

    fun loadOlder() {
        val cursor = nextCursor ?: return
        if (loading || loadingOlder || error || pending != null) return
        loadingOlder = true
        enqueue(Request(generation, query, type, filters, cursor))
    }

    fun retry() {
        val request = failed ?: return
        if (request.generation != generation) return
        failed = null
        error = false
        if (request.cursor == null) loading = true else loadingOlder = true
        enqueue(request)
    }

    private fun enqueue(request: Request) {
        pending = request
        startWorker()
    }

    /** 非表示では窓ごとに停止する。中断したページだけを、同じ語・条件・カーソルで再開する。 */
    fun setVisible(value: Boolean) {
        if (visible == value) return
        visible = value
        if (value) {
            startWorker()
        } else {
            val current = pending ?: running?.takeIf { it.generation == generation }
            if (current != null) pending = current.copy(generation = ++generation)
            worker?.cancel()
        }
    }

    private fun startWorker() {
        if (!visible || pending == null || worker?.isActive == true) return
        worker = scope.launch {
            // 取り消しをすぐ受け付けない通信でも、再訪と重ねない。
            requests.withLock {
                while (isActive && visible) {
                    val next = pending ?: break
                    pending = null
                    running = next
                    try { fetch(next) } finally { running = null }
                }
            }
        }
    }

    private suspend fun fetch(request: Request) {
        try {
            val response =
                app.api.request(globalSearchRequestPath(request.query, request.type, request.filters, request.cursor))
                    .objectOrEmpty()
            if (request.generation != generation) return
            // 削除が変換中に届いたら、同じ応答に新しい削除情報を適用する。再取得はしない。
            while (true) {
                val version = deletion
                val removed = deletedMessages.toSet()
                val previous = items
                val merged = withContext(app.repo.platform.messageDispatcher ?: kotlin.coroutines.EmptyCoroutineContext) {
                    val incoming = response["items"]?.rows().orEmpty()
                        .filterNot { messageKey(it, request.type) in removed }
                    if (request.cursor == null) incoming else {
                        val seen = previous.mapTo(mutableSetOf()) { globalSearchKey(it, request.type) }
                        previous + incoming.filter { seen.add(globalSearchKey(it, request.type)) }
                    }
                }
                currentCoroutineContext().ensureActive()
                if (request.generation != generation) return
                if (version != deletion) continue
                items = merged
                break
            }
            nextCursor = response.text("next_cursor").ifEmpty { null }
            searchedUntil = response.text("searched_until").ifEmpty { null }
            if (request.cursor == null) fetchedAt = nowMillis()
            loaded = true
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (request.generation == generation) {
                failed = request
                error = true
            }
        } finally {
            if (request.generation == generation) {
                if (request.cursor == null) loading = false else loadingOlder = false
            }
        }
    }

    companion object {
        const val PAGE_SIZE = SEARCH_PAGE_SIZE

        /** Web's `REUSE_MS`: returning within this keeps the results, later ones search again. */
        const val REUSE_MS = 5 * 60_000L

        private fun nowMillis() = kotlin.time.Clock.System.now().toEpochMilliseconds()
    }
}
