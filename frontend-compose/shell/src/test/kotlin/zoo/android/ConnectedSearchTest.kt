package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertEquals
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.serialization.json.JsonArray
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.GlobalSearchType
import zoo.Platform
import zoo.Repository
import zoo.Row
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.TopPage
import zoo.globalSearchRoute
import zoo.obj
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ConnectedSearchTest {
    @get:Rule val ui = createEmptyComposeRule()
    private lateinit var controller: ActivityController<ComponentActivity>
    private val activity get() = controller.get()

    @Before fun launchActivity() {
        controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    @After fun destroyActivity() {
        controller.pause().stop().destroy()
    }

    private val account = obj("id" to "me", "user_name" to "me")
    private val sender = obj("id" to "haru", "user_name" to "haru", "display_name" to "春野")
    private val field get() = ui.onNodeWithTag("global-search-field")

    // 候補の絞り込みと並べ替えは Compose の時計とは別の Default で進む。
    private fun awaitCandidate(matcher: SemanticsMatcher): SemanticsNodeInteraction {
        ui.waitUntil(5_000) { ui.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty() }
        return ui.onNode(matcher).assertIsDisplayed()
    }

    @Test
    fun submittingTheSameQueryKeepsTheResultUntilAnEmptyPageIsReady() {
        val requested = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var count = 0
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/search") awaitCancellation()
            val items = if (++count == 1) {
                listOf(obj("id" to "m", "kind" to "message", "channel_id" to "team",
                    "user_id" to "haru", "snippet" to "昨日の会議", "created_at" to "2026-11-21T12:05:00Z"))
            } else {
                requested.complete(Unit)
                release.await()
                emptyList()
            }
            respond(obj("items" to JsonArray(items), "searched_until" to if (count == 1) "2025-12" else null)
                .toString(), headers = headersOf("content-type", "application/json"))
        })
        Window(http, channels = listOf(channel("team", "開発")), path = "/search?q=会議&type=messages").use { window ->
            activity.setContent { window.Content() }
            val result = awaitCandidate(hasText("昨日の会議"))
            val month = ui.onNodeWithText("2025-12", substring = true).assertIsDisplayed()
            val top = result.fetchSemanticsNode().boundsInRoot.top
            field.performImeAction()
            ui.waitUntil(5_000) { requested.isCompleted }
            assertEquals(top, result.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top)
            month.assertIsDisplayed()
            release.complete(Unit)
            awaitCandidate(hasText("見つかりませんでした。"))
            result.assertDoesNotExist()
            month.assertDoesNotExist()
            assertEquals(2, count)
        }
    }

    @Test
    fun hidingSearchCancelsThePendingPageAndResumesOnlyTheCurrentWindow() {
        val requests = ConcurrentLinkedQueue<String>()
        val released = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/search") awaitCancellation()
            val term = request.url.parameters["q"].orEmpty()
            requests.add(term)
            if (requests.size == 1) {
                try { awaitCancellation() } finally { released.complete(Unit) }
            }
            val item = obj("id" to "m", "kind" to "message", "channel_id" to "team",
                "user_id" to "haru", "snippet" to "復帰後の結果", "created_at" to "2026-11-21T12:05:00Z")
            respond(obj("items" to JsonArray(listOf(item))).toString(), headers = headersOf("content-type", "application/json"))
        })
        Window(http, channels = listOf(channel("team", "開発")), path = "/search?q=再開&type=messages").use { window ->
            activity.setContent { window.Content() }
            ui.waitUntil(5_000) { requests.size == 1 }
            ui.runOnIdle { window.navigation.visible = false }
            ui.waitForIdle()
            ui.waitUntil(5_000) { released.isCompleted }
            ui.runOnIdle { window.navigation.replace("/search?q=別の語&type=messages") }
            ui.runOnIdle { assertEquals(listOf("再開"), requests.toList()) }
            ui.runOnIdle { window.navigation.visible = true }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("復帰後の結果").fetchSemanticsNodes().isNotEmpty() }
            field.assertTextContains("別の語")
            assertEquals(listOf("再開", "別の語"), requests.toList())
        }
    }

    @Test
    fun hidingTheUserDirectoryKeepsTheUnsubmittedInputAndDoesNotRunFullTextSearch() {
        val requests = ConcurrentLinkedQueue<String>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath == "/api/search") requests.add(request.url.parameters["q"].orEmpty())
            awaitCancellation()
        })
        Window(http).use { window ->
            activity.setContent { window.Content() }
            ui.onNodeWithTag("search-scope-users").performScrollTo().performClick()
            field.performTextInput("@haru ")
            val candidate = hasText("春野") and hasText("ユーザー · @haru")
            awaitCandidate(candidate)
            ui.runOnIdle { window.navigation.visible = false }
            ui.mainClock.advanceTimeBy(500)
            ui.runOnIdle { window.navigation.visible = true }
            ui.mainClock.advanceTimeBy(500)
            awaitCandidate(candidate)
            field.assertTextContains("@haru ")
            assertEquals(emptyList(), requests.toList())
        }
    }

    @Test
    fun resetClearsOnlyTheFiltersAndRunsOneSearch() {
        val queries = ConcurrentLinkedQueue<Pair<String?, String?>>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/search") awaitCancellation()
            val params = request.url.parameters
            queries.add(params["q"] to params["user_id"])
            respond("""{"items":[]}""", headers = headersOf("content-type", "application/json"))
        })
        Window(http, path = "/search?q=会議&type=messages&from=haru").use { window ->
            activity.setContent { window.Content() }
            ui.waitUntil(5_000) { queries.isNotEmpty() }
            val reset = ui.onNodeWithText("条件をリセット")
            reset.performScrollTo().assertIsDisplayed().assertTouchHeightIsEqualTo(48.dp)
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
                .performTouchInput { click(center.copy(y = center.y - 23.dp.toPx())) }
            ui.waitUntil(5_000) { queries.size >= 2 }
            reset.assertDoesNotExist()
            assertEquals(listOf("会議" to "haru", "会議" to null), queries.toList())
            ui.runOnIdle {
                val route = checkNotNull(globalSearchRoute(window.navigation.current.path))
                assertEquals(GlobalSearchType.Messages, route.type)
                check(!route.filters.active)
            }
        }
    }

    @Test
    fun historyRestoresTheRequestAndBackRestoresTheScrolledResults() {
        val queries = ConcurrentLinkedQueue<Pair<String?, String?>>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/search") awaitCancellation()
            val params = request.url.parameters
            queries.add(params["q"] to params["user_id"])
            val hits = (1..18).map {
                obj("id" to "m$it", "kind" to "message", "channel_id" to "team", "channel_name" to "開発",
                    "user_id" to "haru", "snippet" to "検索結果 $it", "created_at" to "2026-11-21T12:05:00Z")
            }
            respond(obj("items" to JsonArray(hits)).toString(), headers = headersOf("content-type", "application/json"))
        })
        val team = channel("team", "開発")
        Window(http, channels = listOf(team), path = "/search?q=会議&type=messages&from=haru").use { first ->
            Window(http, userId = "other", channels = listOf(team)).use { other ->
                var active by mutableStateOf(first)
                activity.setContent { active.Content() }

                ui.waitUntil(5_000) { queries.contains("会議" to "haru") }
                field.performImeAction()
                ui.runOnIdle { first.navigation.replace("/search?type=messages&from=other") }
                ui.onNode(hasText("会議") and hasText("メッセージ")).performClick()

                val list = ui.onNodeWithTag("global-search-results")
                ui.waitUntil(5_000) { ui.onAllNodesWithTag("global-search-result").fetchSemanticsNodes().isNotEmpty() }
                list.performScrollToNode(hasText("検索結果 18"))
                val result = ui.onNodeWithText("検索結果 18")
                val top = result.fetchSemanticsNode().boundsInRoot.top
                result.performClick()
                ui.runOnIdle { assertEquals("team", first.navigation.channelId) }
                ui.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
                result.assertIsDisplayed()
                assertEquals(top, result.fetchSemanticsNode().boundsInRoot.top)
                ui.runOnIdle {
                    val route = globalSearchRoute(first.navigation.current.path)
                    assertEquals("会議", route?.query)
                    assertEquals("messages", route?.type?.value)
                    assertEquals(listOf("haru"), route?.filters?.from)
                }
                assertEquals("会議" to "haru", queries.last())

                field.performTextClearance()
                ui.onNode(hasText("会議") and hasText("メッセージ")).assertIsDisplayed()
                ui.runOnIdle { active = other }
                ui.onNodeWithText("最近の検索").assertDoesNotExist()
                ui.runOnIdle { active = first }
                // 同じアカウントでも画面を切り替えて接続を組み直した場合は引き継がない。
                ui.onNodeWithText("最近の検索").assertDoesNotExist()
                field.performTextInput("資料")
                field.performImeAction()
                field.performTextClearance()
                ui.onNodeWithText("履歴を消去").performClick()
                ui.onNodeWithText("最近の検索").assertDoesNotExist()
                ui.runOnIdle { first.navigation.navigate("/"); first.navigation.navigate("/search") }
                ui.onNodeWithText("資料").assertDoesNotExist()
            }
        }
    }

    @Test
    fun exactChannelWinsAndRevocationRejectsThePreviouslyRenderedAction() {
        val http = HttpClient(MockEngine { awaitCancellation() })
        val exact = channel("exact", "zoo", privateChannel = true)
        val partials = (1..23).map { channel("partial-$it", "a-${it.toString().padStart(2, '0')}-zoo") }
        val encrypted = (1..35).map {
            obj("id" to "encrypted-$it", "channel_name" to "0-$it-zoo", "encrypted" to true)
        }
        Window(http, channels = partials + exact + encrypted,
            members = listOf(obj("id" to "member", "channel_id" to "exact", "user_id" to "me"))).use { window ->
            activity.setContent { window.Content() }
            field.performTextInput("#zoo")
            val exactMatch = hasText("zoo") and hasText("チャンネル")
            awaitCandidate(exactMatch)
            ui.onNodeWithText("a-03-zoo").assertDoesNotExist()
            ui.onNodeWithTag("search-scope-channels").performClick()
            val result = awaitCandidate(exactMatch)
            val staleClick = result.fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            runBlocking { window.session.repo.invalidateChannel("exact") }
            ui.runOnIdle {
                assertEquals("exact", window.session.repo.members.rows.value.single().text("channel_id"))
                staleClick()
                assertEquals(null, window.navigation.channelId)
            }
            result.assertDoesNotExist()
            awaitCandidate(hasText("a-03-zoo"))
        }
    }

    @Test
    fun exactUserCanOpenWhileTheSyncedDirectoryIsBeingReplaced() {
        val replace = CompletableDeferred<Unit>()
        val others = (1..23).map { obj("id" to "person-$it", "user_name" to "a-${it.toString().padStart(2, '0')}-haru") }
        val users = listOf(account, sender) + others
        val dispatcher = StandardTestDispatcher()
        val http = HttpClient(MockEngine) {
            engine {
                this.dispatcher = dispatcher
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/users") awaitCancellation()
                    when {
                        request.url.parameters["handle"] == "new" -> awaitCancellation()
                        request.url.parameters["live_sse"] == "true" || request.url.parameters["live"] == "true" -> {
                            replace.await()
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                        }
                        replace.isCompleted -> awaitCancellation()
                        else -> {
                            val inserts = users.joinToString(",") {
                                """{"key":"${it.text("id")}","value":$it,"headers":{"operation":"insert"}}"""
                            }
                            respond("""[$inserts,{"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                                "content-type" to listOf("application/json"), "electric-handle" to listOf("old"),
                                "electric-offset" to listOf("1_0"), "electric-cursor" to listOf("old"),
                                "electric-schema" to listOf("{}"),
                            ))
                        }
                    }
                }
            }
        }
        Window(http, users = users, synchronize = true, dispatcher = dispatcher).use { window ->
            dispatcher.scheduler.runCurrent()
            activity.setContent { window.Content() }
            field.performTextInput("@haru")
            val exactMatch = hasText("春野") and hasText("ユーザー · @haru")
            awaitCandidate(exactMatch)
            ui.onNodeWithText("a-03-haru").assertDoesNotExist()
            ui.onNodeWithTag("search-scope-users").performScrollTo().performClick()
            replace.complete(Unit)
            dispatcher.scheduler.runCurrent()
            assertEquals(emptyList(), window.session.repo.users.rows.value)
            val candidate = awaitCandidate(exactMatch).performClick()
            candidate.assertDoesNotExist()
            ui.onNodeWithText("春野").assertIsDisplayed()
        }
    }

    @Test
    fun openingAnImageRecordsTheSearchWithoutSubmittingTheField() {
        HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/search") awaitCancellation()
            respond("""{"items":[{"id":"image","kind":"file","channel_id":"team","channel_name":"開発","message_id":"00000000-0000-0000-0000-000000000001",
                "user_id":"haru","file_name":"図面.png","content_type":"image/png"}]}""",
                headers = headersOf("content-type", "application/json"))
        }).use { http ->
            Window(http, channels = listOf(channel("team", "開発")), path = "/search?q=図面&type=files").use { window ->
                activity.setContent { window.Content() }
                val thumbnail = hasClickAction() and hasAnyDescendant(hasText("図面.png")) and !hasTestTag("global-search-result")
                ui.waitUntil(5_000) { ui.onAllNodes(thumbnail, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
                ui.onNode(thumbnail, useUnmergedTree = true).performScrollTo()
                    .performSemanticsAction(SemanticsActions.OnClick)
                ui.onNodeWithTag("timeline-image-viewer").assertExists()
                val close = ui.onNode(hasAnyAncestor(hasTestTag("timeline-image-viewer")) and
                    SemanticsMatcher.keyIsDefined(SemanticsActions.CustomActions), useUnmergedTree = true)
                    .fetchSemanticsNode().config[SemanticsActions.CustomActions].single { it.label == "閉じる" }
                ui.runOnIdle { check(close.action()) }
                field.performTextClearance()
                ui.onNode(hasText("図面") and hasText("ファイル")).assertIsDisplayed()
            }
        }
    }

    @Test
    fun searchShowsGuidanceWhileTheSessionIsRestoredOrRetried() {
        var restoring by mutableStateOf(true)
        var text by mutableStateOf("")
        val homeScroll = HomeScrollState()
        activity.setContent {
            SignInRoute(false, "ja", restoring, null, TopPage.Search, {}, null, { action ->
                if (action is AndroidUiAction.SearchMessages) text = action.text
            }, InputState(), emptyList(), text, GlobalSearchType.All, emptyMap(), {},
                "", homeScroll, null, null, {}, "", { _, _ -> })
        }
        field.performTextInput("図面")
        val prompt = ui.onNodeWithText("検索する語を入力してください。", substring = true)
        prompt.assertIsDisplayed()
        ui.runOnIdle { restoring = false }
        prompt.assertIsDisplayed()
        field.assertTextContains("図面")
    }

    private fun channel(id: String, name: String, privateChannel: Boolean = false) =
        obj("id" to id, "channel_name" to name, "is_private" to privateChannel)

    private inner class Window(
        http: HttpClient,
        userId: String = "me",
        channels: List<Row> = emptyList(),
        members: List<Row> = emptyList(),
        users: List<Row> = listOf(if (userId == "me") account else obj("id" to userId, "user_name" to userId), sender),
        synchronize: Boolean = false,
        path: String = "/search",
        dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    ) : AutoCloseable {
        private val scope = CoroutineScope(SupervisorJob() + dispatcher)
        private val config = zoo.Config("https://search.test", "/api/shapes", userId, false)
        private val platform = testAndroidPlatform(activity, http, config)
        private val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        private val repo = Repository(config, transport, http, scope, synchronize = synchronize,
            initialChannels = channels, initialUsers = users, initialMembers = members)
        val session = Session(repo, scope, platform.env)
        val navigation = NavigationHistory(path)
        private val phone = AndroidPhoneHost(activity, session, http) {}
        private val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        private val home = HomeScrollState()
        private val share = ShareDestinationListState()

        @androidx.compose.runtime.Composable
        fun Content() {
            SessionTranslation(session) {
                ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    navigation = navigation, homeScroll = home, shareList = share)
            }
        }

        override fun close() {
            phone.close()
            scope.cancel()
        }
    }
}
