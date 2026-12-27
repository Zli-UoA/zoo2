package zoo

import androidx.compose.runtime.*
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
) {
    private val initialPost = postId?.let { app.homeTimelines.takePost(it) }
    private val settingsKey = homePreferenceKey(app, homeTimelinePreferencePrefix)
    var timeline by mutableStateOf(startupTimeline ?: startupHome?.timeline ?: "home")
        private set

    var posts by mutableStateOf(startupHome?.posts ?: listOfNotNull(initialPost), referentialEqualityPolicy())
        private set

    /** この世代より前の表示は、次の変換を待つ間も使用できない。 */
    var accessRevision by mutableIntStateOf(0)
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
        loadOlderPage(cursor, onFailure = { newNotesError = true }) { firstPage, diskGeneration ->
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
                                page = app.readActivityPub(path(50, requestedCursor), diskGeneration).rows()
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
                    page = app.readActivityPub(path(50, requestedCursor), diskGeneration).rows()
                }
            } finally {
                // One compare-and-write for the whole series, including a successfully fetched partial range.
                if (generation == requestGeneration) {
                    lastStored?.let { app.saveHomeTimelineWindow(timeline, it, diskGeneration) }
                }
            }
        }
    }

    private var pendingHead = false
    var olderError by mutableStateOf(false)
        private set
    private val cacheKey get() = listOf(timeline, postId.orEmpty(), actorId.orEmpty()).joinToString("\u0000")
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
        return app.homeTimelines.get(cacheKey)?.also {
            nextWindow = it.newNotes
            posts = it.posts; hasMore = it.hasMore; loading = false; checkedAt = it.checkedAt
            validatedIds = it.posts.take(50).map(::key).toSet()
        }
    }
    fun restoreCachedWindow() { restore() }

    fun needsRefresh(): Boolean = posts.isEmpty() || kotlin.time.Clock.System.now().toEpochMilliseconds() - checkedAt >= 30_000
    private fun save(index: Int = 0, offset: Int = 0) {
        app.homeTimelines.save(cacheKey, HomeTimelineSnapshot(posts, hasMore, index, offset, checkedAt, nextWindow))
    }

    var showingSavedHead by mutableStateOf(startupHome?.posts?.isNotEmpty() == true)
        private set
    private var attemptedDiskRestore = startupHome != null
    private var selectionChanged = false
    suspend fun restoreSelection() {
        val saved = readHomePreference(app, settingsKey)
        currentCoroutineContext().ensureActive()
        if (!selectionChanged) timeline = savedHomeTimeline(saved)
        if (!attemptedDiskRestore) {
            restoreDiskWindow()
            attemptedDiskRestore = true
        }
    }

    private suspend fun restoreDiskWindow() {
        if (postId != null || actorId != null || posts.isNotEmpty()) return
        val selected = timeline
        val generationAtRead = generation
        val cached = app.homeTimelineDiskCache.read(selected)
        if (generation == generationAtRead && timeline == selected && posts.isEmpty() && cached.isNotEmpty()) {
            posts = cached
            showingSavedHead = true
            loading = false
        }
    }

    private var restoredProfileDisk = false

    suspend fun restoreProfileDisplay() {
        val actor = actorId ?: return
        if (restoredProfileDisk || posts.isNotEmpty()) return
        val revision = generation
        val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.profilePosts(actor))
        if (generation != revision || posts.isNotEmpty() || saved.text("actor") != actor) return
        restoredProfileDisk = true
        posts = saved.array("posts").rows()
        showingSavedHead = posts.isNotEmpty()
        if (showingSavedHead) loading = false
    }

    private suspend fun saveProfileDisplay(diskGeneration: Long, unavailable: Set<String> = emptySet()) {
        val actor = actorId ?: return
        val value = obj("actor" to actor, "posts" to ActivityPubDisplay.rows(posts, 1_000, displayDispatcher))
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
        restore()
        val selectionGeneration = generation
        selectionJob?.cancel()
        selectionJob = scope.launch {
            if (generation != selectionGeneration) return@launch
            restoreDiskWindow()
            if (generation != selectionGeneration) return@launch
            if (app.env.online) refresh(retain = posts.isNotEmpty())
            else loading = false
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
        refreshJob =
            scope.launch {
                error = false
                try {
                    val diskGeneration = app.platform.activityPubDisplayGeneration()
                    if (version != generation) return@launch
                    val fetchHead = includeHead || posts.isEmpty() || postId != null || atTop && pendingHead
                    val head = if (!fetchHead) emptyList() else if (postId != null)
                        app.readActivityPub("/api/home/${postId.encodeURLParameter()}/thread", diskGeneration).rows()
                    else app.readActivityPub(path(50, ""), diskGeneration).rows()
                    if (version != generation) return@launch
                    val headIds = head.map(::key).toSet()
                    val complete = fetchHead && postId == null && head.size < 50
                    val check = if (retain && postId == null && !complete) visibleIds.filterNot { it in headIds } else emptyList()
                    var checked = emptyList<Row>()
                    var checkedSuccessfully = true
                    if (check.isNotEmpty()) {
                        try {
                            checked = app.api.request("/api/home/entries", "POST", obj(
                                "entries" to JsonArray(check.map(::JsonPrimitive)), "timeline" to if (actorId == null) timeline else "social", "author" to actorId,
                            )).rows()
                        } catch (e: CancellationException) { throw e }
                        catch (_: Exception) { checkedSuccessfully = false }
                    }
                    if (version == generation) {
                        val unavailable = unavailablePosts(complete, headIds, check, checked, checkedSuccessfully)
                        if (unavailable.isNotEmpty()) accessRevision++
                        val headApplied = !retain || postId != null || complete || atTop || posts.any { key(it) in headIds }
                        val merged = if (retain && postId == null)
                            mergeHomeWindow(posts, head, if (complete) posts.map(::key) else if (checkedSuccessfully) check else emptyList(), checked, fetchHead && atTop || complete)
                        else head
                        val visibleKeys = posts.map(::key).toSet()
                        val newHead = head.takeWhile { key(it) !in visibleKeys }
                        val containsOwnPost = newHead.any(::isOwnEntry)
                        val holdNewNotes = deferNewNotes && retain && actorId == null && postId == null &&
                            posts.isNotEmpty() && newHead.isNotEmpty() && !containsOwnPost
                        val nextHasMore = !complete && postId == null && head.size == 50
                        if (holdNewNotes) {
                            val fetched = (head + checked).associateBy(::key)
                            val previous = posts
                            val overlap = previous.indexOfLast { key(it) in headIds }
                            val covered = if (complete) previous else previous.take(overlap + 1)
                            val removed = (covered.map(::key).toSet() - headIds) +
                                (if (checkedSuccessfully) check.toSet() - fetched.keys else emptySet())
                            posts = previous.mapNotNull { row ->
                                val id = key(row)
                                if (id in removed) null else fetched[id] ?: row
                            }
                            val retainedHead = nextWindow?.takeIf { pending ->
                                !complete && pending.posts.any { key(it) in headIds }
                            }
                            val connectedHead = retainedHead?.let {
                                mergeHomeWindow(it.posts, head, removed.toList(), checked, atTop = true)
                            } ?: head
                            val mergedWindow = mergeHomeWindow(previous, connectedHead, removed.toList(), checked, atTop = true)
                            val pendingLimit = retainedHead?.pendingLimit ?: 50
                            val trimmed = mergedWindow.takeWhile { key(it) !in visibleKeys }.size > pendingLimit
                            val window = if (trimmed) mergedWindow.take(pendingLimit) else mergedWindow
                            val sharedTail = window.lastOrNull()?.let(::key) == previous.lastOrNull()?.let(::key)
                            val pendingHasMore = trimmed || nextHasMore &&
                                (if (sharedTail) hasMore || showingSavedHead else retainedHead?.hasMore ?: true)
                            val retryBefore = retainedHead?.takeIf { pending ->
                                window.lastOrNull()?.let(::key) == pending.posts.lastOrNull()?.let(::key)
                            }?.retryBefore?.takeIf { cursor -> window.any { key(it) == cursor } }
                            nextWindow = HomeTimelineWindow(window, pendingHasMore, head.size, pendingLimit, retryBefore)
                            if (complete) hasMore = false
                            else if (showingSavedHead) hasMore = true
                        } else {
                            posts = merged
                            if (fetchHead) {
                                nextWindow = null
                                newNotesError = false
                            }
                            if (fetchHead && (!retain || complete || posts.size <= 50 || showingSavedHead)) {
                                hasMore = nextHasMore
                                if (!hasMore) olderError = false
                            }
                        }
                        if (posts.isEmpty() && nextWindow == null) app.homeTimelines.removeEntry(cacheKey)
                        if (fetchHead && (headApplied || holdNewNotes)) {
                            showingSavedHead = false
                            if (actorId == null && postId == null) {
                                app.saveHomeTimelineWindow(timeline, nextWindow?.posts ?: posts, diskGeneration, unavailable)
                                if (version != generation) return@launch
                            }
                            pendingHead = false
                            checkedAt = kotlin.time.Clock.System.now().toEpochMilliseconds()
                            validatedIds = headIds
                        } else if (fetchHead) {
                            pendingHead = true
                            checkedAt = 0L
                        }
                        if (checkedSuccessfully) validatedIds = validatedIds + check
                        viewportError = !checkedSuccessfully
                        if (actorId != null && (fetchHead || check.isNotEmpty() && checkedSuccessfully)) {
                            saveProfileDisplay(diskGeneration, unavailable)
                        } else if (actorId == null && postId == null && !(fetchHead && (headApplied || holdNewNotes)) &&
                            check.isNotEmpty() && checkedSuccessfully) {
                            app.saveHomeTimelineWindow(timeline, nextWindow?.posts ?: posts, diskGeneration, unavailable)
                        }
                    }
                    if (version == generation && actorId != null && fetchHead && retain && posts.size > 50 && !hasMore && !olderError) {
                        try {
                            val next = app.readActivityPub(path(1, key(posts.last())), diskGeneration).rows()
                            if (version == generation) hasMore = next.isNotEmpty()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            if (version == generation) olderError = true
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (cause: Exception) {
                    if (version == generation) {
                        if ((postId != null || actorId != null) && (cause as? ApiException)?.status in listOf(403, 404, 410)) {
                            discardWindow()
                            val target = actorId?.let(ActivityPubDisplay::actor) ?: postId?.let(ActivityPubDisplay::post)
                            if (target != null) app.platform.revokeActivityPubDisplay(setOf(target))
                        }
                        if (version == generation) error = true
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

    private fun unavailablePosts(
        complete: Boolean, headIds: Set<String>, check: List<String>, checked: List<Row>, checkedSuccessfully: Boolean,
    ): Set<String> {
        // Evict a direct post's saved copies when this scope no longer returns it.
        // A missing renote does not establish the original's visibility.
        if (!complete && (!checkedSuccessfully || check.isEmpty())) return emptySet()
        val missing = if (complete) emptySet() else check.toSet() - checked.map(::key).toSet()
        return posts.mapNotNullTo(mutableSetOf()) { row ->
            val id = row.nested("post").ifEmpty { row }.text("id")
            val entry = key(row)
            id.takeIf { it.isNotBlank() && it == entry && (if (complete) entry !in headIds else entry in missing) }
                ?.let(ActivityPubDisplay::post)
        }
    }

    fun reloadAfterAudienceChange() {
        accessRevision++
        app.clearHomeTimelineDiskCache()
        showingSavedHead = false
        nextWindow = null
        app.homeTimelines.clear()
        posts = emptyList()
        hasMore = false
        refresh()
    }

    fun updatePostDisplay(update: (Row) -> Row) {
        posts = posts.map(update)
        nextWindow = nextWindow?.let { it.copy(posts = it.posts.map(update)) }
    }

    fun remove(postId: String) {
        accessRevision++
        app.clearHomeTimelineDiskCache()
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
        app.homeTimelines.remove(postId)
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
        loadOlderPage(cursor, onFailure = { olderError = true }) { page, diskGeneration ->
            if (posts.lastOrNull()?.let(::key) != cursor) return@loadOlderPage
            val known = posts.map(::key).toSet()
            val added = page.filterNot { key(it) in known }
            posts = posts + added
            nextWindow = nextWindow?.let { window ->
                if (window.posts.lastOrNull()?.let(::key) != cursor) window
                else window.copy(posts = (window.posts + added).distinctBy(::key), hasMore = page.size == 50)
            }
            if (added.isNotEmpty() && postId == null) {
                if (actorId == null) app.saveHomeTimelineWindow(timeline, nextWindow?.posts ?: posts, diskGeneration)
                else saveProfileDisplay(diskGeneration)
            }
            validatedIds = validatedIds + page.map(::key)
            hasMore = page.size == 50 && added.isNotEmpty()
            olderError = false
        }
    }

    private fun loadOlderPage(cursor: String, onFailure: () -> Unit = {}, accept: suspend (List<Row>, Long) -> Unit) {
        val version = generation
        loadingOlder = true
        olderJob = scope.launch {
            try {
                val diskGeneration = app.platform.activityPubDisplayGeneration()
                val page = app.readActivityPub(path(50, cursor), diskGeneration).rows()
                if (version == generation) accept(page, diskGeneration)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (version == generation) onFailure()
            } finally {
                if (version == generation) {
                    loadingOlder = false
                    loadingNewNotes = false
                    if (deferred) refresh(true, deferredHead)
                }
            }
        }
    }

    fun discardWindow() {
        accessRevision++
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
        repostIdentityUpdates?.cancel()
        setActive(false)
        if (posts.isNotEmpty() || nextWindow != null) save(index, offset)
    }

    private fun path(size: Int, before: String) = homeTimelinePath(timeline, actorId, size, before)

    companion object {
        fun key(row: Row): String = row.nested("display").text("entry_id").ifBlank {
            row.text("entry_id").ifBlank { row.nested("post").text("id").ifBlank { row.text("id") } }
        }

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
