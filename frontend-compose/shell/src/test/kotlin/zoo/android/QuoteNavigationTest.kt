package zoo.android

import android.app.Activity
import android.content.Intent
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import zoo.android.ui.InputTool
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodeURLParameter
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.nested
import zoo.readActivityPubDisplay
import zoo.obj
import zoo.text
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryOperation
import zoo.android.ui.EntryOperationStatus
import zoo.android.ui.InputState

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class QuoteNavigationTest {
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
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = zoo.SavedHome("home", listOf(post)))
        try {
            state.resumeHome()
            state.home.awaitUpdate()
            assertEquals(listOf(post), state.home.posts)
            assertEquals(1, homeGets)
            state.homeInvalidated(zoo.HomeLive.Refresh.Resume)
            state.home.awaitUpdate()
            assertEquals(emptyList<zoo.Row>(), state.home.posts)
            assertEquals(2, homeGets)
        } finally {
            state.close()
            phone.close()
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
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            state.dispatch(AndroidUiAction.OpenPost("saved"), AndroidScreen.Home(emptyList()), null, emptyList(), null, null) {}
            val observing = backgroundScope.launch { state.observeActivePost() }
            firstStarted.await()
            repeat(4) { state.homeInvalidated(zoo.HomeLive.Refresh.Change) }
            assertEquals(1, requests)
            assertEquals(0, cancelled)
            finish.complete(Unit)
            secondStarted.await()
            assertEquals("最新の投稿", state.postDetailEntries(emptyMap()).single().body)
            state.closePost()
            // The route key in ConnectedScreens cancels the observer when leaving the detail.
            observing.cancel()
            observing.join()
            assertEquals(2, requests)
            assertEquals(1, cancelled)
        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun restoredNotificationOpensOfflineThreadAndReconnectDropsForbiddenContent() = runTest {
        val paths = mutableListOf<String>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val path = request.url.encodedPath
                if (path == "/api/activitypub/notifications/read") return@addHandler respond("{}")
                if (!path.startsWith("/api/home/")) awaitCancellation()
                paths += path
                respond("{}", HttpStatusCode.Forbidden, headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://restored.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        val thread = zoo.ActivityPubDisplay.thread("saved")
        val epoch = platform.activityPubDisplayGeneration()
        try {
            platform.writeActivityPubDisplay(thread, """{"posts":[{"id":"saved","content":"保存済み本文"}]}""", epoch)
            platform.writeActivityPubDisplay(zoo.ActivityPubDisplay.notifications,
                """{"unread_count":1,"items":[{"id":"notice","kind":"like","post_id":"saved","actor_id":"someone"}]}""", epoch)
            session.activityPubNotifications.refresh().join()
            val notice = session.notificationInbox.snapshot().single()
            assertEquals("post:saved", notice.target)
            state.dispatch(AndroidUiAction.OpenNotification(assertNotNull(notice.target)),
                AndroidScreen.Notifications(emptyList()), null, emptyList(), null, null) {}
            state.restoreFeedDisplay()
            assertEquals("保存済み本文", state.postDetailEntries(emptyMap()).single().body)
            assertTrue(paths.isEmpty())

            platform.online(true)
            session.update(platform.env.copy(path = "/notifications"))
            platform.revokeActivityPubDisplay(setOf(zoo.ActivityPubDisplay.actor("unrelated")))
            session.activityPubNotifications.markRead(listOf("notice"))
            val disk = platform.readActivityPubDisplay(zoo.ActivityPubDisplay.notifications)
            assertEquals("0", disk.text("unread_count"))
            state.reloadActivePost()
            assertEquals(listOf("/api/home/saved/thread"), paths)
            assertTrue(state.postDetail.isEmpty())
            assertNull(platform.readCache(thread))
            assertNull(platform.readCache(zoo.ActivityPubDisplay.notifications))
        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun replyCompletedInAChannelIsNotRestoredAsADraft() = runTest {
        val sent = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/home" || request.method.value != "POST") awaitCancellation()
                sent.await()
                respond("{}", headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            state.composer.restorePostSettings()
            session.cacheHomeDetail("post:A", listOf(obj("id" to "A", "visibility" to "local", "content" to "#dev")))
            state.dispatch(AndroidUiAction.OpenPost("A"), AndroidScreen.Home(emptyList()), null, emptyList(), null, null) {}
            state.replyDraft = "reply A"
            val screen = AndroidScreen.Post(state.postDetailEntries(emptyMap()).single(), emptyList(), InputState())
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), screen, null, emptyList(), null, null) {}
            runCurrent()
            assertTrue(state.saving)
            state.openHashtag("dev")
            sent.complete(Unit)
            runCurrent()
            assertFalse(state.saving)
            state.navigation.backFromContent(null, state::backInHistory) { error("Expected post A") }
            assertEquals("A", state.openedPostId)
            assertEquals("", state.replyDraft)
            assertNotNull(state.replyLastSend)
        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
            activity.finish()
        }
    }

    @Test
    fun returningThroughAChannelRestoresTheFirstPostAndItsReply() = runTest {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            fun open(id: String) {
                session.cacheHomeDetail("post:$id", listOf(obj("id" to id, "content" to "body $id")))
                state.dispatch(AndroidUiAction.OpenPost(id), AndroidScreen.Home(emptyList()), null, emptyList(), null, null) {}
            }
            open("A")
            state.replyDraft = "reply A"
            state.openHashtag("dev")
            open("B")
            state.replyDraft = "reply B"
            state.closePost()
            assertNull(state.overlay)
            assertEquals("dev", state.navigation.channelId)
            state.backInHistory()
            assertEquals("post", state.overlay)
            assertEquals("A", state.openedPostId)
            assertEquals("body A", state.postDetail.single().text("content"))
            assertEquals("reply A", state.replyDraft)
            state.closePost()
            assertNull(state.overlay)

        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
            activity.finish()
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun parentActionsUseKnownStateAndUpdateItOnlyAfterSuccess() = runTest {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val methods = mutableListOf<String>()
        val finish = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath !in listOf("/api/activitypub/reposts", "/api/activitypub/reactions")) awaitCancellation()
                methods += request.method.value
                finish.await()
                respond("{}", if (methods.size == 1) HttpStatusCode.BadRequest else HttpStatusCode.OK)
            }
        }))
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val parent = obj("id" to "root", "remote" to true, "visibility" to "public", "content" to "Parent")
        val reply = obj("id" to "reply", "visibility" to "public", "parent_id" to "root", "parent" to parent)
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = zoo.SavedHome("home", listOf(reply)))
        try {
            fun child() = state.entry(reply, emptyMap())
            fun root() = assertNotNull(child().replyTo?.post)
            fun renote() = state.dispatch(AndroidUiAction.ActOnEntry(root(), EntryOperation.Repost),
                AndroidScreen.Home(listOf(child())), null, emptyList(), null, null) {}
            renote()
            runCurrent()
            assertEquals("root", state.openedPostId)
            assertTrue(methods.isEmpty())
            renote()
            assertEquals(session.t("common.loading"), session.toast)
            platform.online(false)
            renote()
            assertEquals(session.t("offline.bannerTitle"), session.toast)
            platform.online(true)
            state.closePost()
            fun react(emoji: String = "👍") = state.dispatch(AndroidUiAction.ActOnEntry(root(), EntryOperation.React, emoji),
                AndroidScreen.Home(listOf(child())), null, emptyList(), null, null) {}
            react()
            runCurrent()
            assertEquals("root", state.openedPostId)
            assertTrue(methods.isEmpty())
            state.closePost()
            session.cacheHomeDetail("post:root", listOf(obj("id" to "root", "reposted" to true, "reposts" to 2,
                "likes" to 101, "reactions" to kotlinx.serialization.json.JsonArray(listOf(
                    obj("reaction" to "👍", "selected" to true, "count" to 1))))))
            assertTrue(root().reactions.single().selected)
            assertEquals(101L, root().reactionCount)
            assertEquals(true, root().reposted)
            renote()
            runCurrent()
            assertEquals(listOf("DELETE"), methods)
            assertEquals(EntryOperationStatus.Sending, root().operationStatus[EntryOperation.Repost])
            assertTrue(child().operationStatus.isEmpty())
            finish.complete(Unit)
            runCurrent()
            assertEquals(EntryOperationStatus.Failed, root().operationStatus[EntryOperation.Repost])
            assertEquals(true, root().reposted)
            renote()
            runCurrent()
            assertEquals(false, root().reposted)
            assertEquals(1L, root().repostCount)
            react()
            runCurrent()
            assertTrue(root().reactions.isEmpty())
            assertEquals(100L, root().reactionCount)
            react()
            runCurrent()
            assertTrue(root().reactions.single().selected)
            assertEquals(101L, root().reactionCount)
            react("🎉")
            runCurrent()
            assertEquals("🎉", root().reactions.single().value)
            assertEquals(101L, root().reactionCount)
            assertEquals(listOf("DELETE", "DELETE", "DELETE", "POST", "POST"), methods)
        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
            activity.finish()
        }
    }

    @Test fun directThreadRestoresThroughQuoteAndDirectEntryWithMemoryCacheDisabled() = runTest {
        val id = "https://social.example/notes/original"
        val original = obj("id" to id, "apub" to true, "remote" to true, "visibility" to "public", "content" to "Direct body")
        val reply = obj("id" to "reply", "parent_id" to id, "content" to "Saved reply")
        val source = obj("id" to "source", "visibility" to "public", "quote" to obj("uri" to id, "post" to original))
        var slow = false
        val refreshing = CompletableDeferred<Unit>()
        val allowResponse = CompletableDeferred<Unit>()
        HttpClient(MockEngine { request ->
            if (request.url.encodedPath != "/api/home/${id.encodeURLParameter()}/thread") awaitCancellation()
            if (slow) {
                refreshing.complete(Unit)
                allowResponse.await()
            }
            respond("[$original,$reply]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }).use { http ->
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
            val platform = testAndroidPlatform(activity, http, config)
            platform.saveNavigationCacheLimit(0)
            val transport = object : Platform by platform {
                override suspend fun headers() = emptyMap<String, String>()
            }
            val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
                backgroundScope, platform.env)
            session.setNavigationCacheLimit(0)
            val phone = AndroidPhoneHost(activity, session, http) {}
            fun screen() = ConnectedScreenState(session, platform, phone.controller,
                startupHome = zoo.SavedHome("home", listOf(source)))
            fun openQuote(state: ConnectedScreenState) {
                val entry = state.entry(source, emptyMap())
                state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                    AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            }
            try {
                screen().also { state ->
                    try {
                        openQuote(state)
                        state.reloadActivePost()
                        assertEquals(listOf("Direct body", "Saved reply"), state.postDetail.map { it.text("content") })
                        assertTrue(session.cachedHomeDetail("post:$id").isEmpty())
                    } finally { state.close() }
                }
                DisplayDatabase.open(activity, ShareAccount(config.apiBaseUrl, config.userId)).close(erase = false)
                val reopened = testAndroidPlatform(activity, http, config)
                reopened.online(false)
                val offlineTransport = object : Platform by reopened {
                    override suspend fun headers() = emptyMap<String, String>()
                }
                val restoredSession = Session(Repository(config, offlineTransport, http, backgroundScope, synchronize = false),
                    backgroundScope, reopened.env)
                restoredSession.setNavigationCacheLimit(0)
                val restoredPhone = AndroidPhoneHost(activity, restoredSession, http) {}
                val restored = ConnectedScreenState(restoredSession, reopened, restoredPhone.controller,
                    startupHome = zoo.SavedHome("home", listOf(source)))
                try {
                    openQuote(restored)
                    restored.restoreFeedDisplay()
                    assertEquals(listOf("Direct body", "Saved reply"), restored.postDetailEntries(emptyMap()).map { it.body })
                    restored.closePost()
                    restored.dispatch(AndroidUiAction.OpenPost(id), AndroidScreen.Home(emptyList()),
                        null, emptyList(), null, null) {}
                    restored.restoreFeedDisplay()
                    assertEquals(listOf("Direct body", "Saved reply"), restored.postDetailEntries(emptyMap()).map { it.body })
                    slow = true
                    reopened.online(true)
                    val reload = backgroundScope.launch { restored.reloadActivePost(revalidate = true) }
                    refreshing.await()
                    assertEquals(listOf("Direct body", "Saved reply"), restored.postDetailEntries(emptyMap()).map { it.body })
                    allowResponse.complete(Unit)
                    reload.join()
                    assertTrue(restoredSession.cachedHomeDetail("post:$id").isEmpty())
                } finally {
                    restored.close()
                    restoredPhone.close()
                    restoredSession.close()
                }
            } finally {
                phone.close()
                session.close()
                activity.finish()
            }
        }
    }

    @Test
    fun quoteOnlyOriginalStaysOpenWhenTheSourceStillGrantsAccess() = runTest {
        val originalId = "https://social.example/notes/original"
        val original = obj("id" to originalId, "remote" to true, "apub" to true, "visibility" to "public", "content" to "Original")
        val comment = "手書きのリンク\n\n<$originalId>"
        val source = obj("id" to "source", "visibility" to "public", "user_id" to "me", "content" to comment,
            "quote" to obj("uri" to originalId, "post" to original))
        val requests = mutableListOf<String>()
        var threadAvailable = false
        var sourceUnavailable = false
        var checking: CompletableDeferred<Unit>? = null
        var respondToCheck: CompletableDeferred<Unit>? = null
        val http = HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            val headers = headersOf(HttpHeaders.ContentType, "application/json")
            // The phone host loads its configuration and waits for calls independently of post navigation.
            if (path == "/api/sip/lines") return@MockEngine respond("""{"enabled":false,"lines":[]}""", headers = headers)
            if (path == "/api/shapes/call_invites") awaitCancellation()
            requests += path
            when (path) {
                "/api/home/${originalId.encodeURLParameter()}/thread" ->
                    if (threadAvailable) respond("[${original}]", headers = headers)
                    else respond("{}", HttpStatusCode.NotFound, headers)
                "/api/home/source" -> {
                    checking?.complete(Unit)
                    respondToCheck?.await()
                    if (sourceUnavailable) respond("{}", HttpStatusCode.ServiceUnavailable, headers)
                    else respond(source.toString(), headers = headers)
                }
                else -> error("Unexpected request: $path")
            }
        })
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val reply = obj("id" to "reply", "visibility" to "public", "parent_id" to "source", "parent" to source)
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = zoo.SavedHome("home", listOf(reply)))
        try {
            state.composer.restorePostSettings()
            val child = state.entry(reply, emptyMap())
            val entry = assertNotNull(child.replyTo?.post)
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(child)), null, emptyList(), null, null) {}
            assertEquals("Original", state.postDetailEntries(emptyMap()).single().body)
            assertEquals("post", state.overlay)
            assertEquals(originalId, state.openedPostId)

            state.reloadActivePost()

            assertEquals("post", state.overlay)
            assertEquals("Original", state.postDetail.single().nested("post").text("content"))
            assertFalse(state.postPending)
            val preview = state.postDetailEntries(emptyMap()).single()
            assertTrue(preview.readOnlyPost)
            assertEquals(originalId, state.postOriginalUrl())
            assertFalse(preview.canReact)
            assertFalse(preview.canRepost)
            assertFalse(preview.canQuoteRenote)
            assertNull(state.replyOptions(originalId))
            assertEquals(listOf("/api/home/${originalId.encodeURLParameter()}/thread", "/api/home/source"), requests)
            assertTrue(platform.readActivityPubDisplay(zoo.ActivityPubDisplay.thread(originalId)).isEmpty())

            threadAvailable = true
            state.closePost()
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            state.reloadActivePost()
            val fullPost = state.postDetailEntries(emptyMap()).single()
            assertFalse(fullPost.readOnlyPost)
            assertEquals(originalId, state.postOriginalUrl())
            assertTrue(fullPost.canReact)
            assertTrue(fullPost.canRepost)
            assertTrue(fullPost.canQuoteRenote)
            assertNotNull(state.replyOptions(originalId))
            state.dispatch(AndroidUiAction.OpenProfile(obj("id" to "https://social.example/users/author")),
                AndroidScreen.Home(emptyList()), null, emptyList(), null, null) {}
            state.closeProfile()
            assertEquals("Original", state.postDetailEntries(emptyMap()).single().body)

            val channel = obj("id" to "encrypted-channel", "encrypted" to true)
            session.rememberEncryptedChannel(channel.text("id"))
            val detailScreen = AndroidScreen.Post(fullPost, emptyList(), InputState())
            state.dispatch(AndroidUiAction.ActOnEntry(fullPost, EntryOperation.Link, originalId),
                detailScreen, channel, emptyList(), null, null) {}
            assertNull(shadowOf(activity).nextStartedActivity)
            state.dispatch(AndroidUiAction.OpenPostOriginal,
                detailScreen, channel, emptyList(), null, null) {}
            val browserIntent = assertNotNull(shadowOf(activity).nextStartedActivity)
            assertEquals(Intent.ACTION_VIEW, browserIntent.action)
            assertEquals(originalId, browserIntent.dataString)

            threadAvailable = false
            state.closePost()
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            assertTrue(state.postDetailEntries(emptyMap()).single().readOnlyPost)
            state.reloadActivePost()
            state.dispatch(AndroidUiAction.OpenProfile(obj("id" to "https://social.example/users/author")),
                detailScreen, null, emptyList(), null, null) {}
            state.closeProfile()
            assertTrue(state.postDetailEntries(emptyMap()).single().readOnlyPost)
            assertNull(state.replyOptions(originalId))

            threadAvailable = true
            state.reloadActivePost()
            assertFalse(state.postDetailEntries(emptyMap()).single().readOnlyPost)
            assertNotNull(state.replyOptions(originalId))

            state.closePost()
            state.dispatch(AndroidUiAction.OpenPost(originalId),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            assertEquals(originalId, state.postOriginalUrl())
            assertFalse(state.postDetailEntries(emptyMap()).single().readOnlyPost)

            state.closePost()
            session.cacheHomeDetail("post:source", listOf(source))
            state.dispatch(AndroidUiAction.OpenPost("source"),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            val localPost = state.postDetailEntries(emptyMap()).single()
            val localScreen = AndroidScreen.Post(localPost, emptyList(), InputState())
            state.dispatch(AndroidUiAction.ActOnEntry(localPost, EntryOperation.Edit),
                localScreen, null, emptyList(), null, null) {}
            assertEquals(comment, state.editDraft)
            state.finishEditing()
            state.dispatch(AndroidUiAction.OpenPostOriginal, localScreen, null, emptyList(), null, null) {}
            val localIntent = assertNotNull(shadowOf(activity).nextStartedActivity)
            assertEquals(Intent.ACTION_VIEW, localIntent.action)
            assertEquals("https://zoo.test/home/posts/source", localIntent.dataString)

            state.closePost()
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            state.restoreFeedDisplay()
            assertEquals("Original", state.postDetailEntries(emptyMap()).single().body)
            threadAvailable = false
            state.reloadActivePost()
            val waiting = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            checking = waiting
            respondToCheck = release
            sourceUnavailable = true
            val rechecking = launch { state.reloadActivePost(revalidate = true) }
            waiting.await()
            try {
                assertEquals("Original", state.postDetailEntries(emptyMap()).single().body)
                assertTrue(state.postDetailEntries(emptyMap()).single().readOnlyPost)
            } finally {
                release.complete(Unit)
            }
            rechecking.join()
            assertTrue(state.postDetail.isEmpty())
            assertTrue(state.postLoadFailed)
            assertTrue(platform.readActivityPubDisplay(zoo.ActivityPubDisplay.thread(originalId)).isEmpty())
        } finally {
            state.close()
            phone.close()
            http.close()
        }
    }
}
