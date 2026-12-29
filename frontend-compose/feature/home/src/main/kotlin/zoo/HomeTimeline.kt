package zoo

import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

private const val MAX_NEW_NOTE_PAGE_REQUESTS = 3

/** Owns the retained paging window; live refreshes wait for an outstanding older page. */
@Stable
class HomeTimeline(
    private val app: Session,
    private val scope: CoroutineScope,
    private val postId: String? = null,
    private val actorId: String? = null,
    startupHome: SavedHome? = null,
    private val deferNewNotes: Boolean = false,
    private val displayDispatcher: CoroutineDispatcher = Dispatchers.Default,
    startupTimeline: String? = null,
    private val onSharedProfile: (Row) -> Unit = {},
) {
    private val initialPost = postId?.let { app.homeTimelines.takePost(it) }
    private val settingsKey = homePreferenceKey(app, homeTimelinePreferencePrefix)
    var timeline by mutableStateOf(startupTimeline ?: startupHome?.timeline ?: "home")
        private set

    private val isTimeline = actorId == null && postId == null
    private val initialHome = startupHome?.takeIf {
        isTimeline && it.timeline == timeline && app.activityPubAccess.acceptsStartupPosts &&
            app.homeTimelines.acceptsStartup(timeline)
    }
    fun acceptedStartup(home: SavedHome?) = initialHome != null && initialHome === home && accessRevision == 0
    var posts by mutableStateOf(initialHome?.posts ?: listOfNotNull(initialPost), referentialEqualityPolicy())
        private set

    /** この世代より前の表示は、次の変換を待つ間も使用できない。 */
    var accessRevision by mutableIntStateOf(0)
        private set
    internal var currentEntryKeys = emptySet<String>()
        private set

    var loading by mutableStateOf(posts.isEmpty())
        private set

    var refreshing by mutableStateOf(false)
        private set

    /** Includes retained live refreshes, even when the pull-to-refresh spinner stays hidden. */
    var updating by mutableStateOf(false)
        private set

    var loadingOlder by mutableStateOf(false)
        private set

    var hasMore by mutableStateOf(false)
        private set

    var error by mutableStateOf(false)
        private set

    val canLoadOlder: Boolean
        get() = hasMore && !loading && !loadingOlder && !updating && !error && !olderError

    private var refreshJob: Job? = null
    private var olderJob: Job? = null
    private var selectionJob: Job? = null
    private var profileHeadRequested = false
    private var readingEnabled by mutableStateOf(true)
    private var profileUpdates: CoalescedRefresh? = null
    private fun profileRefreshes() =
        CoalescedRefresh(scope, allowed = { readingEnabled && app.env.visible && app.env.online }) {
            olderJob?.join()
            awaitUpdate()
            if (!app.env.visible || !app.env.online) return@CoalescedRefresh
            val includeHead = profileHeadRequested
            profileHeadRequested = false
            refresh(retain = true, includeHead = includeHead)
            awaitUpdate()
        }
    private var deferred = false
    private var deferredHead = false
    private var validatedIds = emptySet<String>()
    var viewportError by mutableStateOf(false)
        private set
    private var generation = 0
    private var visibleIds = emptyList<String>()
    private var atTop = true
    private var checkedAt = 0L
    private var nextWindow by mutableStateOf<HomeTimelineWindow?>(null)
    var loadingNewNotes by mutableStateOf(false)
        private set
    var newNotesError by mutableStateOf(false)
        private set

    val pendingPosts: List<Row> get() = nextWindow?.posts.orEmpty()
    val newNoteCount by derivedStateOf {
        val window = nextWindow ?: return@derivedStateOf 0
        val visible = posts.map(::key).toSet()
        window.posts.indexOfFirst { key(it) in visible }.takeIf { it >= 0 } ?: window.posts.size
    }

    private val repostIdentityUpdates = if (deferNewNotes) scope.launch {
        snapshotFlow {
            val window = nextWindow
            readingEnabled && app.activityPubActor != null && window != null &&
                window.posts.take(minOf(newNoteCount, window.liveHeadSize)).any(::isOwnEntry)
        }.collect { containsOwnPost -> if (containsOwnPost) showNewNotes() }
    } else null

    private fun isOwnEntry(row: Row): Boolean {
        val post = row.nested("post").ifEmpty { row }
        val reposter = post.text("reposter_actor")
        return when {
            reposter.isNotBlank() -> reposter == "local:${app.config.userId}" || reposter == app.activityPubActor
            key(row).startsWith("repost:") -> false
            else -> post.text("user_id") == app.config.userId
        }
    }

    fun showNewNotes() {
        if (nextWindow == null) return
        olderJob?.cancel()
        loadingOlder = false
        applyNewNotes()
    }

    private fun applyNewNotes() {
        val window = nextWindow ?: return
        preparedWindow = null
        posts = window.posts
        hasMore = window.hasMore
        olderError = false
        loadingNewNotes = false
        newNotesError = false
        nextWindow = null
        save()
    }

    fun scrollToNewNotes() {
        if (!readingEnabled) return
        val window = nextWindow ?: return
        if (loadingOlder || updating) return
        val visibleKeys = posts.map(::key).toSet()
        if (window.posts.any { key(it) in visibleKeys } || !window.hasMore || posts.isEmpty()) {
            applyNewNotes()
            return
        }
        if (!app.env.online) return
        val cursor = window.retryBefore ?: window.posts.lastOrNull()?.let(::key) ?: return
        loadingNewNotes = true
        newNotesError = false
        loadOlderPage(cursor, onFailure = { newNotesError = true }) { firstPage, diskGeneration, connection ->
            var page = firstPage
            var pending = window
            var requestedCursor = cursor
            var attempts = 1
            var lastStored: List<Row>? = null
            val requestGeneration = generation
            try {
                while (true) {
                    if (nextWindow !== pending) return@loadOlderPage
                    if (page.isEmpty()) {
                        // Deletion can invalidate an otherwise valid `before` cursor.
                        val index = pending.posts.indexOfLast { key(it) == requestedCursor }
                        val previous = pending.posts.getOrNull(index - 1)?.let(::key)
                        if (previous != null) {
                            pending = pending.copy(retryBefore = previous)
                            nextWindow = pending
                            if (attempts < MAX_NEW_NOTE_PAGE_REQUESTS) {
                                requestedCursor = previous
                                attempts++
                                page = readPage(50, requestedCursor, diskGeneration, connection)
                                continue
                            }
                        }
                        newNotesError = true
                        return@loadOlderPage
                    }
                    val originalKeys = pending.posts.map(::key).toSet()
                    val added = page.filterNot { key(it) in originalKeys }
                    if (added.isEmpty()) {
                        newNotesError = true
                        return@loadOlderPage
                    }
                    val fallbackIndex = pending.posts.indexOfLast { key(it) == requestedCursor }
                    val retained = if (fallbackIndex >= 0) pending.posts.take(fallbackIndex + 1) else pending.posts
                    val head = (retained + page).distinctBy(::key)
                    val exhausted = page.size < 50
                    val joinsVisiblePosts = page.any { key(it) in visibleKeys }
                    val merged = if (joinsVisiblePosts && !exhausted) {
                        mergeHomeWindow(posts, head, emptyList(), emptyList(), atTop = true)
                    } else head
                    val canPage = !exhausted && (!joinsVisiblePosts || hasMore || merged.size == head.size)
                    pending = pending.copy(posts = merged, hasMore = canPage,
                        pendingLimit = pending.pendingLimit + added.size, retryBefore = null)
                    nextWindow = pending
                    lastStored = merged
                    if (joinsVisiblePosts || exhausted) {
                        applyNewNotes()
                        return@loadOlderPage
                    }
                    if (attempts >= MAX_NEW_NOTE_PAGE_REQUESTS) return@loadOlderPage
                    requestedCursor = key(merged.last())
                    attempts++
                    page = readPage(50, requestedCursor, diskGeneration, connection)
                }
            } finally {
                // One compare-and-write for the whole series, including a successfully fetched partial range.
                if (generation == requestGeneration && connection == app.networkRevision &&
                    pendingRead?.let(app.homeTimelines::current) != false) {
                    lastStored?.let { app.saveHomeTimelineWindow(timeline, it, diskGeneration) }
                }
            }
        }
    }

    private var pendingHead = false
    var olderError by mutableStateOf(false)
        private set
    private val cacheKey get() = homeWindowKey(timeline, postId, actorId)
    private var pendingRead: HomeTimelineCache.Request? = null
    private var sharedUpdate: Job? = null
    private var displayedVersion = app.homeTimelines.version(timeline)
    private var preparedWindow: HomeTimelineCache.Prepared? = null
    private var profileVersion = 0
    private val stopProfile = actorId?.let { actor ->
        app.homeTimelines.pages.observe { key, page ->
            if (key == ActivityPubDisplay.profilePosts(actor) && page !== preparedWindow) receiveProfile(page)
        }
    }
    private val stopHead = if (isTimeline) app.homeTimelines.observeHead(::receiveHead) else null
    private val stopAccess = if (!isTimeline) null else app.activityPubAccess.observe { change ->
        if (change is ActivityPubAccess.Removal.Timeline && timeline == change.name) denyWindow()
    }

    /** 他の窓が確認した先頭を共有する。閲覧中の窓ではその窓の読書位置と新着表示の規則に従う。 */
    private fun receiveHead(source: HomeTimelineCache.Request, head: List<Row>) {
        if (source.timeline != timeline || source === pendingRead) return
        sharedUpdate?.cancel()
        olderJob?.cancel()
        if (retainsHiddenHistory(head)) {
            val headIds = head.mapTo(mutableSetOf(), ::key)
            if (posts.none { key(it) in headIds }) {
                // 重なりのない先頭は、ホームに戻ってから読み進めた範囲と照合する。
                checkedAt = 0L
                return
            }
        }
        if (head.isNotEmpty() && posts.isNotEmpty() && (!showingSavedHead || retainsHiddenHistory(head))) {
            val version = generation
            val network = app.networkRevision
            sharedUpdate = scope.launch {
                acceptHead(head, retain = true, fetchHead = true, version, diskGeneration = -1L, shared = true,
                    current = { source.timeline == timeline && app.networkRevision == network && app.homeTimelines.current(source) })
            }
            return
        }
        displayedVersion = app.homeTimelines.version(timeline)
        preparedWindow = null
        nextWindow = null
        attemptedDiskRestore = true
        restoreRequested = false
        showingSavedHead = false
        currentEntryKeys = head.mapTo(mutableSetOf(), ::key)
        validatedIds = currentEntryKeys
        hasMore = head.size == 50
        posts = head
        loading = false
        error = false
        olderError = false
        newNotesError = false
        checkedAt = kotlin.time.Clock.System.now().toEpochMilliseconds()
    }

    private fun retainsHiddenHistory(head: List<Row>) =
        !readingEnabled && posts.size > 50 && head.size == 50

    /** 名前と本文は同じ窓で確定した一組。既に読み進めた別の窓の位置は維持する。 */
    private fun receiveProfile(page: HomeTimelineCache.Prepared) {
        val window = page.snapshot
        val account = window.profile ?: return
        if (account.text("id") != actorId) return
        val version = ++profileVersion
        sharedUpdate?.cancel()
        olderJob?.cancel()
        fun accept() {
            cachedAccount = account
            restoredProfileDisk = true
            loading = false
            error = false
            onSharedProfile(account)
        }
        if (readingEnabled && !showingSavedHead && posts.size > 50 && window.hasMore) {
            val content = generation
            val connection = app.networkRevision
            sharedUpdate = scope.launch {
                acceptHead(window.posts.take(50), true, true, content, -1L, ::accept, shared = true, account = account,
                    current = { version == profileVersion && connection == app.networkRevision })
            }
            return
        }
        preparedWindow = page
        posts = window.posts
        hasMore = window.hasMore
        nextWindow = window.newNotes
        validatedIds = window.posts.take(50).mapTo(mutableSetOf(), ::key)
        showingSavedHead = false
        olderError = false
        accept()
    }

    fun viewport(ids: List<String>, top: Boolean): Boolean {
        if (postId != null) return false // The thread is fetched as a whole through the existing refresh gate.
        val next = ids.take(100)
        val changed = visibleIds != next
        val returnedToPendingHead = top && !atTop && pendingHead
        visibleIds = next
        atTop = top
        return returnedToPendingHead || changed && next.any { it !in validatedIds }
    }
    internal fun restore(): HomeTimelineSnapshot? {
        if (initialPost != null) return null
        displayedVersion = app.homeTimelines.version(timeline)
        preparedWindow = null
        return app.homeTimelines.get(cacheKey)?.also {
            cachedAccount = it.profile
            if (isTimeline) showingSavedHead = true
            nextWindow = it.newNotes
            posts = it.posts; hasMore = it.hasMore; loading = false; checkedAt = it.checkedAt
            validatedIds = it.posts.take(50).map(::key).toSet()
        }
    }
    fun restoreCachedWindow() { restore() }

    fun needsRefresh(): Boolean = posts.isEmpty() || kotlin.time.Clock.System.now().toEpochMilliseconds() - checkedAt >= 30_000
    private fun save(index: Int = 0, offset: Int = 0) {
        if (isTimeline && displayedVersion != app.homeTimelines.version(timeline)) return
        val snapshot = HomeTimelineSnapshot(posts, hasMore, index, offset, checkedAt, nextWindow, cachedAccount)
        app.homeTimelines.save(cacheKey, snapshot, preparedWindow)
    }

    var showingSavedHead by mutableStateOf(initialHome != null)
        private set
    private var restoreRequested = false
    private var attemptedDiskRestore = initialHome != null
    private var selectionChanged = false

    init {
        if (isTimeline && initialHome == null && restore() != null) attemptedDiskRestore = true
    }

    suspend fun restoreSelection(refresh: Boolean = false) {
        val saved = readHomePreference(app, settingsKey)
        currentCoroutineContext().ensureActive()
        if (!selectionChanged && saved.isNotBlank() && savedHomeTimeline(saved) != timeline) {
            timeline = savedHomeTimeline(saved)
            posts = emptyList()
            nextWindow = null
            checkedAt = 0L
            hasMore = false
            showingSavedHead = false
            attemptedDiskRestore = restore() != null
        }
        if (!attemptedDiskRestore) {
            restoreRequested = true
            if (!refresh) readHead(generation, retain = true, includeHead = true, online = false)
        }
    }

    internal var cachedAccount: Row? = null
        private set
    private var restoredProfileDisk = false

    /** プロフィールの表示中だけ、一覧のページ送りと同じ世代で著者も更新する。 */
    internal suspend fun readProfile(
        online: Boolean, current: () -> Boolean, denied: suspend (ApiException) -> Unit,
        publish: (Row, DisplayOrigin) -> Unit,
    ) = coroutineScope {
        val actor = requireNotNull(actorId)
        olderJob?.join()
        awaitUpdate()
        if (!current()) return@coroutineScope
        val version = ++generation
        updating = online
        error = false
        val read = launch(start = CoroutineStart.LAZY) {
            app.homeTimelines.pages.read(ActivityPubDisplay.profilePosts(actor)) { request ->
                fun active() = request.current && version == generation && current()
                try {
                    val diskGeneration = app.activityPubAccess.generation(online)
                    val page = app.readProfilePage(actor, path(50, ""), diskGeneration,
                        request.canRestore && cachedAccount == null && !restoredProfileDisk)
                    page.collect(::active, refresh = online, onDenied = denied) { value, origin ->
                        val profile = value.savedAccount()
                        fun accept() {
                            cachedAccount = profile
                            restoredProfileDisk = true
                            publish(value.account, origin)
                            loading = false
                        }
                        if (origin == DisplayOrigin.Saved) {
                            if (!request.canRestore) return@collect
                            Snapshot.withMutableSnapshot {
                                posts = value.posts
                                showingSavedHead = true
                                accept()
                            }
                        } else {
                            acceptHead(value.posts, true, true, version, diskGeneration, ::accept, ::active,
                                account = profile, profileRequest = request)
                        }
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (active()) {
                        if (failure is ApiException && failure.deniesDisplayAccess) denied(failure)
                        else error = true
                    }
                } finally {
                    if (version == generation) {
                        loading = false
                        updating = false
                        refreshJob = null
                    }
                }
            }
        }
        refreshJob = read
        read.join()
    }

    suspend fun restoreProfileDisplay() {
        val actor = actorId ?: return
        if (restoredProfileDisk || posts.isNotEmpty()) return
        val revision = generation
        app.activityPubAccess.generation(online = false)
        val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.profilePosts(actor))
        if (generation != revision || posts.isNotEmpty() || saved.text("actor") != actor) return
        restoredProfileDisk = true
        posts = saved.array("posts").rows()
        showingSavedHead = posts.isNotEmpty()
        if (showingSavedHead) loading = false
    }

    private suspend fun saveProfileDisplay(diskGeneration: Long, unavailable: Set<String> = emptySet()) {
        val actor = actorId ?: return
        // 投稿と著者を同じ窓に保存する。フォロー操作の可否は接続後に確認する。
        val value = obj("actor" to actor, "account" to cachedAccount, "posts" to ActivityPubDisplay.rows(posts, 1_000, displayDispatcher))
        app.platform.saveActivityPubDisplay(ActivityPubDisplay.profilePosts(actor), value, diskGeneration, unavailable, displayDispatcher)
    }

    fun select(value: String) {
        if (!readingEnabled || timeline == value || savedHomeTimeline(value) != value) return
        if (posts.isNotEmpty() || nextWindow != null) save()
        timeline = value
        selectionChanged = true
        showingSavedHead = false
        scope.launch { writeHomePreference(app, settingsKey, value) }
        deferred = false
        generation++
        refreshJob?.cancel()
        refreshJob = null
        updating = false
        refreshing = false
        olderJob?.cancel()
        posts = emptyList()
        checkedAt = 0L
        validatedIds = emptySet()
        pendingHead = false
        nextWindow = null
        hasMore = false
        viewportError = false
        loading = true
        loadingOlder = false
        loadingNewNotes = false
        newNotesError = false
        olderError = false
        visibleIds = emptyList()
        atTop = true
        attemptedDiskRestore = restore() != null
        restoreRequested = !attemptedDiskRestore
        val selectionGeneration = generation
        selectionJob?.cancel()
        if (app.env.online) refresh(retain = true)
        else selectionJob = scope.launch {
            if (restoreRequested) readHead(selectionGeneration, retain = true, includeHead = true, online = false)
            if (generation == selectionGeneration) loading = false
        }
    }

    fun requestProfileRefresh(includeHead: Boolean) {
        if (!readingEnabled || actorId == null) return
        profileHeadRequested = profileHeadRequested || includeHead
        (profileUpdates ?: profileRefreshes().also { profileUpdates = it }).request()
    }

    fun refresh(retain: Boolean = false, includeHead: Boolean = true) {
        if (!readingEnabled) {
            checkedAt = 0L
            return
        }
        if (retain && (loadingOlder || refreshJob?.isActive == true)) {
            deferred = true
            deferredHead = deferredHead || includeHead
            return
        }
        deferred = false
        deferredHead = false
        refreshJob?.cancel()
        val version = ++generation
        if (!retain) {
            olderJob?.cancel()
            loadingOlder = false
            loadingNewNotes = false
            newNotesError = false
        }
        if (!retain) olderError = false
        refreshing = !retain
        updating = true
        val connection = app.networkRevision
        refreshJob =
            scope.launch {
                error = false
                try {
                    readHead(version, retain, includeHead, online = true)
                } catch (e: CancellationException) {
                    throw e
                } catch (cause: Exception) {
                    if (version == generation && connection == app.networkRevision &&
                        pendingRead?.let(app.homeTimelines::current) != false) {
                        if (cause.deniesDisplayAccess) revoke() else error = true
                    }
                } finally {
                    if (version == generation) {
                        loading = false
                        refreshing = false
                        refreshJob = null
                        updating = false
                        if (deferred && app.env.visible && app.env.online) refresh(true, deferredHead)
                    }
                }
            }
    }

    private suspend fun readHead(version: Int, retain: Boolean, includeHead: Boolean, online: Boolean) {
        val connection = app.networkRevision
        val selected = timeline
        val fetchHead = includeHead || postId != null || actorId == null && (posts.isEmpty() || atTop && pendingHead)
        val read = if (isTimeline) app.homeTimelines.begin(selected) else null
        pendingRead = read
        val profile = profileVersion
        fun current() = version == generation && profile == profileVersion && timeline == selected && (!online || connection == app.networkRevision) &&
            (read == null || app.homeTimelines.current(read))
        if (!current()) return
        val diskGeneration = app.activityPubAccess.generation(online)
        if (!current()) return
        val restore = restoreRequested && posts.isEmpty() && actorId == null && postId == null
        val page = DisplayRead(
            saved = if (restore) ({ app.homeTimelineDiskCache.snapshot(selected)?.posts }) else null,
            latest = {
                if (!fetchHead) emptyList() else {
                    val url = if (postId != null) "/api/home/${postId.encodeURLParameter()}/thread" else path(50, "")
                    val response = app.readActivityPub(url, diskGeneration)
                    app.prepareDisplay { response.confirmedRows() }
                }
            },
        )
        page.collect(::current, refresh = online, onDenied = { revoke() }) { head, origin ->
            attemptedDiskRestore = true
            restoreRequested = false
            if (origin == DisplayOrigin.Saved) {
                posts = head
                showingSavedHead = true
                loading = false
            } else {
                acceptHead(head, retain, fetchHead, version, diskGeneration, current = ::current, read = read)
            }
        }
    }

    private suspend fun acceptHead(
        head: List<Row>, retain: Boolean, fetchHead: Boolean, version: Int, diskGeneration: Long,
        publishAccount: () -> Unit = {}, current: () -> Boolean = { true }, read: HomeTimelineCache.Request? = null,
        shared: Boolean = false, account: Row? = cachedAccount,
        profileRequest: DisplayUpdates<HomeTimelineCache.Prepared>.Request? = null,
    ) {
        val headIds = head.map(::key).toSet()
        val complete = fetchHead && postId == null && head.size < 50
        val check = if (!shared && retain && postId == null && !complete) visibleIds.filterNot { it in headIds } else emptyList()
        var checked = emptyList<Row>()
        var checkedSuccessfully = true
        if (check.isNotEmpty()) {
            try {
                checked = app.readEntries("/api/home/entries", obj(
                    "entries" to JsonArray(check.map(::JsonPrimitive)), "timeline" to if (actorId == null) timeline else "social", "author" to actorId,
                ), diskGeneration)
            } catch (e: CancellationException) { throw e }
            catch (failure: Exception) {
                if (failure.deniesDisplayAccess) throw failure
                checkedSuccessfully = false
            }
        }
        if (version != generation || !current()) return
        if (!checkedSuccessfully) {
            viewportError = true
            checkedAt = 0L
            return
        }
        while (version == generation && current()) {
            val previous = posts
            val pending = nextWindow
            val more = hasMore
            val saved = showingSavedHead
            val top = atTop
            val retainSharedHistory = shared && retainsHiddenHistory(head)
            val (update, prepared, latest) = app.prepareDisplay {
                val result = prepareHead(previous, pending, more, saved && !retainSharedHistory, top,
                    head, headIds, fetchHead, complete, retain, check, checked)
                val snapshot = HomeTimelineSnapshot(result.rows, result.hasMore, 0, 0, 0, result.pending, account)
                val window = app.homeTimelines.prepare(snapshot)
                val confirmed = if (read == null || !fetchHead || !result.applied) null
                    else if (result.pending == null && result.rows == head) window
                    else app.homeTimelines.prepare(HomeTimelineSnapshot(head, !complete, 0, 0, 0))
                Triple(result, window, confirmed)
            }
            currentCoroutineContext().ensureActive()
            if (version != generation || !current()) return
            if (posts !== previous || nextWindow !== pending || top != atTop ||
                retainSharedHistory != (shared && retainsHiddenHistory(head))) continue

            // 通常の更新は著者、投稿、ページ境界を一緒に反映する。
            // 明示的な削除・拒否は remove / discardWindow で先に閲覧世代を変える。
            Snapshot.withMutableSnapshot {
                posts = update.rows
                preparedWindow = prepared
                if (fetchHead && update.applied) {
                    currentEntryKeys = headIds
                    if (read != null) app.homeTimelines.confirm(read, requireNotNull(latest))
                    displayedVersion = app.homeTimelines.version(timeline)
                }
                hasMore = update.hasMore
                nextWindow = update.pending
                if (fetchHead && nextWindow == null) newNotesError = false
                if (update.resetPaging && !hasMore) olderError = false
                if (fetchHead) {
                    pendingHead = !update.applied
                    checkedAt = if (update.applied) kotlin.time.Clock.System.now().toEpochMilliseconds() else 0L
                    if (update.applied) {
                        showingSavedHead = false
                        validatedIds = headIds
                    }
                }
                validatedIds = validatedIds + check
                viewportError = false
                publishAccount()
                if (profileRequest != null) {
                    profileVersion++
                    app.homeTimelines.save(cacheKey, prepared.snapshot, prepared)
                    profileRequest.publish(prepared)
                }
            }
            if (shared) return
            if (posts.isEmpty() && nextWindow == null && cachedAccount == null) app.homeTimelines.removeEntry(cacheKey)
            if (profileRequest != null) {
                profileRequest.save { if (current()) saveProfileDisplay(diskGeneration, update.unavailable) }
            } else if (actorId != null && (fetchHead || check.isNotEmpty())) {
                saveProfileDisplay(diskGeneration, update.unavailable)
            } else if (postId == null && (fetchHead && update.applied || check.isNotEmpty())) {
                app.saveHomeTimelineWindow(timeline, nextWindow?.posts ?: posts, diskGeneration, update.unavailable)
            }
            break
        }
        if (version == generation && actorId != null && fetchHead && retain && posts.size > 50 && !hasMore && !olderError) {
            try {
                val next = readPage(1, key(posts.last()), diskGeneration, app.networkRevision)
                if (version == generation && current()) hasMore = next.isNotEmpty()
            } catch (e: CancellationException) {
                throw e
            } catch (failure: Exception) {
                if (version == generation && current()) {
                    if (failure.deniesDisplayAccess) throw failure
                    olderError = true
                }
            }
        }
    }

    private class PreparedHead(
        val rows: List<Row>, val pending: HomeTimelineWindow?, val hasMore: Boolean,
        val applied: Boolean, val unavailable: Set<String>, val resetPaging: Boolean,
    )

    private fun prepareHead(
        previous: List<Row>, pending: HomeTimelineWindow?, more: Boolean, saved: Boolean, top: Boolean,
        head: List<Row>, headIds: Set<String>, fetchHead: Boolean, complete: Boolean, retain: Boolean,
        check: List<String>, checked: List<Row>,
    ): PreparedHead {
        val unavailable = unavailablePosts(previous, complete, headIds, check, checked)
        val visibleKeys = previous.mapTo(mutableSetOf(), ::key)
        val applied = !retain || saved || postId != null || complete || top || headIds.any { it in visibleKeys }
        val newHead = head.takeWhile { key(it) !in visibleKeys }
        val holdNewNotes = deferNewNotes && !saved && retain && actorId == null && postId == null &&
            previous.isNotEmpty() && newHead.isNotEmpty() && newHead.none(::isOwnEntry)
        val nextHasMore = !complete && postId == null && head.size == 50
        if (!holdNewNotes) {
            val rows = if (retain && postId == null) mergeHomeWindow(
                previous, head, if (complete) visibleKeys.toList() else check, checked, fetchHead && (top || saved) || complete,
            ) else head
            val resetPaging = fetchHead && (!retain || complete || rows.size <= 50 || saved)
            return PreparedHead(rows, if (fetchHead) null else pending, if (resetPaging) nextHasMore else more,
                applied, unavailable, resetPaging)
        }
        val fetched = (head + checked).associateBy(::key)
        val overlap = previous.indexOfLast { key(it) in headIds }
        val covered = if (complete) previous else previous.take(overlap + 1)
        val removed = (covered.map(::key).toSet() - headIds) + (check.toSet() - fetched.keys)
        val rows = previous.mapNotNull { row ->
            val id = key(row)
            if (id in removed) null else fetched[id] ?: row
        }
        val retainedHead = pending?.takeIf { !complete && it.posts.any { row -> key(row) in headIds } }
        val connectedHead = retainedHead?.let {
            mergeHomeWindow(it.posts, head, removed.toList(), checked, atTop = true)
        } ?: head
        val mergedWindow = mergeHomeWindow(previous, connectedHead, removed.toList(), checked, atTop = true)
        val pendingLimit = retainedHead?.pendingLimit ?: 50
        val trimmed = mergedWindow.takeWhile { key(it) !in visibleKeys }.size > pendingLimit
        val window = if (trimmed) mergedWindow.take(pendingLimit) else mergedWindow
        val sharedTail = window.lastOrNull()?.let(::key) == previous.lastOrNull()?.let(::key)
        val pendingHasMore = trimmed || nextHasMore &&
            (if (sharedTail) more || saved else retainedHead?.hasMore ?: true)
        val retryBefore = retainedHead?.takeIf {
            window.lastOrNull()?.let(::key) == it.posts.lastOrNull()?.let(::key)
        }?.retryBefore?.takeIf { cursor -> window.any { key(it) == cursor } }
        val next = HomeTimelineWindow(window, pendingHasMore, head.size, pendingLimit, retryBefore)
        return PreparedHead(rows, next, !complete && (saved || more), true, unavailable, false)
    }

    private fun unavailablePosts(
        previous: List<Row>, complete: Boolean, headIds: Set<String>, check: List<String>, checked: List<Row>,
    ): Set<String> {
        // Evict a direct post's saved copies when this scope no longer returns it.
        // A missing renote does not establish the original's visibility.
        if (!complete && check.isEmpty()) return emptySet()
        val missing = if (complete) emptySet() else check.toSet() - checked.map(::key).toSet()
        return previous.mapNotNullTo(mutableSetOf()) { row ->
            val id = row.nested("post").ifEmpty { row }.text("id")
            val entry = key(row)
            id.takeIf { it.isNotBlank() && it == entry && (if (complete) entry !in headIds else entry in missing) }
                ?.let(ActivityPubDisplay::post)
        }
    }

    fun reloadAfterAudienceChange() {
        preparedWindow = null
        accessRevision++
        attemptedDiskRestore = true
        restoreRequested = false
        showingSavedHead = false
        nextWindow = null
        app.homeTimelines.clear()
        posts = emptyList()
        hasMore = false
        if (app.env.online && app.env.visible) refresh() else setActive(false)
    }

    fun updatePostDisplay(update: (Row) -> Row) {
        preparedWindow = null
        posts = posts.map(update)
        nextWindow = nextWindow?.let { it.copy(posts = it.posts.map(update)) }
    }

    fun remove(postId: String) {
        preparedWindow = null
        accessRevision++
        generation++
        selectionJob?.cancel()
        refreshJob?.cancel()
        refreshJob = null
        olderJob?.cancel()
        olderJob = null
        loading = false
        loadingOlder = false
        loadingNewNotes = false
        newNotesError = false
        updating = false
        refreshing = false
        deferred = false
        deferredHead = false
        checkedAt = 0
        posts = posts.mapNotNull { it.withoutUnavailableHomePost(postId) }
        nextWindow = nextWindow?.let { window ->
            window.copy(posts = window.posts.mapNotNull { it.withoutUnavailableHomePost(postId) })
        }
    }

    suspend fun awaitUpdate() { refreshJob?.join() }

    fun older() {
        if (!readingEnabled || loading || loadingOlder || updating || (!hasMore && !olderError) || posts.isEmpty()) return
        val cursor = key(posts.last())
        error = false
        loadOlderPage(cursor, onFailure = { olderError = true }) { page, diskGeneration, connection ->
            while (connection == app.networkRevision && posts.lastOrNull()?.let(::key) == cursor) {
                val previous = posts
                val pending = nextWindow
                val account = cachedAccount
                val knownIds = validatedIds
                val (prepared, checked) = app.prepareDisplay {
                    val known = previous.mapTo(mutableSetOf(), ::key)
                    val added = page.filterNot { key(it) in known }
                    val next = pending?.let { window ->
                        if (window.posts.lastOrNull()?.let(::key) != cursor) window
                        else window.copy(posts = (window.posts + added).distinctBy(::key), hasMore = page.size == 50)
                    }
                    val window = HomeTimelineSnapshot(previous + added, page.size == 50 && added.isNotEmpty(),
                        0, 0, 0, next, account)
                    app.homeTimelines.prepare(window) to (knownIds + page.map(::key))
                }
                currentCoroutineContext().ensureActive()
                if (connection != app.networkRevision) return@loadOlderPage
                if (previous !== posts || nextWindow !== pending) continue
                val window = prepared.snapshot
                preparedWindow = prepared
                posts = window.posts
                nextWindow = window.newNotes
                validatedIds = checked
                hasMore = window.hasMore
                olderError = false
                if (posts.size > previous.size && postId == null) {
                    if (actorId == null) app.saveHomeTimelineWindow(timeline, nextWindow?.posts ?: posts, diskGeneration)
                    else saveProfileDisplay(diskGeneration)
                }
                return@loadOlderPage
            }
        }
    }

    private suspend fun readPage(size: Int, cursor: String, diskGeneration: Long, connection: Int): List<Row> {
        check(connection == app.networkRevision)
        val body = app.readActivityPub(path(size, cursor), diskGeneration)
        val rows = app.prepareDisplay { body.confirmedRows() }
        check(connection == app.networkRevision)
        return rows
    }

    private fun loadOlderPage(cursor: String, onFailure: () -> Unit, accept: suspend (List<Row>, Long, Int) -> Unit) {
        val version = generation
        val connection = app.networkRevision
        val read = if (isTimeline) app.homeTimelines.begin(timeline) else null
        fun current() = version == generation && connection == app.networkRevision &&
            (read == null || app.homeTimelines.current(read))
        loadingOlder = true
        olderJob = scope.launch {
            try {
                val diskGeneration = app.activityPubAccess.generation()
                val page = readPage(50, cursor, diskGeneration, connection)
                if (current()) accept(page, diskGeneration, connection)
            } catch (e: CancellationException) {
                throw e
            } catch (failure: Exception) {
                if (current()) {
                    if (failure.deniesDisplayAccess) revoke() else onFailure()
                }
            } finally {
                if (version == generation) {
                    loadingOlder = false
                    loadingNewNotes = false
                    if (deferred) refresh(true, deferredHead)
                }
            }
        }
    }

    private suspend fun revoke() {
        val target = when {
            actorId != null -> ActivityPubAccess.Removal.Actor(actorId)
            postId != null -> ActivityPubAccess.Removal.Post(postId)
            else -> ActivityPubAccess.Removal.Timeline(timeline)
        }
        if (target !is ActivityPubAccess.Removal.Timeline) denyWindow()
        app.activityPubAccess.revoke(target)
    }

    private fun denyWindow() {
        stopReads()
        discardWindow()
        error = true
        loading = false
        olderError = false
        newNotesError = false
    }

    fun discardWindow() {
        preparedWindow = null
        accessRevision++
        attemptedDiskRestore = true
        restoreRequested = false
        showingSavedHead = false
        cachedAccount = null
        app.homeTimelines.removeEntry(cacheKey)
        postId?.let(app.homeTimelines::remove)
        nextWindow = null
        posts = emptyList()
        hasMore = false
    }

    /** 画面に属する読み取りだけを停止する。受理済みの送信と保存の寿命はセッションが管理する。 */
    fun setActive(value: Boolean) {
        if (readingEnabled == value) return
        readingEnabled = value
        if (value) return
        stopReads()
    }

    private fun stopReads() {
        profileUpdates?.close()
        profileUpdates = null
        profileHeadRequested = false
        if (updating || deferred) checkedAt = 0L
        generation++
        selectionJob?.cancel()
        selectionJob = null
        refreshJob?.cancel()
        olderJob?.cancel()
        refreshJob = null
        olderJob = null
        updating = false
        refreshing = false
        loadingOlder = false
        loadingNewNotes = false
        deferred = false
        deferredHead = false
    }

    fun close(index: Int = 0, offset: Int = 0) {
        stopHead?.invoke()
        stopProfile?.invoke()
        sharedUpdate?.cancel()
        stopAccess?.invoke()
        repostIdentityUpdates?.cancel()
        setActive(false)
        if (posts.isNotEmpty() || nextWindow != null || cachedAccount != null) save(index, offset)
    }

    private fun path(size: Int, before: String) = homeTimelinePath(timeline, actorId, size, before)

    companion object {
        fun key(row: Row) = homeTimelineKey(row)

        internal fun numericCompare(a: String, b: String): Int {
            fun clean(s: String) = s.trimStart('0').ifEmpty { "0" }
            val x = clean(a)
            val y = clean(b)
            return if (x.length != y.length) x.length.compareTo(y.length) else x.compareTo(y)
        }
    }
}

internal fun homeTimelinePath(
    timeline: String,
    actorId: String?,
    size: Int = 50,
    before: String = "",
): String =
    "/api/home?timeline=" +
        (if (actorId != null) "social&author=${actorId.encodeURLParameter()}"
        else timeline.encodeURLParameter()) +
        (if (size != 50) "&limit=$size" else "") +
        (if (before.isNotEmpty()) "&before=${before.encodeURLParameter()}" else "")
