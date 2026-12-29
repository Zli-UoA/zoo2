package zoo.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import zoo.DisplaySources
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem
import zoo.android.ui.TopPage
import zoo.mvi.ScreenStore
import zoo.mvi.Store
import zoo.timestampMillis

/** A new visit to the same URL is distinct from the previous read, including a trip through Back. */
data class StartupDestination(
    val visit: String,
    val page: TopPage,
    val channel: String?,
    val thread: String?,
    val focus: String?,
    val linkedThread: String?,
    val post: String?,
    val composing: Boolean = false,
)

class StartupHomeSource(val display: SavedHomeDisplay)

class StartupInbox(val notifications: CachedNotifications, val index: StartupIndex)
class StartupTimeline(val source: StartupHomeSource, val entries: List<TimelineItem>)
class StartupDetail(val screen: AndroidScreen?)

fun TimelineItem.startupPost() =
    copy(readOnlyPost = true, editable = false, canReact = false, canRepost = false, canQuoteRenote = false)

/** 実際に単独で表示した行を保つ。返信に含まれる親はカードを省くため、保存した詳細と照合する。 */
internal fun List<TimelineItem>.displayedPost(id: String, detail: TimelineItem? = null): TimelineItem? {
    firstOrNull { it.id == id }?.let { return it }
    val parent = firstNotNullOfOrNull { it.replyTo?.post?.takeIf { row -> row.id == id } }
    return parent.withSavedDetail(detail?.takeIf { it.id == id })
}

internal fun TimelineItem?.withSavedDetail(saved: TimelineItem?): TimelineItem? {
    if (this == null || body == saved?.body) return saved
    if (saved == null) return this
    // 編集時刻がなければ投稿時刻を使う。前後が分からなければホームの本文を保つ。
    fun revision(row: TimelineItem) = row.postUpdatedAt.ifBlank { row.createdAt }
        .takeIf { it.isNotBlank() }?.let(::timestampMillis) ?: Long.MIN_VALUE
    return if (revision(saved) > revision(this)) saved else this
}

/** 詳細を読み出す前からタップした本文を表示し、保存した返信も届き次第表示する。 */
fun StartupPageState.displayedDetail(locale: String): AndroidScreen? {
    val screen = detail?.screen
    val id = destination.post ?: return screen
    val post = screen as? AndroidScreen.Post
    val row = homeRows(locale)?.displayedPost(id, post?.root) ?: return screen
    if (row === post?.root) return post
    val root = row.startupPost()
    return post?.copy(root = root)
        ?: AndroidScreen.Post(root, emptyList(), InputState(), online = false, parent = destination.page)
}

/** 引き継ぐのは、このウィンドウで実際に開いた同じアカウント・同じ訪問の本文だけ。 */
class StartupFrame(
    val account: ShareAccount, val destination: StartupDestination, val screen: AndroidScreen,
    private val notifications: CachedNotifications? = null,
) {
    fun forVisit(session: zoo.Session?, visit: String): StartupFrame? {
        if (destination.visit != visit) return null
        if (session == null) return this
        if (account != ShareAccount(session.config.apiBaseUrl, session.config.userId)) return null
        if (destination.post != null && !session.activityPubAccess.acceptsStartupPosts) return null
        if (destination.channel != null && destination.channel in session.repo.channelsWithoutAccess.value) return null
        return this
    }

    fun inbox(session: zoo.Session, visit: String): CachedNotifications? =
        notifications?.takeIf {
            forVisit(session, visit) != null && destination.page == TopPage.Notifications &&
                screen is AndroidScreen.Notifications && session.activityPubAccess.acceptsStartupPosts &&
                session.activityPubNotifications.accessRevision == 0
        }

    fun post(visit: String, id: String?): AndroidScreen.Post? =
        (screen as? AndroidScreen.Post)?.takeIf { destination.visit == visit && it.root.id == id }
}

/** 戻ったときの訪問に本文だけを渡す。前の訪問で始めた読み込みは再利用しない。 */
fun FeedOrigin.Post.returnFrame(account: ShareAccount, navigation: NavigationHistory): StartupFrame? {
    val saved = startup?.takeIf { it.account == account && it.screen.root.id == id } ?: return null
    val path = navigation.current.path
    val target = StartupDestination(navigation.visitId, topPage(path), navigation.channelId, navigation.thread,
        focusMessageId(path), zoo.linkedThread(path), id)
    return StartupFrame(account, target, saved.screen)
}

data class StartupPageState(
    val destination: StartupDestination,
    val visible: Boolean,
    val home: StartupHomeSource?,
    val inbox: StartupInbox? = null,
    val timeline: StartupTimeline? = null,
    val detail: StartupDetail? = null,
) {
    /** 未変換のタイムラインで画面に出ている行を消さない。変換済みの空一覧は反映する。 */
    fun homeRows(locale: String): List<TimelineItem>? = DisplaySources(
        saved = home?.display?.displayed(locale),
        current = timeline?.takeIf { it.source === home }?.entries,
    ).select(null)?.value

    /** Never carry a different visit's body through the first composition of a destination. */
    fun forDisplay(next: StartupDestination, shown: Boolean, source: StartupHomeSource?): StartupPageState {
        val keepDetail = next == destination && (next.post == null || home === source || home == null && detail?.screen != null) &&
            (next.channel == null || visible && shown)
        return copy(destination = next, visible = shown, home = source,
            timeline = timeline?.takeIf { it.source === source }, detail = detail.takeIf { keepDetail })
    }

    internal fun requests(): Set<StartupRead> = buildSet {
        if (!visible) return@buildSet
        // Badge, inbox and channel mentions come from a single snapshot, even on another tab.
        if (inbox == null) add(StartupRead.Inbox)
        when {
            destination.post != null -> if (detail == null) add(StartupRead.Post(destination, home))
            destination.channel != null -> add(StartupRead.Conversation(destination))
            destination.page == TopPage.Home && home != null && timeline == null -> add(StartupRead.Home(home))
        }
    }
}

internal sealed interface StartupRead {
    data object Inbox : StartupRead
    data class Home(val source: StartupHomeSource) : StartupRead
    data class Post(val target: StartupDestination, val source: StartupHomeSource?) : StartupRead
    data class Conversation(val target: StartupDestination) : StartupRead
}

interface StartupReader {
    suspend fun inbox(): StartupInbox
    suspend fun timeline(home: StartupHomeSource): StartupTimeline
    suspend fun post(target: StartupDestination, home: StartupHomeSource?): AndroidScreen?
    suspend fun conversation(target: StartupDestination, viewport: CoroutineScope): AndroidScreen?
}

class StartupPageAction(val target: StartupDestination, val action: AndroidUiAction)

/** One reader per account and locale. A viewport writer lives only as long as its conversation. */
class StartupPageStore(
    owner: CoroutineScope,
    initial: StartupPageState,
    private val reader: StartupReader?,
    private val perform: (AndroidUiAction) -> Unit,
) : Store<StartupPageState, StartupPageAction> {
    private val store: ScreenStore<StartupPageState, StartupPageAction, StartupRead> = ScreenStore(owner, initial,
        { if (reader == null) emptySet() else it.requests() }, ::read) { current, intent ->
        if (current.visible && current.destination == intent.target) perform(intent.action)
    }

    override val state = store.state
    override fun close() = store.close()
    override fun dispatch(intent: StartupPageAction) = store.dispatch(intent)
    fun display(target: StartupDestination, visible: Boolean, home: StartupHomeSource?) =
        store.display(state.value.forDisplay(target, visible, home))

    private suspend fun read(request: StartupRead): Unit = coroutineScope {
        val source = checkNotNull(reader)
        fun publish(update: (StartupPageState) -> StartupPageState) {
            ensureActive()
            val current = state.value
            if (request in current.requests()) store.display(update(current))
        }
        when (request) {
            StartupRead.Inbox -> {
                val inbox = source.inbox()
                publish { it.copy(inbox = inbox) }
            }
            is StartupRead.Home -> {
                val timeline = source.timeline(request.source)
                publish { it.copy(timeline = timeline) }
            }
            is StartupRead.Post -> {
                val screen = source.post(request.target, request.source)
                publish { it.copy(detail = StartupDetail(screen)) }
            }
            is StartupRead.Conversation -> {
                val screen = source.conversation(request.target, this)
                publish { it.copy(detail = StartupDetail(screen)) }
                awaitCancellation()
            }
        }
    }
}
