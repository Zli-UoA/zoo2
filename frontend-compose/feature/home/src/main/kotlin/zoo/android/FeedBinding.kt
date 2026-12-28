package zoo.android

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import zoo.*
import zoo.android.ui.*

internal class PostChannels(
    private val channels: List<Row>?, private val members: List<Row>?, private val admin: Boolean,
    val choices: List<SelectionItem>,
) {
    val synchronized = channels != null && members != null
    private val ids = choices.mapTo(mutableSetOf()) { it.id }

    fun selectable(id: String, app: Session): Boolean =
        id !in app.repo.channelsWithoutAccess.value && channels === app.repo.channels.synchronizedRows.value &&
            members === app.repo.members.synchronizedRows.value && admin == app.canAdminister && id in ids

    fun allows(state: FeedWindow, app: Session): Boolean {
        val id = state.feed.composer.postChannelId ?: return true
        if (state.feed.composer.postVisibility == "followers") return true
        return synchronized && selectable(id, app)
    }
}

@Composable
private fun rememberPostChannels(app: Session, visit: FeedVisit, visible: Boolean): PostChannels? {
    val channels by app.repo.channels.synchronizedRows.collectChannelState()
    val members by app.repo.members.synchronizedRows.collectChannelState()
    val knownChannels = channels ?: app.repo.channels.rows.collectChannelState().value
    val knownMembers = members ?: app.repo.members.rows.collectChannelState().value
    val admin = app.canAdminister
    val denied by app.repo.channelsWithoutAccess.collectChannelState()
    val input = remember(FeedRef(knownChannels), FeedRef(knownMembers), channels != null, members != null,
        admin, FeedRef(denied)) {
        val synced = channels
        val joined = members
        val excluded = denied
        val user = app.config.userId
        FeedInput<PostChannels> {
            PostChannels(synced, joined, admin, homePostChannels(knownChannels, knownMembers, user, admin)
                .filterNot { it.id in excluded })
        }
    }
    return rememberPreparedFeed(visit, input.takeIf { visible })?.takeIf { it.input === input }?.content
}

internal class PostNotices(
    private val rows: List<Row>, private val federated: List<Row>, user: String,
) {
    private val events = mutableMapOf<String, String>()
    val ids = postNoticeIds(rows, federated, user) { id, kind -> events[id] = kind }
    val kinds: Map<String, String> get() = events

    fun current(app: Session) = rows === app.repo.notifications.rows.value &&
        federated === app.activityPubNotifications.items
}

@Composable
private fun rememberPostNotices(app: Session, visit: FeedVisit): PostNotices? {
    val rows = app.repo.notifications.rows.collectChannelState().value
    val federated = app.activityPubNotifications.items
    val input = remember(FeedRef(rows), FeedRef(federated)) {
        val user = app.config.userId
        FeedInput<PostNotices> { PostNotices(rows, federated, user) }
    }
    return rememberPreparedFeed(visit, input)?.takeIf { it.input === input }?.content
}

/** 未参加者がホームから返信するとチャンネルには同期されない。同期済みの参加者だけを候補にする。 */
internal fun homeWarmRecipients(channel: String?, members: List<Row>?, me: String): Set<String> {
    if (channel.isNullOrBlank() || members == null || me.isBlank()) return emptySet()
    val ids = members.asSequence().filter { it.text("channel_id") == channel }.map { it.text("user_id") }.toSet()
    return if (me in ids) ids else emptySet()
}

@Composable
private fun rememberPostCandidates(app: Session, visit: FeedVisit, visible: Boolean, channel: String?): MentionCandidates? {
    val people = app.repo.users.connectionRows.collectChannelState().value.orEmpty()
    val members = if (channel != null && channel !in app.repo.channelsWithoutAccess.collectChannelState().value)
        app.repo.members.synchronizedRows.collectChannelState().value else null
    val input = remember(app, FeedRef(people), channel, FeedRef(members)) {
        val base = app.config.apiBaseUrl
        FeedInput<MentionCandidates> {
            MentionCandidates(people, people.mapTo(mutableSetOf()) { it.text("id") }, broadcast = false,
                warmMemberIds = homeWarmRecipients(channel, members, app.config.userId)) {
                timelineAvatarUrl(base, it)
            }
        }
    }
    return rememberPreparedFeed(visit, input.takeIf { visible })?.takeIf { it.input === input }?.content
}

private class Participants(val choices: List<SelectionItem>, val mentions: MentionCandidates) {
    val names = choices.map { it.title }
}

@Composable
private fun rememberParticipants(
    app: Session, users: Map<String, Row>, rows: List<Row>, locale: String, visible: Boolean,
): Participants? {
    val connected = app.repo.users.connectionRows.collectChannelState().value.orEmpty()
    val input = remember(app, FeedRef(users), FeedRef(rows), FeedRef(connected), locale) {
        val base = app.config.apiBaseUrl
        val me = app.config.userId
        val self = app.t("android.bubble.self")
        FeedInput<Participants> {
            val choices = buildList {
                add(SelectionItem(me, users[me]?.let(::author).orEmpty().ifBlank { self }, self, isUserName = true))
                rows.filter { it.text("user_id") != me }.forEach {
                    add(SelectionItem(it.text("user_id"), author(it), isUserName = true))
                }
            }
            Participants(choices, MentionCandidates(connected, choices.mapTo(mutableSetOf()) { it.id },
                broadcast = false, warmMemberIds = emptySet()) { timelineAvatarUrl(base, it) })
        }
    }
    return rememberPreparedFeed(app, input.takeIf { visible })?.content
}

@Composable
private fun newPost(state: FeedWindow, editor: FeedEditor.Compose): AndroidScreen.NewPost {
    val attachments by remember(state) {
        derivedStateOf {
            state.feed.composer.postFiles.items.map { draft ->
                val ratio = draft.uploaded?.let { row -> timelineAttachmentMedia(row) { draft.name } }?.imageAspectRatio
                    ?: draft.bitmap?.let { bitmap -> bitmap.width.toFloat() / bitmap.height }
                RecentPhoto(draft.file.text("id"), draft.name, draft.failed, draft.description, draft.sensitive, aspectRatio = ratio)
            }
        }
    }
    return AndroidScreen.NewPost(editor.input, state.recent, state.photosOpen, editor.visibility,
        attachments, editor.federate, quoting = state.feed.composer.quoteDraft, channels = editor.channels?.choices.orEmpty(),
        channelId = editor.channelId, channelPending = editor.pending, federationPending = editor.federationPending)
}

@Composable
private fun profile(
    app: Session, state: FeedWindow, env: Environment, parent: TopPage, posts: List<TimelineItem>,
    reads: MessageNoticeReads?, avatar: androidx.compose.ui.graphics.ImageBitmap?,
): AndroidScreen.Profile {
    val profile = state.feed.profile
    val remote = profile.flag("remote")
    val url = publicUrl(profile.text("url"))
    val host = url?.host.orEmpty()
    val timeline = state.feed.profileTimeline
    val emoji = remember(app, FeedRef(profile)) { timelineActorEmojis(app.config.apiBaseUrl, profile.array("emojis").rows()) }
    return AndroidScreen.Profile(
        author(profile), profile.text("summary"), posts, state.feed.followState,
        remoteHost = host.takeIf { remote && it.isNotBlank() }, nameEmojis = emoji,
        handle = profile.text("user_name").takeIf { it.isNotBlank() }?.let { name ->
            if (remote && host.isNotBlank()) "@$name@$host" else "@$name"
        },
        avatar = avatar, originalAvailable = url != null, id = profile.text("id"),
        postsPending = timeline?.let { it.loading || it.error || it.posts.isNotEmpty() && posts.isEmpty() } == true,
        online = env.online, postsLoadFailed = timeline?.error == true, viewportError = timeline?.viewportError == true,
        loadOlder = env.online && env.visible && timeline?.canLoadOlder == true,
        loadingOlder = timeline?.loadingOlder == true, olderError = timeline?.olderError == true,
        noticeReads = reads, accountLoadFailed = state.feed.profileAccountLoadFailed, followBusy = state.feed.followBusy,
        parent = parent)
}

private fun FeedWindow.feedVisit(route: String): FeedVisit? {
    fun visit(page: FeedPage, id: String = "") = FeedVisit(navigation.visitId, feedScreenRevision, page, id)
    return when (overlay) {
        "profile" -> visit(FeedPage.Profile, feed.profile.text("id"))
        "post" -> visit(FeedPage.Post, feed.openedPostId.orEmpty())
        "new-post" -> visit(FeedPage.NewPost, feed.composer.quoteDraft?.id.orEmpty())
        "edit-entry" -> visit(FeedPage.Edit, editing?.item?.id.orEmpty())
        null -> when (route) {
            "/home" -> visit(FeedPage.Home, feed.home.timeline)
            "/notifications" -> visit(FeedPage.Notifications)
            "/bubble" -> visit(FeedPage.Bubble)
            else -> null
        }
        else -> null
    }
}

@Composable
fun rememberFeedBinding(
    session: Session, state: FeedWindow, platform: ScreenPlatform, env: Environment,
    route: String, users: Map<String, Row>, parent: TopPage, candidates: MentionCandidates?,
    options: () -> FeedOptions, startup: HomeStartup, active: Boolean, covered: Boolean, openZap: () -> Unit,
    savedHomeDisplay: SavedHomeDisplay? = null,
): FeedBinding {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectChannelState()
    val visible = env.visible && lifecycle.isAtLeast(Lifecycle.State.STARTED) && active && !covered
    val visit = if (active) state.feedVisit(route) else null
    val page = visit?.page
    if (visible && (page == FeedPage.Post || page == FeedPage.Profile)) ProfileEffects(state, env)
    val bubbles = if (route == "/bubble") state.bubble.entries.collectChannelState().value else emptyList()
    val participants = if (page == FeedPage.Bubble || state.overlay == "bubble-participants")
        rememberParticipants(session, users, bubbles, env.locale, visible) else null
    val appearance = options()
    // 戻る操作のプレビューでは可視行の報告、既読、ネットワーク取得を始めない。
    val showHome = route == "/home" || state.navigation.previous?.path?.substringBefore('?') == "/home"
    val homeRows = if (showHome) rememberFeedRows(session, state, platform, users, env.locale,
        Triple(state, state.feed.home.timeline, state.feed.home.accessRevision), state.feed.home.posts, appearance,
        visible && page == FeedPage.Home, pending = state.feed.home.pendingPosts,
        // 設定を最初に開いても、戻り先の端末に保存した投稿を準備しておく。
        preview = visible && page != FeedPage.Home && state.overlay == null) else null
    // 引き継ぐのは接続をまたいでホームを表示し続けたときだけ。別タブや戻るプレビューには残さない。
    val saved = savedHomeDisplay?.takeIf {
        it.displayed != null && page == FeedPage.Home && !covered && homeRows == null &&
            state.feed.home.accessRevision == 0 && it.timeline == state.feed.home.timeline && state.feed.home.posts.isNotEmpty()
    }
    if (saved == null && savedHomeDisplay?.displayed != null) SideEffect { savedHomeDisplay.displayed = null }
    val home = if (showHome) {
        // スクロール位置の復元に使う新着数と本文は、同じ範囲のものを一度に反映する。
        val count = homeRows?.newNoteCount ?: if (state.feed.home.posts.isEmpty()) state.feed.home.pendingPosts.size else 0
        val posts = state.feed.home.posts
        // 閲覧権限を更新したときは変換器を作り直す。別の画面やタイムラインの行は引き継がない。
        val remaining = if (page == FeedPage.Home && visible && posts.isNotEmpty()) {
            var displayed by remember(state, state.feed.home.timeline) { mutableStateOf<FeedRows?>(null) }
            if (homeRows != null) SideEffect { displayed = homeRows }
            if (homeRows == null && saved == null) displayed?.let {
                remember(it, FeedRef(posts)) { it.remainingHomeEntries(posts) }
            } else null
        } else null
        val entries = homeRows?.entries ?: saved?.let {
            remember(it, FeedRef(posts)) {
                val displayed = it.displayed.orEmpty()
                // 初回応答が表示変換を追い越したら、元の投稿と再投稿を区別して残った行だけをつなぐ。
                if (posts === it.home?.posts) displayed else {
                    val keys = posts.mapTo(hashSetOf(), HomeTimeline::key)
                    displayed.filter { row -> row.entryKey in keys }
                }
            }
        } ?: remaining.orEmpty()
        AndroidScreen.Home(state.feed.composer.withOutgoing(entries),
            state.feed.home.timeline, state.feed.home.canLoadOlder, newNoteCount = count, loadingNewNotes = state.feed.home.loadingNewNotes,
            newNotesError = state.feed.home.newNotesError, loadFailed = state.feed.home.error || state.feed.home.olderError, online = env.online)
    } else null
    if (visit == null) return FeedBinding(null, home, participants?.choices.orEmpty(), null)
    return key(state, visit) {
        val rows = when (visit.page) {
            FeedPage.Home -> homeRows
            FeedPage.Profile -> {
                val timeline = state.feed.profileTimeline
                rememberFeedRows(session, state, platform, users, env.locale, timeline to timeline?.accessRevision,
                    timeline?.posts.orEmpty(), appearance, visible)
            }
            FeedPage.Post -> rememberFeedRows(session, state, platform, users, env.locale,
                Triple(visit, appearance.readOnly, state.feed.home.accessRevision),
                state.feed.postDetail, appearance, visible, rootId = visit.id)
            FeedPage.Bubble -> rememberFeedRows(session, state, platform, users, env.locale, visit, bubbles, appearance,
                visible, bubble = true)
            else -> null
        }
        val focused = visible && env.focused && LocalWindowInfo.current.isWindowFocused && !state.mediaOpen &&
            state.forwardingId == null && state.confirmingEntry == null && state.inputMenu == null
        val notices = if (focused && env.online && when (visit.page) {
            FeedPage.Home -> !state.feed.home.loading && !state.feed.home.error
            FeedPage.Profile -> state.feed.profileTimeline?.let { !it.loading && !it.error } == true
            FeedPage.Post -> !state.feed.postPending && !state.feed.postLoadFailed
            else -> false
        }) rememberPostNotices(session, visit) else null
        val channels = if (page == FeedPage.NewPost) rememberPostChannels(session, visit, visible) else null
        val avatarUrl = if (page == FeedPage.Profile) timelineAvatarUrl(session.config.apiBaseUrl, state.feed.profile) else null
        var avatar by remember(avatarUrl) { mutableStateOf(avatarUrl?.let { session.cachedImageBitmap(it) }) }
        val mentions = when {
            page == FeedPage.Bubble -> participants?.mentions
            page == FeedPage.Edit && !state.editingPost -> candidates
            page == FeedPage.NewPost || page == FeedPage.Post || page == FeedPage.Edit ->
                rememberPostCandidates(session, visit, visible, when (page) {
                    FeedPage.NewPost -> state.feed.composer.postChannelId?.takeIf {
                        state.feed.composer.postSettingsReady && state.feed.composer.postVisibility != "followers" && channels?.allows(state, session) == true
                    }
                    FeedPage.Post -> state.feed.replyOptions(visit.id)?.takeUnless { it.visibility == "followers" }?.channelId
                    else -> null
                })
            else -> null
        }
        val input = feedEditor(visit, session, state, env.online, parent, channels, mentions)
        val frame = FeedState(visit, visible, env.online, focused, rows, avatarUrl, state.feed.followState, notices,
            input, appearance.readOnly)
        val store = rememberScreenStore<FeedState, FeedIntent, ProfileImage>(
            visit, frame, FeedState::requests, { (url) ->
                if (avatar == null) {
                    val bitmap = try { session.imageBitmap(url) }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { null }
                    if (visit.current(state) && timelineAvatarUrl(session.config.apiBaseUrl, state.feed.profile) == url) avatar = bitmap
                }
            },
        ) { current, intent -> current.act(state, session, intent, openZap) }
        val published by store.state.collectChannelState()
        val reads = published.notices?.takeIf { it === notices }?.let { source ->
            remember(store, source) {
                MessageNoticeReads(source.ids, { ids -> store.dispatch(FeedIntent.Read(source, ids)) }, source.kinds)
            }
        }
        // 本文・選択範囲は表示変換を待たず、同じフレームで入力操作を反映する。
        val editor = published.editor?.takeIf { it.input.text == input?.input?.text &&
            it.input.selection == input.input.selection && it.input.canSend == input.input.canSend } ?: input
        val screen = when (visit.page) {
            FeedPage.Home -> checkNotNull(home).copy(noticeReads = reads, openZap = { store.dispatch(FeedIntent.Zap) },
                onVisiblePosts = startup.onVisiblePosts, onCachedMediaDrawn = startup.onCachedMediaDrawn)
            FeedPage.Profile -> profile(session, state, env, parent, rows?.entries.orEmpty(), reads, avatar)
            FeedPage.Post -> {
                val root = rows?.root
                if (root == null) AndroidScreen.PostLoading(env.online, state.feed.postLoadFailed, parent, id = state.feed.openedPostId)
                else AndroidScreen.Post(root, rows.replies, (editor as FeedEditor.Reply).input,
                    noticeReads = reads, loadFailed = state.feed.postLoadFailed, online = env.online,
                    loading = state.feed.postPending, parent = parent)
            }
            FeedPage.NewPost -> newPost(state, editor as FeedEditor.Compose)
            FeedPage.Edit -> (editor as FeedEditor.Edit).let { AndroidScreen.EditEntry(it.input, it.original, it.parent) }
            FeedPage.Notifications -> state.inbox.screen(session.repo.notifications.rows.collectChannelState().value,
                state.feed.followResponses.toMap(), visible)
            FeedPage.Bubble -> AndroidScreen.Bubble(rows?.entries.orEmpty(),
                (editor as FeedEditor.Live).input, participants?.names.orEmpty())
        }
        // 詳細の復元後も、表示用の行を変換している間はホームの行だけが返ることがある。
        val preparingPost = page == FeedPage.Post && (!state.feed.feedDisplayReady || rows?.source !== state.feed.postDetail)
        FeedBinding(screen, home, participants?.choices.orEmpty(), store, rows?.resources, preparingPost)
    }
}
