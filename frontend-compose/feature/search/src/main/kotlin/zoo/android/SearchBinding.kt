package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.awaitCancellation
import zoo.*
import zoo.android.ui.*

private class SearchRouteInput(var startup: String?) {
    var entry: String? = null
}

private typealias SearchListHost = ListHost<ListWindow, SearchControls>

@Composable
private fun searchReads(host: SearchListHost, startup: String?, route: GlobalSearchRoute?): Set<ListRead> {
    val controls = host.data.search
    val search = controls.search
    val saved = remember(controls) { SearchRouteInput(startup) }
    if (route == null) {
        SideEffect { saved.entry = null }
        return emptySet()
    }
    val navigation = host.state.navigation
    val path = host.env.path
    val id = navigation.current.id
    val follow = remember(controls, path, id) {
        ListRead {
            if (navigation.current.id != id || navigation.current.path != path) return@ListRead
            controls.follow(route, entering = saved.entry != id, startup = saved.startup)
            saved.entry = id
            saved.startup = null
            // URL は確定した語と条件だけを記録する。入力途中の文字で履歴を増やさない。
            snapshotFlow { globalSearchPath(search.query, search.type, search.filters) }.collect { updated ->
                if (navigation.current.id == id && navigation.current.path == path && path != updated) {
                    navigation.replace(updated)
                }
            }
        }
    }
    val online = remember(controls) {
        ListRead {
            search.setVisible(true)
            try {
                if (controls.matchesQuery()) search.refreshIfStale()
                awaitCancellation()
            } finally { search.setVisible(false) }
        }
    }
    return if (host.env.online && controls.matchesQuery()) setOf(follow, online) else setOf(follow)
}

@Composable
private fun searchInput(host: SearchListHost, selection: SearchSelection): SearchInput {
    val repo = host.repo
    val session = host.session
    val data = host.data
    val locale = host.env.locale
    val directory by repo.directory.collectChannelState()
    // ユーザーだけの候補は参加やチャンネルの同期を待たない。投稿本文の照合には同じ名簿を使う。
    val usersOnly = selection.directory == SearchDirectory.Users ||
        selection.query != selection.term && selection.term.startsWith("@")
    val channels = if (usersOnly) emptyList() else directory.channels
    val members = if (usersOnly) emptyList() else directory.members
    val users = if (usersOnly) repo.users.displayRows.collectChannelState().value else directory.users
    val denied by repo.channelsWithoutAccess.collectChannelState()
    val encrypted = rememberEncryptedIds(session, channels)
    val catalog = remember(session, locale, directory, usersOnly, ListRef(users), ListRef(denied),
        ListRef(encrypted)) {
        SearchCatalog(channels, members, users, denied, encrypted, if (usersOnly) null else directory.access,
            ShareAccount(session.config.apiBaseUrl, host.me), locale, host.platform.conversationLabels(locale))
    }
    val page = data.search.search.page.takeIf { data.search.matchesQuery() }
    val revision = data.search.search.accessRevision
    val items = page?.items.orEmpty()
    val service by session.previews.summalyEndpoint.collectChannelState()
    val links by remember(data, ListRef(items), service) {
        derivedStateOf {
            data.links.snapshot(items, repo::cachedMessages) { session.previews.cached(it, service) }
        }
    }
    val pending by remember(data) { derivedStateOf { data.pendingDms() } }
    val workspace = if (items.isEmpty()) emptyMap() else host.state.workspaceEmojiIndex
    return remember(catalog, selection, page, revision, links, ListRef(workspace), ListRef(pending)) {
        SearchInput(selection, catalog, page, revision, links, workspace, pending, host.platform.now())
    }
}

private fun PreparedList<SearchRows>.applicable(host: SearchListHost, input: SearchInput?): Boolean {
    val original = this.input as SearchInput
    if (!original.matches(host.data.search, host.repo)) return false
    if (input == null || original === input) return true
    if (original.links.hasCards && original.links.generation != input.links.generation) return false
    return original.catalog.encrypted == input.catalog.encrypted
}

private fun SearchListHost.searchAction(
    page: ListPageState<SearchRows>, action: AndroidUiAction, source: AndroidScreen,
) {
    val controls = data.search
    val rows = page.prepared?.takeIf { it.applicable(this, page.input as? SearchInput) }?.rows
    when (action) {
        is AndroidUiAction.OpenSearchCandidate -> {
            if (rows?.candidates?.any { it.directory == action.directory && it.id == action.id } == true) {
                perform(action, source)
            }
        }
        is AndroidUiAction.OpenSearchResult -> if (rows?.results?.any { it.key == action.key } == true) perform(action, source)
        is AndroidUiAction.OpenSearchMedia -> if (rows?.results?.any { it.key == action.key && it.media != null } == true) {
            perform(action, source)
        }
        is AndroidUiAction.SelectSearchFilter -> {
            val allowed = when (action.field) {
                SearchFilterField.In -> rows?.channels
                SearchFilterField.From -> rows?.people
                SearchFilterField.Period -> null
            } ?: return
            if (action.ids.all { selected -> allowed.any { it.id == selected } }) controls.dispatch(action)
        }
        else -> controls.dispatch(action)
    }
}

@Composable
fun rememberSearchPage(host: SearchListHost, startup: String?): ListPage<AndroidScreen.Search> {
    val route = remember(host.env.path) { globalSearchRoute(host.env.path) }
    val controls = host.data.search
    val search = controls.search
    val selection = controls.selection()
    val visible = host.visible && route != null && host.visit.overlay == null
    val reads = searchReads(host, startup, route)
    val input = if (visible && selection.term.isNotBlank()) searchInput(host, selection) else null
    val (ready, dispatch) = rememberListRows(host, visible, input, reads) { page, intent ->
        if (intent is ListIntent.Action && intent.source is AndroidScreen.Search) {
            host.searchAction(page, intent.value, intent.source)
        }
    }
    val shown = ready?.takeIf { it.applicable(host, input) }
    val rows = shown?.rows
    val page = (shown?.input as? SearchInput)?.page
    val filters = selection.filters
    val today = remember(visible, selection.filters) { searchToday() }
    val filterState = if (selection.directory != null) SearchFilterState() else SearchFilterState(
        rows?.people.orEmpty(), rows?.channels.orEmpty(), filters.from, filters.channels, filters.mine,
        filters.noBots, searchPeriodOf(filters, today), filters.after, filters.before?.let { shiftSearchDay(it, -1) }, today)
    val problem = remember(search.query) { searchQueryProblem(search.query) }
    val waiting = selection.term.isNotBlank() && (rows == null || page !== input?.page) && problem == null && !search.error
    val result = SearchScreenState(controls.text, search.query, search.type, rows?.results.orEmpty(),
        loading = search.loading || waiting, loadingOlder = search.loadingOlder, error = search.error,
        loaded = page != null, canLoadOlder = page?.nextCursor != null, searchedUntil = page?.searchedUntil,
        problem = problem, filters = filterState, directory = selection.directory,
        candidates = rows?.candidates.orEmpty(), recent = controls.recent, scopeReveal = controls.reveal)
    return ListPage(AndroidScreen.Search(result), dispatch)
}
