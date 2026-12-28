package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.StandardTestDispatcher
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.obj
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FeedControllerTest {
    private class Window : FeedNavigation {
        override val navigation = NavigationHistory()
        override var feedScreenRevision by androidx.compose.runtime.mutableIntStateOf(0)
        override var overlay: String? by androidx.compose.runtime.mutableStateOf(null)
        override var query = ""
        override fun advanceFeedScreen() { feedScreenRevision++ }
        override fun closeFeedMedia() = Unit
        override fun clearFeedConfirmation() = Unit
        override fun request(block: suspend () -> Unit) = error("No user action expected")
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun initialLiveSignalRechecksAHeadFetchedBeforeSubscription() = runTest {
        val post = obj("id" to "saved", "content" to "Before subscription")
        var homeGets = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/home") awaitCancellation()
                homeGets++
                respond(if (homeGets == 1) "[$post]" else "[]",
                    headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val feed = FeedController(session, platform, Window(), testPendingEntries(session, platform),
            startupHome = zoo.SavedHome("home", listOf(post)))
        try {
            feed.resumeHome()
            feed.home.awaitUpdate()
            assertEquals(listOf(post), feed.home.posts)
            assertEquals(1, homeGets)
            feed.homeInvalidated(zoo.HomeLive.Refresh.Resume)
            feed.home.awaitUpdate()
            assertEquals(emptyList<zoo.Row>(), feed.home.posts)
            assertEquals(2, homeGets)
        } finally {
            feed.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun liveDetailRefreshFinishesBeforeFollowingChangesAndStopsWhenClosed() = runTest {
        var requests = 0
        var cancelled = 0
        val finish = CompletableDeferred<Unit>()
        val firstStarted = CompletableDeferred<Unit>()
        val secondStarted = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/home/saved/thread") awaitCancellation()
                requests++
                try {
                    if (requests == 1) {
                        firstStarted.complete(Unit)
                        finish.await()
                    } else {
                        secondStarted.complete(Unit)
                        awaitCancellation()
                    }
                } catch (failure: kotlinx.coroutines.CancellationException) {
                    cancelled++
                    throw failure
                }
                respond("""[{"id":"saved","content":"最新の投稿"}]""")
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://live-detail.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val mapper = testPendingEntries(session, platform)
        val feed = FeedController(session, platform, Window(), mapper)
        try {
            feed.openPost("saved")
            val observing = backgroundScope.launch { feed.observeActivePost() }
            firstStarted.await()
            repeat(4) { feed.homeInvalidated(zoo.HomeLive.Refresh.Change) }
            assertEquals(1, requests)
            assertEquals(0, cancelled)
            finish.complete(Unit)
            secondStarted.await()
            assertEquals("最新の投稿", mapper.entry(feed.postDetail.single(), emptyMap(), emptyList(), allowPreview = true).body)
            feed.closePost()
            // The route key in ConnectedScreens cancels the observer when leaving the detail.
            observing.cancel()
            observing.join()
            assertEquals(2, requests)
            assertEquals(1, cancelled)
        } finally {
            feed.close()
            session.close()
            http.close()
        }
    }

}
