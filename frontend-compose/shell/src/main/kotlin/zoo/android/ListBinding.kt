package zoo.android

import androidx.compose.runtime.*
import zoo.Environment
import zoo.DisplaySources
import zoo.TopicRegistry
import zoo.Row
import zoo.Session
import zoo.android.ui.*

internal class ListBinding(
    private val channelPage: ListPage<AndroidScreen.Channels>,
    private val searchPage: ListPage<AndroidScreen.Search>,
    private val directory: ListPage<AndroidScreen.Directory>?,
    private val settings: ListPage<AndroidScreen?>?,
    /** 会話の横の一覧を AndroidScreens が実際に描いているか（レールの展開や横幅の不足で隠れると visible が false）。 */
    val pane: ChannelListPane,
    val filter: MutableState<ChannelListFilter>,
    val settingsPreview: (Row) -> AndroidScreen.ChannelSettings,
) {
    val retain get() = pane.retain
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
private fun ListHost<ConnectedScreenState, *>.previewsList(channel: Row?): Boolean {
    val overlay = visit.overlay
    if (visit.thread != null || overlay in setOf("thread-members", "members", "add-member", "edit-entry")) return false
    if (overlay in setOf("post", "profile") && !state.feed.returnsToBaseScreen) return false
    if (overlay != null) return channel == null && env.path.substringBefore('?') == "/"
    return state.navigation.current.origin?.overlay == null && state.navigation.previous?.path?.substringBefore('?') == "/"
}

@Composable
internal fun rememberListBinding(
    session: Session, platform: ScreenPlatform, state: ConnectedScreenState, data: ListData<SearchControls>,
    env: Environment, visible: Boolean, startupSearchInput: String?, themeTopics: DisplaySources<TopicRegistry>,
    filter: MutableState<ChannelListFilter>, bubbleParticipants: List<SelectionItem>, users: Map<String, Row>,
    channel: Row?, title: String, channelMembers: List<Row>, member: Boolean, memberCount: String?,
    encrypted: Boolean, notificationLevel: String?, threadCanReopen: Boolean,
    startupList: StartupChannelRows? = null,
    backPreviewActive: Boolean = false,
): ListBinding {
    val host = ListHost(session, platform, state, data, env, visible)
    val channelHost = ListHost(session, platform, state.channelWindow, data, env, visible)
    val pane = remember(state) { ChannelListPane() }
    // 復元中に受けた作成・一覧操作は最初のフレームから届く。分割時だけ実測を待つ。
    val listRoot = env.path.substringBefore('?') == "/" && host.visit.overlay == null
    val preview = backPreviewActive && host.previewsList(channel)
    val channels = rememberChannelList(channelHost, listRoot || pane.visible, themeTopics, filter, startupList, preview)
    val search = rememberSearchPage(host, startupSearchInput)
    val directory = rememberDirectoryPage(channelHost, channel, bubbleParticipants)
    val context = ChannelContext(channel, title, channelMembers, users, member, memberCount, encrypted, notificationLevel,
        threadCanReopen)
    val settings = rememberChannelSettings(channelHost, context)
    return ListBinding(channels.page, search, directory, settings, pane, channels.filter) { row ->
        context.settings(state.channelWindow, row, notificationsOnly = false)
    }
}
