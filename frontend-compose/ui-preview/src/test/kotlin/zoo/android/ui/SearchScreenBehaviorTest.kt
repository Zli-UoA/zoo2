package zoo.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.GlobalSearchType
import zoo.SearchQueryProblem

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SearchScreenBehaviorTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val results = (1..12).map { SearchResultItem("message:m$it", "はる", "会議の結果 $it", "11/21 12:05", "開発") }

    private fun search(query: String, items: List<SearchResultItem> = results, canLoadOlder: Boolean = false) =
        AndroidScreen.Search(SearchScreenState(query, query, GlobalSearchType.All, items, loaded = true,
            canLoadOlder = canLoadOlder, searchedUntil = "2025-12"))

    private fun show(initial: AndroidScreen, actions: MutableList<AndroidUiAction> = mutableListOf()): (AndroidScreen) -> Unit {
        var screen by mutableStateOf(initial)
        ui.setContent { AndroidScreens(screen, dark = false, foreground = true, dispatch = { actions += it }, language = "ja") { _, _ -> } }
        return { next -> ui.runOnIdle { screen = next } }
    }

    @Test
    fun searchKeepsTheQueryWithoutReopeningTheImeWhenThePageIsReactivated() {
        var input by mutableStateOf("")
        var showingProfile by mutableStateOf(false)
        val author = AndroidScreen.Profile("Author", "", emptyList(), parent = TopPage.Search)
        ui.setContent {
            val matches = SearchScreenState(input, input, GlobalSearchType.All, directory = SearchDirectory.Users,
                candidates = listOf(SearchCandidate("author", SearchDirectory.Users, "Author", "@author")))
            AndroidScreens(if (showingProfile) author else AndroidScreen.Search(matches), false, true, dispatch = { action ->
                when (action) {
                    is AndroidUiAction.SearchMessages -> input = action.text
                    is AndroidUiAction.OpenSearchCandidate -> showingProfile = true
                    else -> Unit
                }
            }) { _, _ -> }
        }
        val field = ui.onNodeWithTag("global-search-field")
        field.assertIsFocused().performTextInput("会議")
        val candidate = ui.onNodeWithText("Author").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        try {
            candidate.performClick()
            ui.mainClock.advanceTimeBy(48)
            ui.runOnIdle { showingProfile = false }
            ui.mainClock.advanceTimeBy(300)
            field.assertIsNotFocused().assertTextContains("会議")
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun shortenedSnippetKeepsItsInlineFormula() {
        val body = """01234567890123456789 needle \(x^2\)"""
        show(search("needle", listOf(results.first().copy(body = body))))
        val layouts = mutableListOf<TextLayoutResult>()
        ui.onNodeWithText("…", substring = true, useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        check(layouts.single().placeholderRects.singleOrNull() != null)
    }

    @Test
    fun returningFromAResultKeepsTheListPositionAndOtherWordsStartAtTheTop() {
        val set = show(search("会議"))
        ui.onNodeWithTag("global-search-results").performScrollToNode(hasText("会議の結果 12"))
        val confirmed = search("会議")
        set(AndroidScreen.Search(confirmed.state.copy(text = "会議a")))
        ui.onNodeWithText("会議の結果 12").assertDoesNotExist()
        set(confirmed)
        ui.onNodeWithText("会議の結果 12").assertIsDisplayed()
        set(AndroidScreen.Conversation("dev", "開発", "", emptyList(), InputState()))
        set(confirmed)
        ui.onNodeWithText("会議の結果 12").assertIsDisplayed()
        ui.onNodeWithText("会議の結果 1").assertIsNotDisplayed()
        set(search("資料"))
        ui.onNodeWithText("会議の結果 1").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h760dp-xhdpi")
    fun historyRunsAQueryAndDirectoryCandidatesAreAccessible() {
        RuntimeEnvironment.setFontScale(1.5f)
        val actions = mutableListOf<AndroidUiAction>()
        val recent = RecentSearch("会議", GlobalSearchType.Files)
        val initial = search("", emptyList()).state.copy(recent = listOf(recent))
        val set = show(AndroidScreen.Search(initial), actions)
        ui.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading) and hasText("最近の検索")).assertIsDisplayed()
        ui.onNode(hasText("会議") and hasText("ファイル")).assertHeightIsAtLeast(48.dp).performClick()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.RepeatSearch(recent)) }
        val files = initial.copy(type = GlobalSearchType.Files, scopeReveal = 1)
        set(AndroidScreen.Search(files))
        ui.onNodeWithTag("search-scope-files").assertIsSelected().assertIsDisplayed()
        ui.onNodeWithTag("search-scope-all").performScrollTo()
        ui.onNodeWithTag("search-scope-files").assertIsNotDisplayed()
        ui.onNodeWithText("会議").performClick()
        set(AndroidScreen.Search(files.copy(text = "会議", query = "会議", scopeReveal = 2)))
        ui.onNodeWithTag("search-scope-files").assertIsSelected().assertIsDisplayed()
        set(AndroidScreen.Search(initial))
        ui.onNodeWithText("履歴を消去").performClick()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.ClearRecentSearches) }

        val field = ui.onNodeWithTag("global-search-field")
        field.performTextInput("会議")
        ui.runOnIdle { check(actions.last() == AndroidUiAction.SearchMessages("会議")) }
        field.performImeAction()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.SubmitSearch) }

        ui.onNodeWithTag("search-scope-users").performScrollTo().assertIsNotSelected().assertHasClickAction().performClick()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.SelectSearchDirectory(SearchDirectory.Users)) }
        set(AndroidScreen.Search(initial.copy(
            text = "会議", directory = SearchDirectory.Users,
            candidates = listOf(SearchCandidate("haru", SearchDirectory.Users, "会議担当", "@haru")),
        )))
        ui.onNodeWithTag("search-scope-users").assertIsSelected()
        ui.onNode(hasText("会議担当") and hasText("ユーザー · @haru"))
            .assertHeightIsAtLeast(48.dp).performClick()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.OpenSearchCandidate(SearchDirectory.Users, "haru")) }
        ui.onNodeWithTag("search-scope-files").performScrollTo().assertIsDisplayed().performClick()
        ui.runOnIdle { check(actions.last() == AndroidUiAction.SelectSearchType(GlobalSearchType.Files)) }
    }

    @Test
    fun wordsTheServerRejectsExplainTheLimitWithoutRetry() {
        show(AndroidScreen.Search(SearchScreenState("a b c d e f", "a b c d e f", GlobalSearchType.All,
            problem = SearchQueryProblem.TooManyTerms)))
        ui.onNodeWithText("検索できる語は 5 個までです。語を減らしてください。").assertIsDisplayed()
        ui.onAllNodesWithText("再試行").assertCountEquals(0)
    }
}
