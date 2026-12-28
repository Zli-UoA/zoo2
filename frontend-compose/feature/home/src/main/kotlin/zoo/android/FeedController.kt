package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import zoo.*
import zoo.android.ui.*

/** ホーム、投稿詳細、プロフィールが同じ投稿の表示と返信の履歴を共有する。 */
class FeedController(
    private val app: Session,
    private val platform: ScreenPlatform,
    private val window: FeedNavigation,
    entries: PendingEntryMapper,
    startupHome: SavedHome? = null,
    startupHomeTimeline: String? = null,
    startupInstanceColors: Map<String, Int> = emptyMap(),
) : WindowNavigation by window {
    val home = HomeTimeline(app, app.scope, startupHome = startupHome, deferNewNotes = true, startupTimeline = startupHomeTimeline)
    private var homeNeedsLiveRefresh = false

    val instanceColors: Map<String, Int?> get() = colors
    private val colors = mutableStateMapOf<String, Int?>().apply { putAll(startupInstanceColors) }

    private val checkedInstanceColors = mutableSetOf<String>()

    suspend fun loadInstanceColors(hosts: List<String>) {
        for (batch in hosts.filterNot(checkedInstanceColors::contains).chunked(12)) {
            val query = batch.joinToString(",").encodeURLParameter()
            val response = try {
                app.api.request("/api/activitypub/instance-colors?hosts=$query").jsonObject
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return
            }
            batch.filter(response::containsKey).forEach { host ->
                checkedInstanceColors.add(host)
                colors[host] = response.text(host).removePrefix("#")
                    .takeIf { it.length == 6 }?.toIntOrNull(16)
            }
            try {
                platform.writeCache(instanceColorsCacheKey, JsonObject(instanceColors.mapNotNull { (host, rgb) ->
                    rgb?.let { host to JsonPrimitive(it) }
                }.toMap()).toString())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // 保存できなくても、現在のセッションでは取得した色を使う。
            }
        }
    }

    private val postLiveRevision = kotlinx.coroutines.flow.MutableStateFlow(0)

    suspend fun observeActivePost() {
        // Keep only the latest revision while the request is in flight.
        postLiveRevision.collect { reloadActivePost(revalidate = true) }
    }

    fun homeInvalidated(reason: HomeLive.Refresh) {
        if (overlay == "post") {
            homeNeedsLiveRefresh = true
            if (reason == HomeLive.Refresh.Change) postLiveRevision.update { it + 1 }
        } else if (overlay == "profile") {
            homeNeedsLiveRefresh = true
            // 復帰時は ProfileEffects がアカウントと投稿を取得する。
            if (reason == HomeLive.Refresh.Resume) return
            profileAccountRevision++
            refreshActiveProfile()
        } else {
            // The initial socket update covers changes between the first GET and subscription.
            // HomeTimeline queues it behind an in-flight refresh.
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }

    fun resumeHome() {
        if (homeNeedsLiveRefresh || (!home.updating && home.needsRefresh())) {
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }

    val composer = PostComposer(app, platform, entries, home) { open ->
        overlay = if (open) "new-post" else null
    }

    private val feedBackStack = ArrayDeque<FeedOrigin>()
    val detailDepth: Int get() = feedBackStack.size

    // 履歴の先頭を確認するだけに留める。戻る確定までは本文の復元・取得や返信欄の移動を始めない。
    fun detailPreview(parent: TopPage): AndroidScreen? = when (val previous = feedBackStack.lastOrNull()) {
        is FeedOrigin.Post -> AndroidScreen.PostLoading(platform.env.online, failed = false, parent = parent, id = previous.id)
        is FeedOrigin.Profile -> AndroidScreen.Profile(author(previous.account), "", emptyList(),
            id = previous.account.text("id"), postsPending = true, online = platform.env.online, parent = parent)
        else -> null
    }

    val returnsToBaseScreen: Boolean
        get() = when (val origin = feedBackStack.lastOrNull()) {
            null -> true
            is FeedOrigin.Surface -> origin.overlay == null
            else -> false
        }
    var postRevision by mutableIntStateOf(0)
        private set
    private var postDetailRevision by mutableIntStateOf(-1)
    private var openedQuoteSourceId: String? = null
    var quoteDetailReadOnly by mutableStateOf(false)
        private set
    private var confirmedQuoteSourceId: String? = null
    private var directPostDenied = false
    val postPending: Boolean get() = postDetailRevision != postRevision
    var postReloadRequest by mutableIntStateOf(0)
        private set
    var postLoadFailed by mutableStateOf(false)
        private set
    var replyLastSend by mutableStateOf<String?>(null)
        private set
    var replyFocusRequest by mutableIntStateOf(0)
        private set
    var replySelection by mutableStateOf<TextRange?>(null)
        private set
    var openedPostId by mutableStateOf<String?>(null)
        private set
    var people by mutableStateOf<List<Row>>(emptyList())
        private set
    var profile by mutableStateOf<Row>(obj())
        private set
    var profileTimeline by mutableStateOf<HomeTimeline?>(null)
        private set
    var profileAccountLoadFailed by mutableStateOf(false)
        private set
    private var profileAccountRevision by mutableIntStateOf(0)
    var profileAccountRetry by mutableIntStateOf(0)
        private set
    var profileReloadRequest by mutableIntStateOf(0)
        private set
    private val followStates = mutableStateMapOf<String, FollowState>()
    private val followRevisions = mutableMapOf<String, Int>()
    private val pendingFollows = mutableStateMapOf<String, Boolean>()
    val followBusy get() = profile.text("id") in pendingFollows
    val followResponses = mutableStateMapOf<String, FollowResponse>()
    val followState: FollowState? get() = followStates[profile.text("id")]
    private var peopleTerm by mutableStateOf("")
    private val reply = ReplyDraft()
    var replyDraft: String
        get() = reply.value
        set(value) { reply.value = value }
    var postDetail by mutableStateOf<List<Row>>(emptyList())
    fun postOriginalUrl(): String? {
        val id = openedPostId ?: return null
        if (overlay != "post") return null
        return postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id && it.flag("remote") }
            ?.let { publicUrl(id)?.toString() }
            ?: "/home/posts/${id.encodeURLParameter()}"
    }

    // 一覧の行ごとに全投稿を探索しない。表示中の投稿に次いで、開いた詳細のキャッシュを使う。
    private val postDisplays by derivedStateOf {
        postInteractionIndex(home.posts, profileTimeline?.posts.orEmpty(), postDetail)
    }

    fun knownParentDisplay(id: String): Row? {
        val cached = app.cachedHomeDetail("post:$id").firstNotNullOfOrNull { row ->
            val post = row.nested("post").ifEmpty { row }
            if (post.text("id") == id) row.nested("display").ifEmpty { post } else null
        }
        val current = postDisplays[id] ?: return cached
        return if (cached == null) current else JsonObject(cached + current)
    }

    // 書き込み応答には件数がない。通常の再同期まで、同じ投稿の一覧・詳細の既知状態を揃える。
    private fun updatePostDisplay(id: String, change: (Row) -> Row) {
        fun update(row: Row): Row {
            val post = row.nested("post").ifEmpty { row }
            if (post.text("id") != id) return row
            val field = when {
                row.present("display") -> "display"
                row.present("post") -> "post"
                else -> null
            }
            val display = field?.let { row.nested(it) } ?: row
            val updated = JsonObject(display + change(display))
            return if (field == null) updated else JsonObject(row + (field to updated))
        }
        home.updatePostDisplay(::update)
        profileTimeline?.updatePostDisplay(::update)
        postDetail = postDetail.map(::update)
        val cached = app.cachedHomeDetail("post:$id")
        if (cached.isNotEmpty()) app.cacheHomeDetail("post:$id", cached.map(::update))
    }

    private fun updatedReactionDisplay(display: Row, action: AndroidUiAction.ActOnEntry, remove: Boolean): Row {
        val reactions = display.array("reactions").rows()
        var matched = false
        val next = reactions.mapNotNull { badge ->
            val same = badge.text("reaction") == action.value && (action.reactionImageId == null ||
                badge.nested("emoji").text("image_id") == action.reactionImageId)
            if (same) matched = true
            // チャンネル連携では複数の絵文字を選択できる。通常の APub 投稿は一人一つ。
            val selected = if (same) !remove else badge.flag("selected") && (remove || action.item.postHeader?.channel != null)
            if (selected == badge.flag("selected")) return@mapNotNull badge
            val count = (badge.text("count").toLongOrNull() ?: 0) + if (selected) 1 else -1
            if (count <= 0) null else JsonObject(badge + obj("count" to count, "selected" to selected))
        }.toMutableList()
        if (!matched && !remove) next.add(obj("reaction" to action.value, "count" to 1, "selected" to true,
            "emoji" to action.reactionImageId?.let { obj("image_id" to it) }))
        // リモートの合計には、絵文字別の内訳を取得できないいいねも含まれる。
        val before = reactions.sumOf { it.text("count").toLongOrNull() ?: 0L }
        val delta = next.sumOf { it.text("count").toLongOrNull() ?: 0L } - before
        val likes = display.text("likes").toLongOrNull() ?: before
        return obj("reactions" to JsonArray(next), "likes" to (likes + delta).coerceAtLeast(0L))
    }

    private fun discardPost(id: String) {
        postRevision++
        window.closeFeedMedia()
        home.remove(id)
        app.activityPubNotifications.discardPost(id)
        updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Post && it.id == id } }
        profileTimeline?.remove(id)
        postDetail = postDetail.mapNotNull { it.withoutUnavailableHomePost(id) }
    }

    fun refreshActiveProfile(includeHead: Boolean = true) {
        if (overlay != "profile" || !platform.env.online || !platform.env.visible) return
        val timeline = profileTimeline ?: return
        timeline.requestProfileRefresh(includeHead)
    }

    private fun setProfileTimeline(id: String?) {
        profileTimeline?.close()
        profileTimeline = id?.let { HomeTimeline(app, app.scope, actorId = it).apply { restoreCachedWindow() } }
    }

    private var restoredFeedRevision by mutableIntStateOf(-1)
    val feedDisplayReady: Boolean get() = restoredFeedRevision == feedScreenRevision

    suspend fun restoreFeedDisplay() {
        val revision = feedScreenRevision
        if (feedDisplayReady) return
        val content = postRevision
        when (overlay) {
            "profile" -> {
                val id = profile.text("id")
                val cached = app.platform.readActivityPubDisplay(ActivityPubDisplay.profile(id))
                if (revision != feedScreenRevision) return
                if (cached.text("id") == id) {
                    profile = JsonObject(profile + cached)
                }
                profileTimeline?.restoreProfileDisplay()
            }
            "post" -> {
                val id = openedPostId ?: return
                // The thread key represents a successful direct read, even
                // when the current entry point is a quote.
                val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.thread(id)).array("posts").rows()
                if (revision != feedScreenRevision) return
                if (postRevision == content && !directPostDenied && saved.any { it.postId() == id }) {
                    val known = postDetail.firstOrNull { it.postId() == id }
                    confirmedQuoteSourceId = null
                    postDetail = when {
                        openedQuoteSourceId != null -> saved
                        known == null || postDetail.size > 1 -> postDetail.ifEmpty { saved }
                        else -> mergeKnownPost(known, id, saved)
                    }
                }
            }
            else -> return
        }
        if (revision == feedScreenRevision) restoredFeedRevision = revision
    }

    private fun Row.postId() = nested("post").ifEmpty { this }.text("id")

    private fun quoteDetailKey(source: String, id: String) = "quote:${source.length}:$source$id"

    private fun mergeKnownPost(known: Row, id: String, cached: List<Row>): List<Row> {
        val root = cached.firstOrNull { it.postId() == id }
        val post = known.nested("post").ifEmpty { known }
        val enriched = root?.let { JsonObject(it.nested("post").ifEmpty { it } + post) } ?: post
        return listOf(enriched) + cached.filterNot { it === root }
    }

    private suspend fun refreshOpenPost(id: String) {
        val revision = postRevision
        val screen = feedScreenRevision
        fun isCurrent() = overlay == "post" && openedPostId == id &&
            postRevision == revision && feedScreenRevision == screen
        val quoteSourceId = openedQuoteSourceId
        val diskGeneration = app.platform.activityPubDisplayGeneration()
        if (!isCurrent()) return
        val detail = try {
            app.readActivityPub("/api/home/${id.encodeURLParameter()}/thread", diskGeneration).rows()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiException) {
            if (failure.status !in listOf(403, 404, 410)) throw failure
            if (!isCurrent()) return
            // Some originals are visible only through the quote. Revalidate the
            // source and use only the embedded post that the server still returns.
            val quoted = if (failure.status == 404 && quoteSourceId != null) {
                // Keep only a body already confirmed via this same source while checking it again.
                directPostDenied = true
                if (confirmedQuoteSourceId != quoteSourceId) postDetail = emptyList()
                quoteDetailReadOnly = true
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.thread(id)))
                if (!isCurrent()) return
                app.removeCachedHomeDetail("post:$id")
                try {
                    val row = app.api.request("/api/home/${quoteSourceId.encodeURLParameter()}").jsonObject
                    val post = row.nested("post").ifEmpty { row }
                    post.nested("quote").nested("post").takeIf {
                        post.text("id") == quoteSourceId && it.text("id") == id
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (sourceFailure: Exception) {
                    if (isCurrent()) {
                        postDetail = emptyList()
                        confirmedQuoteSourceId = null
                        app.removeCachedHomeDetail(quoteDetailKey(quoteSourceId, id))
                    }
                    if (sourceFailure !is ApiException || sourceFailure.status !in setOf(403, 404)) throw sourceFailure
                    null
                }
            } else null
            if (isCurrent()) {
                if (quoted == null) {
                    postDetail = emptyList()
                    confirmedQuoteSourceId = null
                    quoteSourceId?.let { app.removeCachedHomeDetail(quoteDetailKey(it, id)) }
                    closeUnavailablePost(id, screen, failure.status)
                } else {
                    quoteDetailReadOnly = true
                    confirmedQuoteSourceId = quoteSourceId
                    postDetail = listOf(obj("post" to quoted))
                    app.cacheHomeDetail(quoteDetailKey(requireNotNull(quoteSourceId), id), postDetail)
                    postDetailRevision = revision
                }
            }
            return
        }
        if (isCurrent()) {
            if (detail.none { it.postId() == id }) {
                closeUnavailablePost(id, screen)
            } else {
                quoteDetailReadOnly = false
                confirmedQuoteSourceId = null
                directPostDenied = false
                postDetail = detail
                app.cacheHomeDetail("post:$id", detail)
                postDetailRevision = revision
                val rows = ActivityPubDisplay.rows(detail, 1_000)
                // Detail page membership can change without a post being deleted.
                // A missing reply alone is not proof of a 404.
                if (rows.rows().any { it.postId() == id }) {
                    app.platform.saveActivityPubDisplay(ActivityPubDisplay.thread(id), obj("posts" to rows), diskGeneration)
                } else {
                    app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.thread(id)), diskGeneration)
                }
            }
        }
    }

    private suspend fun closeUnavailablePost(id: String, screen: Int, status: Int? = null) {
        app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.post(id)))
        app.toast = app.t(when (status) {
            403 -> "common.errors.forbidden"
            404 -> "common.errors.notFound"
            else -> "home.postUnavailable"
        })
        discardPost(id)
        if (overlay == "post" && openedPostId == id && feedScreenRevision == screen) closePost()
        if (platform.env.path == "/home") home.refresh(retain = true)
    }

    suspend fun reloadActivePost(revalidate: Boolean = false) {
        val id = openedPostId ?: return
        if (overlay != "post" || !revalidate && postDetailRevision == postRevision) return
        val screen = feedScreenRevision
        val content = postRevision
        postLoadFailed = false
        try {
            refreshOpenPost(id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (overlay == "post" && openedPostId == id && feedScreenRevision == screen &&
                postRevision == content) postLoadFailed = true
        }
    }

    fun refreshPost() {
        postRevision++
        home.refresh(retain = true)
    }

    private suspend fun revalidateAfterUnfollow() {
        app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.audience))
        postRevision++
        profileTimeline?.let { timeline ->
            timeline.discardWindow()
            setProfileTimeline(profile.text("id"))
        }
        postDetail = emptyList()
        postDetailRevision = -1
        window.closeFeedMedia()
        if (overlay == "profile" || overlay == "post") window.clearFeedConfirmation()
        home.reloadAfterAudienceChange()
    }

    suspend fun searchPeople(term: String) {
        val visit = listVisit()
        val result = if (term.isBlank()) emptyList()
        else app.api.request("/api/activitypub/search?q=${term.encodeURLParameter()}").rows()
        kotlinx.coroutines.currentCoroutineContext().ensureActive()
        if (visit == listVisit() && overlay == "people" && query == term) {
            peopleTerm = term
            people = result
        }
    }

    fun openProfile(person: Row) {
        val id = person.text("id")
        val source = overlay
        if (id.isBlank() || (source == "profile" && profile.text("id") == id)) return
        rememberFeedOrigin(source)
        clearPost()
        profile = person
        profileAccountLoadFailed = false
        setProfileTimeline(id)
        overlay = "profile"
        window.advanceFeedScreen()
    }

    suspend fun observeProfileAccount() {
        if (overlay != "profile") return
        val initial = profileAccountRevision
        // 初回取得中の通知も取りこぼさず、応答を反映してから最新の通知を一度だけ処理する。
        snapshotFlow { profileAccountRevision }.collect { revision ->
            reloadProfileAccount()
            // 初回の直後はすぐに追従し、以降のライブ更新は Web と同じく 30 秒単位にまとめる。
            if (revision != initial) delay(30_000)
        }
    }

    private suspend fun reloadProfileAccount() {
        if (overlay != "profile") return
        val person = profile
        val id = person.text("id")
        val screen = feedScreenRevision
        val followRevision = followRevisions[id]
        val diskGeneration = app.platform.activityPubDisplayGeneration()
        fun isCurrent() = overlay == "profile" && feedScreenRevision == screen && profile.text("id") == id
        if (!isCurrent()) return
        profileAccountLoadFailed = false
        val account = try {
            app.readActivityPub("/api/activitypub/accounts?actor=${id.encodeURLParameter()}", diskGeneration).jsonObject
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: Exception) {
            if (failure is ApiException && failure.status in setOf(403, 404, 410) && isCurrent()) {
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.actor(id)))
                if (!isCurrent()) return
                followStates.remove(id)
                updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Profile && it.account.text("id") == id } }
                if (isCurrent()) {
                    profile = obj()
                    profileTimeline?.discardWindow()
                    closeProfile()
                    app.toast = app.t("common.errors.notFound")
                }
            } else if (isCurrent()) {
                profileAccountLoadFailed = true
            }
            return
        }
        if (!isCurrent()) return
        if (account.text("id").let { it.isNotEmpty() && it != id }) {
            profileAccountLoadFailed = true
            return
        }
        profile = JsonObject(person + account)
        // The account endpoint owns profile text; don't persist an optimistic follow action.
        val display = JsonObject((account - "following") + ("id" to JsonPrimitive(id)))
        app.platform.saveActivityPubDisplay(ActivityPubDisplay.profile(id), display, diskGeneration)
        if (!isCurrent()) return
        if (id !in pendingFollows && followRevisions[id] == followRevision) {
            if (!profile.flag("remote") || id == app.config.userId) followStates.remove(id)
            else followStates[id] = when {
                !account.present("following") -> FollowState.Follow
                account.flag("following") -> FollowState.Unfollow
                else -> FollowState.CancelRequest
            }
        }
    }

    fun closeProfile() {
        restoreFeedOrigin()
    }

    fun toggleProfileFollow() {
        val id = profile.text("id")
        val state = followStates[id] ?: return
        if (!platform.env.online || id in pendingFollows) return
        pendingFollows[id] = true
        val actor = profile.text("actor_id").ifBlank { id }
        val revision = (followRevisions[id] ?: 0) + 1
        followRevisions[id] = revision
        window.request {
            try {
                if (state == FollowState.Follow) {
                    app.api.request("/api/activitypub/follows", "POST", obj("actor" to actor))
                    followStates[id] = updateFollowState(actor)
                } else {
                    app.api.request("/api/activitypub/follows", "DELETE", obj("actor" to actor))
                    followStates[id] = FollowState.Follow
                    revalidateAfterUnfollow()
                }
            } finally {
                pendingFollows.remove(id)
                followRevisions[id] = revision + 1
            }
        }
    }

    private suspend fun updateFollowState(actor: String): FollowState {
        val follows = app.api.request("/api/activitypub/follows").rows()
        val followed = follows.firstOrNull { it.text("actor_id") == actor && it.text("direction") == "outgoing" }
        return when {
            followed == null -> FollowState.Follow
            followed.flag("accepted") -> FollowState.Unfollow
            else -> FollowState.CancelRequest
        }
    }

    fun replyOptions(id: String): HomeReplyOptions? {
        if (quoteDetailReadOnly && id == openedPostId) return null
        val parent = postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id } ?: return null
        return composer.replyOptions(parent)
    }

    private fun updateSavedPost(id: String, update: (FeedOrigin.Post) -> FeedOrigin.Post) {
        updateFeedHistory { saved ->
            if (saved is FeedOrigin.Post && saved.id == id) update(saved) else saved
        }
    }

    private fun updateFeedHistory(transform: (FeedOrigin) -> FeedOrigin?) {
        val updated = feedBackStack.mapNotNull(transform)
        feedBackStack.clear()
        feedBackStack.addAll(updated)
        navigation.updateSavedFeeds(transform)
    }

    fun openHashtag(id: String) {
        // リンク先で別の投稿を開くと、その画面の履歴が始まる。元の投稿とその前の履歴を一緒に退避する。
        val feed = if (overlay == "post" || overlay == "profile") {
            rememberFeedOrigin(overlay)
            feedBackStack.toList().also { feedBackStack.clear() }
        } else emptyList()
        navigation.openHashtag(id, overlay, feed)
        overlay = null
    }

    fun backInHistory() = navigation.back { origin ->
        if (origin.feed.isEmpty()) overlay = origin.overlay
        else {
            feedBackStack.clear()
            feedBackStack.addAll(origin.feed)
            restoreFeedOrigin()
        }
    }

    private fun rememberFeedOrigin(source: String?) {
        val previous = when (source) {
            "post" -> openedPostId?.let { FeedOrigin.Post(it, replyDraft, replySelection, replyFocusRequest, replyLastSend, openedQuoteSourceId, reply.revision) }
                ?: FeedOrigin.Surface(null)
            "profile" -> FeedOrigin.Profile(profile)
            else -> {
                feedBackStack.clear()
                FeedOrigin.Surface(source)
            }
        }
        feedBackStack.addLast(previous)
    }

    private fun restoreFeedOrigin() {
        setProfileTimeline(null)
        window.advanceFeedScreen()
        when (val previous = feedBackStack.removeLastOrNull()) {
            is FeedOrigin.Post -> {
                openedPostId = previous.id
                openedQuoteSourceId = previous.quoteSourceId
                val detailKey = previous.quoteSourceId?.let { quoteDetailKey(it, previous.id) } ?: "post:${previous.id}"
                val cached = app.cachedHomeDetail(detailKey)
                confirmedQuoteSourceId = previous.quoteSourceId?.takeIf { cached.isNotEmpty() }
                directPostDenied = confirmedQuoteSourceId != null
                postDetail = cached.ifEmpty { app.cachedHomeDetail("post:${previous.id}") }
                quoteDetailReadOnly = previous.quoteSourceId != null
                postDetailRevision = -1
                reply.restore(previous.draft, previous.draftRevision)
                replySelection = previous.selection
                replyFocusRequest = previous.focusRequest
                replyLastSend = previous.lastSend
                overlay = "post"
            }
            is FeedOrigin.Profile -> {
                profile = previous.account
                profileAccountLoadFailed = false
                setProfileTimeline(previous.account.text("id"))
                overlay = "profile"
            }
            is FeedOrigin.Surface -> overlay = previous.overlay
            null -> overlay = null
        }
    }

    /** 初回描画にも使える、投稿の表示と作成だけを扱う。送信や返信は通常の操作時に照合する。 */
    fun openHomeSelection(action: AndroidUiAction): Boolean {
        when (action) {
            is AndroidUiAction.OpenPost -> openPost(action.id)
            AndroidUiAction.ComposePost -> overlay = "new-post"
            else -> return false
        }
        return true
    }

    fun openPost(id: String, focusReply: Boolean = false, quoteSourceId: String? = null) {
        val source = overlay
        if (source == "post" && openedPostId == id) {
            if (focusReply) replyFocusRequest++
            return
        }
        val known = sequenceOf(postDetail, profileTimeline?.posts.orEmpty(), home.posts).flatten()
            .map { it.nested("post").ifEmpty { it } }
            .flatMap { post ->
                val parent = post.nested("parent")
                sequenceOf(post, parent, post.nested("quote").nested("post"), parent.nested("quote").nested("post"))
            }
            .firstOrNull { it.text("id") == id }
        rememberFeedOrigin(source)
        setProfileTimeline(null)
        clearPost()
        openedPostId = id
        openedQuoteSourceId = quoteSourceId
        val cached = if (quoteSourceId == null) app.cachedHomeDetail("post:$id") else emptyList()
        quoteDetailReadOnly = quoteSourceId != null
        postDetail = when {
            known == null -> cached
            quoteSourceId != null -> listOf(obj("post" to known))
            else -> mergeKnownPost(known, id, cached)
        }
        replyFocusRequest = if (focusReply) 1 else 0
        overlay = "post"
        window.advanceFeedScreen()
    }

    fun closePost() {
        clearPost()
        restoreFeedOrigin()
    }

    private fun clearPost() {
        openedPostId = null
        openedQuoteSourceId = null
        quoteDetailReadOnly = false
        confirmedQuoteSourceId = null
        directPostDenied = false
        postLoadFailed = false
        replyLastSend = null
        postDetail = emptyList()
        postDetailRevision = -1
        replyDraft = ""
        replySelection = null
        replyFocusRequest = 0
    }

    fun retryPost() { postReloadRequest++ }
    fun retryProfile() { profileReloadRequest++ }
    fun retryProfileAccount() { profileAccountRetry++ }

    fun selectReply(range: TextRange?) { replySelection = range }

    fun peopleForQuery(): List<Row> = if (peopleTerm == query) people else emptyList()

    fun respondFollow(action: AndroidUiAction.RespondFollow) {
        if (!followResponses[action.activity].canRespond) return
        window.request {
            if (!followResponses[action.activity].canRespond) return@request
            followResponses[action.activity] = FollowResponse.Sending
            try {
                app.api.request("/api/activitypub/follows/respond", "POST",
                    obj("actor" to action.actor, "activity_id" to action.activity, "accept" to action.accept))
                followResponses[action.activity] = if (action.accept) FollowResponse.Accepted else FollowResponse.Rejected
                app.activityPubNotifications.refresh()
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { followResponses[action.activity] = FollowResponse.Retry }
        }
    }

    suspend fun submitReply(id: String) {
        val text = replyDraft
        val draftRevision = reply.revision
        val options = replyOptions(id) ?: return
        if (text.isBlank()) return
        app.api.request("/api/home", "POST", obj("content" to text,
            "visibility" to options.visibility, "apub" to options.federate, "in_reply_to" to id))
        val sent = platform.uuid()
        if (overlay == "post" && openedPostId == id && reply.revision == draftRevision) {
            replyLastSend = sent
            replyDraft = ""
            replySelection = null
        }
        updateSavedPost(id) { saved ->
            if (saved.draftRevision == draftRevision) saved.copy(draft = "", selection = null, lastSend = sent)
            else saved
        }
        refreshPost()
    }

    suspend fun editPost(id: String, text: String) {
        app.api.request("/api/home/${id.encodeURLParameter()}", "PATCH", obj("content" to text))
    }

    suspend fun deletePost(id: String) {
        app.api.request("/api/home/${id.encodeURLParameter()}", "DELETE")
    }

    suspend fun react(action: AndroidUiAction.ActOnEntry) {
        val selected = action.selectedReaction
        val remove = action.removeReaction ?: (selected != null)
        app.api.request("/api/activitypub/reactions", if (remove) "DELETE" else "POST",
            obj("post_id" to action.item.id, "reaction" to action.value,
                "emoji_id" to (action.reactionImageId ?: selected?.imageId)))
        updatePostDisplay(action.item.id) { display ->
            updatedReactionDisplay(display, action, remove)
        }
        refreshPost()
    }

    suspend fun repost(action: AndroidUiAction.ActOnEntry, reposted: Boolean) {
        app.api.request("/api/activitypub/reposts", if (reposted) "DELETE" else "POST",
            obj("post_id" to action.item.id))
        updatePostDisplay(action.item.id) { display ->
            val count = (display.text("reposts").toLongOrNull() ?: 0) + if (reposted) -1 else 1
            obj("reposted" to !reposted, "reposts" to count.coerceAtLeast(0))
        }
        refreshPost()
    }

    suspend fun postDeleted(deletedId: String) {
        app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.post(deletedId)))
        discardPost(deletedId)
        if (openedPostId == deletedId) {
            if (overlay == "post") closePost() else clearPost()
        }
        refreshPost()
    }

    fun close() {
        home.close()
        profileTimeline?.close()
        composer.postFiles.close()
    }
}
