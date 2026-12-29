package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.flow.MutableSharedFlow
import zoo.*
import zoo.android.ui.*

/** AndroidScreens だけがレールと余白を引いた実際のペイン幅を知る。戻るプレビューは数えない。 */
class ChannelListPane {
    private var readers by mutableIntStateOf(0)
    val visible get() = readers > 0
    val retain: () -> (() -> Unit) = {
        readers++
        val release: () -> Unit = { readers-- }
        release
    }
}

/** 一覧を再変換する間は、最新の参加情報で表示とタップを同じように絞る。 */
private fun ChannelListHost.openableIds(channels: List<Row>, members: List<Row>) =
    activeMemberChannels(channels, members, me, session.encryptedChannelIds(channels)).mapTo(hashSetOf()) { it.text("id") }

private fun ChannelListHost.canOpen(id: String, available: Set<String>?) =
    !repo.sidebarChannelExcluded(id) && (available == null || id == SelfDmPendingId || id in available)

internal class ChannelListInput(
    val channels: List<Row>,
    val members: List<Row>,
    val denied: Set<String>,
    private val users: List<Row>,
    private val notices: List<Row>,
    private val positions: Map<String, ChannelReadPosition>,
    private val threads: List<JoinedThread>,
    private val pins: Pair<List<String>, List<PendingPin>>,
    private val encrypted: Set<String>,
    private val account: ShareAccount,
    private val locale: String,
    private val text: (String) -> String,
    override val topics: List<ThemeTopic>,
) : ChannelRows {
    override fun prepare(): List<ChannelSection> {
        val byChannel = threads.groupBy { it.channelId }
        return channelSections(channels.filterNot { it.text("id") in denied }, users.associateBy { it.text("id") },
            members, account.userId, locale, account.server, pinsWithPending(pins.first, pins.second),
            hasUnread = { positions[it]?.hasUnread == true }, includeSelfDmRow = true,
            mentions = unreadMentionsByChannel(notices), encryptedIds = encrypted,
            threads = { id -> byChannel[id].orEmpty().map { it.channelItem(text) } }, translate = text).withFolders(topics)
    }

    override fun matchesDirectory(repo: SessionRepository) = repo.directory.value.matches(channels, members, users) &&
        denied === repo.channelsWithoutAccess.value
}

@Composable
private fun channelListInput(host: ChannelListHost, rows: SidebarRows): ChannelListInput {
    val directory = rows.directory
    val session = host.session
    val repo = host.repo
    val channels = directory.channels
    val members = directory.members
    val users = directory.users
    val notices by repo.notifications.displayRows.collectChannelState()
    val denied by repo.channelsWithoutAccess.collectChannelState()
    val positions = rows.unread ?: session.channelReadPositions
    val threads = rows.joined ?: session.joinedThreads.threads
    val pins = rows.pins to session.channelPins.changes
    val encrypted = rememberEncryptedIds(session, channels)
    val locale = host.env.locale
    return remember(session, locale, ListRef(channels), ListRef(users), ListRef(members), ListRef(notices),
        ListRef(denied), ListRef(positions), ListRef(threads), ListRef(pins.first), ListRef(pins.second), ListRef(encrypted), ListRef(rows.topics)) {
        ChannelListInput(channels, members, denied, users, notices, positions, threads, pins,
            encrypted, ShareAccount(session.config.apiBaseUrl, host.me), locale, host.platform.conversationLabels(locale), rows.topics)
    }
}

internal data class ChannelTabs(
    val selected: ChannelListFilter, val unreadReady: Boolean, val threadsLoaded: Boolean,
    val threadsFailed: Boolean, val loading: Boolean, val more: Boolean, val visible: Boolean,
) {
    fun available(tab: ChannelListFilter) = when (tab) {
        ChannelListFilter.All -> true
        ChannelListFilter.Unread -> unreadReady
        ChannelListFilter.JoinedThreads -> threadsLoaded || threadsFailed
    }
}

class ChannelListPage(
    val page: ListPage<AndroidScreen.Channels>,
    val filter: MutableState<ChannelListFilter>,
)

@Composable
fun rememberChannelList(
    host: ChannelListHost, shown: Boolean, topics: DisplaySources<TopicRegistry>, filter: MutableState<ChannelListFilter>,
    startupList: StartupChannelRows?, preview: Boolean,
): ChannelListPage {
    val session = host.session
    val state = host.state
    val visible = host.visible && shown
    val threads = session.joinedThreads
    val pages = remember(state) { MutableSharedFlow<AndroidUiAction>(extraBufferCapacity = 1) }
    val subscription = remember(state) {
        ListRead {
            val release = session.retainJoinedThreads()
            try {
                pages.collect { action ->
                    if (action == AndroidUiAction.LoadMoreThreads) threads.loadMore() else threads.retry()
                }
            } finally { release() }
        }
    }
    val tabs = ChannelTabs(filter.value, session.channelReadPositionsAvailable, threads.loaded, threads.error,
        threads.loading, threads.hasMore, visible)
    val tabStore = rememberScreenStore<ChannelTabs, ChannelListFilter, ListRead>(state, tabs,
        { if (it.visible) setOf(subscription) else emptySet() }, { it.run() },
    ) { current, requested ->
        if (current.visible && host.current(host.visit) && current.available(requested)) filter.value = requested
    }
    val tabState by tabStore.state.collectChannelState()
    val tabSelection = remember(tabStore, filter) {
        object : MutableState<ChannelListFilter> by filter {
            override var value: ChannelListFilter
                get() = filter.value
                set(value) = tabStore.dispatch(value)
        }
    }
    // 戻るジェスチャーの間は既存の行だけを更新し、スレッドの取得と操作は確定後に開始する。
    val projecting = visible || host.visible && preview
    val directory by host.repo.directory.collectChannelState()
    val currentTopics by rememberUpdatedState(topics)
    val pagesToShow by remember(session) {
        session.sidebar(snapshotFlow { currentTopics })
    }.collectAsState(SidebarPages())
    val rows = when (tabState.selected) {
        ChannelListFilter.All -> pagesToShow.all
        ChannelListFilter.Unread -> pagesToShow.unread
        ChannelListFilter.JoinedThreads -> pagesToShow.joined
    }
    val input = if (projecting && rows != null) channelListInput(host, rows) else null
    val (prepared, dispatch) = rememberListRows(host, projecting, input, initial = startupList?.initial(host.env.locale, host.platform.folders.account)) { current, intent ->
        if (!visible) return@rememberListRows
        val action = (intent as? ListIntent.Action)?.value ?: return@rememberListRows
        when (action) {
            AndroidUiAction.LoadMoreThreads, AndroidUiAction.RetryThreads -> {
                if (host.platform.env.online && !threads.loading &&
                    (if (action == AndroidUiAction.RetryThreads) threads.error else threads.hasMore && !threads.error)
                ) pages.tryEmit(action)
            }
            AndroidUiAction.Browse, AndroidUiAction.CreateChannel, AndroidUiAction.CreateDm ->
                host.perform(action, AndroidScreen.Channels(emptyList()))
            is AndroidUiAction.OpenChannel, is AndroidUiAction.OpenChannelThread -> {
                val ready = current.prepared ?: return@rememberListRows
                val thread = action as? AndroidUiAction.OpenChannelThread
                val id = thread?.channelId ?: (action as AndroidUiAction.OpenChannel).id
                val row = ready.rows.firstNotNullOfOrNull { group -> group.channels.find { it.id == id } }
                    ?: return@rememberListRows
                if (host.repo.directory.value.denied) return@rememberListRows
                val available = if ((ready.input as ChannelRows).matchesDirectory(host.repo)) null
                    else host.openableIds(host.repo.channels.displayRows.value, host.repo.members.displayRows.value)
                if (!host.canOpen(id, available)) return@rememberListRows
                if (thread != null && (row.threads.none { it.id == thread.threadId } ||
                        threads.threads.none { it.id == thread.threadId && it.channelId == id })) return@rememberListRows
                host.perform(action, AndroidScreen.Channels(ready.rows), host.repo.directory.value.byId[host.visit.channel])
            }
            else -> Unit
        }
    }
    val sections = when {
        prepared == null || directory.denied -> emptyList()
        tabState.selected == ChannelListFilter.Unread && !session.channelReadPositionsAvailable -> emptyList()
        tabState.selected == ChannelListFilter.JoinedThreads && !threads.loaded -> emptyList()
        (prepared.input as ChannelRows).matchesDirectory(host.repo) -> prepared.rows
        else -> {
            val available = directory.takeIf { it.ready }?.let {
                remember(session, ListRef(directory.channels), ListRef(directory.members)) {
                    host.openableIds(directory.channels, directory.members)
                }
            }
            prepared.rows.map { section ->
                section.copy(channels = section.channels.filter { host.canOpen(it.id, available) })
            }
        }
    }
    val screen = AndroidScreen.Channels(sections, moreThreads = tabState.more, threadsFailed = tabState.threadsFailed,
        threadsLoading = tabState.loading, themeTopics = (prepared?.input as? ChannelRows)?.topics.orEmpty(),
        unreadReady = tabState.unreadReady,
        threadsLoaded = tabState.threadsLoaded)
    return ChannelListPage(ListPage(screen, dispatch), tabSelection)
}
