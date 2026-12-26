package zoo.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import zoo.GlobalSearchFilters
import zoo.GlobalSearchType
import zoo.SearchQueryProblem
import zoo.searchTerms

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

internal val LocalSearchPosition = staticCompositionLocalOf<SearchPosition?> { null }

@Composable
fun ColumnScope.SearchPage(
    screen: AndroidScreen.Search, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
) {
    val state = screen.state
    val title = androidLabel("globalSearch.title", "検索")
    TopPageHeader(title, colors)
    sessionActions?.invoke()

    val positionKey = with(state.filters) {
        if (state.directory != null) "${state.directory}\n${state.text.trim()}"
        else listOf(state.type.value, state.query, from.joinToString(","), inChannels.joinToString(","),
            "$mine", "$noBots", after.orEmpty(), endDay.orEmpty()).joinToString("\n")
    }
    val position = LocalSearchPosition.current ?: remember { SearchPosition() }
    val scroll = remember(position, positionKey) {
        if (position.key == positionKey) position.scroll else LazyListState()
    }
    SideEffect {
        position.key = positionKey
        position.scroll = scroll
    }
    val focus = LocalFocusManager.current
    val highlight = remember(state.query, colors.searchHighlight, colors.searchHighlightText) {
        EntryHighlight(searchTerms(state.query),
            SpanStyle(color = colors.searchHighlightText, background = colors.searchHighlight,
                fontWeight = AndroidWeights.emphasis))
    }
    val ready = state.text.trim() == state.query
    // A refresh may briefly remove every hit. It must not clamp the saved position to its spinner.
    val displayedScroll = if (state.directory == null && (!ready || state.loading)) remember { LazyListState() } else scroll
    Column(
        Modifier.align(Alignment.CenterHorizontally).widthIn(max = SearchDesign.maxWidth).fillMaxWidth(),
    ) {
        Box(Modifier.padding(horizontal = SearchDesign.inset, vertical = SearchDesign.gap)) {
            SearchField(state.text, colors, submit = { dispatch(AndroidUiAction.SubmitSearch) }) {
                dispatch(AndroidUiAction.SearchMessages(it))
            }
        }
        LazyColumn(
            Modifier.fillMaxSize().testTag("global-search-results"),
            displayedScroll,
            contentPadding = PaddingValues(bottom = SearchDesign.sectionGap),
        ) {
            item("search-scopes") {
                SearchScopes(state, colors, position.scopeScroll, dispatch)
            }
            if (state.awaitingSession || state.text.isBlank()) {
                if (state.recent.isEmpty()) {
                    item("search-prompt") {
                        SearchMessage(androidLabel("globalSearch.prompt", "検索する語を入力してください。空白で区切ると、すべての語を含むものを探します。"), colors)
                    }
                } else {
                    item("search-recents-heading") {
                        Row(
                            Modifier.fillMaxWidth().padding(end = SearchDesign.inset),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(Modifier.weight(1f)) {
                                SearchHeading(androidLabel("android.search.recent", "最近の検索"), colors)
                            }
                            TextAction(androidLabel("android.search.clearRecent", "履歴を消去"), colors,
                                style = TextActionStyle.Plain, icon = UiIcon.Delete) {
                                dispatch(AndroidUiAction.ClearRecentSearches)
                            }
                        }
                    }
                    items(state.recent, key = { "recent:${it.text}" }) { recent ->
                        val scope = recent.directory?.let { directoryLabel(it) } ?: searchTypeLabel(recent.type)
                        SearchChoice(recent.text, scope, UiIcon.Refresh, colors) {
                            focus.clearFocus()
                            dispatch(AndroidUiAction.RepeatSearch(recent))
                        }
                    }
                }
            } else {
                if (state.directory == null) {
                    item("search-filters") {
                        Column(Modifier.padding(horizontal = SearchDesign.inset)) {
                            SearchFilterRow(state.filters, colors, dispatch)
                            Text(androidLabel("globalSearch.encryptedNote", "暗号化されたチャンネルは検索の対象外です。"),
                                Modifier.padding(vertical = SearchDesign.gap), color = colors.secondary, fontSize = metadataTextSize)
                        }
                    }
                }
                if (state.candidates.isNotEmpty()) {
                    items(state.candidates, key = { "candidate:${it.directory}:${it.id}" }) { candidate ->
                        val kind = directoryLabel(candidate.directory)
                        val icon = when {
                            candidate.directory == SearchDirectory.Users -> UiIcon.Person
                            candidate.privateChannel -> UiIcon.ChannelLock
                            else -> UiIcon.ChannelHash
                        }
                        SearchChoice(candidate.title, listOfNotNull(kind, candidate.detail).joinToString(" · "), icon, colors) {
                            focus.clearFocus()
                            dispatch(AndroidUiAction.OpenSearchCandidate(candidate.directory, candidate.id))
                        }
                    }
                }
                if (state.directory != null) {
                    if (state.candidates.isEmpty()) item("search-empty-directory") {
                        SearchMessage(androidLabel("globalSearch.empty", "見つかりませんでした。"), colors)
                    }
                } else when {
                    !ready || state.loading -> item("search-loading") {
                        SearchLoading(colors, Modifier.fillMaxWidth())
                    }
                    state.problem != null -> item("search-problem") { SearchMessage(problemText(state.problem), colors) }
                    state.error && !state.loaded -> item("search-error") {
                        SearchMessage(androidLabel("globalSearch.loadError", "検索できませんでした。"), colors) {
                            TextAction(androidLabel("globalSearch.retry", "再試行"), colors,
                                style = TextActionStyle.Neutral, icon = UiIcon.Refresh) { dispatch(AndroidUiAction.RetrySearch) }
                        }
                    }
                    else -> {
                        if (state.candidates.isNotEmpty() && state.results.isNotEmpty()) item("search-message-heading") {
                            SearchHeading(androidLabel("android.search.contentResults", "メッセージとファイル"), colors)
                        }
                        items(state.results, key = { it.key }) { item ->
                            SearchResult(item, colors, highlight,
                                open = {
                                    focus.clearFocus()
                                    dispatch(AndroidUiAction.OpenSearchResult(item.key))
                                },
                                openMedia = { dispatch(AndroidUiAction.OpenSearchMedia(item.key, revealedSensitive = item.media?.sensitive == true)) })
                        }
                        if (state.results.isEmpty() && !state.canLoadOlder && !state.error && state.candidates.isEmpty()) {
                            item("search-empty") { SearchMessage(androidLabel("globalSearch.empty", "見つかりませんでした。"), colors) }
                        } else item("search-footer") {
                            Box(Modifier.padding(horizontal = SearchDesign.inset)) { SearchFooter(state, colors, dispatch) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun directoryLabel(directory: SearchDirectory): String = when (directory) {
    SearchDirectory.Channels -> androidLabel("android.search.channels", "チャンネル")
    SearchDirectory.Users -> androidLabel("android.search.users", "ユーザー")
}

@Composable
private fun searchTypeLabel(type: GlobalSearchType): String = androidLabel(type.labelKey, when (type) {
    GlobalSearchType.All -> "すべて"
    GlobalSearchType.Messages -> "メッセージ"
    GlobalSearchType.Files -> "ファイル"
})

@Composable
private fun SearchScopes(
    state: SearchScreenState, colors: AndroidColors, scroll: ScrollState, dispatch: (AndroidUiAction) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().testTag("search-scopes").horizontalScroll(scroll)
            .padding(horizontal = SearchDesign.inset).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(SearchDesign.scopeGap),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SearchScopeChip(searchTypeLabel(GlobalSearchType.All),
            state.directory == null && state.type == GlobalSearchType.All, colors, "all", state.scopeReveal) {
            dispatch(AndroidUiAction.SelectSearchType(GlobalSearchType.All))
        }
        if (!state.awaitingSession) SearchDirectory.entries.forEach { directory ->
            SearchScopeChip(directoryLabel(directory), state.directory == directory, colors, directory.name.lowercase(), state.scopeReveal) {
                dispatch(AndroidUiAction.SelectSearchDirectory(directory))
            }
        }
        SearchScopeChip(searchTypeLabel(GlobalSearchType.Messages),
            state.directory == null && state.type == GlobalSearchType.Messages, colors, "messages", state.scopeReveal) {
            dispatch(AndroidUiAction.SelectSearchType(GlobalSearchType.Messages))
        }
        SearchScopeChip(searchTypeLabel(GlobalSearchType.Files),
            state.directory == null && state.type == GlobalSearchType.Files, colors, "files", state.scopeReveal) {
            dispatch(AndroidUiAction.SelectSearchType(GlobalSearchType.Files))
        }
    }
}

@Composable
private fun SearchScopeChip(
    label: String, selected: Boolean, colors: AndroidColors, tag: String, scopeReveal: Int, click: () -> Unit,
) {
    val shape = if (selected) CircleShape else SearchDesign.scopeShape
    val bringIntoView = remember { BringIntoViewRequester() }
    LaunchedEffect(selected, scopeReveal) { if (selected) bringIntoView.bringIntoView() }
    Box(
        Modifier.bringIntoViewRequester(bringIntoView).heightIn(min = AndroidControlSize.target).widthIn(min = AndroidControlSize.target)
            .clip(shape).selectable(selected, role = Role.Tab, onClick = click).testTag("search-scope-$tag"),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.heightIn(min = SearchDesign.scopeHeight)
            .background(if (selected) colors.headerLight else colors.inputSurface, shape)
            .padding(horizontal = SearchDesign.scopeInset, vertical = SearchDesign.gap),
            contentAlignment = Alignment.Center) {
            Text(label, color = colors.foreground, fontSize = SearchDesign.scopeText,
                fontWeight = if (selected) AndroidWeights.emphasis else AndroidWeights.label)
        }
    }
}

@Composable
private fun SearchHeading(text: String, colors: AndroidColors) {
    Text(text, Modifier.padding(horizontal = SearchDesign.inset, vertical = SearchDesign.gap).semantics { heading() },
        color = colors.foreground, fontWeight = AndroidWeights.emphasis)
}

@Composable
private fun SearchChoice(title: String, detail: String?, icon: UiIcon, colors: AndroidColors, click: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target).clickable(role = Role.Button, onClick = click)
            .padding(horizontal = SearchDesign.inset, vertical = SearchDesign.rowVerticalInset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(SearchDesign.gap),
    ) {
        Box(Modifier.size(SearchDesign.tileSize).background(colors.quietSurface, SearchDesign.tileShape),
            contentAlignment = Alignment.Center) {
            UiGlyph(icon, colors.foreground, AndroidControlSize.icon)
        }
        Column(Modifier.weight(1f)) {
            Text(title, color = colors.foreground, fontSize = entryTextSize, fontWeight = AndroidWeights.label,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            detail?.let { Text(it, color = colors.secondary, fontSize = metadataTextSize) }
        }
        UiGlyph(UiIcon.Next, colors.secondary, AndroidControlSize.inlineIcon)
    }
}

@Composable
private fun SearchField(text: String, colors: AndroidColors, submit: () -> Unit, change: (String) -> Unit) {
    val focus = remember { FocusRequester() }
    // Returning from an opened result keeps the words and should not reopen the keyboard.
    val focusOnOpen = remember { text.isEmpty() }
    LaunchedEffect(Unit) { if (focusOnOpen) runCatching { focus.requestFocus() } }
    val placeholder = androidLabel("android.search.workspaceHint", "ワークスペースを検索")
    SearchInput(text, change, placeholder, colors, Modifier.focusRequester(focus).testTag("global-search-field"), submit, global = true)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SearchResult(
    item: SearchResultItem, colors: AndroidColors, highlight: EntryHighlight, open: () -> Unit, openMedia: () -> Unit,
) {
    val thread = androidLabel("globalSearch.inThread", "スレッドの返信")
    val destination = listOfNotNull(item.destination, thread.takeIf { item.inThread }).joinToString(" · ")
    Row(
        Modifier.fillMaxWidth().testTag("global-search-result")
            .clickable(role = Role.Button, onClick = open)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = SearchDesign.inset, vertical = SearchDesign.rowVerticalInset),
        horizontalArrangement = Arrangement.spacedBy(SearchDesign.gap),
    ) {
        TimelineAvatar(item.author, item.avatar, colors)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (destination.isNotBlank()) {
                Row(horizontalArrangement = Arrangement.spacedBy(SearchDesign.gap), verticalAlignment = Alignment.CenterVertically) {
                    UiGlyph(if (item.dm) UiIcon.Person else UiIcon.ChannelHash, colors.secondary,
                        iconSize = AndroidControlSize.metadataIcon)
                    Text(destination, color = colors.foreground, fontWeight = AndroidWeights.emphasis,
                        fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(SearchDesign.gap), verticalArrangement = Arrangement.Center) {
                Text(item.author, color = colors.foreground, fontWeight = AndroidWeights.entryAuthor,
                    fontSize = entryTextSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(item.time, Modifier.align(Alignment.CenterVertically), color = colors.secondary, fontSize = metadataTextSize)
            }
            if (item.file) Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                UiGlyph(UiIcon.Attach, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
                val name = remember(item.body, highlight) { buildAnnotatedString { appendHighlighted(item.body, highlight) } }
                Text(name, Modifier.weight(1f, fill = false), color = colors.foreground, fontSize = entryTextSize,
                    fontWeight = AndroidWeights.label, maxLines = 2, overflow = TextOverflow.Ellipsis)
                item.fileSize?.let { Text(it, color = colors.secondary, fontSize = 12.sp, maxLines = 1) }
            } else {
                // The snippet is MFM like Web's result row; only its text parts are marked.
                // URLs stay text. Channel links in the snippet still use the shared channel-link resolver.
                EntryBody(item.body, colors.foreground, entryTextSize, item.emoji, maxLines = 3, highlight = highlight,
                    lineHeight = 23.sp, links = false, mentionColors = colors)
            }
            item.media?.let { media -> TimelineMediaGroup(listOf(media), colors, apub = false, showSensitiveToggle = false) { openMedia() } }
            item.linkCard?.let { EntryCards(listOf(it.copy(url = null)), colors) }
        }
    }
}

@Composable
private fun SearchFooter(state: SearchScreenState, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit) {
    val month = state.searchedUntil.orEmpty()
    Column(
        Modifier.fillMaxWidth().padding(vertical = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (state.results.isEmpty() && state.canLoadOlder) Text(
            androidLabel("globalSearch.emptyOlder", "{{month}} までに見つかりませんでした。さらに古い期間を検索できます。")
                .replace("{{month}}", month),
            color = colors.foreground, textAlign = TextAlign.Center,
        )
        when {
            state.error -> {
                Text(androidLabel("globalSearch.loadError", "検索できませんでした。"), color = colors.secondary, fontSize = 13.sp)
                TextAction(androidLabel("globalSearch.retry", "再試行"), colors, style = TextActionStyle.Neutral, icon = UiIcon.Refresh) {
                    dispatch(AndroidUiAction.RetrySearch)
                }
            }
            state.canLoadOlder -> {
                if (month.isNotEmpty() && state.results.isNotEmpty()) Text(
                    androidLabel("globalSearch.searchedUntil", "{{month}} まで検索しました").replace("{{month}}", month),
                    color = colors.secondary, fontSize = 13.sp,
                )
                if (state.loadingOlder) SearchLoading(colors)
                else TextAction(androidLabel("globalSearch.searchOlder", "さらに古い結果を検索"), colors,
                    style = TextActionStyle.Neutral, icon = UiIcon.Search) { dispatch(AndroidUiAction.LoadOlderResults) }
            }
            month.isNotEmpty() && state.results.isNotEmpty() -> Text(
                androidLabel("globalSearch.searchedUntil", "{{month}} まで検索しました").replace("{{month}}", month),
                color = colors.secondary, fontSize = 13.sp,
            )
        }
    }
}

@Composable
private fun SearchLoading(colors: AndroidColors, modifier: Modifier = Modifier) {
    Row(
        modifier.heightIn(min = AndroidControlSize.target).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(Modifier.size(20.dp), color = colors.secondary, strokeWidth = 2.dp)
        Text(androidLabel("globalSearch.loading", "検索中…"), color = colors.secondary)
    }
}

@Composable
private fun SearchMessage(text: String, colors: AndroidColors, action: (@Composable () -> Unit)? = null) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = SearchDesign.inset, vertical = SearchDesign.sectionGap)
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(text, color = colors.secondary, textAlign = TextAlign.Center)
        action?.invoke()
    }
}

@Composable
private fun problemText(problem: SearchQueryProblem): String = when (problem) {
    SearchQueryProblem.TooManyTerms -> androidLabel("globalSearch.tooManyTerms", "検索できる語は {{max}} 個までです。語を減らしてください。")
    SearchQueryProblem.TermTooLong -> androidLabel("globalSearch.termTooLong", "1 つの語は {{max}} 文字までです。語を短くしてください。")
}.replace("{{max}}", problem.max.toString())
