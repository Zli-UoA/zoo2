package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class FeedBindingTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun fastHomeResponseKeepsOnlyRemainingEntriesUntilTheirReplacementIsReady() = checkHomeHandoff("/home") { frames ->
        assertEquals(listOf(listOf("p")), frames.map { posts -> posts.map { it.entryKey } }.distinct())
    }

    @Test fun returningFromAnotherTabDoesNotReplayStartupPosts() = checkHomeHandoff("/settings") { frames ->
        assertEquals(listOf("朝の散歩（編集済み）"), frames.flatten().map { it.body }.distinct())
    }

    private fun checkHomeHandoff(firstRoute: String, checkFrames: (List<List<TimelineItem>>) -> Unit) = runTest {
        val row = obj("id" to "p", "content" to "朝の散歩", "user_id" to "me", "visibility" to "public")
        val repost = obj("post" to row, "display" to obj("entry_id" to "repost:p"))
        var response = """[{"id":"p","user_id":"me","content":"朝の散歩（編集済み）","visibility":"public"}]"""
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/home") awaitCancellation()
            respond(response)
        })
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val config = zoo.Config("https://fast.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        val saved = SavedHomeDisplay("home", SavedHome("home", listOf(row, repost)), emptyMap()).apply {
            val post = TimelineItem("p", "me", "朝の散歩", "")
            present(platform.env.locale, listOf(post, post.copy(entryKey = "repost:p")))
        }
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val phone = AndroidPhoneHost(controller.get(), session, http) {}
        val navigation = NavigationHistory(firstRoute)
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = saved.home, navigation = navigation)
        try {
            state.feed.home.refresh(retain = true)
            state.feed.home.awaitUpdate()
            assertEquals("朝の散歩（編集済み）", state.feed.home.posts.single().text("content"))
            val frames = mutableListOf<List<TimelineItem>>()
            controller.get().setContent {
                val route = navigation.current.path
                val feed = rememberFeedBinding(session, state, platform, platform.env, route, emptyMap(), topPage(route),
                    null, { FeedOptions() }, HomeStartup({}, null), active = true, covered = false, openZap = {},
                    savedHomeDisplay = saved)
                val posts = (feed.screen as? AndroidScreen.Home)?.posts
                if (posts != null) SideEffect { frames += posts }
            }
            if (firstRoute != "/home") ui.runOnIdle { navigation.navigate("/home") }
            ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull()?.singleOrNull()?.body == "朝の散歩（編集済み）" }
            checkFrames(frames)
            response = "[]"
            state.feed.home.refresh(retain = true)
            state.feed.home.awaitUpdate()
            ui.runOnIdle { assertTrue(frames.last().isEmpty()) }
        } finally {
            controller.pause().stop().destroy()
            state.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun oldVisitAndRemovedRowsCannotEditOrSendIntoTheNextComposer() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        platform.online(false)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val phone = AndroidPhoneHost(controller.get(), session, http) {}
        val parent = obj("id" to "parent", "content" to "original", "user_id" to "other", "visibility" to "public")
        val source = obj("id" to "reply", "user_id" to "me", "visibility" to "public", "content" to "mine",
            "parent_id" to "parent", "parent" to parent)
        val saved = SavedHome("home", listOf(source))
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = saved)
        session.cacheHomeDetail("post:parent", listOf(obj("post" to parent, "display" to obj("reposted" to true))))
        lateinit var send: (AndroidUiAction) -> Unit
        var shown: AndroidScreen? = null
        try {
            controller.get().setContent {
                val startup = rememberHomeStartup(state, session, platform, saved, null,
                    homeOpen = state.overlay == null, uncovered = true,
                    visible = platform.env.visible, online = platform.env.online, previewService = "")
                val feed = rememberFeedBinding(session, state, platform, platform.env, "/home", emptyMap(), TopPage.Home,
                    null, { FeedOptions() }, startup, active = true, covered = false, openZap = {})
                val screen = checkNotNull(feed.screen)
                val dispatch = feed.dispatcher { action ->
                    state.dispatch(action, screen, null, emptyList(), null, null) {}
                }
                SideEffect {
                    send = dispatch
                    shown = screen
                }
            }
            ui.waitUntil(5000) { (shown as? AndroidScreen.Home)?.posts?.size == 1 }
            val mine = (shown as AndroidScreen.Home).posts.single()
            assertTrue(mine.editable, "own post is editable")
            assertTrue(session.env.visible && state.navigation.visible)
            val other = assertNotNull(mine.replyTo?.post)
            assertTrue(other.reposted == true)
            ui.runOnIdle {
                send(AndroidUiAction.ActOnEntry(other.copy(editable = true), EntryOperation.Edit))
                assertNull(state.editing)
                send(AndroidUiAction.ActOnEntry(mine, EntryOperation.Edit))
                assertEquals("edit-entry", state.overlay)
            }
            ui.waitForIdle()
            assertIs<AndroidScreen.EditEntry>(shown)
            val old = send
            ui.runOnIdle {
                send(AndroidUiAction.TextChanged("changed"))
                assertEquals("changed", state.editDraft)
                state.finishEditing()
                old(AndroidUiAction.TextChanged("late"))
            }
            ui.waitForIdle()
            assertIs<AndroidScreen.Home>(shown)
            ui.runOnIdle {
                state.feed.home.remove("reply")
                send(AndroidUiAction.ActOnEntry(mine, EntryOperation.Edit))
                assertNull(state.editing)
                send(AndroidUiAction.ComposePost)
            }
            ui.waitForIdle()
            assertIs<AndroidScreen.NewPost>(shown)
            ui.runOnIdle {
                send(AndroidUiAction.TextChanged("new draft"))
                old(AndroidUiAction.TextChanged("old editor"))
                old(AndroidUiAction.UseInputTool(InputTool.Send))
                assertEquals("new draft", state.composer.postDraft)
                platform.visible(false)
                session.update(platform.env)
                send(AndroidUiAction.TextChanged("hidden"))
                assertEquals("new draft", state.composer.postDraft)
            }
            ui.waitForIdle()
            ui.runOnIdle {
                platform.visible(true)
                session.update(platform.env)
            }
            ui.waitForIdle()
            assertEquals("new draft", assertIs<AndroidScreen.NewPost>(shown).input.text)
        } finally {
            controller.pause().stop().destroy()
            state.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun hiddenTimelineCancelsItsReadAndRejectsTheOldResponseOnRevisit() = runTest {
        val started = CompletableDeferred<Unit>()
        val old = CompletableDeferred<Unit>()
        var gets = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/home") awaitCancellation()
                if (++gets == 1) {
                    started.complete(Unit)
                    withContext(NonCancellable) { old.await() }
                    respond("""[{"id":"old"}]""")
                } else respond("""[{"id":"new"}]""")
            }
        }))
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val config = zoo.Config("https://timeline.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val page = HomeTimeline(session, backgroundScope)
        try {
            page.refresh()
            started.await()
            page.setActive(false)
            page.refresh()
            runCurrent()
            assertEquals(1, gets)
            assertFalse(page.updating)
            page.setActive(true)
            page.refresh()
            page.awaitUpdate()
            assertEquals("new", page.posts.single().text("id"))
            old.complete(Unit)
            runCurrent()
            assertEquals(2, gets)
            assertEquals("new", page.posts.single().text("id"))
        } finally {
            old.complete(Unit)
            page.close()
            session.close()
            controller.pause().stop().destroy()
            http.close()
        }
    }
}
