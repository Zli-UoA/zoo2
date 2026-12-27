package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import zoo.GlobalSearchType
import zoo.android.ui.*

private val sampleCandidates = listOf(
    SearchCandidate("exhibition", SearchDirectory.Channels, "展示準備"),
    SearchCandidate("venue", SearchDirectory.Channels, "展示会場", privateChannel = true),
    SearchCandidate("haru", SearchDirectory.Users, "展示担当 はる", "@haru"),
)

private val sampleResults = (1..12).map { index ->
    val title = when (index % 3) {
        1 -> "展示の設営は土曜日の朝に始めます。受付に集合してください。"
        2 -> "展示案内_2026.pdf"
        else -> "会場の案内を更新しました。展示の担当表も確認してください。"
    }
    SearchResultItem(
        "sample-$index", if (index % 2 == 0) "みずき" else "はる", title,
        "11/21 12:${60 - index}", if (index % 3 == 0) "運営" else "展示準備",
        inThread = index % 3 == 0, file = index % 3 == 2, fileSize = "1.2 MB",
    )
}

internal fun ComponentActivity.showSearchSample(dark: Boolean, initial: String) {
    val transparent = android.graphics.Color.TRANSPARENT
    val bars = if (dark) SystemBarStyle.dark(transparent) else SystemBarStyle.light(transparent, transparent)
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
    setContent {
        var text by remember { mutableStateOf(when (initial) {
            "recent" -> ""
            "empty" -> "案内所"
            else -> "展示"
        }) }
        var type by remember { mutableStateOf(GlobalSearchType.All) }
        var directory by remember { mutableStateOf(SearchDirectory.Channels.takeIf { initial == "candidates" }) }
        var status by remember { mutableStateOf(initial) }
        var scopeReveal by remember { mutableIntStateOf(0) }
        var target by remember { mutableStateOf<AndroidScreen?>(null) }
        var recent by remember { mutableStateOf(listOf(
            RecentSearch("展示", GlobalSearchType.All),
            RecentSearch("会場案内", GlobalSearchType.Messages),
            RecentSearch("はる", GlobalSearchType.All, SearchDirectory.Users),
        )) }
        val candidates = sampleCandidates.filter {
            (it.directory == directory || directory == null && type == GlobalSearchType.All) &&
                text.isNotBlank() && (it.title.contains(text) || it.detail?.contains(text) == true)
        }
        val results = sampleResults.filter {
            text.isNotBlank() && it.body.contains(text) && directory == null &&
                (type == GlobalSearchType.All || it.file == (type == GlobalSearchType.Files))
        }
        val search = AndroidScreen.Search(SearchScreenState(
            text, text, type, results = results,
            loading = status == "loading", error = status == "error", loaded = status !in setOf("loading", "error"),
            directory = directory, candidates = candidates, recent = recent, scopeReveal = scopeReveal,
        ))
        BackHandler(target != null) { target = null }
        AndroidScreens(
            target ?: search, dark, foreground = true, language = "ja",
            dispatch = { action ->
                when (action) {
                    AndroidUiAction.Back -> target = null
                    is AndroidUiAction.SearchMessages -> { text = action.text; status = "results" }
                    is AndroidUiAction.SelectSearchType -> { type = action.type; directory = null }
                    is AndroidUiAction.SelectSearchDirectory -> directory = action.directory
                    AndroidUiAction.ClearRecentSearches -> recent = emptyList()
                    is AndroidUiAction.RepeatSearch -> {
                        text = action.recent.text
                        type = action.recent.type
                        directory = action.recent.directory
                        scopeReveal++
                        status = "results"
                    }
                    AndroidUiAction.SubmitSearch, AndroidUiAction.RetrySearch -> status = "results"
                    is AndroidUiAction.OpenSearchResult -> sampleResults.firstOrNull { it.key == action.key }?.let { result ->
                        val entry = TimelineItem(result.key, result.author, result.body, result.time)
                        target = AndroidScreen.Conversation("exhibition", result.destination, "", listOf(entry), InputState(),
                            focusMessage = result.key)
                    }
                    is AndroidUiAction.OpenSearchCandidate -> sampleCandidates.firstOrNull { it.id == action.id }?.let { candidate ->
                        target = when (candidate.directory) {
                            SearchDirectory.Channels -> AndroidScreen.Conversation(candidate.id, candidate.title, "", emptyList(), InputState())
                            SearchDirectory.Users -> AndroidScreen.Profile(candidate.title, "", emptyList(),
                                handle = candidate.detail, parent = TopPage.Search)
                        }
                    }
                    else -> Unit
                }
            },
        ) { _, _ -> }
    }
}
