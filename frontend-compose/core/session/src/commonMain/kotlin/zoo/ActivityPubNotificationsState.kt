package zoo

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** The notification feed is shared by the rail count and its screen. */
class ActivityPubNotificationsState(
    private val app: Session,
    private val displayDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val subscribe: (() -> Unit) -> (() -> Unit) = { app.homeLive.subscribe(it) },
) {
    // 設定で「ホームを表示」をオフにしているあいだは、取得済みの通知も件数も外に出さない（オンに戻すと取り直す）。
    private val enabled: Boolean get() = app.env.homeVisible

    private var loadedItems by mutableStateOf<List<Row>>(emptyList(), referentialEqualityPolicy())
    private var positions = emptyMap<String, Int>()
    var accessRevision by mutableIntStateOf(0)
        private set
    val items: List<Row> get() = if (enabled) loadedItems else emptyList()

    internal class Head(val items: List<Row>, val unread: Int, val cursor: String?, val access: Int)
    private fun emptyHead() = Head(emptyList(), 0, null, accessRevision)
    private val heads = MutableStateFlow(DisplaySources<Head>(current = if (enabled) null else emptyHead()))
    internal val displaySources = heads.asStateFlow()

    private var confirmedConnection: Int? = null

    private fun publish() {
        val page = Head(items, unreadCount, nextCursor, accessRevision)
        heads.value = if (enabled && (showingSaved || confirmedConnection != app.networkRevision))
            DisplaySources(saved = page) else DisplaySources(current = page)
    }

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

    private var headRevision = 0
    private var readsDuringHead: MutableSet<String>? = null

    private var visibilityEpoch = 0
    fun viewport(ids: List<String>) {
        val next = ids.take(100)
        if (enabled && next != visibleIds && next.any { id -> (positions[id] ?: -1) >= 100 }) updates.request()
        visibleIds = next
    }
    private var generation = 0
    private var started = false
    private var startedOnline = false
    private var deferred = false
    private var request: Job? = null
    private var unsubscribe: (() -> Unit)? = null
    private var closed = false
    private var queuedMore: Job? = null
    private val updates = CoalescedRefresh(app.scope, allowed = { !closed && enabled && app.env.visible && app.env.online }) { refresh().join() }

    // バッジと一覧の取得はセッション内で共有する。全ウィンドウが隠れたら通信を取り消す。
    private val foreground = app.scope.launch {
        snapshotFlow { app.env.visible && app.env.online }.collect { available ->
            if (!available && startedOnline && !closed) {
                generation++
                request?.cancel()
                request = null
                queuedMore?.cancel()
                queuedMore = null
                loadingMore = false
                deferred = false
                startedOnline = false
            }
        }
    }

    /** 接続前に開いた一覧の控えも同じ失効処理に含める。確認済みの空や別の窓の新しい結果は上書きしない。 */
    fun restoreStartup(inbox: PreparedInbox) {
        val window = inbox.source.window
        if (closed || !enabled || restoreAttempted || showingSaved || accessRevision != window.access ||
            window.origin != DisplayOrigin.Saved || !app.activityPubAccess.acceptsStartupPosts ||
            window.federated.isEmpty()) return
        loadedItems = window.federated
        loadedUnreadCount = window.unread
        showingSaved = true
        publish()
    }

    fun ensureLoaded() {
        if (enabled && (!started || !startedOnline && app.env.online && app.env.visible) &&
            request?.isActive != true) refresh()
    }

    internal fun reconnect() {
        if (closed || !started || !enabled) return
        confirmedConnection = null
        heads.value = DisplaySources(saved = heads.value.saved)
        generation++
        request?.cancel()
        request = null
        queuedMore?.cancel()
        queuedMore = null
        loadingMore = false
        startedOnline = false
        ensureLoaded()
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
                startedOnline = app.env.online && app.env.visible
                fetch(append = false, ticket = ticket)
            } while (ticket == generation && deferred && !closed && enabled && app.env.visible && app.env.online)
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
            if (ticket == generation && deferred && !closed) { request = null; refresh() }
        }.also { request = it; it.start() }
    }

    private var revokedWhileFetching: MutableSet<String>? = null

    /** 取得・既読・失効の重なりを解決してから、一覧とページ境界を一度に反映する。 */
    private class Page(
        val rows: List<Row>, val cursor: String?, val gap: Gap?, val head: SavedHead?,
        val positions: Map<String, Int>,
    )

    private fun mergePage(
        response: Row, append: Boolean, diskGeneration: Long, previous: List<Row>, saved: Boolean,
        previousCursor: String?, previousGap: Gap?, check: Set<String>, checked: List<Row>,
        confirmed: Set<String>, revoked: Set<String>,
    ): Page {
        fun invalid(row: Row) = row.text("post_id") in revoked || row.text("target_post_id") in revoked
        val (discarded, incoming) = response.array("items").rows().partition(::invalid)
        val headIds = incoming.mapTo(mutableSetOf()) { it.text("id") }
        val updates = (incoming + checked.filterNot(::invalid)).associateBy { it.text("id") }
        val retained = if (saved) previous.filter { it.text("id") in updates } else previous
        val latest = retained.associateBy { it.text("id") }
        var cursor = response.text("next_cursor").takeIf { it.isNotEmpty() }
        var gap = previousGap
        val combined = if (append) retained + incoming.filterNot { it.text("id") in latest }
            else incoming + if (cursor != null) retained.filterNot { it.text("id") in headIds } else emptyList()
        val rows = combined.mapNotNull { row ->
            val id = row.text("id")
            if (id in check && id !in updates) return@mapNotNull null
            val updated = updates[id] ?: row
            if ((!saved && latest[id]?.flag("is_read") == true) || id in confirmed)
                JsonObject(updated + ("is_read" to JsonPrimitive(true))) else updated
        }.let { result ->
            if (result.any { it.text("created_at").isEmpty() }) result
            else result.sortedWith(compareByDescending<Row> { notificationTimestamp(it.text("created_at")) }
                .thenByDescending { it.text("id") })
        }
        if (append) {
            if (previousGap != null && headIds.any { it in previousGap.anchors }) {
                cursor = previousGap.resume
                gap = null
            } else if (cursor == null) gap = null
        } else if (saved || cursor == null || retained.isEmpty()) {
            gap = null
        } else if (latest.keys.none { it in headIds }) {
            if (gap == null) gap = Gap(latest.keys.toSet(), previousCursor)
        } else if (gap != null || previousCursor == null || !latest.keys.all { it in headIds }) {
            cursor = previousCursor
        }
        val head = if (append) null else {
            val count = (response["unread_count"] as? JsonPrimitive)?.intOrNull ?: 0
            val unread = (count - discarded.count { !it.flag("is_read") }).coerceAtLeast(0)
            val reconciled = ActivityPubDisplay.acknowledge(
                obj("items" to JsonArray(incoming), "unread_count" to unread), confirmed, all = false)
            SavedHead(reconciled.array("items").rows(),
                reconciled["unread_count"]?.jsonPrimitive?.intOrNull ?: 0, diskGeneration)
        }
        val positions = rows.mapIndexed { index, row -> row.text("id") to index }.toMap()
        return Page(rows, cursor, gap, head, positions)
    }

    private class Response(val body: Row, val check: Set<String> = emptySet(), val checked: List<Row> = emptyList())

    private suspend fun fetch(append: Boolean, ticket: Int) {
        val confirmed = if (append) null else mutableSetOf<String>().also { readsDuringHead = it }
        val revoked = mutableSetOf<String>().also { revokedWhileFetching = it }
        val online = app.env.online && app.env.visible
        val connection = app.networkRevision
        if (!append && online) {
            confirmedConnection = null
            heads.value = DisplaySources(saved = heads.value.saved)
        }
        fun active() = ticket == generation && !closed && enabled &&
            (!online || app.env.online && app.env.visible && app.networkRevision == connection)
        try {
            val diskGeneration = app.activityPubAccess.generation()
            if (!active()) return
            val suffix = if (append) loadedNextCursor?.let { "?before=${it.encodeURLParameter()}" }.orEmpty() else ""
            val request = DisplayRead(
                saved = if (append || restoreAttempted) null else ({
                    val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.notifications, displayDispatcher)
                    if (saved["items"] is JsonArray) Response(saved) else null
                }),
                latest = {
                    val response = app.readActivityPub("/api/activitypub/notifications$suffix", diskGeneration).jsonObject
                    val ids = visibleIds
                    val check = withContext(displayDispatcher) {
                        val incoming = response.getValue("items").confirmedRows()
                        require(incoming.all { it.text("id").isNotEmpty() })
                        if (append || !response.present("next_cursor")) emptySet()
                        else ids.toSet() - incoming.map { it.text("id") }.toSet()
                    }
                    // 先頭に含まれなかった表示中の行だけ照合する。この照会には先頭の結果が必要。
                    val checked = if (check.isEmpty() || !active()) emptyList() else app.readEntries(
                        "/api/activitypub/notifications/entries", obj("entries" to JsonArray(check.map(::JsonPrimitive))), diskGeneration,
                    )
                    Response(response, check, checked)
                },
            )
            request.collect(::active, refresh = online) { result, origin ->
                val saved = origin == DisplayOrigin.Saved
                while (active()) {
                    val previous = loadedItems
                    val replacingSaved = showingSaved
                    val cursor = loadedNextCursor
                    val missing = gap
                    val read = confirmed.orEmpty().toSet()
                    val denied = revoked.toSet()
                    val page = withContext(displayDispatcher) {
                        mergePage(result.body, append, diskGeneration, previous, replacingSaved, cursor, missing,
                            result.check, result.checked, read, denied)
                    }
                    if (!active()) return@collect
                    // 表示変換の間の既読・削除だけを反映し直す。HTTP は再実行しない。
                    if (previous !== loadedItems || confirmed.orEmpty().size != read.size || revoked.size != denied.size) continue
                    loadedItems = page.rows
                    positions = page.positions
                    loadedNextCursor = page.cursor
                    gap = page.gap
                    if (append || loadedNextCursor == null) loadedAppendError = false
                    loadError = false
                    restoreAttempted = true
                    showingSaved = saved
                    if (!saved && !append) confirmedConnection = connection
                    if (page.head != null) {
                        loadingHead = false
                        loadedUnreadCount = page.head.count
                        savedHead = page.head
                        headRevision++
                    }
                    publish()
                    if (!saved && page.head != null) saveHead()
                    break
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (failure: Exception) {
            if (active()) {
                if (append) loadedAppendError = true else loadError = true
                if (failure.deniesDisplayAccess) {
                    accessRevision++
                    positions = emptyMap()
                    loadedItems = emptyList()
                    loadedUnreadCount = 0
                    loadedNextCursor = null
                    gap = null
                    showingSaved = false
                    confirmedConnection = connection
                    restoreAttempted = true
                    savedHead = null
                    publish()
                    app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.notifications))
                }
            }
        } finally {
            if (revokedWhileFetching === revoked) revokedWhileFetching = null
            if (readsDuringHead === confirmed) readsDuringHead = null
            if (ticket == generation) {
                if (append) loadingMore = false else loadingHead = false
            }
        }
    }

    private val stopAccess = app.activityPubAccess.observe { change ->
        when (change) {
            is ActivityPubAccess.Removal.Post -> discardPost(change.id)
            is ActivityPubAccess.Removal.Actor, is ActivityPubAccess.Removal.Timeline -> Unit
            ActivityPubAccess.Removal.Audience -> {
                val reload = started && !closed && enabled
                discardWindow()
                if (reload) ensureLoaded()
            }
        }
    }

    fun discardPost(id: String) {
        revokedWhileFetching?.add(id)
        val removed = loadedItems.filter { it.text("post_id") == id || it.text("target_post_id") == id }
        if (removed.isEmpty()) return
        // 読み取りは続ける。同じ取得中の応答にも削除を反映し、残りの通知を更新する。
        accessRevision++
        savedHead = null
        loadedItems = loadedItems - removed.toSet()
        positions = loadedItems.mapIndexed { index, row -> row.text("id") to index }.toMap()
        loadedUnreadCount = (loadedUnreadCount - removed.count { !it.flag("is_read") }).coerceAtLeast(0)
        publish()
    }

    internal suspend fun acknowledge(ids: Set<String>) = confirmReads(ids)

    private suspend fun confirmReads(
        ids: Set<String>, allThroughVersion: Long? = null, allInMemory: Boolean = false,
    ) {
        val changed = loadedItems.filter { !it.flag("is_read") && (allInMemory || it.text("id") in ids) }
            .mapTo(mutableSetOf()) { it.text("id") }
        readsDuringHead?.addAll(ids)
        if (changed.isNotEmpty()) loadedItems = loadedItems.map { if (it.text("id") in changed) JsonObject(it + ("is_read" to JsonPrimitive(true))) else it }
        loadedUnreadCount = if (allInMemory) 0 else (loadedUnreadCount - changed.size).coerceAtLeast(0)
        if (restoreAttempted) publish()
        diskWrites.withLock { app.platform.acknowledgeActivityPubDisplay(ids, allThroughVersion, changed) }
    }

    suspend fun markRead(ids: List<String>? = null) {
        if (!enabled || (ids != null && ids.isEmpty())) return
        val selected = ids?.toSet() ?: loadedItems.mapTo(mutableSetOf()) { it.text("id") }
        val epoch = visibilityEpoch
        val startedHead = headRevision
        val allThroughVersion = if (ids == null) app.activityPubAccess.generation() else null
        app.api.request("/api/activitypub/notifications/read", "POST",
            if (ids == null) obj() else obj("ids" to JsonArray(selected.map(::JsonPrimitive))))
        if (epoch == visibilityEpoch) {
            confirmReads(selected, allThroughVersion, allInMemory = ids == null && headRevision == startedHead)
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
            heads.value = DisplaySources()
            refresh()
            return
        }
        discardWindow()
    }

    private fun discardWindow() {
        generation++
        visibilityEpoch++
        accessRevision++
        positions = emptyMap()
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
        confirmedConnection = null
        savedHead = null
        restoreAttempted = true
        loadedNextCursor = null
        loadError = false
        loadedAppendError = false
        loadingHead = true
        loadingMore = false
        visibleIds = emptyList()
        gap = null
        started = false
        startedOnline = false
        publish()
    }

    fun invalidate() {
        if (started && !closed && enabled) updates.request()
    }

    fun close() {
        closed = true
        stopAccess()
        foreground.cancel()
        updates.close()
        queuedMore?.cancel()
        generation++
        request?.cancel()
        unsubscribe?.invoke()
        unsubscribe = null
    }
}
