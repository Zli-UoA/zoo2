package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import zoo.ChannelLinkTarget
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.TopPage
import zoo.channelLinkDestination
import zoo.endpoint
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

/** Repeated taps on the same link are separate requests. Recomposition is not a new request. */
class LaunchRequest(
    val intent: Intent, phase: StartupPhase, server: String? = null, val inboxAccount: ShareAccount? = null,
) {
    constructor(intent: Intent, session: WindowSession<*>?) :
        this(intent, session?.phase ?: StartupPhase.Restoring, session?.cache?.account?.server)

    // 端末の通知一覧で選んだ宛先も、外部から開いた会話リンクと同じ履歴・復元処理に渡す。
    constructor(account: ShareAccount, path: String, phase: StartupPhase) :
        this(Intent(Intent.ACTION_VIEW, Uri.parse(endpoint(account.server, path))), phase, account.server, account)

    // 復元中に接続先が分かっていれば、ブラウザーに渡すリンクでアプリ内の選択を取り消さない。
    // 起動時に出す枠だけを選び、アカウント・参加・通知の照合が済むまで宛先は開かない。
    val opening = if (phase == StartupPhase.Connected) null else when (intent.action) {
        Intent.ACTION_VIEW -> intent.dataString?.let { parseContentAppLink(it, server ?: it)?.opening() }
        pushOpenAction -> OpeningPage.Conversation.takeIf {
            pushDestination(intent.getStringExtra("path")) != null
        }
        "zoo.notification.OPEN" -> OpeningPage.Conversation
        else -> null
    }
    val isStartupNotification = opening != null && intent.action != Intent.ACTION_VIEW
    val canReadCache = opening != null && (intent.action == Intent.ACTION_VIEW || intent.action == pushOpenAction)

    fun cacheTarget(snapshot: StartupSnapshot, visit: String, parent: TopPage): StartupDestination? {
        val account = snapshot.account
        return when (intent.action) {
            Intent.ACTION_VIEW -> {
                if (inboxAccount != null && inboxAccount != account) return null
                val post = contentLink(account.server) as? ContentAppLink.Post
                if (post != null) StartupDestination(visit, parent, null, null, null, null, post.id)
                else intent.dataString?.let { cachedChannelLink(it, account, snapshot.channels.saved) }?.destination(visit)
            }
            pushOpenAction -> {
                val binding = intent.getStringExtra("binding")?.takeIf(String::isNotBlank) ?: return null
                if (snapshot.attempt.identity != PushIdentity(account.server, account.userId, binding)) return null
                val path = pushDestination(intent.getStringExtra("path")) ?: return null
                val channel = cachedChannelLink(endpoint(account.server, path), account, snapshot.channels.saved) ?: return null
                channel.destination(visit)
            }
            else -> null
        }
    }

    private fun ChannelLinkTarget.destination(visit: String) =
        StartupDestination(visit, TopPage.Channels, channelId, threadId, linkedMessageId, threadId, null)
}

/** チャンネルに参加していても、指定された本文が読めない間は履歴を進めない。 */
internal fun StartupDestination.channelLink(screen: AndroidScreen?): ChannelLinkTarget? {
    val id = channel ?: return null
    if (focus != null) {
        val found = when (screen) {
            is AndroidScreen.Conversation -> thread == null && screen.id == id && screen.focusMessage == focus
            is AndroidScreen.Thread -> screen.focusMessage == focus && (thread == null || screen.root.id == thread)
            else -> false
        }
        if (!found) return null
    }
    return ChannelLinkTarget(id, focus, thread)
}

enum class OpeningPage { Conversation, Post }

fun ContentAppLink.opening() = when (this) {
    is ContentAppLink.Channel -> OpeningPage.Conversation
    is ContentAppLink.Post -> OpeningPage.Post
    is ContentAppLink.Browser -> null
}

class DeliveredContent(
    val session: StartupConnection, val link: ContentAppLink, val origin: NavigationHistory.Origin? = null,
)
// 検索条件を復元しても履歴項目は変わらない。同じ会話内で返信を閉じるとスレッドだけが変わる。
data class StartupLocation(val entryId: String, val thread: String?)
val NavigationHistory.startupLocation get() = StartupLocation(current.id, thread)

/** プッシュは接続後の既読処理まで履歴を進めない。次の宛先を取り消したときだけ直前の表示を戻す。 */
class StartupPushPreview(val request: LaunchRequest, val frame: StartupFrame) {
    fun matches(cache: StartupSnapshot?, visit: String?): Boolean {
        if (cache == null || cache.account != frame.account || visit != frame.destination.visit) return false
        return request.cacheTarget(cache, visit, frame.destination.page) == frame.destination
    }
}

data class ActivityEntryState(
    val request: LaunchRequest? = null,
    val post: Pair<ShareAccount, String>? = null,
    val content: DeliveredContent? = null,
    val callPresentation: Int = 0,
    val revision: Long = 0,
    val cacheChecked: Boolean = false,
    val preview: StartupFrame? = null,
    val fallback: StartupLocation? = null,
    val previousPush: StartupPushPreview? = null,
) {
    // 投稿詳細はパスに含まれない。通常の投稿から会話を開いたときと同じ履歴で戻す。
    internal fun postOrigin(account: ShareAccount, navigation: NavigationHistory, frame: StartupFrame?): NavigationHistory.Origin? {
        val id = post?.takeIf { it.first == account }?.second ?: return null
        val displayed = frame?.takeIf { it.account == account }?.post(navigation.visitId, id)
        val page = FeedOrigin.Post(id, draft = "", selection = null, focusRequest = 0, lastSend = null, quoteSourceId = null,
            startup = displayed?.let { StartupPost(account, it) })
        return NavigationHistory.Origin(navigation.thread, "post", listOf(page))
    }

    fun contentLink(account: ShareAccount, openBrowser: (Uri) -> Unit): ContentAppLink? {
        val saved = post?.takeIf { it.first == account }?.second?.let {
            ContentAppLink.Post(it, endpoint(account.server, "/home/posts/${it.encodeURLParameter()}"))
        }
        val link = request?.takeIf { it.intent.action == Intent.ACTION_VIEW &&
            (it.inboxAccount == null || it.inboxAccount == account) }?.contentLink(account.server)
        // ブラウザーから戻ったときも、通知一覧で選んだ投稿を表示する。
        if (link is ContentAppLink.Browser && saved != null) {
            openBrowser(Uri.parse(link.url))
            return saved
        }
        return link ?: saved
    }

    fun opening(session: WindowSession<*>): OpeningPage? {
        // 通常起動の ACTION_MAIN が残っていても、別の宛先がなければ保存済みの投稿を引き継ぐ。
        if (request?.opening == null && post != null && session.phase == StartupPhase.Connected &&
            post.first == session.cache?.account) return OpeningPage.Post
        val page = request?.opening ?: return null
        if (fallback != null && preview == null) return null
        // 宛先を表示できないままオフラインになったときだけ、元の画面を復元する。
        return when (session.phase) {
            StartupPhase.Restoring, StartupPhase.Connected -> page
            StartupPhase.Waiting -> page.takeIf { session.cache != null && request.canReadCache && (!cacheChecked || preview != null) }
            StartupPhase.SigningIn -> null
        }
    }
}

sealed interface ActivityEntryIntent {
    class Receive(val request: LaunchRequest, val savedLocation: StartupLocation? = null) : ActivityEntryIntent
    class CacheRead(val request: LaunchRequest, val frame: StartupFrame?) : ActivityEntryIntent
    class Cancel(val request: LaunchRequest?, val cache: StartupSnapshot? = null, val visit: String? = null) : ActivityEntryIntent
    class ShowingCache(val request: LaunchRequest, navigation: NavigationHistory) : ActivityEntryIntent {
        val location = navigation.startupLocation
    }
    class Resolve(
        val request: LaunchRequest?,
        val content: DeliveredContent? = null,
        val call: Boolean = false,
        val consumed: Boolean = true,
    ) : ActivityEntryIntent
    class Post(val request: LaunchRequest?, val account: ShareAccount, val id: String?, val restored: StartupFrame? = null) : ActivityEntryIntent
    class Consumed(val content: DeliveredContent) : ActivityEntryIntent
    class Reset(val keepRequest: Boolean) : ActivityEntryIntent
}

class ActivityEntryStore(owner: CoroutineScope, private val history: ViewIntentHistory) :
    Store<ActivityEntryState, ActivityEntryIntent> {
    private val machine = StateMachine<ActivityEntryState, ActivityEntryState, ActivityEntryIntent, LaunchRequest>(
        owner, ActivityEntryState(), { it }, ::reduce,
    ) { request, _ -> if (request.inboxAccount == null) history.consume(request.intent) }

    override val state = machine.state
    override fun dispatch(intent: ActivityEntryIntent) = machine.dispatch(intent)

    internal fun openCachedChannel(
        request: LaunchRequest, navigation: NavigationHistory, account: ShareAccount, target: ChannelLinkTarget,
        frame: StartupFrame?,
    ) {
        val entry = state.value
        if (entry.request !== request) return
        val origin = entry.postOrigin(account, navigation, frame)
        navigation.thread = target.threadId
        navigation.navigate(channelLinkDestination(target, target.threadId, kotlin.time.Clock.System.now().toEpochMilliseconds()),
            origin = origin)
        dispatch(ActivityEntryIntent.Resolve(request))
    }

    fun backFromStartup(navigation: NavigationHistory, account: ShareAccount?) {
        var restored: FeedOrigin.Post? = null
        navigation.backFromStartup { origin -> restored = origin.feed.lastOrNull() as? FeedOrigin.Post }
        val post = restored ?: return
        if (account == null || post.startup?.let { it.account != account } == true) return
        dispatch(ActivityEntryIntent.Post(state.value.request, account, post.id, post.returnFrame(account, navigation)))
    }
    override fun close() = machine.close()

    fun receive(request: LaunchRequest, savedLocation: StartupLocation?, inputs: StartupInputStore?) {
        if (request.opening != null) {
            inputs?.dispatch(StartupInputIntent.NewDestination(checkingNotification = request.isStartupNotification))
        }
        dispatch(ActivityEntryIntent.Receive(request, savedLocation))
    }

    internal fun selectPost(request: LaunchRequest?, account: ShareAccount, id: String?, inputs: StartupInputStore) {
        if (state.value.request !== request) return
        inputs.dispatch(if (id == null) StartupInputIntent.ClosePost else StartupInputIntent.NewDestination(checkingNotification = false))
        dispatch(ActivityEntryIntent.Post(request, account, id))
    }

    fun takeContentLink(server: String?, savedPost: ContentAppLink.Post? = null): ContentAppLink? {
        if (server == null) return null
        val pending = state.value.request ?: return savedPost
        if (pending.intent.action != Intent.ACTION_VIEW) return savedPost
        val link = pending.contentLink(server)
        dispatch(ActivityEntryIntent.Resolve(pending))
        return link ?: savedPost
    }

    private fun ActivityEntryState.preferSavedScreen() =
        Transition(copy(request = null, fallback = null, preview = null, previousPush = null), request)

    private fun reduce(
        state: ActivityEntryState, intent: ActivityEntryIntent,
    ): Transition<ActivityEntryState, LaunchRequest> = when (intent) {
        is ActivityEntryIntent.Receive -> {
            // 読んでいた投稿は、次の宛先を取り消したときの戻り先になる。未解決の要求は残さない。
            val displayed = state.preview?.let { frame -> frame.destination.post?.let { frame.account to it } }
            val previous = when {
                intent.request.opening == null || displayed != null -> null
                state.request?.intent?.action == pushOpenAction && state.preview?.destination?.channel != null ->
                    StartupPushPreview(state.request, state.preview)
                else -> state.previousPush
            }
            Transition(state.copy(request = intent.request, revision = state.revision + 1, cacheChecked = false,
                post = displayed ?: state.post, preview = null, fallback = intent.savedLocation, previousPush = previous),
                state.request.takeIf { intent.request.inboxAccount != null })
        }
        is ActivityEntryIntent.CacheRead ->
            Transition(if (state.request === intent.request) state.copy(cacheChecked = true, preview = intent.frame) else state)
        is ActivityEntryIntent.Cancel -> when {
            state.request !== intent.request -> Transition(state)
            state.previousPush?.matches(intent.cache, intent.visit) == true ->
                Transition(state.copy(request = state.previousPush.request, revision = state.revision + 1,
                    preview = state.previousPush.frame, cacheChecked = true, fallback = null, previousPush = null), state.request)
            // 別の起動要求を取り消したら、その前に選んでいた投稿に戻る。
            state.request?.opening != null -> state.preferSavedScreen()
            else -> Transition(state.copy(post = null))
        }
        is ActivityEntryIntent.ShowingCache -> when {
            state.request !== intent.request || state.fallback == intent.location -> Transition(state)
            state.fallback == null -> Transition(state.copy(fallback = intent.location))
            // 接続を待つ間に別の画面を選んだ。後から古いリンクでその画面を覆わない。
            else -> state.preferSavedScreen()
        }
        is ActivityEntryIntent.Resolve -> if (state.request !== intent.request) Transition(state)
            else Transition(state.copy(request = null, fallback = null, post = null, preview = null, previousPush = null, content = intent.content,
                callPresentation = if (intent.call) state.callPresentation + 1 else state.callPresentation),
                intent.request.takeIf { intent.consumed })
        is ActivityEntryIntent.Post -> if (state.request !== intent.request) Transition(state) else {
            val selected = state.copy(post = intent.id?.let { intent.account to it }, preview = intent.restored, previousPush = null)
            if (state.fallback != null) selected.preferSavedScreen() else Transition(selected)
        }
        is ActivityEntryIntent.Consumed ->
            Transition(if (state.content === intent.content) state.copy(content = null) else state)
        is ActivityEntryIntent.Reset -> Transition(
            ActivityEntryState(request = state.request?.takeIf { intent.keepRequest && it.inboxAccount == null },
                revision = state.revision + 1),
            state.request.takeUnless { intent.keepRequest })
    }
}

fun ActivityEntryStore.dispatchFromCache(
    entry: ActivityEntryState, inputs: StartupInputStore, navigation: NavigationHistory, intent: StartupInputIntent.Action,
) {
    // 新しい起動要求の前の操作は捨てる。最初の文字で要求を取り消した直後も、続く入力は受け取る。
    val current = state.value
    if (current.revision != entry.revision) return
    val before = inputs.state.value
    val location = navigation.startupLocation
    if (!inputs.accept(intent) || current.fallback == null) return
    val after = inputs.state.value
    // 復元中は投稿や作成画面を選んでも、接続するまで履歴項目が変わらない。
    val choseScreen = after.pending.lastOrNull() is StartupAction.Screen && after.pending !== before.pending
    val channel = intent.target.channel
    val edited = before.postDraft?.text != after.postDraft?.text || before.bubble.text != after.bubble.text ||
        before.search != after.search ||
        before.searchType != after.searchType ||
        channel != null && before.draft(channel).text != after.draft(channel).text
    if (choseScreen || edited || intent.action is AndroidUiAction.Navigate || location != navigation.startupLocation) {
        dispatch(ActivityEntryIntent.Resolve(current.request))
    }
}

private fun LaunchRequest.contentLink(server: String) = intent.dataString?.let { parseContentAppLink(it, server) }

private data class EntryWindow(
    val entry: ActivityEntryState, val visible: Boolean, val running: StartupConnection?, val cache: StartupSnapshot?,
) {
    fun requests(): Set<EntryWindow> = when {
        !visible -> emptySet()
        running != null && (entry.request != null || entry.post != null) -> setOf(this)
        running == null && cache != null && !entry.cacheChecked && entry.request?.canReadCache == true -> setOf(this)
        else -> emptySet()
    }
}

/** A cached channel and the connected screen compete for the same launch, never two copies of it. */
@Composable
fun <R : StartupConnection> ActivityEntryStore.bind(
    sessions: StartupHost<R>, window: StartupSessionStore<StartupSnapshot, R>,
    navigation: NavigationHistory, zap: ZapPresentation, reauthHost: String, openExternal: (Uri) -> Boolean,
    reader: StartupReader?, displayedFrame: () -> StartupFrame?, onFrame: (StartupFrame) -> Unit,
): ActivityEntryState {
    val entry by state.collectAsState()
    val session by window.state.collectAsState()
    val launch = entry.request
    if (launch?.opening != null && session.cache != null && (entry.fallback != null ||
            session.phase == StartupPhase.Waiting && entry.opening(session) == null)) {
        val showing = ActivityEntryIntent.ShowingCache(launch, navigation)
        if (entry.fallback != showing.location) SideEffect { dispatch(showing) }
    }
    val shown = EntryWindow(entry, session.visible, session.running, session.cache)
    rememberScreenStore<EntryWindow, Nothing, EntryWindow>(this, shown, EntryWindow::requests, { request ->
        val current = request.running
        val pending = request.entry.request
        val intent = pending?.intent
        val visit = navigation.visitId
        fun currentWindow(): Boolean {
            val latest = window.state.value
            if (!latest.visible || !navigation.visible || state.value.request !== pending ||
                state.value.revision != request.entry.revision || state.value.post != request.entry.post ||
                latest.running !== current) return false
            if (current != null) return sessions.active.value === current && !current.ended.isCompleted
            val cache = latest.cache ?: return false
            return cache === request.cache && sessions.acceptsStartupCache(cache.attempt)
        }

        // 通知の処理自体も履歴を進めるので、待っていた画面との照合は処理前に行う。
        val fallback = request.entry.fallback
        if (!currentWindow() || fallback != null && navigation.startupLocation != fallback) return@rememberScreenStore
        if (current == null) {
            val snapshot = request.cache ?: return@rememberScreenStore
            if (pending == null || reader == null) return@rememberScreenStore
            val parent = topPage(navigation.current.path)
            val destination = withContext(startupDisplayDispatcher) {
                pending.cacheTarget(snapshot, visit, parent)
            }
            val screen = when {
                destination?.post != null -> reader.post(destination, snapshot.home?.let(::StartupHomeSource))
                destination?.focus != null -> coroutineScope { reader.conversation(destination, this) }
                else -> null
            }
            if (!currentWindow()) return@rememberScreenStore
            if (navigation.visitId != visit) {
                // A newer user navigation superseded this lookup. Do not reopen it at connection.
                dispatch(ActivityEntryIntent.Resolve(pending))
                return@rememberScreenStore
            }
            // プッシュ通知は接続後の照合と既読処理まで要求を残す。
            val target = destination?.channelLink(screen)
            val frame = if (destination != null && screen != null && (destination.post != null || target != null))
                StartupFrame(snapshot.account, destination, screen).forVisit(sessions.active.value?.session, visit) else null
            if (target == null || intent?.action != Intent.ACTION_VIEW) {
                // ホームだけに保存された投稿は、同じ復元処理のホームが届いた時点で照合する。
                if (destination?.post != null && screen == null && snapshot.home == null) return@rememberScreenStore
                if (frame?.destination?.post != null) onFrame(frame)
                dispatch(ActivityEntryIntent.CacheRead(pending, frame))
                return@rememberScreenStore
            }
            openCachedChannel(pending, navigation, snapshot.account, target, displayedFrame())
            if (frame != null) onFrame(StartupFrame(snapshot.account, frame.destination.copy(visit = navigation.visitId), frame.screen))
            return@rememberScreenStore
        }

        val account = ShareAccount(current.session.config.apiBaseUrl, current.session.config.userId)
        val origin = request.entry.postOrigin(account, navigation, displayedFrame())
        var link = request.entry.contentLink(account) { current.openInBrowser(it) }
        var call = false
        var consumed = true
        if (intent?.action == Intent.ACTION_VIEW) {
            val url = intent.data
            val launch = url?.let { ZapLaunchLink.parse(it, Uri.parse(account.server)) }
            val guide = url?.let { ZapLaunchLink.webGuide(it, reauthHost) }
            when {
                launch != null -> {
                    zap.open(launch)
                    link = null
                }
                guide != null -> {
                    consumed = openExternal(guide)
                    if (consumed) link = null
                    else current.session.toast = current.session.t("android.login.reauth.browserUnavailable")
                }
            }
        } else if (intent != null) {
            // DM call invites may resolve after open() returns. Check the original window again then.
            val navigate: (String) -> Unit = { path ->
                if (state.value.revision == request.entry.revision && sessions.active.value === current &&
                    !current.ended.isCompleted && window.state.value.running === current &&
                    window.state.value.visible && navigation.visible && navigation.visitId == visit) {
                    link = null
                    navigation.openNotification(path, origin)
                    request.entry.preview?.forVisit(current.session, visit)?.takeIf { path == intent.getStringExtra("path") }?.let {
                        onFrame(StartupFrame(account, it.destination.copy(visit = navigation.visitId), it.screen))
                    }
                }
            }
            current.openSystemIntent(intent, navigate) { call = true; link = null }
        }
        if (currentWindow()) {
            dispatch(ActivityEntryIntent.Resolve(pending, link?.let { DeliveredContent(current, it, origin) }, call, consumed))
        }
    }) { _, _ -> }
    return entry
}
