package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import zoo.Environment
import zoo.Row
import zoo.Session
import zoo.android.ui.*

/** 同じ URL に戻った場合も、先に表示していた画面の操作や完了通知を使わない。 */
internal data class ListVisit(
    val id: String, val overlay: String?, val revision: Int, val channel: String?, val thread: String?,
)

internal fun ConnectedScreenState.listVisit() =
    ListVisit(navigation.visitId, overlay, feedScreenRevision, navigation.channelId, navigation.thread)

/** 窓に既存の所有者があるデータだけを取り出す。コールバックの実行は Main に限る。 */
internal class ListData(
    val search: SearchControls,
    val links: SearchPreviewLinks,
    val pins: () -> Pair<List<String>, List<PendingPin>>,
    val people: () -> List<Row>,
    val pendingDms: () -> Map<String, Set<String>>,
    val pendingRows: () -> List<Row>,
)

internal class ListHost(
    val session: Session, val platform: AndroidPlatform, val state: ConnectedScreenState,
    val data: ListData, val env: Environment, val visible: Boolean,
) {
    val visit = state.listVisit()
    val repo get() = session.repo
    val me get() = session.config.userId

    fun current(target: ListVisit) = visible && state.navigation.visible && platform.env.visible &&
        state.listVisit() == target && state.documentPreview == null && state.mediaPreview == null

    fun perform(action: AndroidUiAction, screen: AndroidScreen, channel: Row? = null) =
        state.dispatch(action, screen, channel, emptyList(), null, null) {}
}

/** 同期済みの一覧は差し替えで届く。Main の remember / StateFlow で全行を比較しない。 */
internal class ListRef<out T>(val value: T) {
    override fun equals(other: Any?) = other is ListRef<*> && value === other.value
    override fun hashCode() = System.identityHashCode(value)
}

internal sealed interface ListConfirmation {
    data class Remove(val id: String) : ListConfirmation
    data class Leave(val target: Pair<String, String?>) : ListConfirmation
    data class Encrypt(val value: ConnectedScreenState.DmConfirmation) : ListConfirmation
    data class Archive(val id: String, val operation: String) : ListConfirmation
}

internal sealed interface ListIntent {
    class Action(val value: AndroidUiAction, val source: AndroidScreen) : ListIntent
    class Confirm(val value: ListConfirmation) : ListIntent
}

internal class ListPage<out S : AndroidScreen?>(val screen: S, val dispatch: (ListIntent) -> Unit)

internal class ListRead(val run: suspend () -> Unit)

internal fun interface ListProjection<out T> {
    fun prepare(): T
}

internal class PreparedList<T>(val input: ListProjection<T>, val rows: T)

internal data class ListPageState<T>(
    val visit: ListVisit,
    val visible: Boolean,
    val input: ListProjection<T>?,
    val prepared: PreparedList<T>?,
    val reads: Set<ListRead>,
)

private class TargetedIntent(val visit: ListVisit, val value: ListIntent)
private val listDispatcher = Dispatchers.Default.limitedParallelism(2)

/**
 * 入力と行を別にする。IME の更新や絞り込みの選択は待たせず、確定した行だけを Store から描く。
 * 変換要求を取り消しても書き込みには影響しない。非表示時には最後の表示だけを戻るプレビューに残す。
 */
@Composable
internal fun <T> rememberListRows(
    host: ListHost, visible: Boolean, input: ListProjection<T>?, subscriptions: Set<ListRead> = emptySet(),
    initial: PreparedList<T>? = null,
    act: (ListPageState<T>, ListIntent) -> Unit,
): Pair<PreparedList<T>?, (ListIntent) -> Unit> {
    var prepared by remember(host.state) { mutableStateOf(initial) }
    val prepare = remember(host.state, input) {
        input?.let {
            ListRead {
                val rows = withContext(listDispatcher) { it.prepare() }
                currentCoroutineContext().ensureActive()
                prepared = PreparedList(it, rows)
            }
        }
    }
    val reads = when {
        !visible -> emptySet()
        prepare == null || prepared?.input === input -> subscriptions
        else -> subscriptions + prepare
    }
    val page = ListPageState(host.visit, visible, input, prepared, reads)
    val store = rememberScreenStore<ListPageState<T>, TargetedIntent, ListRead>(
        host.state, page, { it.reads }, { it.run() },
    ) { current, intent ->
        if (current.visible && intent.visit == current.visit && host.current(intent.visit)) act(current, intent.value)
    }
    val current by store.state.collectChannelState()
    val visit = host.visit
    val dispatch: (ListIntent) -> Unit = remember(store, visit) {
        { intent -> store.dispatch(TargetedIntent(visit, intent)) }
    }
    return current.prepared to dispatch
}

internal class ListBinding(
    private val channelPage: ListPage<AndroidScreen.Channels>,
    private val searchPage: ListPage<AndroidScreen.Search>,
    private val directory: ListPage<AndroidScreen.Directory>?,
    private val settings: ListPage<AndroidScreen?>?,
    val retain: () -> (() -> Unit),
    val filter: MutableState<ChannelListFilter>,
    val settingsPreview: (Row) -> AndroidScreen.ChannelSettings,
) {
    val channels = channelPage.screen
    val search = searchPage.screen
    val overlay = directory?.screen ?: settings?.screen

    fun confirm(value: ListConfirmation) {
        (directory ?: settings)?.dispatch?.invoke(ListIntent.Confirm(value))
    }

    /** 分割時の一覧は会話とは別の送信先を使う。公開プロフィールは同じ編集部品を使う別画面。 */
    fun dispatch(action: AndroidUiAction, visibleScreen: AndroidScreen): Boolean {
        val target = when (action) {
            is AndroidUiAction.OpenChannel, is AndroidUiAction.OpenChannelThread, AndroidUiAction.LoadMoreThreads,
            AndroidUiAction.RetryThreads, AndroidUiAction.Browse, AndroidUiAction.CreateChannel,
            AndroidUiAction.CreateDm -> channelPage
            is AndroidUiAction.SearchMessages, AndroidUiAction.SubmitSearch, is AndroidUiAction.SelectSearchType,
            is AndroidUiAction.SelectSearchDirectory, AndroidUiAction.ClearRecentSearches, is AndroidUiAction.RepeatSearch,
            is AndroidUiAction.OpenSearchCandidate, is AndroidUiAction.SelectSearchFilter, is AndroidUiAction.SelectSearchPeriod,
            AndroidUiAction.ResetSearchFilters, is AndroidUiAction.ToggleSearchFilter, is AndroidUiAction.OpenSearchResult,
            is AndroidUiAction.OpenSearchMedia, AndroidUiAction.LoadOlderResults, AndroidUiAction.RetrySearch -> searchPage
            is AndroidUiAction.Search, is AndroidUiAction.SelectResult -> directory
            is AndroidUiAction.OpenSetting -> when {
                action.id == "submit-dm" || action.id == "encrypted-dm" -> directory
                action.id in channelSettingActions || action.id.startsWith("notification:") -> settings
                else -> return false
            }
            is AndroidUiAction.OpenChannelSettings -> settings
            is AndroidUiAction.ChannelNameChanged, is AndroidUiAction.ChannelDescriptionChanged, AndroidUiAction.SubmitChannel ->
                if (visibleScreen is AndroidScreen.EditChannel && visibleScreen.parent == TopPage.Settings) return false else settings
            else -> return false
        }
        target?.dispatch?.invoke(ListIntent.Action(action, visibleScreen))
        return true
    }
}

/** 戻る先が会話やプロフィールの場合は、隠れた一覧のために行を作らない。 */
private fun ListHost.previewsList(channel: Row?): Boolean {
    val overlay = visit.overlay
    if (visit.thread != null || overlay in setOf("thread-members", "members", "add-member", "edit-entry")) return false
    if (overlay in setOf("post", "profile") && !state.returnsToBaseScreen) return false
    if (overlay != null) return channel == null && env.path.substringBefore('?') == "/"
    return state.navigation.current.origin?.overlay == null && state.navigation.previous?.path?.substringBefore('?') == "/"
}

@Composable
internal fun rememberListBinding(
    session: Session, platform: AndroidPlatform, state: ConnectedScreenState, data: ListData,
    env: Environment, visible: Boolean, startupSearchInput: String?, themeTopics: List<ThemeTopic>,
    filter: MutableState<ChannelListFilter>, bubbleParticipants: List<SelectionItem>, users: Map<String, Row>,
    channel: Row?, title: String, channelMembers: List<Row>, member: Boolean, memberCount: String?,
    encrypted: Boolean, notificationLevel: String?, threadCanReopen: Boolean,
    startupList: StartupChannelRows? = null,
    backPreviewActive: Boolean = false,
): ListBinding {
    val host = ListHost(session, platform, state, data, env, visible)
    val pane = remember(state) { ChannelListPane() }
    // 復元中に受けた作成・一覧操作は最初のフレームから届く。分割時だけ実測を待つ。
    val listRoot = env.path.substringBefore('?') == "/" && host.visit.overlay == null
    val preview = backPreviewActive && host.previewsList(channel)
    val channels = rememberChannelList(host, listRoot || pane.visible, themeTopics, filter, startupList, preview)
    val search = rememberSearchPage(host, startupSearchInput)
    val directory = rememberDirectoryPage(host, channel, bubbleParticipants)
    val context = ChannelContext(channel, title, channelMembers, users, member, memberCount, encrypted, notificationLevel,
        threadCanReopen)
    val settings = rememberChannelSettings(host, context)
    return ListBinding(channels.page, search, directory, settings, pane.retain, channels.filter) { row ->
        context.settings(state, row, notificationsOnly = false)
    }
}
