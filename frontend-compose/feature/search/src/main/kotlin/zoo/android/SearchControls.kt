package zoo.android

import androidx.compose.runtime.*
import zoo.GlobalSearchController
import zoo.GlobalSearchFilters
import zoo.GlobalSearchRoute
import zoo.GlobalSearchType
import zoo.android.ui.*
import zoo.searchQueryProblem

/** 入力はこの窓だけで保持する。検索結果や経路の反映で、入力中の文字を巻き戻さない。 */
internal class SearchControls(val search: GlobalSearchController) {
    var text by mutableStateOf(search.query)
        private set
    var directory by mutableStateOf<SearchDirectory?>(null)
        private set
    var recent by mutableStateOf<List<RecentSearch>>(emptyList())
        private set
    var reveal by mutableIntStateOf(0)
        private set
    private var fromCandidate = false

    fun follow(route: GlobalSearchRoute, entering: Boolean, startup: String?) {
        val changed = search.followRoute(route)
        if (changed != null) directory = null
        if (changed != null || entering && directory == null && !fromCandidate) {
            text = startup?.takeIf { it.trim() == route.query.trim() } ?: route.query
        }
        if (entering) fromCandidate = false
    }

    fun reopenTab() {
        if (directory == null && !fromCandidate) text = search.query
    }

    fun rememberSearch(returning: Boolean = false) {
        if (returning) fromCandidate = true
        val term = text.trim()
        if (term.isEmpty() || searchQueryProblem(term) != null) return
        val item = if (directory == null) RecentSearch(term, search.type, null, search.filters)
            else RecentSearch(term, GlobalSearchType.All, directory)
        recent = (listOf(item) + recent.filterNot { it.text == term }).take(6)
    }

    private fun submit(type: GlobalSearchType = search.type, filters: GlobalSearchFilters = search.filters) {
        if (directory == null) {
            if (text.trim() == search.query && type == search.type && filters == search.filters) search.refresh()
            else search.search(text, type, filters)
        }
        rememberSearch()
    }

    fun dispatch(action: AndroidUiAction) {
        when (action) {
            is AndroidUiAction.SearchMessages -> text = action.text
            AndroidUiAction.SubmitSearch -> submit()
            is AndroidUiAction.SelectSearchType -> {
                directory = null
                search.search(text, action.type)
            }
            is AndroidUiAction.SelectSearchDirectory -> directory = action.directory
            AndroidUiAction.ClearRecentSearches -> recent = emptyList()
            is AndroidUiAction.RepeatSearch -> if (action.recent in recent) {
                text = action.recent.text
                directory = action.recent.directory
                reveal++
                submit(action.recent.type, action.recent.filters)
            }
            is AndroidUiAction.SelectSearchFilter -> filter {
                when (action.field) {
                    SearchFilterField.From -> copy(from = action.ids)
                    SearchFilterField.In -> copy(channels = action.ids)
                    SearchFilterField.Period -> this
                }
            }
            is AndroidUiAction.SelectSearchPeriod -> filter { copy(after = action.after, before = action.before) }
            AndroidUiAction.ResetSearchFilters -> filter { GlobalSearchFilters() }
            is AndroidUiAction.ToggleSearchFilter -> filter {
                when (action.flag) {
                    SearchFilterFlag.Mine -> copy(mine = !mine)
                    SearchFilterFlag.NoBots -> copy(noBots = !noBots)
                }
            }
            AndroidUiAction.LoadOlderResults -> if (matchesQuery()) search.loadOlder()
            AndroidUiAction.RetrySearch -> if (matchesQuery()) search.retry()
            else -> Unit
        }
    }

    fun matchesQuery() = directory == null && text.trim() == search.query

    private inline fun filter(change: GlobalSearchFilters.() -> GlobalSearchFilters) {
        if (directory == null) search.search(text, filter = search.filters.change())
    }
}
