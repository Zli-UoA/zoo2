package zoo.android

import android.graphics.Bitmap
import android.view.View
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.click
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.core.view.drawToBitmap
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.GlobalSearchType
import zoo.Row
import zoo.obj
import zoo.Repository
import zoo.SavedHome
import zoo.Session
import zoo.Platform
import zoo.shapeCacheKey
import zoo.text
import zoo.present

import io.ktor.http.encodedPath
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PredictiveBackTest {
    @get:Rule val ui = createEmptyComposeRule()
    private lateinit var controller: ActivityController<ComponentActivity>
    private val activity get() = controller.get()
    private val dispatcher get() = activity.onBackPressedDispatcher

    @Before fun launchActivity() {
        controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    @After fun destroyActivity() {
        controller.pause().stop().destroy()
    }

    private fun swipe(progress: Float, edge: Int = BackEventCompat.EDGE_LEFT) = ui.runOnIdle {
        dispatcher.dispatchOnBackStarted(BackEventCompat(0f, 0f, 0f, edge))
        dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 0f, progress, edge))
    }

    private fun capture(name: String) = ui.runOnIdle {
        val frame = activity.findViewById<View>(android.R.id.content).drawToBitmap()
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        File(directory, "predictive-back-$name.png").outputStream().use { frame.compress(Bitmap.CompressFormat.PNG, 100, it) }
        frame.recycle()
    }

    @Test
    fun updatingSavedFeedKeepsTheUnreadWindowUntilTheNextVisit() {
        val navigation = NavigationHistory()
        navigation.openHashtag("dev", "post", listOf(FeedOrigin.Surface("post")))
        lateinit var visit: UnreadVisit
        activity.setContent { visit = navigation.current.rememberUnreadVisit(null) }
        val original = ui.runOnIdle {
            visit.id = "jump"
            navigation.updateSavedFeeds { null }
            visit
        }
        ui.runOnIdle {
            assertSame(original, visit)
            assertEquals("jump", visit.id)
            navigation.openHashtag("ops", null)
        }
        ui.runOnIdle {
            assertNotSame(original, visit)
            assertNull(visit.id)
        }
    }

    @Test
    @Config(sdk = [30])
    fun android11KeepsTheRootActivityAliveInTheBackground() {
        val navigation = NavigationHistory()
        var backgrounded = false
        activity.setContent {
            ScreenBackHandler(navigation, null, false, false, false) {
                backgrounded = true
                activity.moveTaskToBack(true)
            }
        }
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.runOnIdle {
            assertTrue(backgrounded)
            assertFalse(activity.isFinishing)
        }
    }

    @Test fun backFromUnreadHistoryReturnsToTheChannelListInOneGesture() {
        val navigation = NavigationHistory("/").apply { navigate("/channels/team") }
        activity.setContent {
            ScreenBackHandler(navigation, null, unreadWindow = true, interceptBack = false, reducedMotion = false) {
                navigation.backFromContent(null) { fail("Unexpected background") }
            }
        }
        swipe(0.6f)
        ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
        ui.runOnIdle { assertEquals("/channels/team", navigation.current.path) }
        swipe(0.6f)
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.runOnIdle { assertEquals("/", navigation.current.path) }
    }

    @Test fun aNotificationInvalidatesAnUnfinishedSwipeBeforeTheFingerLifts() {
        val history = NavigationHistory("/").apply { navigate("/channels/first") }
        lateinit var gesture: BackGesture
        activity.setContent {
            gesture = ScreenBackHandler(history, null, false, false, false) { history.back() }
        }
        swipe(.7f)
        ui.runOnIdle {
            assertTrue(gesture.active)
            history.openNotification("/channels/other")
        }
        ui.runOnIdle {
            assertFalse(gesture.active)
            dispatcher.onBackPressed()
        }
        ui.runOnIdle { assertEquals("/channels/other", history.current.path) }
    }

    @Test fun aNewPostInvalidatesTheSwipeButReducingMotionDoesNot() {
        val history = NavigationHistory("/home")
        var post by mutableStateOf("first")
        var revision by mutableStateOf(1)
        var reducedMotion by mutableStateOf(false)
        lateinit var gesture: BackGesture
        activity.setContent {
            gesture = ScreenBackHandler(history, "post", false, false, reducedMotion, feedRevision = revision) {
                post = "home"
            }
            Text(post)
        }
        swipe(.7f)
        ui.runOnIdle {
            post = "second"
            revision++
        }
        ui.runOnIdle {
            assertFalse(gesture.active)
            dispatcher.onBackPressed()
        }
        ui.onNodeWithText("second").assertIsDisplayed()

        swipe(.7f)
        ui.runOnIdle { reducedMotion = true }
        ui.runOnIdle {
            assertFalse(gesture.active)
            dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 0f, .85f, BackEventCompat.EDGE_LEFT))
        }
        ui.runOnIdle {
            assertFalse(gesture.active)
            dispatcher.onBackPressed()
        }
        ui.onNodeWithText("home").assertIsDisplayed()
    }

    @Test fun threadTracksTheGestureUntilCancellationOrCommit() {
        val navigation = NavigationHistory("/channels/team").apply { thread = "root" }
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val parent = AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState())
        val thread = AndroidScreen.Thread("Team", root, listOf(TimelineItem("reply", "Bob", "Hi!", "12:05")), InputState())
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) { navigation.thread = null }
            AndroidScreens(if (navigation.thread != null) thread else parent, dark = true, foreground = true,
                dispatch = {}, backGesture = gesture, backPreview = { parent }) { _, _ -> }
        }
        fun left() = ui.onNodeWithText("# Team", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.left
        val origin = left()
        swipe(0.25f)
        val early = left()
        assertTrue(early > origin)
        ui.runOnIdle { dispatcher.dispatchOnBackProgressed(BackEventCompat(240f, 0f, 0.8f, BackEventCompat.EDGE_LEFT)) }
        assertTrue(left() > early)
        capture("thread-dark")
        ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
        assertEquals(origin, left())
        assertEquals("root", navigation.thread)
        swipe(0.6f)
        val released = left()
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.mainClock.advanceTimeByFrame()
            assertEquals(released, left(), 1f)
            ui.mainClock.advanceTimeBy(48)
            assertTrue(left() > released)
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("# Team").assertDoesNotExist()
        ui.onNodeWithText("Team", substring = true).assertIsDisplayed()
        ui.runOnIdle { assertFalse(dispatcher.hasEnabledCallbacks()) }
    }

    @Test fun exitingThreadCannotSendTheParentDraft() {
        val navigation = NavigationHistory("/channels/team")
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val parent = AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState("親の下書き"))
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState("返信の下書き"))
        val sent = mutableListOf<String?>()
        var closedThread by mutableStateOf(false)
        var historyRequests = 0
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) {
                navigation.thread = null
                closedThread = true
            }
            AndroidScreens(if (navigation.thread == null) parent.copy(loadOlder = closedThread) else thread, false, true, {
                if (it == AndroidUiAction.UseInputTool(InputTool.Send)) sent.add(navigation.thread)
                if (it == AndroidUiAction.LoadOlderMessages) historyRequests++
            }, backGesture = gesture, backPreview = { parent }) { _, _ -> }
        }
        ui.onNodeWithText("親の下書き").performClick()
        val exposedSend = ui.onNodeWithContentDescription("送信").fetchSemanticsNode().boundsInRoot.center
        ui.runOnIdle { navigation.thread = "root" }
        ui.onNodeWithText("# Team").assertIsDisplayed()
        ui.onNodeWithText("返信の下書き").performClick()
        ui.runOnIdle {
            dispatcher.dispatchOnBackStarted(BackEventCompat(720f, 0f, 0f, BackEventCompat.EDGE_RIGHT))
            dispatcher.dispatchOnBackProgressed(BackEventCompat(500f, 0f, 0.6f, BackEventCompat.EDGE_RIGHT))
        }
        val button = ui.onNodeWithContentDescription("送信").fetchSemanticsNode().boundsInRoot.center
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.mainClock.advanceTimeByFrame()
            assertNull(navigation.thread)
            ui.onRoot().performTouchInput { click(button) }
            ui.onRoot().performTouchInput { click(exposedSend) }
            ui.onNodeWithText("返信の下書き").assertDoesNotExist()
            assertTrue(sent.isEmpty())
            ui.mainClock.advanceTimeBy(48)
            assertEquals(1, historyRequests)
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("親の下書き").performClick()
        ui.onNodeWithContentDescription("送信").performClick()
        assertEquals(listOf<String?>(null), sent)
    }

    @Test fun predictiveBackRestoresTheParentCardWithoutFetchingIt() {
        val navigation = NavigationHistory("/channels/team").apply { thread = "root" }
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val url = "https://example.org/saved"
        val saved = androidx.compose.runtime.mutableStateMapOf<String, zoo.PreviewData?>()
        val parent = AndroidScreen.Conversation("team", "Team", "", listOf(root.copy(link = url)), InputState())
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var requests = 0
        val restore: suspend (String) -> Unit = { requested ->
            if (requested == url) saved[url] = zoo.PreviewData("Saved parent card", "", "", "", "Example")
        }
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) { navigation.thread = null }
            CompositionLocalProvider(LocalSavedLinkPreviews provides saved, LocalRestoreLinkPreview provides restore,
                LocalLinkPreviewRequest provides LinkPreviewRequest { _, _ -> requests++ }) {
                AndroidScreens(thread, false, true, {}, backGesture = gesture, backPreview = { parent }) { _, _ -> }
            }
        }
        ui.onNodeWithText("# Team").assertIsDisplayed()
        swipe(0.75f)
        ui.onNodeWithText("Saved parent card", useUnmergedTree = true).assertExists()
        ui.runOnIdle { assertEquals(0, requests) }
    }

    @Test fun conversationPreviewReleasesItsRequestWhenCoveredOrStopped() {
        val base = "https://preview-visibility.test"
        val config = zoo.Config(base, "/api/shapes", "me", false, assetsBaseUrl = base, summalyUrl = "$base/summaly")
        val messageCache = shapeCacheKey(config, "messages", mapOf("channel_id" to "team"), onDemand = true)
        val http = HttpClient(MockEngine { awaitCancellation() })
        val platform = testAndroidPlatform(activity, http, config)
        val starts = java.util.concurrent.atomic.AtomicInteger()
        val cancels = java.util.concurrent.atomic.AtomicInteger()
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String) = if (key == messageCache) {
                """[{"id":"root","channel_id":"team","user_id":"me","content":"Message https://example.org/article","created_at":"2026-12-01T00:00:00Z","media":[{"url":"/api/home/images/abcd","name":"Fixture image","media_type":"image/png","width":120,"height":80}]}]"""
            } else null
            override suspend fun image(url: String): ByteArray = awaitCancellation()
            override suspend fun invoke(name: String, payload: String): String {
                if (name != "publicGet") return platform.invoke(name, payload)
                val url = kotlinx.serialization.json.Json.parseToJsonElement(payload) as kotlinx.serialization.json.JsonObject
                val request = io.ktor.http.Url(url.text("url"))
                if (request.encodedPath == "/summaly-endpoint") return obj(
                    "contentType" to "text/plain", "body" to "$base/summaly",
                ).toString()
                if (request.encodedPath != "/summaly") return platform.invoke(name, payload)
                assertEquals("https://example.org/article", request.parameters["url"])
                starts.incrementAndGet()
                try {
                    awaitCancellation()
                } finally {
                    cancels.incrementAndGet()
                }
            }
        }
        val owner = object : androidx.lifecycle.LifecycleOwner {
            override val lifecycle = androidx.lifecycle.LifecycleRegistry.createUnsafe(this)
        }
        owner.lifecycle.currentState = androidx.lifecycle.Lifecycle.State.STARTED
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val session = Session(Repository(config, transport, http, scope,
            initialChannels = listOf(obj("id" to "team", "channel_name" to "Team")),
            initialMembers = listOf(obj("id" to "member", "channel_id" to "team", "user_id" to "me"))), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/channels/team")
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        fun awaitRequests(started: Int, cancelled: Int) {
            // Advance the Compose clock and drain the Android main looper before reading the transport.
            ui.waitUntil(5_000) { ui.runOnIdle { starts.get() >= started && cancels.get() >= cancelled } }
            ui.runOnIdle {
                assertEquals(started, starts.get())
                assertEquals(cancelled, cancels.get())
            }
        }
        try {
            activity.setContent {
                CompositionLocalProvider(androidx.lifecycle.compose.LocalLifecycleOwner provides owner) {
                    SessionTranslation(session) {
                        ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                            navigation = navigation, homeScroll = home, shareList = share)
                    }
                }
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("Fixture image").fetchSemanticsNodes().isNotEmpty() }
            awaitRequests(started = 1, cancelled = 0)
            ui.onNodeWithText("Fixture image").performTouchInput { click() }
            ui.onNodeWithTag("timeline-image-viewer").assertIsDisplayed()
            awaitRequests(started = 1, cancelled = 1)
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.onNodeWithTag("timeline-image-viewer").assertDoesNotExist()
            awaitRequests(started = 2, cancelled = 1)

            // The shared session stays visible, as it does with a second Zoo window.
            ui.runOnIdle { owner.lifecycle.currentState = androidx.lifecycle.Lifecycle.State.CREATED }
            awaitRequests(started = 2, cancelled = 2)
            ui.runOnIdle {
                assertTrue(session.env.visible)
                owner.lifecycle.currentState = androidx.lifecycle.Lifecycle.State.STARTED
            }
            ui.onNodeWithText("Fixture image").assertIsDisplayed()
            awaitRequests(started = 3, cancelled = 2)
        } finally {
            ui.runOnIdle { owner.lifecycle.currentState = androidx.lifecycle.Lifecycle.State.DESTROYED }
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun backPreviewKeepsThreadFoldersCollapsed() {
        val navigation = NavigationHistory("/")
        val channels = AndroidScreen.Channels(
            listOf(ChannelSection("参加中", listOf(
                ChannelItem("team", "dev-team", threads = listOf(ChannelThreadItem("thread", "Thread in folder", 1))),
            ))),
            themeTopics = listOf(ThemeTopic("dev-", "開発")),
        )
        val conversation = AndroidScreen.Conversation("other", "Other", "", emptyList(), InputState())
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) { navigation.back() }
            AndroidScreens(if (navigation.canGoBack) conversation else channels, false, true, dispatch = {},
                backGesture = gesture, backPreview = { channels }) { _, _ -> }
        }
        val threadFilter = ui.onNodeWithTag("channel-filter-JoinedThreads")
        val channel = ui.onNodeWithText("dev-team", useUnmergedTree = true)
        threadFilter.performClick()
        channel.assertIsDisplayed()
        ui.onNodeWithText("開発").performClick()
        channel.assertDoesNotExist()
        ui.onNodeWithTag("channel-filter-All").performClick()
        channel.assertIsDisplayed()
        threadFilter.performClick()
        channel.assertDoesNotExist()

        ui.runOnIdle { navigation.navigate("/channels/other") }
        ui.onNodeWithText("Other").assertIsDisplayed()
        swipe(0.85f)
        ui.onNodeWithText("開発", useUnmergedTree = true).assertIsDisplayed()
        channel.assertDoesNotExist()
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText("開発").assertIsDisplayed()
        channel.assertDoesNotExist()
    }

    @Test fun mentionsUpdateTheChannelListOnlyWhenItIsShown() {
        val config = zoo.Config("https://channel-back.test", "/api/shapes", "me", false)
        val requests = AtomicInteger()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath == "/api/threads") {
                requests.incrementAndGet()
                respond("{}", HttpStatusCode.InternalServerError,
                    headers = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString()))
            } else awaitCancellation()
        })
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val navigation = NavigationHistory("/")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val repository = Repository(config, transport, http, scope, synchronize = false,
            initialChannels = listOf(obj("id" to "team", "channel_name" to "Team")),
            initialMembers = listOf(obj("id" to "member", "channel_id" to "team", "user_id" to "me")))
        val session = Session(repository, scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            ui.runOnIdle { session.start() }
            activity.setContent {
                SessionTranslation(session) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        navigation = navigation, homeScroll = home, shareList = share)
                }
            }
            val error = ui.onNodeWithTag("threads-error")
            ui.waitUntil(5_000) { runCatching { error.fetchSemanticsNode() }.isSuccess }
            ui.onNodeWithTag("channel-filter-JoinedThreads").performClick()
            error.assertIsDisplayed()
            ui.onNodeWithTag("channel-filter-All").performClick()
            ui.onNodeWithText("Team").assertIsDisplayed()
            ui.runOnIdle { navigation.navigate("/channels/team") }
            ui.onNodeWithTag("channel-filter-JoinedThreads").assertDoesNotExist()
            val readsBeforeMention = requests.get()
            val mention = obj("id" to "notice", "notification_type" to "mention", "channel_id" to "team", "is_read" to "false")
            val notifications = repository.notifications
            ui.runOnIdle {
                scope.launch { notifications.write(session.api, "/test-notification", "POST", row = mention) }
            }
            ui.waitUntil(5_000) { notifications.rows.value.contains(mention) }
            val mentionLabel = "Team, ${session.t("notifications.mentionContext")}, ${session.t("notifications.unreadStatus")} 1"
            val badge = ui.onNodeWithContentDescription(mentionLabel, useUnmergedTree = true)
            badge.assertDoesNotExist()
            assertEquals(readsBeforeMention, requests.get())

            swipe(0.85f)
            ui.waitUntil(5_000) { runCatching { badge.fetchSemanticsNode() }.isSuccess }
            badge.assertIsDisplayed()
            ui.onNodeWithTag("threads-error", useUnmergedTree = true).assertIsDisplayed()
            assertEquals(readsBeforeMention, requests.get())
            ui.runOnIdle { dispatcher.onBackPressed() }
            badge.assertIsDisplayed()
            error.assertIsDisplayed()
        } finally {
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun archivedThreadPreviewKeepsTheConversationDraftAtItsRestoredHeight() {
        val config = zoo.Config("https://archive-back.test", "/api/shapes", "me", false)
        val messageCache = shapeCacheKey(config, "messages", mapOf("channel_id" to "team"), onDemand = true)
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath == "/api/threads/root") {
                respond("""{"data":{"id":"root","channel_id":"team","membership":"joined","participants":[],"thread_archive_at":"2026-12-01T00:00:00Z"}}""",
                    headers = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString()))
            } else awaitCancellation()
        })
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String) = if (key == messageCache)
                """[{"id":"root","channel_id":"team","user_id":"me","content":"Archived parent","created_at":"2026-12-01T00:00:00Z","thread_archive_at":"2026-12-01T00:00:00Z"}]"""
            else null
        }
        val navigation = NavigationHistory("/channels/team")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val repository = Repository(config, transport, http, scope,
            initialChannels = listOf(obj("id" to "team", "channel_name" to "Team")),
            initialMembers = listOf(obj("id" to "member", "channel_id" to "team", "user_id" to "me")))
        val session = Session(repository, scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val draft = "Parent draft"
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            activity.setContent {
                SessionTranslation(session) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        navigation = navigation, homeScroll = home, shareList = share,
                        startupChannelDrafts = mapOf("team" to InputState(draft)))
                }
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("Archived parent").fetchSemanticsNodes().isNotEmpty() }
            fun draftTop() = ui.onNodeWithText(draft, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.top
            val top = draftTop()
            ui.runOnIdle { navigation.thread = "root" }
            val notice = session.t("threads.reopenOnSend")
            ui.waitUntil(5_000) { ui.onAllNodesWithText(notice).fetchSemanticsNodes().isNotEmpty() }
            swipe(0.65f, BackEventCompat.EDGE_RIGHT)
            assertEquals(1, ui.onAllNodesWithText(notice, useUnmergedTree = true).fetchSemanticsNodes().size)
            assertEquals(top, draftTop())
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.onNodeWithText(notice).assertDoesNotExist()
            assertEquals(top, draftTop())
        } finally {
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun commitRestoresTheScrolledConversation() = returnToScrolledConversation(cancelFirst = false)

    @Test fun cancelDoesNotReopenAnAlreadyVisitedMessage() = returnToScrolledConversation(cancelFirst = true)

    @Test fun channelSettingsPreviewRestoresTheScrolledConversation() =
        returnToScrolledConversation(cancelFirst = false, fromSettings = true)

    @Test fun scrollingCachedHomeCancelsRestorationBeforeTheSavedPostArrives() {
        val home = checkNotNull(HomeScrollState.Saver.restore(
            listOf("account", 3, "home", 0, 12, 0, false, "saved", "next", -80),
        ))
        val scroll = home.open("account", "home")
        val cached = (1..50).map { TimelineItem("p$it", "Alice", "cached post $it", "12:00") }
        var posts by mutableStateOf(cached)
        activity.setContent {
            val visiblePosts = posts
            home.CancelRestoreOnScroll("account", "home", scroll)
            SideEffect { home.restoreAnchor("account", "home", visiblePosts, header = false) }
            LazyColumn(Modifier.fillMaxSize().testTag("cached-home"), state = scroll) {
                items(visiblePosts, key = { it.entryKey }) { Text(it.body) }
            }
        }
        ui.onNodeWithTag("cached-home").performTouchInput { swipeUp() }
        val visibleKey = ui.runOnIdle {
            assertTrue(scroll.firstVisibleItemIndex > 0)
            scroll.layoutInfo.visibleItemsInfo.first { it.index == scroll.firstVisibleItemIndex }.key
        }
        ui.runOnIdle { posts = listOf(TimelineItem("saved", "Alice", "saved post", "12:05")) + cached }
        ui.runOnIdle {
            assertEquals(visibleKey, scroll.layoutInfo.visibleItemsInfo.first { it.index == scroll.firstVisibleItemIndex }.key)
        }
    }

    @Test fun threadSettingsPreviewKeepsTheVisibleReplyAtTheSameHeight() {
        val navigation = NavigationHistory("/channels/team").apply { thread = "root" }
        val root = TimelineItem("root", "Alice", "Thread parent", "12:00")
        val replies = (1..50).map { TimelineItem("r$it", "Bob", "reply $it", "12:05") }
        val thread = AndroidScreen.Thread("Team", root, replies, InputState(), visitId = "thread-visit")
        val settings = AndroidScreen.SettingsDetail("Thread settings", emptyList(), parent = TopPage.Channels)
        var showingSettings by mutableStateOf(false)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "thread-settings".takeIf { showingSettings }, false, false, false) {
                showingSettings = false
            }
            AndroidScreens(if (showingSettings) settings else thread, false, true,
                dispatch = {}, backGesture = gesture, backPreview = { thread }) { _, _ -> }
        }
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("reply 30"))
        fun replyTop() = ui.onNodeWithText("reply 30", useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.top
        val before = replyTop()
        ui.runOnIdle { showingSettings = true }
        ui.onNodeWithText("Thread settings").assertIsDisplayed()
        swipe(.75f)
        assertEquals(before, replyTop(), 1f)
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText("Thread settings").assertDoesNotExist()
        assertEquals(before, replyTop(), 1f)
    }

    private fun returnToScrolledConversation(cancelFirst: Boolean, fromSettings: Boolean = false) {
        val navigation = NavigationHistory("/channels/team?message=m3")
        val entries = (1..50).map { TimelineItem("m$it", "Alice", "message $it", "12:00") }
        val draft = "親の下書き"
        var conversation by mutableStateOf(AndroidScreen.Conversation("team", "Team", "", entries,
            InputState(draft, lastSend = "sent-before-scrolling"), focusMessage = "m3"))
        val thread = AndroidScreen.Thread("Team", entries[28], emptyList(), InputState())
        val settings = AndroidScreen.ChannelSettings("Channel settings", emptyList())
        var showingSettings by mutableStateOf(false)
        val title = if (fromSettings) "Channel settings" else "# Team"
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "channel-settings".takeIf { showingSettings }, false, false, false) {
                showingSettings = false
                navigation.thread = null
            }
            AndroidScreens(when {
                showingSettings -> settings
                navigation.thread != null -> thread
                else -> conversation
            }, dark = false, foreground = true,
                dispatch = {}, backGesture = gesture, backPreview = { conversation.copy(focusMessage = null, focusRequest = null) }) { _, _ -> }
        }
        ui.onNodeWithTag("conversation-timeline").performTouchInput { swipeUp() }
        ui.onNodeWithText("Team").assertDoesNotExist()
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("message 30"))
        fun top() = ui.onNodeWithText("message 30").fetchSemanticsNode().boundsInRoot.top
        val before = top()
        ui.runOnIdle { if (fromSettings) showingSettings = true else navigation.thread = "m29" }
        ui.onNodeWithText(title).assertIsDisplayed()
        fun threadLeft() = ui.onNodeWithText(title).fetchSemanticsNode().boundsInRoot.left
        val initial = threadLeft()
        swipe(0.75f)
        assertTrue(threadLeft() > initial)
        val previewTop = ui.onNodeWithText("message 30", useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.top
        assertEquals(before, previewTop)
        ui.onNodeWithText("Team", useUnmergedTree = true).assertDoesNotExist()
        ui.onNodeWithText(draft, useUnmergedTree = true).assertIsDisplayed()
        if (cancelFirst) {
            ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
            ui.onNodeWithText("# Team").assertIsDisplayed()
            // 表示済みの検索対象が同期範囲から外れても、同じ要求を待ち直さない。
            ui.runOnIdle { conversation = conversation.copy(entries = entries.filterNot { it.id == "m3" }) }
        }
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText(title).assertDoesNotExist()
        assertEquals(before, top())
        ui.onNodeWithText("Team").assertDoesNotExist()
        ui.onNodeWithText(draft).assertIsDisplayed()
    }

    @Test fun committingThePreviewKeepsTheSettingsListPosition() {
        val navigation = NavigationHistory("/settings")
        val settings = AndroidScreen.Settings(listOf(SettingsGroup("Settings", (1..40).map {
            SettingsEntry.Destination("setting-$it", "Setting $it")
        })))
        var detail by mutableStateOf(false)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, if (detail) "theme" else null, false, false, false) { detail = false }
            AndroidScreens(if (detail) AndroidScreen.SettingsDetail("Detail", emptyList()) else settings,
                dark = false, foreground = true, dispatch = {}, backGesture = gesture, backPreview = { settings }) { _, _ -> }
        }
        val row = ui.onNodeWithText("Setting 35", useUnmergedTree = true)
        row.performScrollTo()
        val before = row.fetchSemanticsNode().boundsInRoot.top
        ui.runOnIdle { detail = true }
        ui.onNodeWithText("Detail").assertIsDisplayed()
        swipe(0.7f)
        // 指を離した瞬間に、プレビューと本画面の間で一覧が飛ばない。
        row.assertIsDisplayed()
        assertEquals(before, row.fetchSemanticsNode().boundsInRoot.top)
        ui.runOnIdle { dispatcher.onBackPressed() }
        row.assertIsDisplayed()
        assertEquals(before, row.fetchSemanticsNode().boundsInRoot.top)
    }

    @Test fun openingDeviceSettingsKeepsTheParentListPositionInThePreview() {
        val parent = AndroidScreen.SettingsDetail("Device", listOf(SettingsGroup("Preferences",
            (1..30).map { SettingsEntry.Information("item-$it", "Preference $it") })), settingsId = "device")
        val positions = mutableMapOf<String, SettingsPosition>()
        val gesture = BackGesture()
        var showingUpdate by mutableStateOf(false)
        activity.setContent {
            if (showingUpdate) {
                SettingsLayer(SettingsVisit("settings", 1, "app-update"), "app-update", gesture,
                    false, false, "en", positions, { parent }) { _, _ -> Text("Update") }
            } else {
                AndroidScreens(parent, false, true, {}, settingsPositions = positions) { _, _ -> }
            }
        }
        val row = ui.onNodeWithText("Preference 20", useUnmergedTree = true)
        row.performScrollTo().assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(checkNotNull(positions[parent.routeKey()]).scroll > 0)
            showingUpdate = true
        }
        ui.onNodeWithText("Update").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1200dp-h760dp-xhdpi")
    fun previewSidebarCannotClampTheChannelListPosition() {
        val navigation = NavigationHistory("/channels/team")
        val scroll = LazyListState(20, 12)
        val sidebar = AndroidScreen.Channels(listOf(ChannelSection("Channels", listOf(ChannelItem("team", "Team")))))
        val parent = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "channel-settings", false, false, false) {}
            AndroidScreens(AndroidScreen.SettingsDetail("Detail", emptyList()), dark = false, foreground = true,
                dispatch = {}, sidebar = sidebar, channelListState = scroll, backGesture = gesture, backPreview = { parent }) { _, _ -> }
        }
        swipe(0.6f)
        ui.runOnIdle {
            assertEquals(20, scroll.firstVisibleItemIndex)
            assertEquals(12, scroll.firstVisibleItemScrollOffset)
            dispatcher.dispatchOnBackCancelled()
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun searchPreviewUsesTheSameWidthAsTheRestoredPage() {
        val navigation = NavigationHistory("/search").apply { navigate("/channels/team") }
        val search = AndroidScreen.Search(SearchScreenState("report", "report", GlobalSearchType.All,
            results = listOf(SearchResultItem("m1", "Alice", "Report", "12:00", "Other")), loaded = true))
        val conversation = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        val sidebar = AndroidScreen.Channels(emptyList())
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) { navigation.back() }
            AndroidScreens(if (navigation.canGoBack) conversation else search, false, true, {},
                sidebar = sidebar.takeIf { navigation.canGoBack }, backGesture = gesture, backPreview = { search }) { _, _ -> }
        }
        ui.onNodeWithTag("channel-list-pane").assertIsDisplayed()
        swipe(0.6f)
        fun bounds() = ui.onNodeWithTag("global-search-results", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val preview = bounds()
        assertContinuesAfterRelease("Team", movingRight = true)
        assertEquals(bounds(), preview)
    }

    @Test
    @Config(qualifiers = "ja-rJP-w720dp-h768dp-xhdpi")
    fun channelSettingsContinueSlidingAfterRelease() {
        val navigation = NavigationHistory("/channels/team")
        val conversation = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        var settings by mutableStateOf(true)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, if (settings) "channel-settings" else null,
                false, false, false) { settings = false }
            AndroidScreens(if (settings) AndroidScreen.ChannelSettings("Details", emptyList()) else conversation,
                false, true, {}, backGesture = gesture, backPreview = { conversation }) { _, _ -> }
        }
        swipe(0.6f, BackEventCompat.EDGE_RIGHT)
        assertContinuesAfterRelease("Details", movingRight = false)
        ui.onNodeWithText("Team").assertIsDisplayed()
    }

    @Test fun notificationSettingsReturnToTheSameChannelFromTheRightEdge() {
        val navigation = NavigationHistory("/channels/team")
        val parent = AndroidScreen.ChannelSettings("Team", emptyList())
        var notifications by mutableStateOf(true)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "channel-settings", false, false, false) {
                notifications = false
            }
            AndroidScreens(parent.copy(notificationsOnly = notifications), false, true, {},
                backGesture = gesture, backPreview = { parent }) { _, _ -> }
        }
        swipe(0.6f, BackEventCompat.EDGE_RIGHT)
        assertContinuesAfterRelease("通知", movingRight = false)
        ui.onNodeWithText("Team").assertIsDisplayed()
    }

    @Test fun profileCanCancelThenReturnToSearchFromTheOtherEdge() {
        val navigation = NavigationHistory("/search")
        val search = AndroidScreen.Search(SearchScreenState("alice", "alice", GlobalSearchType.All, loaded = true))
        val profile = AndroidScreen.Profile("Alice", "", emptyList(), parent = TopPage.Search)
        var showingProfile by mutableStateOf(true)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "profile".takeIf { showingProfile }, false, false, false) {
                showingProfile = false
            }
            AndroidScreens(if (showingProfile) profile else search, false, true, {},
                backGesture = gesture, backPreview = { search }) { _, _ -> }
        }
        val title = ui.onNodeWithText("プロフィール", useUnmergedTree = true)
        val origin = title.fetchSemanticsNode().positionInRoot.x
        swipe(0.5f, BackEventCompat.EDGE_RIGHT)
        assertTrue(title.fetchSemanticsNode().positionInRoot.x < origin)
        ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
        assertEquals(origin, title.fetchSemanticsNode().positionInRoot.x, 1f)
        swipe(0.7f)
        assertContinuesAfterRelease("プロフィール", movingRight = true)
        ui.onNodeWithTag("global-search-field").assertIsDisplayed()
    }

    private fun assertContinuesAfterRelease(title: String, movingRight: Boolean) {
        // LargeTopAppBar keeps the compact title in the unmerged tree while the large title is visible.
        fun left() = ui.onAllNodesWithText(title, useUnmergedTree = true).fetchSemanticsNodes()
            .maxBy { it.positionInRoot.y }.positionInRoot.x
        val released = left()
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.mainClock.advanceTimeByFrame()
            assertEquals(released, left(), 1f)
            ui.mainClock.advanceTimeBy(32)
            assertTrue(if (movingRight) left() > released else left() < released)
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText(title, useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun committingThePreviewReturnsToTheSameSearchResult() {
        val navigation = NavigationHistory("/search?q=report")
        val channels = MutableStateFlow<List<Row>?>(listOf(obj("id" to "team", "channel_name" to "Team", "is_private" to false)))
        val tags = channelHashtags(hashtagChannelNames(channels.value.orEmpty(), emptySet()),
            channels, MutableStateFlow(emptyList()), "me") { navigation.openHashtag(it, null) }
        val position = SearchPosition()
        var showingSettings by mutableStateOf(false)
        val search = AndroidScreen.Search(SearchScreenState("report", "report", GlobalSearchType.All,
            results = (1..24).map { SearchResultItem("m$it", "Alice", "report $it #Team", "12:00", "Team") }, loaded = true))
        val conversation = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, null, false, false, false) { navigation.back() }
            if (showingSettings) Text("SIP")
            else CompositionLocalProvider(LocalChannelHashtags provides tags) {
                AndroidScreens(if (navigation.canGoBack) conversation else search, dark = false, foreground = true,
                    searchPosition = position,
                    dispatch = {}, backGesture = gesture, backPreview = { search }) { _, _ -> }
            }
        }
        ui.onNodeWithTag("global-search-results").performScrollToNode(hasText("report 20 #Team"))
        fun resultTop() = ui.onNodeWithText("report 20 #Team").fetchSemanticsNode().boundsInRoot.top
        val top = resultTop()
        ui.onNodeWithText("report 20 #Team", useUnmergedTree = true).performFirstLinkClick()
        ui.runOnIdle { assertEquals("team", navigation.channelId) }
        ui.waitForIdle()
        swipe(0.7f)
        ui.runOnIdle { dispatcher.onBackPressed() }
        assertEquals(top, resultTop())
        ui.runOnIdle { showingSettings = true }
        ui.onNodeWithText("SIP").assertIsDisplayed()
        ui.runOnIdle { showingSettings = false }
        assertEquals(top, resultTop())
    }

    @Test fun threadLinksShowCachedRepliesUntilTheLivePageIsConfirmed() {
        var online by mutableStateOf(false)
        var page by mutableStateOf(zoo.PageState())
        var deleted by mutableStateOf(false)
        var linkTarget by mutableStateOf("root")
        val root = zoo.obj("id" to "root", "created_at" to "01")
        val cachedReply = zoo.obj("id" to "cached", "parent_id" to "root", "created_at" to "02")
        val liveReply = zoo.obj("id" to "live", "parent_id" to "root", "created_at" to "03")
        val keptReply = zoo.obj("id" to "kept", "parent_id" to "root", "created_at" to "04")
        fun deletedMarker(row: Row): Row = kotlinx.serialization.json.JsonObject(
            row + ("deleted_at" to kotlinx.serialization.json.JsonPrimitive("03")))
        val slot = ConversationSlot.Replies("root")
        val cached = listOf(root, cachedReply, keptReply)
        val saved = SavedConversation("", zoo.ConversationViewport("cached", 23, false), slot, 1L)
        activity.setContent {
            val rows = when {
                page.loaded -> listOf(deletedMarker(root), liveReply)
                deleted -> listOf(deletedMarker(root), deletedMarker(cachedReply))
                else -> emptyList()
            }
            val focus = linkTarget.takeUnless { deleted }
            val resume = resumeConversation(null, slot, "visit", ConversationRestore(saved, cached),
                cached, rows, page, online, visible = true, enabled = false,
                onDeleted = { _, _ -> error("The parent link must not try to restore the saved reply") },
                showCachedBodyBeforeSync = showCachedRepliesForThreadLink("root", "root", linkTarget, focus, rows))
            val display = conversationRows(rows, cached, "root", false, resume.window, null, null,
                resume.showCachedRows, false, focus, online, page.loaded, false)
            val visibleRoot = display.displayedOrder.firstOrNull { it.text("id") == "root" }
            val deletedRoot = display.displayed.any { it.text("id") == "root" && it.present("deleted_at") }
            if (visibleRoot != null || deletedRoot) {
                val replies = display.displayedOrder.filter { it.text("parent_id") == "root" }.map {
                    TimelineItem(it.text("id"), "Alice", it.text("id"), "12:00")
                }
                val parent = TimelineItem("root", "Alice", if (deletedRoot) "削除された親" else "元の親本文", "12:00")
                AndroidScreens(AndroidScreen.Thread("Room", parent, replies, InputState(),
                    focusMessage = focus, focusRequest = focus?.let { "message=$it&thread=root" }),
                    dark = false, foreground = true, dispatch = {}) { _, _ -> }
            }
        }
        ui.onNodeWithText("元の親本文").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-cached").assertIsDisplayed()
        ui.runOnIdle { linkTarget = "cached"; online = true; page = zoo.PageState(loading = true) }
        ui.onNodeWithTag("timeline-entry-cached").assertIsDisplayed()
        ui.runOnIdle { linkTarget = "root"; deleted = true }
        fun assertCachedRepliesUnderDeletedParent() {
            ui.onNodeWithText("削除された親").assertIsDisplayed()
            ui.onNodeWithText("元の親本文").assertDoesNotExist()
            ui.onNodeWithTag("timeline-entry-kept").assertIsDisplayed()
            ui.onNodeWithTag("timeline-entry-cached").assertDoesNotExist()
        }
        assertCachedRepliesUnderDeletedParent()
        ui.runOnIdle { page = zoo.PageState() } // The reply request failed.
        assertCachedRepliesUnderDeletedParent()
        ui.runOnIdle { page = zoo.PageState(loaded = true) }
        ui.onNodeWithText("削除された親").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-live").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-kept").assertDoesNotExist()
        ui.onNodeWithTag("timeline-entry-cached").assertDoesNotExist()
        ui.runOnIdle { online = false; page = zoo.PageState(); deleted = false }
        ui.onNodeWithTag("timeline-entry-kept").assertDoesNotExist()
    }

    @Test fun synchronizedHistoryKeepsThePositionReadInTheCachedList() {
        val entries = (1..40).map { TimelineItem("e$it", "Alice", "message $it", "12:00") }
        val rows = entries.map { zoo.obj("id" to it.id) }
        val saved = zoo.ConversationViewport("e15", 0, false)
        var synchronized by mutableStateOf(false)
        var cachedPosition: zoo.ConversationViewport? = null
        var restoredPosition: zoo.ConversationViewport? = null
        activity.setContent {
            val initial = restoreCachedViewport(saved, cachedPosition, rows.takeIf { synchronized })
            val screen = AndroidScreen.Conversation("team", "Team", "", entries, InputState(),
                historicalWindow = synchronized, hideComposer = false, initialViewport = initial,
                onViewport = { if (synchronized) restoredPosition = it else cachedPosition = it })
            AndroidScreens(screen, dark = false, foreground = true, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithText("message 15").assertIsDisplayed()
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("message 31"))
        val position = ui.runOnIdle {
            assertNotNull(cachedPosition).also { assertNotEquals(saved.messageId, it.messageId) }
        }
        ui.runOnIdle { synchronized = true }
        ui.runOnIdle {
            assertEquals(position.copy(followTail = false), restoredPosition)
        }
        assertEquals(saved, restoreCachedViewport(saved, position, rows.take(20)))
    }

    @Test fun sendingWhileRestoringAThreadReturnsToLiveWhenSavedHistoryAppears() {
        var thread by mutableStateOf("first")
        var waiting by mutableStateOf(true)
        var sent by mutableStateOf("previous")
        val returned = mutableListOf<String>()
        activity.setContent {
            ReturnToLiveAfterHistorySend(null, null, thread, hasHistoryWindow = false,
                showSavedBase = !waiting, lastSend = sent, awaitingViewport = waiting) { returned += sent }
        }
        // 開く前の送信 ID だけでは、読んでいた履歴から移動しない。
        ui.runOnIdle { waiting = false }
        ui.runOnIdle {
            assertTrue(returned.isEmpty())
            thread = "second"
            waiting = true
        }
        ui.runOnIdle { sent = "new" }
        ui.runOnIdle {
            assertTrue(returned.isEmpty())
            waiting = false
        }
        ui.runOnIdle { assertEquals(listOf("new"), returned) }
    }

    @Test fun sendingFromTheSavedFallbackShowsTheConfirmedMessageInLiveHistory() {
        var showSavedBase by mutableStateOf(true)
        var sent by mutableStateOf<String?>(null)
        var confirmed by mutableStateOf(false)
        val cached = TimelineItem("old", "Alice", "保存した履歴", "12:00")
        val latest = TimelineItem("latest", "Alice", "最新の会話", "12:01")
        val posted = TimelineItem("sent", "本人", "確認済みの投稿", "12:02")
        activity.setContent {
            ReturnToLiveAfterHistorySend(null, null, null, false, showSavedBase, sent) {
                showSavedBase = false
            }
            val messages = if (showSavedBase) listOf(cached) else listOf(latest) + listOfNotNull(posted.takeIf { confirmed })
            AndroidScreens(AndroidScreen.Conversation("team", "Team", "", messages, InputState(lastSend = sent)),
                dark = false, foreground = true, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithText("保存した履歴").assertIsDisplayed()
        ui.runOnIdle { sent = "send-1" }
        ui.onNodeWithText("最新の会話").assertIsDisplayed()
        ui.runOnIdle { confirmed = true }
        ui.onNodeWithText("確認済みの投稿").assertIsDisplayed()
    }

    @Test fun settingsDetailReturnsToSettingsWithoutPoppingTheTab() {
        val navigation = NavigationHistory().apply { navigate("/settings") }
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://back.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher())
        val session = Session(Repository(config, platform, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(scope, session.api, platform.folders, MutableStateFlow(0L))
        val home = HomeScrollState()
        val share = ShareDestinationListState()
        val savedPost = "保存済みのホーム投稿"
        val savedHome = SavedHomeDisplay("home", SavedHome("home", listOf(obj(
            "id" to "saved-post", "content" to savedPost, "visibility" to "public", "user_id" to "me",
        ))), emptyMap())
        try {
            activity.setContent {
                SessionTranslation(session) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        navigation = navigation, homeScroll = home, shareList = share, savedHomeDisplay = savedHome)
                }
            }
            ui.onNodeWithText(session.t("settings.administration")).assertDoesNotExist()
            ui.onNodeWithText(session.t("settings.display")).performClick()
            ui.onNodeWithText(session.t("theme.title")).performClick()
            val navigationSetting = ui.onNodeWithText(session.t("androidTabs.title"))
            navigationSetting.assertDoesNotExist()
            fun choiceLeft() = ui.onNodeWithText(session.t("theme.dark")).fetchSemanticsNode().boundsInRoot.left
            val initial = choiceLeft()
            swipe(0.6f)
            assertTrue(choiceLeft() > initial)
            capture("settings-light")
            ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
            assertEquals(initial, choiceLeft())
            val theme = ui.onNodeWithText(session.t("theme.title"))
            val top = ui.onNodeWithText(session.t("settings.personal"), useUnmergedTree = true)
            fun categoryLeft() = ui.onNodeWithText(session.t("androidTabs.title"), useUnmergedTree = true)
                .fetchSemanticsNode().positionInRoot.x
            val exitingDetail = ui.onAllNodesWithText(session.t("theme.dark"), useUnmergedTree = true)
            fun detailLeft() = exitingDetail.fetchSemanticsNodes().single().positionInRoot.x
            fun consecutiveBack(cancelSecond: Boolean) {
                swipe(0.25f)
                val firstRelease = detailLeft()
                ui.mainClock.autoAdvance = false
                try {
                    ui.runOnIdle { dispatcher.onBackPressed() }
                    ui.mainClock.advanceTimeByFrame()
                    assertEquals(firstRelease, detailLeft(), 1f)
                    ui.mainClock.advanceTimeByFrame()
                    val firstExitBeforeSecond = detailLeft()
                    val categoryStart = categoryLeft()
                    swipe(0.2f, BackEventCompat.EDGE_RIGHT)
                    ui.mainClock.advanceTimeByFrame()
                    val categoryRelease = categoryLeft()
                    assertTrue(categoryRelease < categoryStart, "2回目の操作にカテゴリが追従する")
                    val firstExit = detailLeft()
                    assertTrue(firstExit > firstRelease && firstExit >= firstExitBeforeSecond,
                        "最初の詳細は右へ退出を続ける")
                    val topPosition = top.fetchSemanticsNode().positionInRoot
                    ui.runOnIdle {
                        if (cancelSecond) dispatcher.dispatchOnBackCancelled() else dispatcher.onBackPressed()
                    }
                    ui.mainClock.advanceTimeByFrame()
                    assertEquals(categoryRelease, categoryLeft(), 1f)
                    val detailAfterSecond = exitingDetail.fetchSemanticsNodes().singleOrNull()?.positionInRoot?.x
                    assertTrue(detailAfterSecond == null || detailAfterSecond >= firstExit,
                        "2回目を終えても最初の詳細は戻らない")
                    ui.mainClock.advanceTimeBy(32)
                    if (cancelSecond) {
                        assertTrue(categoryLeft() > categoryRelease)
                    } else {
                        assertTrue(categoryLeft() < categoryRelease)
                        assertEquals(topPosition, top.fetchSemanticsNode().positionInRoot)
                    }
                } finally {
                    ui.mainClock.autoAdvance = true
                }
            }
            consecutiveBack(cancelSecond = true)
            navigationSetting.assertIsDisplayed()
            top.assertDoesNotExist()
            assertEquals("/settings", navigation.current.path)
            theme.performClick()
            ui.onNodeWithText(session.t("theme.dark")).assertIsDisplayed()
            consecutiveBack(cancelSecond = false)
            navigationSetting.assertDoesNotExist()
            top.assertIsDisplayed()
            swipe(0.35f)
            val homePost = ui.onNodeWithText(savedPost, useUnmergedTree = true)
            homePost.assertExists()
            ui.runOnIdle { dispatcher.onBackPressed() }
            homePost.assertIsDisplayed()
            ui.runOnIdle {
                assertEquals("/home", navigation.current.path)
                assertFalse(dispatcher.hasEnabledCallbacks())
            }
        } finally {
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun settingsTopPreviewsHomeWhileItsDetailIsStillExiting() {
        val navigation = NavigationHistory().apply { navigate("/settings") }
        val top = AndroidScreen.Settings(listOf(SettingsGroup("Settings", listOf(
            SettingsEntry.Destination("display", "Display and controls"),
        ))))
        val detail = AndroidScreen.SettingsDetail("Display", emptyList(), settingsId = "display")
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "Alice", "Home timeline post", "12:00")), timeline = "home")
        var showingDetail by mutableStateOf(true)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "display".takeIf { showingDetail }, false, false, false) {
                if (showingDetail) showingDetail = false else navigation.back()
            }
            val screen = when {
                showingDetail -> detail
                navigation.current.path == "/settings" -> top
                else -> home
            }
            AndroidScreens(screen, false, true, {}, backGesture = gesture,
                backPreview = { if (showingDetail) top else home }) { _, _ -> }
        }
        val settingsRow = ui.onNodeWithText("Display and controls", useUnmergedTree = true)
        val previewPost = ui.onNodeWithText("Home timeline post", useUnmergedTree = true)
        fun left() = settingsRow.fetchSemanticsNode().positionInRoot.x
        swipe(0.25f)
        settingsRow.assertExists()
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.mainClock.advanceTimeBy(32)
            val initial = left()
            swipe(0.2f, BackEventCompat.EDGE_RIGHT)
            ui.mainClock.advanceTimeByFrame()
            previewPost.assertExists()
            val following = left()
            assertTrue(following < initial)
            ui.mainClock.advanceTimeBy(240)
            assertEquals(following, left(), 1f)
            previewPost.assertExists()
            ui.runOnIdle { dispatcher.dispatchOnBackCancelled() }
        } finally {
            ui.mainClock.autoAdvance = true
        }
        settingsRow.assertIsDisplayed()
        previewPost.assertDoesNotExist()
        assertEquals("/settings", navigation.current.path)
    }

    @Test fun publicProfileExitContinuesFromReleaseAndFadesTheParentScrim() {
        val navigation = NavigationHistory("/settings")
        val account = AndroidScreen.SettingsDetail("Account", emptyList(), settingsId = "account")
        val editor = AndroidScreen.EditChannel("Public profile", "", "", "Save", false, parent = TopPage.Settings)
        var editing by mutableStateOf(true)
        activity.setContent {
            val gesture = ScreenBackHandler(navigation, "public-profile".takeIf { editing }, false, false, false) {
                editing = false
            }
            AndroidScreens(if (editing) editor else account, false, true, {},
                backGesture = gesture, backPreview = { account }) { _, _ -> }
        }
        fun brightness() = ui.runOnIdle {
            val frame = activity.findViewById<View>(android.R.id.content).drawToBitmap()
            try {
                android.graphics.Color.red(frame.getPixel(4, frame.height / 2))
            } finally {
                frame.recycle()
            }
        }
        val title = ui.onAllNodesWithText("Public profile", useUnmergedTree = true)
        fun left() = title.fetchSemanticsNodes().maxBy { it.positionInRoot.y }.positionInRoot.x
        swipe(0.25f)
        val released = left()
        val dimmed = brightness()
        ui.mainClock.autoAdvance = false
        val midExit = try {
            ui.runOnIdle { dispatcher.onBackPressed() }
            ui.mainClock.advanceTimeByFrame()
            assertEquals(released, left(), 1f)
            assertTrue(kotlin.math.abs(dimmed - brightness()) <= 2)
            ui.mainClock.advanceTimeBy(48)
            assertTrue(left() > released)
            brightness()
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("Account").assertIsDisplayed()
        assertTrue(midExit > dimmed && midExit < brightness())
    }

    @Test fun verificationBlocksBackAndCustomRootReleasesItToTheSystem() {
        val navigation = NavigationHistory("/bubble").apply { navigate("/settings") }
        var verifying by mutableStateOf(false)
        activity.setContent {
            ScreenBackHandler(navigation, null, false, false, false, verifying = verifying) { navigation.back() }
            Text(navigation.current.path)
            if (verifying) VerificationDialog(AndroidColors(false)) { Text("認証中") }
        }
        swipe(0.7f)
        ui.runOnIdle { verifying = true }
        ui.onNodeWithText("認証中").assertIsDisplayed()
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText("/settings").assertExists()
        swipe(0.7f)
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText("認証中").assertIsDisplayed()
        ui.runOnIdle {
            assertEquals("/settings", navigation.current.path)
            verifying = false
        }
        swipe(0.7f)
        ui.runOnIdle { dispatcher.onBackPressed() }
        ui.onNodeWithText("/bubble").assertIsDisplayed()
        ui.runOnIdle { assertFalse(dispatcher.hasEnabledCallbacks()) }
    }
}
