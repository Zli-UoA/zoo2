package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.headersOf
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class NotificationInboxBindingTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun channelRefreshKeepsBothSavedListsAndTheSelectedActionUntilActivityArrives() =
        refreshBoth(activityFirst = false)

    @Test fun confirmedEmptyActivityWaitsForTheCurrentShapeAndBlocksDeletedTargets() =
        refreshBoth(activityFirst = true)

    @Test fun temporaryActivityFailureKeepsTheWholeSavedListWhileTheShapeMovesAhead() =
        refreshBoth(activityFirst = true, retry = true)

    @Test fun namesAreNotReplacedBeforeTheNotificationBodies() =
        refreshBoth(activityFirst = false, namesFirst = true)

    @Test fun restoredItemsOnlyOpenExistingTargetsUntilTheNewInboxCanReplaceThem() =
        refreshBoth(activityFirst = true, handoff = true)

    @Test fun aDeletedChannelNotificationIsRemovedFromTheReturnPreview() =
        refreshBoth(activityFirst = true, deleteWhileAway = true)

    private fun refreshBoth(
        activityFirst: Boolean, retry: Boolean = false, namesFirst: Boolean = false, handoff: Boolean = false,
        deleteWhileAway: Boolean = false,
    ) = runTest {
        val names = CompletableDeferred<Unit>()
        val channels = CompletableDeferred<Unit>()
        val activity = CompletableDeferred<Unit>()
        val requests = mutableListOf<String>()
        var removed = false
        val showingList = mutableStateOf(true)
        val notice = """{"id":"local","user_id":"me","actor_id":"other","channel_id":"room",
            "message_id":"message","notification_type":"mention","created_at":"2026-12-01T00:00:00Z"}"""
        val second = notice.replace("local", "new").replace(":\"message\"", ":\"another\"")
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val path = request.url.encodedPath
                    if (request.url.parameters["live"] == "true") awaitCancellation()
                    when (path) {
                        "/api/shapes/users" -> {
                            requests += path
                            names.await()
                            respond("""[{"key":"other","value":{"id":"other","display_name":"更新後"},"headers":{"operation":"insert"}},
                                {"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                                "electric-handle" to listOf("u"), "electric-offset" to listOf("1_0"),
                                "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                                "content-type" to listOf("application/json")))
                        }
                        "/api/shapes/notifications" -> {
                            requests += path
                            channels.await()
                            val rows = when {
                                !removed -> """{"key":"local","value":$notice,"headers":{"operation":"insert"}},
                                    {"key":"new","value":$second,"headers":{"operation":"insert"}},"""
                                request.url.parameters["offset"] == "-1" ->
                                    """{"key":"new","value":$second,"headers":{"operation":"insert"}},"""
                                else -> """{"key":"local","value":$notice,"headers":{"operation":"delete"}},"""
                            }
                            respond("""[$rows{"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                                "electric-handle" to listOf("h"), "electric-offset" to listOf(if (removed) "2_0" else "1_0"),
                                "electric-cursor" to listOf(if (removed) "2" else "1"), "electric-schema" to listOf("{}"),
                                "content-type" to listOf("application/json")))
                        }
                        "/api/activitypub/notifications" -> {
                            requests += path
                            activity.await()
                            if (retry && requests.count { it == path } == 1) {
                                return@addHandler respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
                            }
                            respond("""{"items":[],"unread_count":0}""")
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String) = when (key) {
                shapeCacheKey(config, "notifications") -> "[$notice]"
                shapeCacheKey(config, "users") -> """[{"id":"other","display_name":"保存済み"}]"""
                ActivityPubDisplay.notifications -> """{"unread_count":1,"items":[{"id":"saved","kind":"like",
                    "actor_id":"other","post_id":"post","content":"saved","is_read":false}]}"""
                else -> null
            }
            override suspend fun writeCache(key: String, value: String) {}
            override suspend fun writeActivityPubDisplay(key: String, value: String, generation: Long,
                unavailable: Set<String>) = true
        }
        val app = Session(Repository(config, transport, http, backgroundScope),
            backgroundScope, platform.env, activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
        val startup = if (handoff) {
            val page = cachedNotificationPage(listOf(json.parseToJsonElement(notice).objectOrEmpty()),
                listOf(obj("id" to "other", "display_name" to "保存済み")), { key, _ -> key }, { it },
                listOf(obj("id" to "saved", "kind" to "like", "actor_id" to "other", "post_id" to "post")), 1)
            val rows = page.items.map { it.inboxItem() }
            CachedNotifications(rows, unreadCount = 2, page = InboxPage(page, rows))
        } else null
        val inbox = NotificationInboxBinding(app, startup)
        val frames = mutableListOf<Set<String>>()
        val authors = mutableListOf<Pair<Set<String>, String>>()
        val badges = mutableSetOf<Int>()
        val cached = setOf("channel:notification:local", "activitypub:saved")
        val fresh = setOf("channel:notification:local", "channel:notification:new")
        var items = emptyList<InboxItem>()
        try {
            app.activityPubNotifications.ensureLoaded()
            runCurrent()
            assertEquals(listOf("/api/activitypub/notifications", "/api/shapes/notifications", "/api/shapes/users"), requests.sorted())
            controller.get().setContent {
                val page = if (showingList.value) inbox.screen(emptyMap(), visible = true) else null
                val badge = if (handoff) notificationBadgeCount(app, startup) else null
                SideEffect {
                    if (badge != null) badges += badge
                    items = page?.items.orEmpty()
                    val ids = items.mapTo(mutableSetOf()) { it.id }
                    if ((frames.isNotEmpty() || ids == cached) && frames.lastOrNull() != ids) frames += ids
                    val name = items.firstOrNull { it.id.startsWith("channel:") }?.actors?.firstOrNull()?.name
                    if (frames.isNotEmpty() && name != null && authors.lastOrNull() != (ids to name)) authors += ids to name
                }
            }
            ui.waitUntil(5000) { runCurrent(); frames.lastOrNull() == cached }
            val local = AndroidUiAction.OpenNotification(assertNotNull(items.first { it.id.startsWith("channel:") }.target))
            val post = AndroidUiAction.OpenNotification(assertNotNull(items.first { it.id.startsWith("activitypub:") }.target))
            ui.runOnIdle {
                assertTrue(inbox.accepts(local))
                assertTrue(inbox.accepts(post))
                if (handoff) {
                    assertFalse(inbox.accepts(AndroidUiAction.ViewedNotification("channel:notification:local")))
                    assertEquals(setOf(2), badges)
                }
                if (namesFirst) names.complete(Unit)
                (if (activityFirst) activity else channels).complete(Unit)
                runCurrent()
                assertTrue(inbox.accepts(local))
                assertEquals(!activityFirst || retry, inbox.accepts(post))
            }
            ui.waitForIdle()
            assertEquals(listOf(cached), frames)
            (if (activityFirst) channels else activity).complete(Unit)
            if (retry) {
                runCurrent()
                ui.waitForIdle()
                assertEquals(listOf(cached), frames)
                assertTrue(inbox.accepts(post))
                app.activityPubNotifications.refresh()
            }
            runCurrent()
            ui.waitForIdle()
            if (!namesFirst) {
                assertEquals(listOf(cached), frames)
                names.complete(Unit)
            }
            ui.waitUntil(5000) { runCurrent(); frames.lastOrNull() == fresh && authors.lastOrNull()?.second == "更新後" }
            assertEquals(listOf(cached to "保存済み", fresh to "更新後"), authors)
            if (handoff) {
                assertTrue(inbox.accepts(AndroidUiAction.ViewedNotification("channel:notification:local")))
                assertEquals(setOf(2), badges)
            }
            assertEquals(listOf(cached, fresh), frames)
            assertTrue(inbox.accepts(local))
            assertFalse(inbox.accepts(post))
            assertEquals(if (retry) 4 else 3, requests.size)
            if (deleteWhileAway) {
                ui.runOnIdle { showingList.value = false }
                ui.runOnIdle { assertEquals(fresh, inbox.preview(emptyMap())?.items?.map { it.id }?.toSet()) }
                removed = true
                app.repo.notifications.refresh(reconnect = true)
                ui.waitUntil(5000) {
                    runCurrent()
                    val table = app.repo.notifications
                    val current = table.connectionRows.value ?: table.displayRows.value
                    current.map { it.text("id") } == listOf("new")
                }
                ui.runOnIdle {
                    assertEquals(listOf("channel:notification:new"), inbox.preview(emptyMap())?.items?.map { it.id })
                }
            }
        } finally {
            controller.pause().stop().destroy()
            app.close()
            http.close()
        }
    }

    @Test fun aRestoredListReturnsBeforeConnectionWithoutBringingBackADeletedPost() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        platform.online(false)
        val resume = CompletableDeferred<Unit>()
        val notices = listOf("gone", "kept").map { id ->
            obj("id" to id, "kind" to "like", "actor_id" to "other", "post_id" to id, "is_read" to false)
        }
        val transport = object : Platform by platform {
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String): String? {
                if (key != ActivityPubDisplay.notifications) return null
                resume.await()
                return obj("unread_count" to 2, "items" to kotlinx.serialization.json.JsonArray(notices)).toString()
            }
        }
        val app = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env, activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
        val page = cachedNotificationPage(emptyList(), emptyList(), { key, _ -> key }, { it }, notices, 2)
        val rows = page.items.map { it.inboxItem() }
        val startup = CachedNotifications(rows, unreadCount = 2, page = InboxPage(page, rows))
        val inbox = NotificationInboxBinding(app, startup)
        val gone = AndroidUiAction.OpenNotification(assertNotNull(rows.first { it.id == "activitypub:gone" }.target))
        val kept = AndroidUiAction.OpenNotification(assertNotNull(rows.first { it.id == "activitypub:kept" }.target))
        val showingList = mutableStateOf(true)
        var items = emptyList<InboxItem>()
        var firstReturn: List<InboxItem>? = null
        var recordingReturn = false
        var count = -1
        try {
            app.activityPubNotifications.ensureLoaded()
            runCurrent()
            controller.get().setContent {
                val shown = if (showingList.value) inbox.screen(emptyMap(), visible = true) else null
                val unread = notificationBadgeCount(app, startup)
                SideEffect {
                    items = shown?.items.orEmpty()
                    count = unread
                    if (recordingReturn && firstReturn == null && shown != null) firstReturn = shown.items
                }
            }
            ui.waitUntil(5000) { runCurrent(); items.size == 2 && count == 2 }
            ui.runOnIdle { showingList.value = false }
            ui.runOnIdle {
                assertEquals(setOf(gone.path, kept.path), inbox.preview(emptyMap())?.items?.mapNotNull { it.target }?.toSet())
            }
            app.activityPubAccess.revoke(ActivityPubAccess.Removal.Post("gone"))
            ui.runOnIdle {
                assertEquals(kept.path, inbox.preview(emptyMap())?.items?.singleOrNull()?.target)
            }
            ui.runOnUiThread {
                recordingReturn = true
                showingList.value = true
            }
            ui.runOnIdle {
                assertEquals(kept.path, firstReturn?.singleOrNull()?.target)
                assertFalse(inbox.accepts(AndroidUiAction.ViewedNotification("activitypub:kept")))
            }
            assertFalse(inbox.accepts(gone))
            assertTrue(inbox.accepts(kept))
            ui.waitUntil(5000) { runCurrent(); items.singleOrNull()?.id == "activitypub:kept" && count == 1 }
            resume.complete(Unit)
            runCurrent()
            ui.waitForIdle()
            assertEquals("activitypub:kept", items.single().id)
            assertEquals(1, count)
            assertFalse(inbox.accepts(gone))
        } finally {
            resume.complete(Unit)
            controller.pause().stop().destroy()
            app.close()
            http.close()
        }
    }

    @Test fun notificationListAndBadgeShareOneOfflineHeadAndRevokeItsActionsTogether() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        platform.online(false)
        var reads = 0
        val transport = object : Platform by platform {
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String): String? {
                if (key != ActivityPubDisplay.notifications) return null
                reads++
                return """{"unread_count":1,"items":[{"id":"first","kind":"like","actor_id":"other",
                    "post_id":"post","content":"saved","is_read":false}]}"""
            }
        }
        val app = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env, activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
        val inbox = NotificationInboxBinding(app)
        val showingList = mutableStateOf(true)
        var screen: AndroidScreen.Notifications? = null
        var count = -1
        var firstReturn: List<InboxItem>? = null
        var recordingReturn = false
        try {
            app.activityPubNotifications.ensureLoaded()
            runCurrent()
            controller.get().setContent {
                val shown = if (showingList.value) {
                    inbox.screen(emptyMap(), app.env.visible)
                } else null
                val badge = notificationBadgeCount(app)
                SideEffect {
                    screen = shown
                    count = badge
                    if (recordingReturn && firstReturn == null && shown != null) firstReturn = shown.items
                }
            }
            ui.waitUntil(5000) { runCurrent(); count == 1 && screen?.items?.size == 1 }
            val open = AndroidUiAction.OpenNotification(assertNotNull(screen?.items?.single()?.target))
            ui.runOnIdle {
                assertTrue(inbox.accepts(open))
                showingList.value = false
            }
            ui.runOnIdle {
                assertFalse(inbox.accepts(open))
                assertEquals(open.path, inbox.preview(emptyMap())?.items?.single()?.target)
            }
            ui.runOnUiThread {
                recordingReturn = true
                showingList.value = true
            }
            ui.runOnIdle { assertEquals(open.path, firstReturn?.singleOrNull()?.target) }
            ui.runOnIdle { showingList.value = false }
            ui.runOnIdle {
                app.activityPubNotifications.discardPost("post")
                assertNull(inbox.preview(emptyMap()))
                assertFalse(inbox.accepts(open))
                showingList.value = true
            }
            runCurrent()
            ui.waitForIdle()
            assertEquals(0, count)
            assertTrue(assertNotNull(screen).items.isEmpty())
            assertEquals(1, reads)
        } finally {
            controller.pause().stop().destroy()
            app.close()
            http.close()
        }
    }
}
