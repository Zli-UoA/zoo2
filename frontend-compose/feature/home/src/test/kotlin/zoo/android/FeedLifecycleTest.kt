package zoo.android

import androidx.activity.ComponentActivity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.HttpMethod
import io.ktor.http.encodedPath
import java.time.ZoneOffset
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.jsonObject
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class FeedLifecycleTest {
    private suspend fun TestScope.withSession(
        handler: MockRequestHandler, block: suspend (Session) -> Unit,
    ) {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler(handler)
        }))
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val android = testAndroidPlatform(controller.get(), http, config)
        val platform = object : Platform by android {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ) = true
            override suspend fun invoke(name: String, payload: String) = "{}"
        }
        val app = Session(Repository(config, platform, http, backgroundScope, synchronize = false),
            backgroundScope, android.env)
        try {
            block(app)
        } finally {
            app.close()
            controller.pause().stop().destroy()
            http.close()
        }
    }

    @Test fun discardedPostDoesNotReturnInFirstNotificationResponseOrBadge() = runTest {
        val started = CompletableDeferred<Unit>()
        val deliver = CompletableDeferred<Unit>()
        var requests = 0
        withSession({ request ->
            if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
            requests++
            started.complete(Unit)
            deliver.await()
            respond("""{"items":[{"id":"reply","target_post_id":"gone"},
                {"id":"like","post_id":"gone"},{"id":"other","post_id":"kept"}],
                "unread_count":3,"next_cursor":"more"}""")
        }) { app ->
            var listening = 0
            val inbox = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler)) {
                listening++
                { listening-- }
            }
            try {
                inbox.ensureLoaded()
                inbox.ensureLoaded()
                started.await()
                inbox.discardPost("gone")
                deliver.complete(Unit)
                runCurrent()
                assertEquals(1, requests)
                assertEquals(1, listening)
                assertEquals(listOf("other"), inbox.items.map { it.text("id") })
                assertEquals(1, inbox.unreadCount)
                assertEquals("more", inbox.nextCursor)
                app.update(app.env.copy(homeVisible = false))
                inbox.homeVisibilityChanged()
                assertTrue(inbox.items.isEmpty())
                assertEquals(0, listening)
                assertEquals(0, inbox.unreadCount)
                assertNull(inbox.nextCursor)
                app.update(app.env.copy(homeVisible = true))
                inbox.homeVisibilityChanged()
                runCurrent()
                assertEquals(2, requests)
                assertEquals(1, listening)
            } finally {
                deliver.complete(Unit)
                inbox.close()
            }
        }
    }

    @Test fun retiringBubbleVisitCannotReplaceTheNewRowsOrClearNewInput() = runTest {
        val old = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        var gets = 0
        val writes = mutableListOf<String>()
        withSession({ request ->
            if (request.url.encodedPath != "/api/bubble") awaitCancellation()
            when {
                request.method == HttpMethod.Post -> {
                    writes += json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject.text("content")
                    respond("""{"ok":true}""")
                }
                ++gets == 1 -> {
                    started.complete(Unit)
                    withContext(NonCancellable) { old.await() }
                    respond("""[{"user_id":"old"}]""")
                }
                else -> respond("""[{"user_id":"fresh"}]""")
            }
        }) { app ->
            val bubble = BubbleController(app)
            bubble.edit("previous")
            val first = backgroundScope.launch { bubble.run() }
            started.await()
            runCurrent()
            assertEquals("previous", writes.last())
            first.cancel()
            runCurrent()
            writes.clear()
            val second = backgroundScope.launch { bubble.run() }
            runCurrent()
            try {
                assertTrue(writes.all { it.isEmpty() })
                bubble.edit("next")
                assertEquals("next", bubble.input.value)
                advanceTimeBy(201)
                runCurrent()
                assertTrue(bubble.sharing.value)
                old.complete(Unit)
                first.join()
                assertEquals("fresh", bubble.entries.value.single().text("user_id"))
                assertEquals("next", writes.last())
                assertTrue(bubble.sharing.value)
            } finally {
                old.complete(Unit)
                second.cancelAndJoin()
            }
            assertTrue(bubble.entries.value.isEmpty())
            assertFalse(bubble.sharing.value)
            assertEquals("", writes.last())
            assertEquals("next", bubble.input.value)
            advanceTimeBy(2_000)
            assertEquals(2, gets)
        }
    }

    @Test fun cancelledPreparationCannotPublishOverTheNextVisit() = runTest {
        val delayed = CompletableDeferred<Unit>()
        val store = FeedPreparation<String>(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            store.dispatch(FeedInput { withContext(NonCancellable) { delayed.await() }; "old" })
            runCurrent()
            store.dispatch(null)
            store.dispatch(FeedInput { "current" })
            runCurrent()
            assertEquals("current", store.state.value?.content)
            delayed.complete(Unit)
            runCurrent()
            assertEquals("current", store.state.value?.content)
        } finally {
            delayed.complete(Unit)
            store.close()
        }
    }

    @Test fun confirmedSendCapturesTheDraftBeforeItsFirstSuspensionAndOnlyClearsThatRevision() = runTest {
        val submitted = CompletableDeferred<Unit>()
        val done = CompletableDeferred<Unit>()
        withSession({ awaitCancellation() }) { app ->
            val reply = ReplyDraft()
            reply.value = "accepted"
            var sent: String? = null
            app.acceptFeedSend request@ {
                if (reply.value.isEmpty()) return@request
                val version = reply.revision
                sent = reply.value
                submitted.await()
                if (version == reply.revision) reply.value = ""
                done.complete(Unit)
            }
            assertEquals("accepted", sent)
            reply.value = "next"
            submitted.complete(Unit)
            done.await()
            assertEquals("next", reply.value)
        }
    }

    @Test fun refreshingTheHomeKeepsTheVisibleParentButDropsItsRemovedReply() = runTest {
        val appearance = FeedAppearance("https://feed.test", "me", "ja", ZoneOffset.UTC,
            { it }, emptyMap(), emptyMap(), emptyMap())
        val parent = obj("id" to "parent", "user_id" to "me", "content" to "散歩", "visibility" to "public")
        val reply = obj("id" to "reply", "content" to "行こう", "user_id" to "me", "visibility" to "public",
            "parent" to parent, "parent_id" to "parent")
        val posts = listOf(reply)
        val previous = FeedRowsInput(posts, appearance, FeedOptions(), posts, emptyList(), emptyList(),
            emptyMap(), null, false, emptyList()).prepare(null)
        val stillVisible = previous.remainingHomeEntries(listOf(parent))
        assertEquals(listOf("parent"), stillVisible.map { it.id })
        assertEquals("散歩", stillVisible.single().body)
        assertTrue(previous.remainingHomeEntries(emptyList()).isEmpty())
        assertTrue(previous.remainingHomeEntries(listOf(obj("id" to "parent", "original_visible" to false))).isEmpty())
        assertTrue(previous.remainingHomeEntries(listOf(obj("id" to "reply", "parent_id" to "parent"))).isEmpty())
    }

    @Test fun unchangedPostsKeepTheirRowsButQuotePermissionsAndPendingCountFollowTheCurrentInput() = runTest {
        val appearance = FeedAppearance("https://feed.test", "me", "ja", ZoneOffset.UTC,
            { it }, emptyMap(), emptyMap(), emptyMap())
        val parent = obj("id" to "parent", "user_id" to "me", "content" to "p", "visibility" to "public")
        val own = obj("id" to "p", "content" to "text", "user_id" to "me", "visibility" to "public",
            "parent" to parent, "parent_id" to "parent")
        val first = listOf(own)
        val next = listOf(obj("id" to "new", "visibility" to "public")) + first
        fun input(posts: List<Row>, readOnly: Boolean = false) = FeedRowsInput(
            posts, appearance, FeedOptions(readOnly = readOnly), posts, emptyList(), emptyList(),
            emptyMap(), if (readOnly) "p" else null, false, next)
        val previous = input(first).prepare(null)
        assertEquals(1, previous.newNoteCount)
        val current = input(next).prepare(previous)
        assertEquals(0, current.newNoteCount)
        assertSame(previous.entries.single(), current.entries.last())
        val quote = input(first, readOnly = true).prepare(null)
        val root = assertNotNull(quote.root)
        assertFalse(root.editable)
        assertFalse(root.canReact)
        assertTrue(assertNotNull(root.replyTo?.post).readOnlyPost)
    }

    @Test fun replyDraftRetainsItsIdentityAcrossBackAndDistinguishesRetypedText() {
        val reply = ReplyDraft()
        reply.value = "first"
        val accepted = reply.revision
        reply.value = "second"
        reply.restore("first", accepted)
        assertEquals(accepted, reply.revision)
        reply.value = ""
        reply.value = "first"
        assertNotEquals(accepted, reply.revision)
    }
}
