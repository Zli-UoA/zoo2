package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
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

    init { app.instanceColors.seed(startupInstanceColors) }
    val instanceColors get() = app.instanceColors.value

    suspend fun loadInstanceColors(hosts: List<String>, online: Boolean = app.env.online) =
        app.instanceColors.load(hosts, online)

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
    private var nextDetailVisit = 0L
    var detailVisitId by mutableStateOf<Long?>(null)
        private set
    val previousDetailVisitId: Long?
        get() = when (val previous = feedBackStack.lastOrNull()) {
            is FeedOrigin.Post -> previous.visitId
            is FeedOrigin.Profile -> previous.visitId
            else -> null
        }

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
    private var follows by mutableStateOf<ProfileFollows.Account?>(null)
    val followBusy get() = follows?.pending == true
    val followResponses = mutableStateMapOf<String, FollowResponse>()
    val followState: FollowState? get() = when (follows?.relation) {
        ProfileFollows.Relation.None -> FollowState.Follow
        ProfileFollows.Relation.Accepted -> FollowState.Unfollow
        ProfileFollows.Relation.Requested -> FollowState.CancelRequest
        null -> null
    }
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

    private var closed = false
    private val stopDetails = app.homeTimelines.pages.observe { key, page ->
        val id = openedPostId
        if (id != null && overlay == "post" && key == ActivityPubDisplay.thread(id)) {
            postDetail = page.snapshot.posts
            quoteDetailReadOnly = false
            confirmedQuoteSourceId = null
            directPostDenied = false
            restoredFeedRevision = feedScreenRevision
            postDetailRevision = postRevision
            postLoadFailed = false
        }
    }

    private val stopAccess = app.activityPubAccess.observe { change ->
        when (change) {
            is ActivityPubAccess.Removal.Post -> discardPost(change.id)
            is ActivityPubAccess.Removal.Actor -> discardActor(change.id)
            is ActivityPubAccess.Removal.Timeline -> if (home.timeline == change.name && overlay == null) window.closeFeedMedia()
            ActivityPubAccess.Removal.Audience -> revalidateAfterUnfollow()
        }
    }

    private fun discardPost(id: String) {
        composer.discardQuote(id)
        postRevision++
        window.closeFeedMedia()
        home.remove(id)
        updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Post && (it.id == id || it.quoteSourceId == id) } }
        profileTimeline?.let {
            if (it.updating) profileReloadRequest++
            it.remove(id)
        }
        postDetail = postDetail.mapNotNull { it.withoutUnavailableHomePost(id) }
        if (openedPostId == id || openedQuoteSourceId == id) {
            if (overlay == "post") closePost() else clearPost()
        }
    }

    fun refreshActiveProfile(includeHead: Boolean = true) {
        if (overlay != "profile" || !platform.env.online || !platform.env.visible) return
        val timeline = profileTimeline ?: return
        if (includeHead) profileAccountRevision++ else timeline.requestProfileRefresh(includeHead = false)
    }

    private fun setProfileTimeline(id: String?) {
        follows?.close()
        follows = id?.let(app.profileFollows::open)
        profileTimeline?.close()
        profileTimeline = id?.let { actor ->
            HomeTimeline(app, app.scope, actorId = actor, onSharedProfile = { account ->
                profile = account
                profileAccountLoadFailed = false
            }).apply {
                restoreCachedWindow()
                cachedAccount?.takeIf { it.text("id") == actor }?.let { profile = it }
            }
        }
    }

    private var restoredFeedRevision by mutableIntStateOf(-1)
    val feedDisplayReady get() = restoredFeedRevision == feedScreenRevision
    internal val connection get() = app.networkRevision

    suspend fun restoreFeedDisplay() {
        if (restoredFeedRevision == feedScreenRevision) return
        when (overlay) {
            "profile" -> readProfile(online = false)
            "post" -> openedPostId?.let { refreshOpenPost(it, online = false) }
        }
    }

    private suspend fun savedPost(id: String, quote: String?): List<Row>? {
        val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.thread(id))
        val existing = postDetail
        return app.prepareDisplay {
            val posts = saved["posts"]?.confirmedRows() ?: return@prepareDisplay null
            if (posts.none { it.postId() == id }) return@prepareDisplay null
            val known = existing.firstOrNull { it.postId() == id }
            when {
                quote != null -> posts
                known == null || existing.size > 1 -> existing.ifEmpty { posts }
                else -> mergeKnownPost(known, id, posts)
            }
        }
    }

    private fun Row.postId() = nested("post").ifEmpty { this }.text("id")

    private fun quoteDetailKey(source: String, id: String) = "quote:${source.length}:$source$id"

    private fun mergeKnownPost(known: Row, id: String, cached: List<Row>): List<Row> {
        val root = cached.firstOrNull { it.postId() == id }
        val post = known.nested("post").ifEmpty { known }
        val enriched = root?.let { JsonObject(it.nested("post").ifEmpty { it } + post) } ?: post
        return listOf(enriched) + cached.filterNot { it === root }
    }

    private suspend fun refreshOpenPost(id: String, online: Boolean = true) {
        app.homeTimelines.pages.read(ActivityPubDisplay.thread(id)) { request ->
            readPost(id, online, request)
        }
    }

    private suspend fun readPost(
        id: String, online: Boolean, request: DisplayUpdates<HomeTimelineCache.Prepared>.Request,
    ) {
        val revision = postRevision
        val screen = feedScreenRevision
        val network = connection
        fun isCurrent() = !closed && request.current && overlay == "post" && openedPostId == id && postRevision == revision &&
            feedScreenRevision == screen && (!online || network == connection)
        val quoteSourceId = openedQuoteSourceId
        val diskGeneration = app.activityPubAccess.generation(online)
        val restore = restoredFeedRevision != screen && !directPostDenied && request.canRestore &&
            (quoteSourceId != null || app.cachedHomeDetail("post:$id").isEmpty())
        try {
            val page = DisplayRead.awaitCurrent<List<Row>, HomeTimelineCache.Prepared>(
                saved = if (restore) ({ savedPost(id, quoteSourceId) }) else null,
                latest = {
                    val body = app.readActivityPub("/api/home/${id.encodeURLParameter()}/thread", diskGeneration)
                    app.prepareDisplay {
                        val posts = body.confirmedRows().takeIf { rows -> rows.any { it.postId() == id } }.orEmpty()
                        app.homeTimelines.prepare(HomeTimelineSnapshot(posts, false, 0, 0, 0))
                    }
                },
                current = ::isCurrent, refresh = online,
            ) { detail ->
                if (!directPostDenied && request.canRestore) {
                    restoredFeedRevision = screen
                    confirmedQuoteSourceId = null
                    postDetail = detail
                }
            } ?: return
            if (isCurrent()) {
                if (page.snapshot.posts.isEmpty()) closeUnavailablePost(id, screen)
                else acceptPostDetail(id, page, request, diskGeneration, ::isCurrent)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiException) {
            if (!failure.deniesDisplayAccess) throw failure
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
                    val row = app.readDisplay("/api/home/${quoteSourceId.encodeURLParameter()}", diskGeneration).jsonObject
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
    }

    private suspend fun acceptPostDetail(
        id: String, page: HomeTimelineCache.Prepared, request: DisplayUpdates<HomeTimelineCache.Prepared>.Request,
        diskGeneration: Long, current: () -> Boolean,
    ) {
        val detail = page.snapshot.posts
        app.cacheHomeDetail("post:$id", detail, page)
        request.publish(page)
        request.save {
            val rows = ActivityPubDisplay.rows(detail, 1_000)
            if (!current()) return@save
            // 一覧から消えた返信だけで、投稿そのものの削除とは判断しない。
            if (rows.rows().any { it.postId() == id }) {
                app.platform.saveActivityPubDisplay(ActivityPubDisplay.thread(id), obj("posts" to rows), diskGeneration)
            } else {
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.thread(id)), diskGeneration)
            }
        }
    }

    private suspend fun closeUnavailablePost(id: String, screen: Int, status: Int? = null) {
        if (overlay != "post" || openedPostId != id || feedScreenRevision != screen) return
        app.toast = app.t(when (status) {
            403 -> "common.errors.forbidden"
            404 -> "common.errors.notFound"
            else -> "home.postUnavailable"
        })
        app.activityPubAccess.revoke(ActivityPubAccess.Removal.Post(id))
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

    private fun discardActor(id: String) {
        people = people.filterNot { it.text("id") == id }
        updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Profile && it.account.text("id") == id } }
        if (profile.text("id") != id) return
        profileTimeline?.discardWindow()
        profile = obj()
        if (overlay == "profile") closeProfile() else setProfileTimeline(null)
    }

    private fun revalidateAfterUnfollow() {
        composer.discardQuote()
        postRevision++
        profileTimeline?.let { timeline ->
            timeline.discardWindow()
            setProfileTimeline(profile.text("id"))
            profileReloadRequest++
        }
        postDetail = emptyList()
        postDetailRevision = -1
        window.closeFeedMedia()
        if (overlay == "profile" || overlay == "post") window.clearFeedConfirmation()
        home.reloadAfterAudienceChange()
    }

    suspend fun searchPeople(term: String) {
        val visit = listVisit()
        val network = connection
        fun current() = network == connection && visit == listVisit() && overlay == "people" && query == term
        DisplayRead {
            if (term.isBlank()) emptyList() else {
                val body = app.readDisplay("/api/activitypub/search?q=${term.encodeURLParameter()}")
                app.prepareDisplay { body.confirmedRows() }
            }
        }.collect(::current, onDenied = { people = emptyList() }) { result, _ ->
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

    suspend fun observeProfile(online: Boolean) {
        if (overlay != "profile") return
        if (!online) {
            readProfile(online = false)
            return
        }
        val initial = profileAccountRevision
        // 初回中の更新通知は一度にまとめ、次の更新からは Web と同じ 30 秒の間隔を使う。
        snapshotFlow { profileAccountRevision }.collect { revision ->
            readProfile(online = true)
            if (revision != initial) delay(30_000)
        }
    }

    private suspend fun readProfile(online: Boolean) {
        val timeline = profileTimeline ?: return
        val id = profile.text("id")
        val screen = feedScreenRevision
        val follow = checkNotNull(follows)
        val followRevision = follow.revision
        val network = connection
        fun current() = (!online || network == connection) && overlay == "profile" && feedScreenRevision == screen &&
            profileTimeline === timeline && profile.text("id") == id
        profileAccountLoadFailed = false
        timeline.readProfile(online, ::current, denied = {
            app.toast = app.t("common.errors.notFound")
            app.activityPubAccess.revoke(ActivityPubAccess.Removal.Actor(id))
        }) { account, origin ->
            profile = account
            if (origin == DisplayOrigin.Current) follow.confirm(account, followRevision)
        }
        if (current()) profileAccountLoadFailed = timeline.error
    }

    fun closeProfile() {
        restoreFeedOrigin()
    }

    fun toggleProfileFollow() {
        if (platform.env.online && overlay == "profile") follows?.toggle(window::request)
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
            "post" -> openedPostId?.let { FeedOrigin.Post(it, replyDraft, replySelection, replyFocusRequest, replyLastSend, openedQuoteSourceId, reply.revision, visitId = detailVisitId) }
                ?: FeedOrigin.Surface(null)
            "profile" -> FeedOrigin.Profile(profile, detailVisitId)
            else -> {
                feedBackStack.clear()
                FeedOrigin.Surface(source)
            }
        }
        feedBackStack.addLast(previous)
        detailVisitId = ++nextDetailVisit
    }

    private fun restoreFeedOrigin() {
        setProfileTimeline(null)
        window.advanceFeedScreen()
        val previous = feedBackStack.removeLastOrNull()
        detailVisitId = when (previous) {
            is FeedOrigin.Post -> previous.visitId
            is FeedOrigin.Profile -> previous.visitId
            else -> null
        }
        when (previous) {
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
        app.activityPubAccess.revoke(ActivityPubAccess.Removal.Post(deletedId))
        home.refresh(retain = true)
    }

    fun close() {
        closed = true
        stopDetails()
        stopAccess()
        follows?.close()
        home.close()
        profileTimeline?.close()
        composer.postFiles.close()
    }
}
