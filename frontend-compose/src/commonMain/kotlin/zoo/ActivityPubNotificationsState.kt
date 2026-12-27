package zoo

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlinx.coroutines.sync.withLock

/** The notification feed is shared by the rail count and its screen. */
class ActivityPubNotificationsState(
    private val app: Session,
    private val displayDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val subscribe: (() -> Unit) -> (() -> Unit) = { app.homeLive.subscribe(it) },
) {
    // 設定で「ホームを表示」をオフにしているあいだは、取得済みの通知も件数も外に出さない（オンに戻すと取り直す）。
    private val enabled: Boolean get() = app.env.homeVisible

    private var loadedItems by mutableStateOf<List<Row>>(emptyList())
    val items: List<Row> get() = if (enabled) loadedItems else emptyList()

    private var showingSaved = false
    private var restoreAttempted = false

    private var loadedUnreadCount by mutableStateOf(0)
    val unreadCount: Int get() = if (enabled) loadedUnreadCount else 0

    private var loadingHead by mutableStateOf(true)
    val loading: Boolean get() = enabled && loadingHead

    var loadingMore by mutableStateOf(false)
        private set

    private var loadError by mutableStateOf(false)
    val error: Boolean get() = enabled && loadError

    private var loadedAppendError by mutableStateOf(false)
    val appendError: Boolean get() = enabled && loadedAppendError

    private var loadedNextCursor by mutableStateOf<String?>(null)
    val nextCursor: String? get() = loadedNextCursor.takeIf { enabled }

    private var visibleIds = emptyList<String>()
    private data class Gap(val anchors: Set<String>, val resume: String?)
    private var gap: Gap? = null
    private data class SavedHead(val rows: List<Row>, val count: Int, val generation: Long)
    private var savedHead: SavedHead? = null
    private val diskWrites = kotlinx.coroutines.sync.Mutex()

    private suspend fun saveHead() = diskWrites.withLock {
        val head = savedHead ?: return@withLock
        val value = obj("items" to ActivityPubDisplay.rows(head.rows, 100, displayDispatcher), "unread_count" to head.count)
        app.platform.saveActivityPubDisplay(ActivityPubDisplay.notifications, value, head.generation, dispatcher = displayDispatcher)
    }

    private suspend fun confirmSavedReads(
        ids: Set<String>, allThroughVersion: Long? = null, knownUnread: Set<String> = emptySet(), allInMemory: Boolean = false,
    ) {
        val head = savedHead
        if (head != null) {
            val changed = head.rows.filter { !it.flag("is_read") && it.text("id") in ids }.mapTo(mutableSetOf()) { it.text("id") }
            val outsideHead = knownUnread - head.rows.mapTo(mutableSetOf()) { it.text("id") }
            savedHead = head.copy(rows = head.rows.map { row ->
                if (allInMemory || row.text("id") in ids) JsonObject(row + ("is_read" to JsonPrimitive(true))) else row
            }, count = if (allInMemory) 0 else (head.count - (changed + outsideHead).size).coerceAtLeast(0))
        }
        diskWrites.withLock { app.platform.acknowledgeActivityPubDisplay(ids, allThroughVersion) }
    }

    private var readRevision = 0
    private var visibilityEpoch = 0
    fun viewport(ids: List<String>) {
        val next = ids.take(100)
        if (enabled && next != visibleIds && next.any { id -> loadedItems.indexOfFirst { it.text("id") == id } >= 100 }) updates.request()
        visibleIds = next
    }
    private var generation = 0
    private var started = false
    private var startedOnline = false
    private var deferred = false
    private val pendingReads = mutableSetOf<String>()
    private var request: Job? = null
    private var unsubscribe: (() -> Unit)? = null
    private var closed = false
    private var queuedMore: Job? = null
    private val updates = CoalescedRefresh(app.scope, allowed = { !closed && enabled && app.env.visible && app.env.online }) { refresh().join() }

    fun ensureLoaded() {
        if (enabled && (!started || !startedOnline && app.env.online && app.env.visible) &&
            request?.isActive != true) refresh()
    }

    fun refresh(): Job {
        if (closed || !enabled) return app.scope.launch {}
        request?.takeIf { it.isActive }?.let { deferred = true; return it }
        deferred = false
        started = true
        if (unsubscribe == null) unsubscribe = subscribe { invalidate() }
        val ticket = ++generation
        return app.scope.launch(start = CoroutineStart.LAZY) {
            do {
                deferred = false
                restore(ticket)
                if (app.env.online && app.env.visible) {
                    startedOnline = true
                    fetch(append = false, ticket = ticket)
                }
            } while (deferred && !closed && enabled && app.env.visible && app.env.online)
        }.also { request = it; it.start() }
    }

    fun loadMore() {
        if (closed || !enabled || !app.env.visible || !app.env.online ||
            loadedNextCursor == null || loadingHead || loadingMore) return
        val running = request?.takeIf { it.isActive }
        if (running != null) {
            if (queuedMore?.isActive != true) queuedMore = app.scope.launch {
                running.join()
                queuedMore = null
                loadMore()
            }
            return
        }
        val ticket = ++generation
        loadingMore = true
        app.scope.launch(start = CoroutineStart.LAZY) {
            fetch(append = true, ticket = ticket)
            if (deferred && !closed) { request = null; refresh() }
        }.also { request = it; it.start() }
    }

    private var revokedWhileRestoring: MutableSet<String>? = null

    private suspend fun restore(ticket: Int) {
        if (restoreAttempted) return
        val revoked = mutableSetOf<String>()
        revokedWhileRestoring = revoked
        try {
            val diskGeneration = app.platform.activityPubDisplayGeneration()
            val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.notifications, displayDispatcher)
            if (ticket != generation) return
            restoreAttempted = true
            if (!saved.containsKey("items")) return
            val (discarded, kept) = saved.array("items").rows().partition {
                it.text("post_id") in revoked || it.text("target_post_id") in revoked
            }
            loadedItems = kept
            val unread = saved["unread_count"]?.jsonPrimitive?.intOrNull ?: 0
            loadedUnreadCount = (unread - discarded.count { !it.flag("is_read") }).coerceAtLeast(0)
            savedHead = SavedHead(loadedItems, loadedUnreadCount, diskGeneration)
            showingSaved = true
            loadingHead = false
        } finally {
            if (revokedWhileRestoring === revoked) revokedWhileRestoring = null
        }
    }

    private suspend fun fetch(append: Boolean, ticket: Int) {
        try {
            val diskGeneration = app.platform.activityPubDisplayGeneration()
            val readsAtStart = readRevision
            val suffix = if (append) loadedNextCursor?.let { "?before=${it.encodeURLParameter()}" }.orEmpty() else ""
            val response = app.api.request("/api/activitypub/notifications$suffix").objectOrEmpty()
            if (ticket != generation) return
            val incoming = response["items"]?.rows().orEmpty()
            val headIds = incoming.map { it.text("id") }.toSet()
            val check = if (append) emptyList() else visibleIds.filterNot { it in headIds }
            val checked = if (check.isEmpty()) emptyList() else app.api.request(
                "/api/activitypub/notifications/entries", "POST", obj("entries" to JsonArray(check.map(::JsonPrimitive))),
            ).objectOrEmpty()["items"]?.rows().orEmpty()
            if (ticket != generation) return
            val updates = (incoming + checked).associateBy { it.text("id") }
            val retained = if (showingSaved) loadedItems.filter { it.text("id") in updates } else loadedItems
            val firstAfterRestore = showingSaved
            val latest = if (showingSaved) emptyMap() else retained.associateBy { it.text("id") }
            val cursor = response.text("next_cursor").takeIf { it.isNotEmpty() }
            loadedItems = (if (append) retained + incoming.filterNot { row -> retained.any { it.text("id") == row.text("id") } }
                else incoming + (if (cursor != null) retained.filterNot { it.text("id") in headIds } else emptyList()))
                .filter { it.text("id") !in check || it.text("id") in updates }
                .map { row -> (updates[row.text("id")] ?: row).let { updated ->
                    if (latest[row.text("id")]?.flag("is_read") == true) JsonObject(updated + ("is_read" to JsonPrimitive(true))) else updated
                } }
                .let { rows -> if (rows.any { it.text("created_at").isEmpty() }) rows else rows.sortedWith(compareByDescending<Row> { notificationTimestamp(it.text("created_at")) }.thenByDescending { it.text("id") }) }
                .map { if (it.text("id") in pendingReads) JsonObject(it + ("is_read" to JsonPrimitive(true))) else it }
            if (!append && readsAtStart == readRevision) loadedUnreadCount = ((response["unread_count"]?.jsonPrimitive?.intOrNull ?: 0) - incoming.count { !it.flag("is_read") && it.text("id") in pendingReads }).coerceAtLeast(0)
            if (append) {
                val missing = gap
                if (missing != null && incoming.any { it.text("id") in missing.anchors }) {
                    loadedNextCursor = missing.resume
                    gap = null
                } else {
                    loadedNextCursor = cursor
                    if (cursor == null) gap = null
                }
            } else if (firstAfterRestore || cursor == null || retained.isEmpty()) {
                loadedNextCursor = cursor
                gap = null
            } else if (retained.none { it.text("id") in headIds }) {
                if (gap == null) gap = Gap(retained.map { it.text("id") }.toSet(), loadedNextCursor)
                loadedNextCursor = cursor
            } else if (gap == null && loadedNextCursor != null && retained.all { it.text("id") in headIds }) {
                loadedNextCursor = cursor
            }
            if (append || loadedNextCursor == null) loadedAppendError = false
            loadError = false
            showingSaved = false
            if (!append) {
                val prior = savedHead
                val confirmed = if (readsAtStart == readRevision || prior == null) emptySet() else
                    prior.rows.filter { it.flag("is_read") }.mapTo(mutableSetOf()) { it.text("id") }
                val count = if (readsAtStart != readRevision && prior != null) prior.count else
                    response["unread_count"]?.jsonPrimitive?.intOrNull ?: 0
                savedHead = SavedHead(incoming.map { row ->
                    if (row.text("id") in confirmed) JsonObject(row + ("is_read" to JsonPrimitive(true))) else row
                }, count, diskGeneration)
                saveHead()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (failure: Exception) {
            if (ticket == generation) {
                if (append) loadedAppendError = true else loadError = true
                if (!append && (failure as? ApiException)?.status in listOf(403, 404)) {
                    loadedItems = emptyList()
                    loadedUnreadCount = 0
                    loadedNextCursor = null
                    gap = null
                    showingSaved = false
                    savedHead = null
                    app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.notifications))
                }
            }
        } finally {
            if (ticket == generation) {
                if (append) loadingMore = false else loadingHead = false
            }
        }
    }

    fun discardPost(id: String) {
        revokedWhileRestoring?.add(id)
        val removed = loadedItems.filter { it.text("post_id") == id || it.text("target_post_id") == id }
        if (removed.isEmpty()) return
        generation++
        request?.cancel()
        request = null
        queuedMore?.cancel()
        queuedMore = null
        loadingHead = false
        loadingMore = false
        savedHead = null
        loadedItems = loadedItems - removed.toSet()
        loadedUnreadCount = (loadedUnreadCount - removed.count { !it.flag("is_read") }).coerceAtLeast(0)
    }

    internal suspend fun acknowledge(ids: Set<String>) {
        val changed = loadedItems.filter { !it.flag("is_read") && it.text("id") in ids }.mapTo(mutableSetOf()) { it.text("id") }
        if (changed.isEmpty()) {
            diskWrites.withLock { app.platform.acknowledgeActivityPubDisplay(ids) }
            return
        }
        readRevision++
        loadedItems = loadedItems.map { if (it.text("id") in ids) JsonObject(it + ("is_read" to JsonPrimitive(true))) else it }
        loadedUnreadCount = (loadedUnreadCount - changed.size).coerceAtLeast(0)
        confirmSavedReads(ids, knownUnread = changed)
    }

    suspend fun markRead(ids: List<String>? = null) {
        if (!enabled || (ids != null && ids.isEmpty())) return
        val selected = ids?.toSet() ?: loadedItems.filterNot { it.flag("is_read") }.map { it.text("id") }.toSet()
        val changed = loadedItems.filter { !it.flag("is_read") && it.text("id") in selected }.map { it.text("id") }.toSet()
        readRevision++
        pendingReads.addAll(selected)
        loadedItems = loadedItems.map { if (it.text("id") in selected) JsonObject(it + ("is_read" to JsonPrimitive(true))) else it }
        val previousCount = loadedUnreadCount
        val epoch = visibilityEpoch
        loadedUnreadCount = if (ids == null) 0 else (loadedUnreadCount - changed.size).coerceAtLeast(0)
        val headAtStart = savedHead
        var allThroughVersion: Long? = null
        try {
            if (ids == null) allThroughVersion = app.platform.activityPubDisplayGeneration()
            app.api.request("/api/activitypub/notifications/read", "POST", if (ids == null) obj() else obj("ids" to JsonArray(selected.map(::JsonPrimitive))))
        } catch (e: Exception) {
            // 書き込み中に隠して一覧を捨てたときは、古い件数を書き戻さない。
            if (epoch == visibilityEpoch) {
                readRevision++
                loadedItems = loadedItems.map { if (it.text("id") in changed) JsonObject(it + ("is_read" to JsonPrimitive(false))) else it }
                loadedUnreadCount = previousCount
            }
            throw e
        } finally { pendingReads.removeAll(selected) }
        if (epoch == visibilityEpoch) {
            readRevision++
            confirmSavedReads(selected, allThroughVersion, knownUnread = changed,
                allInMemory = ids == null && savedHead === headAtStart)
        } else {
            diskWrites.withLock { app.platform.acknowledgeActivityPubDisplay(selected, allThroughVersion) }
        }
    }

    suspend fun act(path: String, body: Row) {
        if (!enabled) return
        app.api.request(path, "POST", body)
        refresh().join()
    }

    /**
     * 「ホームを表示」が変わったときに呼ぶ。オフにしたら取得と `/api/home/live` の購読を止め、オンに戻したら取り直す。
     */
    fun homeVisibilityChanged() {
        if (closed) return
        if (enabled) {
            refresh()
            return
        }
        generation++
        readRevision++
        visibilityEpoch++
        request?.cancel()
        request = null
        queuedMore?.cancel()
        queuedMore = null
        deferred = false
        unsubscribe?.invoke()
        unsubscribe = null
        // 取得済みの通知・件数・続きの位置を捨てる。オンに戻したときは読み込み中から取り直し、古い一覧を混ぜない。
        loadedItems = emptyList()
        loadedUnreadCount = 0
        showingSaved = false
        savedHead = null
        restoreAttempted = true
        loadedNextCursor = null
        loadError = false
        loadedAppendError = false
        loadingHead = true
        loadingMore = false
        visibleIds = emptyList()
        gap = null
        pendingReads.clear()
        started = false
        startedOnline = false
    }

    fun invalidate() {
        if (started && !closed && enabled) updates.request()
    }

    fun close() {
        closed = true
        updates.close()
        queuedMore?.cancel()
        generation++
        request?.cancel()
        unsubscribe?.invoke()
        unsubscribe = null
    }
}
