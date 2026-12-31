package zoo.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.staticCompositionLocalOf
import zoo.GlobalSearchFilters
import zoo.GlobalSearchType
import zoo.SearchQueryProblem

/** One `/api/search` hit, already resolved to display text by the adapter. */
data class SearchResultItem(
    val key: String,
    val author: String,
    val body: String,
    val time: String,
    /** The channel name without `#`, or the DM's other members. */
    val destination: String,
    val dm: Boolean = false,
    val inThread: Boolean = false,
    val file: Boolean = false,
    val fileSize: String? = null,
    /** Custom emoji in the snippet, drawn as in conversations. */
    val emoji: Map<String, TimelineMedia> = emptyMap(),
    val needsWorkspaceEmoji: Boolean = false,
    val avatar: String? = null,
    val media: TimelineMedia? = null,
    val linkCard: EntryCard? = null,
)

enum class SearchDirectory { Channels, Users }

data class SearchCandidate(
    val id: String,
    val directory: SearchDirectory,
    val title: String,
    val detail: String? = null,
    val privateChannel: Boolean = false,
)

data class RecentSearch(
    val text: String,
    val type: GlobalSearchType,
    val directory: SearchDirectory? = null,
    val filters: GlobalSearchFilters = GlobalSearchFilters(),
)

/**
 * `/search`: `text` is the field, `query` the searched (debounced) words. Older months are only
 * read on request, so the footer names the searched month and offers the next step.
 */
data class SearchScreenState(
    val text: String,
    val query: String,
    val type: GlobalSearchType,
    val results: List<SearchResultItem> = emptyList(),
    val loading: Boolean = false,
    val loadingOlder: Boolean = false,
    val error: Boolean = false,
    val loaded: Boolean = false,
    val canLoadOlder: Boolean = false,
    val searchedUntil: String? = null,
    /** The words break the server's limits: nothing was sent, and a retry would not pass. */
    val problem: SearchQueryProblem? = null,
    val filters: SearchFilterState = SearchFilterState(),
    val directory: SearchDirectory? = null,
    val candidates: List<SearchCandidate> = emptyList(),
    val recent: List<RecentSearch> = emptyList(),
    val awaitingSession: Boolean = false,
    val scopeReveal: Int = 0,
)

// 戻るプレビューが破棄される前に本画面が組み立てられても、同じ検索位置を引き継ぐ。
class SearchPosition(
    var key: String = "",
    var scroll: LazyListState = LazyListState(),
    val scopeScroll: ScrollState = ScrollState(0),
) {
    companion object {
        val Saver = listSaver<SearchPosition, Any>(
            save = { listOf(it.key, it.scroll.firstVisibleItemIndex, it.scroll.firstVisibleItemScrollOffset, it.scopeScroll.value) },
            restore = {
                SearchPosition(it[0] as String, LazyListState(it[1] as Int, it[2] as Int),
                    ScrollState(it.getOrNull(3) as? Int ?: 0))
            },
        )
    }
}

val LocalSearchPosition = staticCompositionLocalOf<SearchPosition?> { null }
