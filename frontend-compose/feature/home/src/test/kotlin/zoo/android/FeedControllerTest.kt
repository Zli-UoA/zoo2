package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.StandardTestDispatcher
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.coroutineScope
import kotlin.test.assertNull
import kotlin.test.assertTrue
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
    private class Window(private val actions: kotlinx.coroutines.CoroutineScope? = null) : FeedNavigation {
        override val navigation = NavigationHistory()
        override var feedScreenRevision by androidx.compose.runtime.mutableIntStateOf(0)
        override var overlay: String? by androidx.compose.runtime.mutableStateOf(null)
        override var query = ""
        override fun advanceFeedScreen() { feedScreenRevision++ }
        override fun closeFeedMedia() = Unit
        override fun clearFeedConfirmation() = Unit
        var last: kotlinx.coroutines.Job? = null
        override fun request(block: suspend () -> Unit) {
            last = checkNotNull(actions).launch { block() }
        }
    }

    @Test fun updatedDetailReachesBothWindowsBeforeOlderWriteAndNeverRestoresRemovedReplies() = runTest {
        val old = obj("id" to "story", "content" to "以前")
        val reply = obj("id" to "reply", "parent_id" to "story")
        val edited = obj("id" to "story", "content" to "更新")
        val writing = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var saved = """{"posts":[$old,$reply]}"""
        var requests = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/home/story/thread") awaitCancellation()
                respond(if (++requests == 1) "[$old,$reply]" else "[$edited]")
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://feed.test", "/api/shapes", "windows", false)
        val platform = testAndroidPlatform(activity, http, config)
        val key = zoo.ActivityPubDisplay.thread("story")
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String) = saved.takeIf { key == zoo.ActivityPubDisplay.thread("story") }
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                if (key != zoo.ActivityPubDisplay.thread("story")) return false
                if (writing.complete(Unit)) release.await()
                saved = value
                return true
            }
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val mapper = testPendingEntries(session, platform)
        val windows = List(3) { FeedController(session, platform, Window(), mapper) }
        val (first, second, third) = windows
        try {
            first.openPost("story")
            second.openPost("story")
            val earlier = launch { first.reloadActivePost() }
            writing.await()
            val latest = launch { second.reloadActivePost(revalidate = true) }
            testScheduler.runCurrent()
            assertEquals(listOf(edited), second.postDetail)
            assertEquals(listOf(edited), first.postDetail)
            third.openPost("story")
            assertEquals(listOf(edited), third.postDetail)
            third.restoreFeedDisplay()
            assertEquals(listOf(edited), third.postDetail)
            release.complete(Unit)
            earlier.join()
            latest.join()
            assertEquals(2, requests)
            assertEquals("""{"posts":[$edited]}""", transport.readCache(key))
        } finally {
            release.complete(Unit)
            windows.forEach { it.close() }
            session.close()
            http.close()
        }
    }

    @Test fun deletionReachesOtherWindowsAndNewVisitsBeforeSlowStorageOrAnOlderResponse() = runTest {
        val post = obj("id" to "gone", "content" to "消した投稿")
        val quote = obj("id" to "keep", "quote" to obj("post" to post))
        val requested = CompletableDeferred<Unit>()
        val response = CompletableDeferred<Unit>()
        val removing = CompletableDeferred<Unit>()
        val storage = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                when (request.url.encodedPath) {
                    "/api/home/gone/thread" -> {
                        requested.complete(Unit)
                        response.await()
                        respond("[$post]")
                    }
                    "/api/home" -> respond("[]")
                    else -> awaitCancellation()
                }
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://feed.test", "/api/shapes", "delete", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun revokeActivityPubDisplay(targets: Set<String>, generation: Long?) {
                assertEquals(setOf(zoo.ActivityPubDisplay.post("gone")), targets)
                removing.complete(Unit)
                storage.await()
            }
            override suspend fun readCache(key: String) =
                if (key == zoo.ActivityPubDisplay.thread("gone") && !storage.isCompleted) """{"posts":[$post]}""" else null
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val mapper = testPendingEntries(session, platform)
        fun window() = FeedController(session, platform, Window(), mapper, startupHome = zoo.SavedHome("home", listOf(post, quote)))
        val first = window()
        val second = window()
        val history = window()
        val third = FeedController(session, platform, Window(), mapper)
        try {
            second.openPost("gone")
            assertEquals(listOf(post), second.postDetail)
            history.openPost("gone")
            history.openPost("keep")
            val refresh = launch { second.reloadActivePost() }
            requested.await()
            val deletion = launch { first.postDeleted("gone") }
            removing.await()
            assertNull(second.openedPostId)
            assertTrue(second.postDetail.isEmpty())
            val filtered = obj("id" to "keep", "quote" to obj())
            assertEquals(listOf(filtered), second.home.posts)
            assertEquals(listOf(filtered), history.postDetail)
            history.closePost()
            assertNull(history.openedPostId)
            third.openPost("gone")
            val restore = launch { third.restoreFeedDisplay() }
            response.complete(Unit)
            refresh.join()
            storage.complete(Unit)
            deletion.join()
            restore.join()
            assertTrue(third.postDetail.isEmpty())
            assertTrue(second.postDetail.isEmpty())
            assertTrue(session.cachedHomeDetail("post:gone").isEmpty())
        } finally {
            response.complete(Unit)
            storage.complete(Unit)
            listOf(first, second, history, third).forEach(FeedController::close)
            session.close()
            http.close()
        }
    }

    @Test fun followUsesTheSelectedActorAndUnfollowRevokesEveryWindowBeforeTheDiskWrite() = runTest {
        val actor = "https://social.test/users/actor"
        val before = obj("id" to actor, "remote" to true)
        val post = obj("id" to "private", "content" to "フォロワーだけ")
        val updates = mutableListOf<String>()
        var accounts = 0
        val confirmed = obj("id" to actor, "remote" to true, "display_name" to "現在の名前")
        val ready = CompletableDeferred<Unit>()
        val removing = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                when (request.url.encodedPath) {
                    "/api/activitypub/accounts" -> {
                        assertEquals(actor, request.url.parameters["actor"])
                        accounts++
                        respond(if (updates.isEmpty()) "$confirmed" else """{"id":"$actor","remote":true,"following":true}""")
                    }
                    "/api/activitypub/follows" -> {
                        updates += request.method.value
                        if (request.method.value == "GET") respond("[]") else respond("""{"actor_id":"$actor"}""")
                    }
                    "/api/home" -> respond(if (updates.isEmpty()) "[$post]" else "[]")
                    else -> awaitCancellation()
                }
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://feed.test", "/api/shapes", "profile", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun revokeActivityPubDisplay(targets: Set<String>, generation: Long?) {
                assertEquals(setOf(zoo.ActivityPubDisplay.audience), targets)
                removing.complete(Unit)
                finish.await()
            }
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                if (key == zoo.ActivityPubDisplay.profilePosts(actor)) ready.complete(Unit)
                return true
            }
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val mapper = testPendingEntries(session, platform)
        val main = Window(backgroundScope)
        val extra = Window(backgroundScope)
        fun view(window: Window) = FeedController(session, platform, window, mapper, zoo.SavedHome("home", listOf(post)))
        val first = view(main)
        val second = view(extra)
        val thread = view(Window())
        val passive = view(Window())
        try {
            thread.openPost("private")
            passive.openProfile(before)
            for (feed in listOf(first, second)) {
                feed.openProfile(before)
                backgroundScope.launch { feed.observeProfile(online = true) }
            }
            ready.await()
            assertEquals(confirmed, passive.profile)
            assertEquals(listOf(post), passive.profileTimeline!!.posts)
            assertEquals(1, accounts)
            assertEquals(zoo.android.ui.FollowState.Follow, first.followState)
            first.toggleProfileFollow()
            second.toggleProfileFollow()
            main.last!!.join()
            assertNull(extra.last)
            assertEquals(listOf("POST"), updates)
            assertEquals(2, accounts)
            assertEquals(zoo.android.ui.FollowState.Unfollow, second.followState)
            second.toggleProfileFollow()
            removing.await()
            assertTrue(first.profileTimeline!!.posts.isEmpty())
            assertTrue(second.profileTimeline!!.posts.isEmpty())
            assertTrue(passive.profileTimeline!!.posts.isEmpty())
            assertTrue(thread.home.posts.isEmpty())
            assertTrue(thread.postDetail.isEmpty())
            finish.complete(Unit)
            extra.last!!.join()
            assertEquals(listOf("POST", "DELETE"), updates)
            assertEquals(zoo.android.ui.FollowState.Follow, first.followState)
        } finally {
            finish.complete(Unit)
            listOf(first, second, thread, passive).forEach(FeedController::close)
            session.close()
            http.close()
        }
    }

    @Test fun deletingAQuoteWhileSendingKeepsMyDraftButCannotRestoreTheOriginal() = runTest {
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.method.value == "POST" && request.url.encodedPath == "/api/home") {
                    started.complete(Unit)
                    finish.await()
                    respond("{}", HttpStatusCode.ServiceUnavailable)
                } else respond("[]")
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://feed.test", "/api/shapes", "quote", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = draftSession(platform, config, http, backgroundScope) { emptyMap() }
        val feed = FeedController(session, platform, Window(), testPendingEntries(session, platform))
        val composer = feed.composer
        try {
            composer.restorePostSettings()
            val quote = zoo.android.ui.TimelineItem("source", "作者", "引用元", "")
            composer.quote(quote)
            composer.postDraft = "入力した内容"
            composer.send()
            started.await()
            composer.quote(quote)
            feed.postDeleted("source")
            assertNull(composer.quoteDraft)
            assertNull(composer.withOutgoing(emptyList()).single().quote)
            finish.complete(Unit)
            testScheduler.runCurrent()
            val failed = composer.withOutgoing(emptyList()).single()
            assertNull(failed.quote)
            checkNotNull(failed.recoverDraft)()
            assertEquals("入力した内容", composer.postDraft)
            assertNull(composer.quoteDraft)
        } finally {
            finish.complete(Unit)
            feed.close()
            session.close()
            platform.close()
            http.close()
        }
    }

    @Test fun profileRestoresColorsWithoutAStartupHomeAndDropsAResponseThatForbidsStorage() = runTest {
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (!request.url.encodedPath.endsWith("/instance-colors")) awaitCancellation()
                respond("""{"remote.example":"#112233"}""",
                    headers = headersOf(HttpHeaders.CacheControl, "private, no-store"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "offline-colors", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env.copy(online = false))
        val reader = FeedController(session, platform, Window(), testPendingEntries(session, platform))
        val account = ShareAccount(config.apiBaseUrl, config.userId)
        try {
            platform.writeCache(zoo.instanceColorsCacheKey, obj("remote.example" to 777, "other.example" to 888).toString())
            reader.loadInstanceColors(listOf("remote.example"))
            assertEquals(777, reader.instanceColors["remote.example"])
            session.update(session.env.copy(online = true))
            reader.loadInstanceColors(listOf("remote.example"))
            assertEquals(0x112233, reader.instanceColors["remote.example"])
            assertEquals(mapOf("other.example" to 888), readSavedHomeDisplay(activity, account).instanceColors)
        } finally {
            reader.close()
            session.close()
            http.close()
        }
    }

    @Test fun twoWindowsMergeInstanceColorsAndOnlyTheCurrentConnectionCanRemoveThem() = runTest {
        val paths = mutableListOf<String?>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (!request.url.encodedPath.endsWith("/instance-colors")) awaitCancellation()
                val name = request.url.parameters["hosts"]
                paths += name
                when (paths.size) {
                    1 -> respond("""{"red.example":"#FF0000"}""")
                    2 -> respond("""{"blue.example":"#0000ff"}""")
                    3 -> respond("{}", HttpStatusCode.ServiceUnavailable)
                    4 -> respond("""{"red.example":null}""")
                    else -> respond("{}", HttpStatusCode.Forbidden)
                }
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "colors", false)
        val account = ShareAccount(config.apiBaseUrl, config.userId)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        fun open() = FeedController(session, platform, Window(), testPendingEntries(session, platform))
        val first = open()
        val second = open()
        val red = listOf("red.example")
        val blue = listOf("blue.example")
        fun disk() = readSavedHomeDisplay(activity, account).instanceColors
        try {
            first.loadInstanceColors(red)
            assertEquals(0xff0000, second.instanceColors["red.example"])
            second.loadInstanceColors(blue)
            coroutineScope {
                launch { first.loadInstanceColors(red + blue) }
                launch { second.loadInstanceColors(blue + red) }
            }
            assertEquals(listOf<String?>("red.example", "blue.example"), paths)
            assertEquals(mapOf("red.example" to 0xff0000, "blue.example" to 255), disk())
            session.update(session.env, reconnect = true)
            first.loadInstanceColors(red)
            assertEquals(0xff0000, second.instanceColors["red.example"])
            session.update(session.env, reconnect = true)
            second.loadInstanceColors(red)
            assertNull(first.instanceColors["red.example"])
            assertEquals(mapOf("blue.example" to 255), disk())
            second.loadInstanceColors(blue)
            assertNull(first.instanceColors["blue.example"])
            assertTrue(disk().isEmpty())
            assertEquals(5, paths.size)
        } finally {
            first.close()
            second.close()
            session.close()
            http.close()
        }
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
