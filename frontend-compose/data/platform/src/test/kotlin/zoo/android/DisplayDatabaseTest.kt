package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.*
import zoo.instanceColorsCacheKey
import zoo.channelPinCacheKey
import zoo.ActivityPubDisplay
import zoo.JoinedThreads
import zoo.TopicRegistry
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import zoo.ChannelReadPosition
import zoo.ConversationViewport
import zoo.PageScope
import zoo.PageState
import zoo.decodeCachedMessagePage
import zoo.decodeDisplayHistory
import zoo.encodeDisplayHistory
import zoo.encodeDisplayReplies
import zoo.obj
import zoo.text
import zoo.JoinedThread
import zoo.channelReadPositionsCacheKey
import zoo.encodeChannelReadPositions
import zoo.encodeJoinedThreads
import zoo.joinedThreadsCacheKey
import zoo.shapeCacheKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class DisplayDatabaseTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private val user = ShareAccount("https://display.test", "me")
    private val config = zoo.Config(user.server, "/api/shapes", user.userId, false)
    private val rooms = shapeCacheKey(config, "channels")
    private val messages = shapeCacheKey(config, "messages", mapOf("channel_id" to "c"), onDemand = true)
    private val raw = """{"rows":[{"channel_id":"c","id":"m","content":"body"}]}"""
    private val legacy get() = AccountCache(accountCacheDirectory(context, user.server, user.userId))

    private fun traceSql(sql: String, args: Array<out Any?>): String {
        val values = args.iterator()
        return Regex("[?]").replace(sql) {
            when (val value = values.next()) {
                null -> "NULL"
                is Number -> value.toString()
                is Boolean -> if (value) "1" else "0"
                is ByteArray -> "X'" + value.joinToString("") { "%02x".format(it) } + "'"
                else -> android.database.DatabaseUtils.sqlEscapeString(value.toString())
            }
        }
    }

    @Test fun projectedSettingRestoresConfirmedEmptyAndCannotReturnAfterRevocation() = runBlocking {
        val account = user.copy(userId = "settings")
        val trace = mutableListOf<String>()
        val db = DisplayDatabase.open(context, account) { sql, args -> trace += traceSql(sql, args) }
        fun read() = AccountReadStore.Registry().open(context, account).entry(ThemeTopics, Unit)
        trace += "-- missing"
        val first = read()
        assertNull(first.value)
        val named = TopicRegistry(listOf(zoo.android.ui.ThemeTopic("team", "Team")))
        trace += "-- save"
        first.publish(named, reusable = true)
        trace += "-- read"
        val restored = read()
        assertEquals(named, restored.value)
        trace += "-- empty"
        restored.publish(TopicRegistry(emptyList()), reusable = true)
        trace += "-- confirmed"
        val empty = read()
        assertEquals(TopicRegistry(emptyList()), empty.value)
        trace += "-- revoke"
        empty.invalidate()
        trace += "-- revoked"
        assertNull(read().value)
        trace += "-- end"
        java.io.File("build/display-settings.sql").writeText(trace.joinToString("\n"))
        db.close(erase = true)
    }

    @Test fun aDeniedTimelineCannotReopenThroughAnOldFileOrAnEarlierWrite() {
        val home = zoo.homeTimelineCacheKey("home")
        val local = zoo.homeTimelineCacheKey("local")
        val cache = DisplayCache(context, user)
        val blocked = """{"timeline":"home","posts":[{"id":"blocked"}]}"""
        val kept = """{"timeline":"local","posts":[{"id":"kept"}]}"""
        legacy.write(home, blocked)
        legacy.write(zoo.legacyStartupHomeCacheKey, blocked)
        cache.writeActivityPub(local, kept, cache.activityPubGeneration())
        val earlier = cache.activityPubGeneration()
        cache.revokeActivityPub(setOf(home), null)
        cache.writeActivityPub(home, blocked, earlier)
        cache.db.close(erase = false)
        val reopened = DisplayCache(context, user)
        assertNull(reopened.read(home))
        assertNull(reopened.read(zoo.legacyStartupHomeCacheKey))
        assertEquals(kept, reopened.read(local))
        reopened.db.close(erase = true)
    }

    @Test fun activityPubWindowsUseAccountAndPermissionGeneration() {
        val cache = DisplayCache(context, user)
        val initial = cache.activityPubGeneration()
        val actor = "https://remote.test/users/author"
        val id = "https://remote.test/posts/1"
        val post = obj("id" to id, "content" to "post")
        val home = zoo.homeTimelineCacheKey("home")
        val profile = ActivityPubDisplay.profile(actor)
        val profilePosts = ActivityPubDisplay.profilePosts(actor)
        val thread = ActivityPubDisplay.thread(id)
        val notifications = ActivityPubDisplay.notifications
        val notice = obj("id" to "n", "target_post_id" to id)
        val snapshots = mapOf(
            home to """{"timeline":"home","posts":[$post]}""",
            profile to obj("id" to actor, "summary" to "profile").toString(),
            profilePosts to """{"actor":"$actor","posts":[$post]}""",
            thread to """{"posts":[$post]}""",
            notifications to """{"items":[$notice],"unread_count":1}""",
        )
        snapshots.forEach { (key, value) -> cache.writeActivityPub(key, value, initial) }
        val legacyLocal = zoo.homeTimelineCacheKey("local")
        legacy.write(legacyLocal, """{"timeline":"local","posts":[$post]}""")
        cache.db.close(erase = false)
        val reopened = DisplayCache(context, user)
        for (key in snapshots.keys) {
            assertNotNull(reopened.read(key))
            assertNull(DisplayCache(context, user.copy(userId = "other")).read(key))
            assertNull(DisplayCache(context, user.copy(server = "https://else.test")).read(key))
        }

        reopened.revokeActivityPub(setOf(ActivityPubDisplay.post(id)), initial)
        assertNull(legacy.read(legacyLocal))
        for (key in listOf(home, legacyLocal, profilePosts, thread, notifications)) assertNull(reopened.read(key))
        assertNotNull(reopened.read(profile))
        reopened.writeActivityPub(thread, snapshots.getValue(thread), initial)
        assertNull(reopened.read(thread))
        reopened.writeActivityPub(thread, snapshots.getValue(thread), reopened.activityPubGeneration())
        assertNotNull(reopened.read(thread))
        reopened.revokeActivityPub(setOf(ActivityPubDisplay.actor(actor)), null)
        assertNull(reopened.read(profile))

        reopened.db.close(erase = true)
        assertNull(DisplayCache(context, user).read(thread))
    }

    @Test fun staleHomeWriteStillRevokesUnavailablePostUnlessNewerDisplayConfirmsIt() {
        val cache = DisplayCache(context, user)
        val key = zoo.homeTimelineCacheKey("home")
        val lost = ActivityPubDisplay.thread("lost")
        val kept = ActivityPubDisplay.thread("kept")
        val initial = cache.activityPubGeneration()
        cache.writeActivityPub(lost, """{"posts":[{"id":"lost"}]}""", initial)
        val request = cache.activityPubGeneration()
        cache.revokeActivityPub(setOf(ActivityPubDisplay.actor("unrelated")), null)
        cache.writeActivityPub(kept, """{"posts":[{"id":"kept"}]}""", cache.activityPubGeneration())
        cache.writeActivityPub(key, """{"timeline":"home","posts":[{"id":"late"}]}""", request,
            setOf(ActivityPubDisplay.post("lost"), ActivityPubDisplay.post("kept")))
        assertNull(cache.read(key))
        assertNull(cache.read(lost))
        assertNotNull(cache.read(kept))
        val olderFetch = cache.activityPubGeneration()
        val newest = """{"timeline":"home","posts":[{"id":"newest"}]}"""
        cache.writeActivityPub(key, newest, cache.activityPubGeneration())
        cache.writeActivityPub(key, """{"timeline":"home","posts":[{"id":"older"}]}""", olderFetch)
        assertEquals(newest, cache.read(key))
    }

    @Test fun individualReadDoesNotRefreshTheWindowDuringReadAll() {
        val cache = DisplayCache(context, user)
        val key = ActivityPubDisplay.notifications
        val original = """{"items":[{"id":"one","is_read":false}],"unread_count":2}"""
        cache.writeActivityPub(key, original, cache.activityPubGeneration())
        val started = cache.activityPubGeneration()
        cache.acknowledgeActivityPub(setOf("one"), null)
        cache.acknowledgeActivityPub(setOf("one"), started)
        assertTrue(assertNotNull(cache.read(key)).contains(""""unread_count":0"""))
    }

    @Test fun olderNotificationReadIsPersistedOnceWithoutRestoringAnInvalidatedWindow() {
        val cache = DisplayCache(context, user)
        val key = ActivityPubDisplay.notifications
        val original = """{"items":[{"id":"head","is_read":false}],"unread_count":2}"""
        cache.writeActivityPub(key, original, cache.activityPubGeneration())
        repeat(2) { cache.acknowledgeActivityPub(setOf("older"), null, setOf("older")) }
        cache.db.close(erase = false)

        val reopened = DisplayCache(context, user)
        val restored = assertNotNull(reopened.read(key))
        assertTrue(restored.contains(""""unread_count":1"""))
        assertTrue(restored.contains("""{"id":"head","is_read":false}"""))
        reopened.revokeActivityPub(setOf(key), null)
        reopened.acknowledgeActivityPub(setOf("older"), null, setOf("older"))
        assertNull(reopened.read(key))
    }

    @Test fun notificationReadChangesOnlyRowsInTheCurrentAccountWindow() {
        val key = ActivityPubDisplay.notifications
        val current = DisplayCache(context, user)
        val other = DisplayCache(context, user.copy(userId = "other"))
        val original = """{"items":[{"id":"read","is_read":false}],"unread_count":1}"""
        val refreshed = """{"items":[{"id":"read","is_read":false},{"id":"new","is_read":false}],"unread_count":2}"""
        current.writeActivityPub(key, original, current.activityPubGeneration())
        other.writeActivityPub(key, original, other.activityPubGeneration())
        val readStarted = current.activityPubGeneration()
        current.revokeActivityPub(setOf(ActivityPubDisplay.actor("irrelevant")), null)
        current.writeActivityPub(key, refreshed, current.activityPubGeneration())
        current.acknowledgeActivityPub(setOf("read"), readStarted)
        val result = assertNotNull(current.read(key))
        assertTrue(result.contains("""{"id":"read","is_read":true}"""))
        assertTrue(result.contains("""{"id":"new","is_read":false}"""))
        assertTrue(result.contains(""""unread_count":1"""))
        assertEquals(original, other.read(key))
        current.revokeActivityPub(setOf(key), null)
        current.acknowledgeActivityPub(setOf("read"), readStarted)
        assertNull(current.read(key))
    }

    @Test fun recordsActivityPubQueriesForBudgetReplay() {
        val trace = mutableListOf<String>()
        val account = user.copy(userId = "fixture")
        val db = DisplayDatabase.open(context, account) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, account)
        val id = "https://remote.test/posts/1"
        val post = obj("id" to id, "content" to "post")
        val thread = ActivityPubDisplay.thread(id)
        val notifications = ActivityPubDisplay.notifications
        val notice = obj("id" to "n", "post_id" to id)
        val initial = cache.activityPubGeneration()
        val otherId = "https://remote.test/posts/other"
        val unrelated = zoo.homeTimelineCacheKey("social")
        cache.writeActivityPub(unrelated, """{"timeline":"social","posts":[{"id":"$otherId"}]}""", initial)
        trace += "-- save"
        cache.writeActivityPub(thread, """{"posts":[$post]}""", initial)
        cache.writeActivityPub(notifications, """{"items":[$notice],"unread_count":1}""", initial)
        trace += "-- read"
        assertNotNull(cache.read(thread))
        trace += "-- acknowledge"
        cache.acknowledgeActivityPub(setOf("n"), null)
        trace += "-- revoke"
        cache.revokeActivityPub(setOf(ActivityPubDisplay.post(id)), initial)
        trace += "-- stale"
        cache.writeActivityPub(thread, """{"posts":[$post]}""", initial,
            setOf(ActivityPubDisplay.post(id), ActivityPubDisplay.post(otherId)))
        assertNull(cache.read(thread))
        trace += "-- end"
        assertNotNull(cache.read(unrelated))
        db.close(erase = false)
        java.io.File("build/display-activitypub.sql").writeText(trace.joinToString("\n"))
    }

    @Test fun conversationWindowsRestoreIndependentlyAndRejectOldGenerations() {
        val cache = DisplayCache(context, user)
        val channel = obj("id" to "c", "channel_name" to "general", "is_dm" to false, "encrypted" to false)
        cache.write(rooms, "[$channel]")
        val epoch = cache.db.transaction { generation("c") }!!
        val main = ConversationSlot.Main
        val replies = ConversationSlot.Replies("root")
        val focus = ConversationSlot.Focus("r2")
        val unread = ConversationSlot.Unread("01")
        val root = obj("id" to "root", "channel_id" to "c", "created_at" to "01")
        val r2 = obj("id" to "r2", "channel_id" to "c", "parent_id" to "root", "created_at" to "02")
        val reply = assertNotNull(encodeDisplayReplies(listOf(root, r2), "root", PageState(true, oldest = "02" to "r2"), "r2"))
        val focused = """{"rows":[$r2],"history":{"anchor":["02","r2"],"after":["02","r2"],"target":"r2","parent":"root","keys":["r2"],"unread":[]}}"""
        val boundary = """{"rows":[$root],"history":{"anchor":["01","root"],"target":"root","cursor":"01","reader":"me","keys":["root"],"unread":["root"]}}"""
        val viewport = ConversationViewport("r2", 17, false)
        cache.write(messages, """{"rows":[$root]}""", epoch)
        cache.writeConversation("c", main, epoch, null, ConversationViewport("root", 9, false))
        cache.writeConversation("c", replies, epoch, reply, viewport)
        cache.writeConversation("c", focus, epoch, focused, viewport)
        cache.writeConversation("c", unread, epoch, boundary, null)

        cache.db.close(erase = false)
        val reopened = DisplayCache(context, user)
        val mainWindow = assertNotNull(reopened.readConversation("c", main))
        assertEquals(listOf(root), decodeCachedMessagePage(mainWindow.raw).first)
        assertEquals(ConversationViewport("root", 9, false), mainWindow.viewport)
        val thread = assertNotNull(reopened.readConversation("c", replies))
        assertEquals(listOf(root, r2), decodeCachedMessagePage(thread.raw).first)
        assertEquals(viewport, thread.viewport)
        val history = assertNotNull(decodeDisplayHistory(assertNotNull(reopened.readConversation("c", focus)).raw))
        assertEquals(PageScope.Replies("root"), history.scope)
        assertTrue(history.hasNewer)
        assertEquals("01", decodeDisplayHistory(assertNotNull(reopened.readConversation("c", unread)).raw)?.cursor)
        assertNull(reopened.readConversation("c", ConversationSlot.Unread("02")))
        assertNull(reopened.readConversation("c", ConversationSlot.Replies("other")))
        assertNull(DisplayCache(context, user.copy(userId = "other")).readConversation("c", replies))

        val resume = ConversationSlot.Resume("root")
        val near = ConversationViewport("r2", 41, false)
        reopened.writeConversation("c", resume, epoch, reply, near)
        assertEquals(viewport, reopened.readConversation("c", replies)?.viewport)
        assertEquals(near, reopened.readBaseConversation("c", replies)?.viewport)
        // A link to the parent remains in the route after opening its ordinary Replies window.
        val rootFocus = ConversationSlot.Focus("root")
        val rootHistory = """{"rows":[$root],"history":{"anchor":["01","root"],"target":"root","keys":["root"],"unread":[]}}"""
        val rootPosition = ConversationViewport("root", 23, false)
        assertTrue(reopened.writeConversation("c", rootFocus, epoch, rootHistory, rootPosition))
        val parentLink = assertNotNull(decodeDisplayHistory(rootHistory))
        val slot = displayedConversationSlot(replies, rootFocus, parentLink, displayedHistory = null, viewingUnread = false)
        assertTrue(reopened.writeConversation("c", slot, epoch, null, near, live = true))
        assertEquals(rootPosition, reopened.readConversation("c", rootFocus)?.viewport)
        assertEquals(focus, displayedConversationSlot(replies, focus, history, history, viewingUnread = false))
        assertEquals(replies, displayedConversationSlot(replies, rootFocus, parentLink, history, viewingUnread = false))
        assertNull(reopened.readConversation("c", resume))
        assertEquals(near, reopened.readBaseConversation("c", replies)?.viewport)

        reopened.revoke(setOf("c"))
        for (slot in listOf(main, replies, focus, unread)) assertNull(reopened.readConversation("c", slot))
        reopened.allow(setOf("c"), listOf(channel), emptyList())
        assertTrue(assertNotNull(reopened.db.transaction { generation("c") }) > epoch)
        reopened.writeConversation("c", replies, epoch, reply, viewport)
        assertNull(reopened.readConversation("c", replies))
    }

    @Test fun focusedReplyReopensWithItsParentWithoutAnOrdinaryReplyWindow() = runBlocking {
        val cache = DisplayCache(context, user)
        val channel = obj("id" to "c", "channel_name" to "general", "is_dm" to false, "encrypted" to false)
        cache.write(rooms, "[$channel]")
        val root = obj("id" to "root", "channel_id" to "c", "created_at" to "01", "content" to "Parent")
        val reply = obj("id" to "r2", "channel_id" to "c", "parent_id" to "root", "created_at" to "02",
            "content" to "Focused reply")
        val history = assertNotNull(decodeDisplayHistory(
            """{"rows":[$reply],"history":{"anchor":["02","r2"],"target":"r2","parent":"root","keys":["r2"],"unread":[]}}"""))
        val epoch = cache.db.transaction { generation("c") }!!
        assertTrue(cache.writeConversation("c", ConversationSlot.Focus("r2"), epoch,
            history.encodeDisplayHistory(threadRoot = root), null))
        cache.db.close(erase = false)

        val offline = AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages)
        assertNull(offline.thread(channel, "root", "general", emptyMap(), "en") { it })
        val screen = assertIs<zoo.android.ui.AndroidScreen.Thread>(
            offline.focusedConversation(channel, "r2", "general", emptyMap(), "en", this) { it })
        assertEquals("Parent", screen.root.body)
        assertEquals(listOf("Focused reply"), screen.replies.map { it.body })
        assertEquals("r2", screen.focusMessage)
        DisplayCache(context, user).revoke(setOf("c"))
        assertNull(offline.focusedConversation(channel, "r2", "general", emptyMap(), "en", this) { it })
    }

    @Test fun replyIdAloneRestoresAnOlderPageAndItsViewportAcrossDatabaseReopen() = runBlocking {
        val trace = mutableListOf<String>()
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, user)
        val channel = obj("id" to "c", "channel_name" to "general", "is_dm" to false, "encrypted" to false)
        cache.write(rooms, "[$channel]")
        val root = obj("id" to "root", "channel_id" to "c", "created_at" to "000", "content" to "Parent")
        val replies = (1..100).map { index ->
            obj("id" to "r$index", "parent_id" to "root", "channel_id" to "c",
                "created_at" to index.toString().padStart(3, '0'), "content" to "Reply $index")
        }
        val epoch = cache.db.transaction { generation("c") }!!
        val bothPages = assertNotNull(zoo.encodeAcceptedReplies(listOf(root) + replies,
            "root", PageState(true, oldest = "001" to "r1")))
        assertTrue(cache.saveAcceptedReplies("c", "root", bothPages, epoch) { true })
        val position = ConversationViewport("r69", 27, false)
        assertTrue(cache.writeConversation("c", ConversationSlot.Replies("root"), epoch, null, position))
        val firstPage = assertNotNull(zoo.encodeAcceptedReplies(listOf(root) + replies.takeLast(50),
            "root", PageState(true, hasOlder = true, oldest = "051" to "r51")))
        val beforeRollback = trace.size
        var current = true
        assertFalse(cache.saveAcceptedReplies("c", "root", firstPage.replace("Reply 100", "Superseded"), epoch) {
            current.also { current = false }
        })
        val afterRollback = assertNotNull(cache.readBaseConversation("c", ConversationSlot.Replies("root")))
        assertFalse("Superseded" in afterRollback.raw)
        trace.subList(beforeRollback, trace.size).clear()
        trace += "-- refresh"
        assertTrue(cache.saveAcceptedReplies("c", "root", firstPage, epoch) { true })
        trace += "-- refreshed"
        cache.db.close(erase = false)

        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val reopened = DisplayCache(context, user)
        val base = assertNotNull(reopened.readBaseConversation("c", ConversationSlot.Replies("root")))
        assertEquals(51, decodeCachedMessagePage(base.raw).first.size)
        assertEquals(position, base.viewport)
        assertNull(reopened.readConversation("c", ConversationSlot.Focus("r69")))
        trace += "-- lookup"
        assertNotNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r69")))
        trace += "-- missing"
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("missing")))
        trace += "-- end"
        java.io.File("build/display-reply-lookup.sql").writeText(trace.joinToString("\n"))
        val screen = assertIs<zoo.android.ui.AndroidScreen.Thread>(
            AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).openConversation(channel, "general", emptyMap(), "en",
                null, "r69", null, this) { it })
        assertEquals("Parent", screen.root.body)
        assertTrue(screen.replies.any { it.body == "Reply 69" })
        assertEquals("r69", screen.focusMessage)
        assertEquals(position, screen.initialViewport)
        val focusPosition = position.copy(offset = 38)
        assertNotNull(screen.onViewport).invoke(focusPosition)
        coroutineContext.job.children.toList().joinAll()
        assertNull(reopened.readConversation("c", ConversationSlot.Focus("r69")))
        val updated = firstPage.replace("Reply 69", "Edited reply")
        assertTrue(reopened.saveAcceptedReplies("c", "root", updated, epoch) { true })
        val focused = assertNotNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r69")))
        assertEquals(focusPosition, focused.viewport)
        assertEquals("Edited reply", decodeDisplayHistory(focused.raw)?.rows?.single { it.text("id") == "r69" }?.text("content"))
        val parentPosition = ConversationViewport("root", 13, false)
        val saveFocusPosition = assertNotNull(screen.onViewport)
        for (offset in 1..12) saveFocusPosition(parentPosition.copy(offset = offset))
        saveFocusPosition(parentPosition)
        coroutineContext.job.children.toList().joinAll()
        val reopenedLink = assertIs<zoo.android.ui.AndroidScreen.Thread>(
            AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).openConversation(channel, "general", emptyMap(), "en",
                null, "r69", null, this) { it })
        assertEquals(parentPosition, reopenedLink.initialViewport)
        assertTrue(reopenedLink.replies.any { it.body == "Edited reply" })
        assertEquals(position, reopened.readConversation("c", ConversationSlot.Replies("root"))?.viewport)
        assertNull(reopened.readFocusedConversation("other", ConversationSlot.Focus("r69")))
        assertNull(DisplayCache(context, user.copy(userId = "other"))
            .readFocusedConversation("c", ConversationSlot.Focus("r69")))
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r19")))
        reopened.discardMessage("c", "r69", epoch)
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r69")))
        assertTrue(reopened.saveAcceptedReplies("c", "root", bothPages, epoch) { true })
        val empty = assertNotNull(zoo.encodeAcceptedReplies(listOf(root), "root", PageState(loaded = true)))
        assertTrue(reopened.saveAcceptedReplies("c", "root", empty, epoch) { true })
        assertEquals(listOf(root), decodeCachedMessagePage(
            assertNotNull(reopened.readBaseConversation("c", ConversationSlot.Replies("root"))).raw).first)
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r69")))
        reopened.revoke(setOf("c"))
        assertFalse(reopened.saveAcceptedReplies("c", "root", bothPages, epoch) { true })
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("r20")))
    }

    @Test fun narrowingRepliesPreservesAnUnconfirmedOlderAnchorUntilConfirmedDeletion() {
        val trace = mutableListOf<String>()
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        fun page(older: Boolean, first: Int, last: Int = 100): String {
            val root = obj("channel_id" to "c", "id" to "root")
            val replies = (first..last).map { n ->
                obj("channel_id" to "c", "id" to "r$n", "parent_id" to "root",
                    "created_at" to n.toString().padStart(3, '0'))
            }
            return assertNotNull(zoo.encodeAcceptedReplies(listOf(root) + replies, "root",
                PageState(true, hasOlder = older, oldest = replies.first().text("created_at") to "r$first")))
        }
        val base = ConversationSlot.Replies("root")
        val position = ConversationViewport("r19", 17, false)
        val epoch = cache.db.transaction { generation("c") }!!
        assertTrue(cache.saveAcceptedReplies("c", "root", page(false, 1), epoch) { true })
        assertTrue(cache.writeConversation("c", base, epoch, null, position))
        trace += "-- resume"
        assertTrue(cache.saveAcceptedReplies("c", "root", page(true, 51, 150), epoch, deleted = setOf("r17"),
            confirmed = listOf(obj("channel_id" to "c", "id" to "r18", "parent_id" to "root",
                "created_at" to "018", "content" to "edited"))) { true })
        trace += "-- end"
        java.io.File("build/display-reply-resume.sql").writeText(trace.joinToString("\n"))
        assertEquals(101, decodeCachedMessagePage(assertNotNull(cache.readConversation("c", base)).raw).first.size)
        cache.db.close(erase = false)
        val reopened = DisplayCache(context, user)
        val restored = assertNotNull(reopened.readBaseConversation("c", base))
        assertEquals(ConversationSlot.Resume("root"), restored.slot)
        assertEquals(position, restored.viewport)
        val restoredIds = decodeCachedMessagePage(restored.raw).first.map { it.text("id") }
        assertTrue("r19" in restoredIds)
        assertFalse("r17" in restoredIds)
        assertEquals("edited", decodeCachedMessagePage(restored.raw).first.single { it.text("id") == "r18" }.text("content"))
        assertTrue(restoredIds.size <= 51)
        assertTrue(reopened.saveAcceptedReplies("c", "root", page(true, 51), epoch, deleted = setOf("r19")) { true })
        assertEquals(base, reopened.readBaseConversation("c", base)?.slot)
    }

    @Test fun confirmedEmptyRepliesRetireOnlyOlderHistoryFromTheSameParent() {
        val trace = mutableListOf<String>()
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false},{"id":"other","channel_name":"other","is_dm":false,"encrypted":false}]""")
        fun resumeRaw(channel: String, count: Int = 1): String {
            val root = obj("channel_id" to channel, "id" to "root")
            val replies = (1..count).map { i ->
                obj("channel_id" to channel, "id" to if (i == 1) "r" else "r$i",
                    "parent_id" to "root", "created_at" to i.toString().padStart(3, '0'))
            }
            return assertNotNull(zoo.encodeAcceptedReplies(listOf(root) + replies,
                "root", PageState(loaded = true, oldest = "001" to "r")))
        }
        val legacyFocus = """{"rows":[{"channel_id":"c","id":"r","parent_id":"root","created_at":"01"}],"history":{"anchor":["01","r"],"target":"r","parent":"root","keys":["r"],"unread":[]}}"""
        val base = ConversationSlot.Replies("root")
        val resume = ConversationSlot.Resume("root")
        val focus = ConversationSlot.Focus("r")
        val position = ConversationViewport("r", 8, false)
        val epoch = cache.db.transaction { generation("c") }!!
        val historyEpoch = cache.replyHistoryGeneration("c", "root")
        assertTrue(cache.saveAcceptedReplies("c", "root", resumeRaw("c", 100), epoch) { true })
        assertTrue(cache.writeConversation("c", resume, epoch, resumeRaw("c", 50), position))
        assertTrue(cache.writeConversation("other", resume, 0, resumeRaw("other"), position))
        val otherParent = ConversationSlot.Resume("second")
        val otherParentRaw = resumeRaw("c").replace("root", "second")
        assertTrue(cache.writeConversation("c", otherParent, epoch, otherParentRaw, position))
        assertTrue(cache.writeConversation("c", focus, epoch, legacyFocus, position))
        val lateFocus = ConversationSlot.Focus("late")
        val lateRaw = legacyFocus.replace("\"r\"", "\"late\"")
        assertTrue(cache.writeConversation("c", lateFocus, epoch, lateRaw, position.copy(messageId = "late")))
        val empty = """{"rows":[{"channel_id":"c","id":"root"}],"has_older":false}"""
        val beforeRollback = trace.size
        var isCurrent = true
        cache.confirmEmptyReplies("c", "root", empty, epoch) { isCurrent.also { isCurrent = false } }
        assertNotNull(cache.readConversation("c", focus))
        assertEquals(resume, cache.readBaseConversation("c", base)?.slot)
        trace.subList(beforeRollback, trace.size).clear()

        trace += "-- empty"
        cache.confirmEmptyReplies("c", "root", empty, epoch) { true }
        trace += "-- emptied"
        cache.db.close(erase = false)
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val reopened = DisplayCache(context, user)
        assertEquals(base, reopened.readBaseConversation("c", base)?.slot)
        trace += "-- stale"
        assertNull(reopened.readFocusedConversation("c", focus))
        trace += "-- end"
        java.io.File("build/display-reply-empty.sql").writeText(trace.joinToString("\n"))
        assertEquals(resume, reopened.readBaseConversation("other", base)?.slot)
        assertNotNull(reopened.readConversation("c", otherParent))
        for ((slot, raw) in listOf(focus to legacyFocus, resume to resumeRaw("c"))) {
            assertFalse(reopened.writeConversation("c", slot, epoch, raw, position,
                historyGeneration = historyEpoch, historyParent = "root"))
        }
        assertTrue(reopened.saveAcceptedReplies("c", "root", resumeRaw("c"), epoch) { true })
        assertNull(reopened.readFocusedConversation("c", lateFocus))
        assertNotNull(reopened.readFocusedConversation("c", focus))
        assertTrue(reopened.writeConversation("c", focus, epoch, legacyFocus, position,
            historyGeneration = reopened.replyHistoryGeneration("c", "root"), historyParent = "root"))
        assertEquals(focus, reopened.readFocusedConversation("c", focus)?.slot)
    }

    @Test fun authoritativeMainReplacesRowsEvenWhenTheSavedAnchorIsGone() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val slot = ConversationSlot.Main
        val position = ConversationViewport("m", 12, false)
        val replacement = """{"rows":[{"id":"next","channel_id":"c","content":"new body"}]}"""
        cache.write(messages, raw, epoch)
        cache.writeConversation("c", slot, epoch, null, position)
        cache.write(messages, replacement, epoch)
        val saved = assertNotNull(cache.readConversation("c", slot))
        assertEquals(listOf("next"), decodeCachedMessagePage(saved.raw).first.map { it.text("id") })
        assertNull(saved.viewport)
    }

    @Test fun confirmedDeletionReplacesMainWithoutLosingASurvivingAnchor() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val main = ConversationSlot.Main
        val focus = ConversationSlot.Focus("removed")
        val replies = ConversationSlot.Replies("removed")
        val kept = """{"id":"keep","channel_id":"c","created_at":"02"}"""
        val removed = """{"id":"removed","channel_id":"c","created_at":"01","content":"old body"}"""
        val position = ConversationViewport("keep", 17, false)
        assertTrue(cache.writeConversation("c", main, epoch, """{"rows":[$removed,$kept]}""", position))
        assertTrue(cache.writeConversation("c", focus, epoch,
            """{"rows":[$removed],"history":{"anchor":["01","removed"],"target":"removed","keys":["removed"],"unread":[]}}""", null))
        assertTrue(cache.writeConversation("c", replies, epoch, """{"rows":[$removed]}""", null))

        assertTrue(cache.write(messages, """{"rows":[$kept]}""", epoch, deleted = setOf("removed")))
        val saved = assertNotNull(cache.readBaseConversation("c", main))
        assertEquals(position, saved.viewport)
        assertEquals(listOf("keep"), decodeCachedMessagePage(saved.raw).first.map { it.text("id") })
        assertNull(cache.readConversation("c", focus))
        assertNull(cache.readConversation("c", replies))

        val replacement = """{"rows":[{"id":"next","channel_id":"c","created_at":"03"}],"has_older":true,"oldest_time":"03","oldest_id":"next"}"""
        assertTrue(cache.write(messages, replacement, epoch, deleted = setOf("keep")))
        val latest = assertNotNull(cache.readBaseConversation("c", main))
        assertEquals(main, latest.slot)
        assertNull(latest.viewport)
        assertEquals(listOf("next"), decodeCachedMessagePage(latest.raw).first.map { it.text("id") })
        cache.revoke(setOf("c"))
        assertNull(cache.readBaseConversation("c", main))
        assertFalse(cache.write(messages, replacement, epoch))
    }

    @Test fun messageLinkImportsTheLegacyPageOnceAndHonorsItsDeletion() {
        legacy.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val page = """[{"id":"m","channel_id":"c","created_at":"01","content":"saved"}]"""
        legacy.write(messages, page)
        val cache = DisplayCache(context, user)
        val focus = ConversationSlot.Focus("m")
        val saved = assertNotNull(cache.readFocusedConversation("c", focus))
        assertEquals("saved", decodeDisplayHistory(saved.raw)?.rows?.single()?.text("content"))
        assertNull(legacy.read(messages))
        assertNotNull(cache.readConversation("c", ConversationSlot.Main))
        cache.discardConversation("c", ConversationSlot.Main, saved.generation)
        legacy.write(messages, page)
        assertNull(cache.readFocusedConversation("c", focus))
        assertNull(legacy.read(messages))
    }

    @Test fun latestMainKeepsAnOutOfRangePositionUntilDeletionIsConfirmed() {
        val trace = mutableListOf<String>()
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val slot = ConversationSlot.Main
        val position = ConversationViewport("m", 12, false)
        val previous = """{"rows":[{"channel_id":"c","id":"m","created_at":"01"}],"has_older":true,"oldest_time":"01","oldest_id":"m"}"""
        val latest = """{"rows":[{"channel_id":"c","id":"next","created_at":"02"}],"has_older":true,"oldest_time":"02","oldest_id":"next"}"""
        cache.writeConversation("c", slot, epoch, previous, position)
        cache.write(messages, latest, epoch)
        assertEquals(listOf("next"), decodeCachedMessagePage(assertNotNull(cache.readConversation("c", slot)).raw).first.map { it.text("id") })
        cache.db.close(erase = false)
        DisplayDatabase.open(context, user) { sql, args -> trace += traceSql(sql, args) }
        val reopened = DisplayCache(context, user)
        for ((window, id) in listOf("resume" to "m", "main" to "next")) {
            trace += "-- $window"
            val linked = assertNotNull(reopened.readFocusedConversation("c", ConversationSlot.Focus(id)))
            assertEquals(id, decodeDisplayHistory(linked.raw)?.targetId)
            assertNull(linked.viewport)
        }
        trace += "-- missing"
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("missing")))
        trace += "-- end"
        java.io.File("build/display-main-lookup.sql").writeText(trace.joinToString("\n"))
        assertEquals(position, reopened.readBaseConversation("c", slot)?.viewport)
        reopened.write(messages, latest, epoch, deleted = setOf("m"))
        assertNull(reopened.readFocusedConversation("c", ConversationSlot.Focus("m")))
        assertNull(reopened.readConversation("c", ConversationSlot.Resume(null)))
        assertEquals(listOf("next"), decodeCachedMessagePage(assertNotNull(reopened.readBaseConversation("c", slot)).raw).first.map { it.text("id") })
    }

    @Test fun positionOnlyReturnToLiveReopensAtLatest() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val main = ConversationSlot.Main
        val oldPosition = ConversationViewport("m", 12, false)
        val latest = """{"rows":[{"channel_id":"c","id":"latest"}]}"""
        val tail = ConversationViewport(null, 0, true)
        cache.writeConversation("c", ConversationSlot.Resume(null), epoch, raw, oldPosition)
        cache.writeConversation("c", main, epoch, latest, null)
        assertFalse(cache.writeConversation("c", main, epoch, null, oldPosition, live = true))
        assertTrue(cache.writeConversation("c", main, epoch, null, tail))
        assertEquals(oldPosition, cache.readBaseConversation("c", main)?.viewport)

        val olderPosition = oldPosition.copy(offset = 24)
        assertTrue(cache.writeConversation("c", main, epoch, null, olderPosition, live = true, fallbackToResume = true))
        assertEquals(olderPosition, cache.readBaseConversation("c", main)?.viewport)
        assertTrue(cache.writeConversation("c", main, epoch, null, tail, live = true))
        cache.db.close(erase = false)
        val saved = assertNotNull(DisplayCache(context, user).readBaseConversation("c", main))
        assertEquals(main, saved.slot)
        assertEquals(tail, saved.viewport)
        assertEquals(listOf("latest"), decodeCachedMessagePage(saved.raw).first.map { it.text("id") })
    }

    @Test fun historyViewportPersistsBeyondTheOriginalTargetAndCannotRewriteDiscardedResume() = runBlocking {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val http = HttpClient(MockEngine { error("Display store should not use the network") })
        try {
            val platform = testAndroidPlatform(activity, http, config)
            val cache = DisplayCache(context, user)
            cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
            val epoch = cache.db.transaction { generation("c") }!!
            val rows = (0 until 50).map { index ->
                val id = "m${index.toString().padStart(2, '0')}"
                obj("channel_id" to "c", "id" to id, "created_at" to id)
            }
            fun history(reader: String) = assertNotNull(decodeDisplayHistory("""{
                "rows":[${rows.joinToString(",")}],
                "history":{"keys":[${rows.joinToString(",") { "\"${it.text("id")}\"" }}],
                "anchor":["m00","m00"],"target":"m00"$reader}
            }"""))
            val position = ConversationViewport("m49", 19, false)
            platform.saveHistoryDisplay("c", history(""","cursor":"before","reader":"me","unread":["m00"]"""),
                null, false, position, epoch) { true }
            assertEquals(position, cache.readConversation("c", ConversationSlot.Unread("before"))?.viewport)

            val resume = ConversationSlot.Resume(null)
            val resumeHistory = history(""","unread":[]""")
            platform.saveHistoryDisplay("c", resumeHistory, null, true, position, epoch) { true }
            assertEquals(position, cache.readConversation("c", resume)?.viewport)
            platform.discardConversation("c", resume, epoch)
            var current = true
            platform.saveHistoryDisplay("c", resumeHistory, null, true, position, epoch) { current.also { current = false } }
            assertNull(cache.readConversation("c", resume))

            val parent = obj("channel_id" to "c", "id" to "root", "created_at" to "00")
            val children = rows.map { kotlinx.serialization.json.JsonObject(it + ("parent_id" to kotlinx.serialization.json.JsonPrimitive("root"))) }
            val threadHistory = assertNotNull(decodeDisplayHistory("""{
                "rows":[${children.joinToString(",")}],
                "history":{"keys":[${children.joinToString(",") { "\"${it.text("id")}\"" }}],
                "anchor":["m00","m00"],"target":"m00","parent":"root","unread":[]}
            }"""))
            val rootPosition = ConversationViewport("root", 13, false)
            platform.saveHistoryDisplay("c", threadHistory, parent, true, rootPosition, epoch) { true }
            assertEquals(rootPosition, cache.readConversation("c", ConversationSlot.Resume("root"))?.viewport)
        } finally {
            http.close()
        }
    }

    @Test fun replyFocusWithItsParentAtTheTopReplacesDeletedReplies() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val slot = ConversationSlot.Focus("r")
        val original = """{"rows":[{"channel_id":"c","id":"r","parent_id":"root"},{"channel_id":"c","id":"deleted","parent_id":"root"}],"history":{"anchor":["01","r"],"target":"r","parent":"root","keys":["r","deleted"],"unread":[]}}"""
        val refreshed = """{"rows":[{"channel_id":"c","id":"r","parent_id":"root"}],"history":{"anchor":["01","r"],"target":"r","parent":"root","keys":["r"],"unread":[]}}"""
        assertTrue(cache.writeConversation("c", slot, epoch, original, ConversationViewport("r", 5, false)))
        assertTrue(cache.writeConversation("c", slot, epoch, refreshed, ConversationViewport("root", 8, false)))
        cache.db.close(erase = false)
        val saved = assertNotNull(DisplayCache(context, user).readConversation("c", slot))
        assertEquals(listOf("r"), decodeDisplayHistory(saved.raw)?.rows?.map { it.text("id") })
        assertNull(saved.viewport)
    }

    @Test fun scopedProjectionNeverPersistsPlaintextOrCursorsForOmittedEncryptedRows() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","encrypted":true}]""")
        val epoch = cache.db.transaction { generation("c") }!!
        val cipher = """{"algorithm":"m.megolm.v1.aes-sha2","sender_key":"sender","session_id":"session","device_id":"device","ciphertext":"opaque","extra":"private-marker"}"""
        val root = """{"id":"root","channel_id":"c","ciphertext":$cipher,"content":"private-marker"}"""
        val reply = """{"id":"r","channel_id":"c","parent_id":"root","content":"private-marker","attachments":["private-marker"]}"""
        val slot = ConversationSlot.Replies("root")
        cache.writeConversation("c", slot, epoch,
            """{"rows":[$root,$reply],"has_older":true,"oldest_id":"r","oldest_time":"time"}""", null)
        val saved = assertNotNull(cache.readConversation("c", slot))
        val (rows, coverage) = decodeCachedMessagePage(saved.raw)
        assertEquals(listOf("root"), rows.map { it.text("id") })
        assertTrue("opaque" in saved.raw)
        assertNull(coverage)
        val focus = ConversationSlot.Focus("r")
        val encryptedReply = """{"id":"r","channel_id":"c","parent_id":"root","ciphertext":$cipher}"""
        assertTrue(cache.writeConversation("c", focus, epoch,
            """{"rows":[$root,$encryptedReply],"history":{"anchor":["time","r"],"target":"r","parent":"root","keys":["r"],"unread":[]}}""",
            null))
        val encryptedFocus = assertNotNull(cache.readConversation("c", focus))
        val focusRoot = assertNotNull(decodeDisplayHistory(encryptedFocus.raw)?.threadRoot)
        assertEquals("root", focusRoot.text("id"))
        assertFalse("private-marker" in encryptedFocus.raw)
        cache.writeConversation("c", ConversationSlot.Focus("r"), epoch,
            """{"rows":[$reply],"history":{"anchor":["time","r"],"target":"r","parent":"root","keys":["r"],"unread":[]}}""",
            ConversationViewport("r", 7, false))
        assertNull(cache.readConversation("c", ConversationSlot.Focus("r")))
        assertFalse("private-marker" in cache.db.file.readBytes().decodeToString())
    }

    /** Replay the SQLite operations behind the scoped cache and position-only updates. */
    @Test fun scopedConversationLoadAndPositionHaveAnIndexedBound() {
        val account = user.copy(userId = "scope-fixture")
        val trace = mutableListOf<String>()
        val db = DisplayDatabase.open(context, account) { sql, args -> trace += traceSql(sql, args) }
        val cache = DisplayCache(context, account)
        val cfg = zoo.Config(account.server, "/api/shapes", account.userId, false)
        cache.write(shapeCacheKey(cfg, "channels"),
            """[{"id":"room","channel_name":"general","is_dm":false,"encrypted":false}]""")
        val root = obj("id" to "root", "channel_id" to "room", "created_at" to "00")
        val ids = (1..50).map { "reply-" + it.toString().padStart(2, '0') }
        val rows = listOf(root) + ids.map { obj("id" to it, "parent_id" to "root", "channel_id" to "room", "created_at" to "01") }
        val slot = ConversationSlot.Replies("root")
        val body = assertNotNull(encodeDisplayReplies(rows, "root", PageState(true, oldest = "01" to ids.first()), ids[24]))
        val epoch = db.transaction { generation("room") }!!
        trace += "-- save"
        cache.writeConversation("room", slot, epoch, body, ConversationViewport(ids[24], 24, false))
        trace += "-- read"
        assertEquals(rows.size, decodeCachedMessagePage(assertNotNull(cache.readConversation("room", slot)).raw).first.size)
        trace += "-- position"
        cache.writeConversation("room", slot, epoch, null, ConversationViewport(ids[25], 16, false))
        trace += "-- missing"
        assertNull(cache.readConversation("room", ConversationSlot.Replies("missing")))
        trace += "-- main-setup"
        val main = ConversationSlot.Main
        val mainKey = shapeCacheKey(cfg, "messages", mapOf("channel_id" to "room"), onDemand = true)
        val mainRows = (1..51).map { zoo.obj("id" to "main-$it", "channel_id" to "room",
            "created_at" to it.toString().padStart(2, '0')) }
        val prior = zoo.encodeDisplayMain(mainRows.take(50), PageState(true, hasOlder = true, oldest = "01" to "main-1"),
            ConversationViewport(null, 0, true))
        val newest = zoo.encodeDisplayMain(mainRows.drop(1), PageState(true, hasOlder = true, oldest = "02" to "main-2"),
            ConversationViewport(null, 0, true))
        cache.writeConversation("room", main, epoch, prior, ConversationViewport("main-1", 8, false))
        trace += "-- main-rollover"
        cache.write(mainKey, newest, epoch)
        trace += "-- return-to-live"
        assertTrue(cache.writeConversation("room", main, epoch, null,
            ConversationViewport(null, 0, true), live = true))
        trace += "-- remove-other-message"
        val position = ConversationViewport("main-3", 9, false)
        assertTrue(cache.writeConversation("room", main, epoch, null, position))
        trace += "-- delete-message"
        val afterDelete = zoo.encodeDisplayMain(mainRows.drop(2),
            PageState(true, hasOlder = true, oldest = "03" to "main-3"), ConversationViewport(null, 0, true))
        assertTrue(cache.write(mainKey, afterDelete, epoch, deleted = setOf("main-2")))
        trace += "-- end"
        assertEquals(position, cache.readBaseConversation("room", main)?.viewport)
        assertEquals(ConversationViewport(ids[25], 16, false), cache.readConversation("room", slot)?.viewport)
        java.io.File("build/display-conversation.sql").writeText(trace.joinToString("\n"))
        db.close(erase = true)
    }

    @Test fun batchCommitsTogetherAndReverseLookupFollowsRollbackAndRevocation() {
        val db = DisplayDatabase.open(context, user)
        fun window(id: String) = DisplayWindow.messages(id, "c", raw, false, false, id, "m")
        db.transaction {
            put(window("main"))
            put(window("replies"))
        }
        assertFailsWith<IllegalStateException> {
            db.transaction {
                delete("main")
                put(window("history"))
                error("interrupted")
            }
        }
        assertEquals(setOf("main", "replies"), db.transaction { referringTo("m") })
        db.transaction { invalidate("c") }
        assertTrue(db.transaction { referringTo("m") }!!.isEmpty())
        assertEquals("0", db.transaction { meta("bytes") })
    }

    @Test fun evictionRespectsRecentReadsViewerAndStartupAndRollsBackIfNoVictimFits() {
        assertEquals(64L * 1024 * 1024, DISPLAY_BUDGET)
        fun window(id: String, visible: Boolean = false) = DisplayWindow.messages(id, "c", raw, false, visible)
        val size = window("a").json.length
        val db = DisplayDatabase.open(context, user, budget = 3L * size + 2)
        db.transaction {
            put(DisplayWindow.projection("summary", "", "{}"))
            put(window("view", true))
            put(window("a"))
            put(window("b"))
            read("a")
            put(window("next"))
        }
        assertNull(db.transaction { read("b") })
        for (key in listOf("summary", "view", "a", "next")) assertNotNull(db.transaction { read(key) })
        assertNull(db.transaction { put(DisplayWindow.projection("large", "", "x".repeat(size * 3))) })
        assertNotNull(db.transaction { read("a") })
    }

    @Test fun expirationIsolatesOldHandlesAndLogoutRemovesDatabaseAndLegacyFiles() {
        val folders = AccountFolders(context, user)
        val first = DisplayCache(context, user)
        first.write(rooms, """[{"id":"c"}]""")
        assertTrue(first.db.file.startsWith(context.noBackupFilesDir))
        assertNull(DisplayDatabase.open(context, user, workspace = "other").transaction { read(rooms) })
        assertNull(DisplayDatabase.open(context, user.copy(server = "https://elsewhere.test")).transaction { read(rooms) })
        folders.expire()
        val next = AccountFolders(context, user)
        val current = DisplayCache(context, user)
        first.write(rooms, "[]")
        assertNull(first.read(rooms))
        assertEquals("""[{"id":"c"}]""", current.read(rooms))
        legacy.write("other", "legacy")
        next.logout()
        current.write(rooms, "[]")
        assertFalse(first.db.file.exists())
        assertNull(legacy.read("other"))
        assertNull(DisplayCache(context, user).read(rooms))
    }

    @Test fun explicitLogoutWinsEvenIfExpiryClosesTheOwnerFirst() {
        val folders = AccountFolders(context, user)
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c"}]""")
        legacy.write("old", "previous")
        folders.beginLogout()
        folders.expire()
        folders.logout()
        assertFalse(cache.db.file.exists())
        assertNull(legacy.read("old"))
        assertNull(DisplayCache(context, user).read(rooms))
    }

    @Test fun interruptedLogoutRetriesBeforeOpeningOrImportingAnyLegacyValue() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c"}]""")
        cache.db.close(erase = false)
        val marker = java.io.File("${cache.db.file}.purge")
        marker.createNewFile()
        legacy.write(rooms, """[{"id":"stale"}]""")
        assertNull(DisplayCache(context, user).read(rooms))
        assertFalse(marker.exists())
        assertNull(legacy.read(rooms))
    }

    @Test fun revokedChannelCannotReturnViaLegacyQuoteNotificationOrDelayedWriterAfterRejoin() {
        val cache = DisplayCache(context, user)
        val notices = shapeCacheKey(config, "notifications")
        val home = zoo.homeTimelineCacheKey("home")
        cache.write(rooms, """[{"id":"c"},{"id":"other"}]""")
        cache.write(messages, raw)
        cache.write(notices, """[{"id":"n","channel_id":"c"}]""")
        cache.write(home, """{"timeline":"home","posts":[{"quote":{"post":{"channel_id":"c"}}}]}""")
        legacy.write(messages, raw)
        cache.revoke(setOf("c"))
        assertNull(legacy.read(messages))
        legacy.write(messages, raw)
        // The channels writer finishes before membership has confirmed re-entry.
        cache.write(rooms, """[{"id":"other"},{"id":"c"}]""")
        assertEquals("""[{"id":"other"}]""", cache.read(rooms))
        cache.allow(setOf("c"), listOf(zoo.obj("id" to "other"), zoo.obj("id" to "c")),
            listOf(zoo.obj("channel_id" to "c", "user_id" to "me")))
        cache.write(messages, raw, expected = 0)
        for (key in listOf(messages, notices, home)) assertNull(cache.read(key))
        val restored = AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels()
        assertEquals(2, restored.channels.size)
        assertEquals(1, restored.memberships.size)
    }

    @Test fun savingMembershipAlonePreservesPublicWindowsButRevokesPrivateOnesBeforeRestart() {
        val members = shapeCacheKey(config, "channel_users")
        val home = zoo.homeTimelineCacheKey("home")
        val public = """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false,"is_private":false}]"""
        val membership = """[{"channel_id":"c","user_id":"me"}]"""
        val cache = DisplayCache(context, user)
        cache.write(rooms, public)
        cache.write(members, membership)
        cache.write(messages, raw)
        cache.write(home, """{"timeline":"home","posts":[{"channel_id":"c"}]}""")
        cache.write(members, "[]")
        assertEquals(public, cache.read(rooms))
        assertEquals(raw, cache.read(messages))
        assertNotNull(cache.read(home))
        cache.write(members, membership)
        cache.write(rooms, public.replace("private\":false", "private\":true"))
        cache.write(members, "[]")
        cache.db.close(erase = false)
        val next = DisplayCache(context, user)
        assertNull(next.read(messages))
        assertNull(next.read(home))
        assertEquals("[]", next.read(rooms))
    }

    @Test fun sidebarProjectionSurvivesRestartAndDropsOnlyTheDepartedChannel() {
        val cache = DisplayCache(context, user)
        try {
            assertNull(AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels().joinedThreads)
            val members = shapeCacheKey(config, "channel_users")
            val positions = channelReadPositionsCacheKey(config)
            cache.write(rooms, """[
                {"id":"c","channel_name":"general","is_private":false,"is_dm":false,"encrypted":false},
                {"id":"e","channel_name":"encrypted","is_private":true,"is_dm":false,"encrypted":true}
            ]""")
            cache.write(members, """[{"channel_id":"c","user_id":"me"},{"channel_id":"e","user_id":"me"}]""")
            cache.write(messages, raw)
            cache.write(positions, encodeChannelReadPositions(mapOf(
                "c" to ChannelReadPosition(1L, true),
                "e" to ChannelReadPosition(2L, false),
            )))
            // Even raw input at the database boundary cannot persist a server excerpt.
            cache.write(joinedThreadsCacheKey, """[
                {"channel_id":"c","id":"first","reply_count":1,"content":"plain-excerpt"},
                {"channel_id":"e","id":"second","reply_count":2,"content":"encrypted-excerpt"}
            ]""")
            assertFalse("excerpt" in cache.db.file.readBytes().decodeToString())
            cache.write(members, """[{"channel_id":"e","user_id":"me"}]""")
            cache.db.close(erase = false)
            val reopened = DisplayCache(context, user)
            try {
                val restore = AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels()
                assertEquals(setOf("e"), restore.readPositions?.keys)
                assertEquals(listOf(JoinedThread("second", "e", "", 2)), restore.joinedThreads)
                assertEquals(raw, reopened.read(messages))
                reopened.revoke(setOf("e"))
                assertEquals(emptyMap(), AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels().readPositions)
                assertEquals(emptyList(), AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels().joinedThreads)
            } finally {
                reopened.db.close(erase = false)
            }
        } finally {
            cache.db.close(erase = false)
        }
    }

    @Test fun cancelledThreadExitStillDeletesItsRowAfterAnotherChannelIsRevoked() = runBlocking {
        val cache = DisplayCache(context, user)
        try {
            val initial = listOf(JoinedThread("gone", "c", "", 1), JoinedThread("denied", "e", "", 2),
                JoinedThread("kept", "f", "", 3))
            cache.write(joinedThreadsCacheKey, encodeJoinedThreads(initial))
            val deleting = CompletableDeferred<Unit>()
            val finish = CompletableDeferred<Unit>()
            val threads = JoinedThreads(initial = initial, delete = { id ->
                deleting.complete(Unit)
                finish.await()
                cache.forgetJoinedThread(id)
            }) { error("offline") }
            val exit = launch { threads.removeThread("gone") }
            deleting.await()
            try {
                exit.cancel()
                threads.removeChannels(setOf("e"))
                cache.revoke(setOf("e"))
            } finally {
                finish.complete(Unit)
                exit.join()
            }
            cache.db.close(erase = false)
            val reopened = DisplayCache(context, user)
            try {
                assertEquals(listOf(initial.last()), AndroidChannelCache(context, user, zoo.crypto.AndroidCachedMessages).channels().joinedThreads)
            } finally {
                reopened.db.close(erase = false)
            }
        } finally {
            cache.db.close(erase = false)
        }
    }

    @Test fun historyEvictionKeepsTheStartupReadPositions() {
        val db = DisplayDatabase.open(context, user, budget = 300)
        try {
            val cache = DisplayCache(context, user)
            val key = channelReadPositionsCacheKey(config)
            val readPositions = encodeChannelReadPositions(mapOf("c" to ChannelReadPosition(1, true)))
            cache.write(key, readPositions)
            db.transaction {
                put(DisplayWindow.messages("old", "c", raw.replace("body", "a".repeat(110)), false, false))
                put(DisplayWindow.messages("new", "c", raw.replace("body", "b".repeat(170)), false, false))
            }
            assertNull(db.transaction { read("old") })
            assertNotNull(db.transaction { read("new") })
            assertEquals(readPositions, cache.read(key))
        } finally {
            db.close(erase = false)
        }
    }

    @Test fun savingAnEmptyChannelShapeRevokesTheWindowWithoutAnObserver() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        cache.write(messages, raw)
        cache.write(rooms, "[]")
        cache.db.close(erase = false)
        assertNull(DisplayCache(context, user).read(messages))
    }

    @Test fun notificationDisplaySurvivesOnlyForConfirmedPlainChannels() {
        val notices = shapeCacheKey(config, "notifications")
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[
            {"id":"c","channel_name":"general","is_dm":false,"encrypted":false},
            {"id":"dm","channel_name":"dm:a:b","is_dm":true,"encrypted":false},
            {"id":"e","channel_name":"hidden","is_dm":false,"encrypted":true}
        ]""")
        cache.write(notices, listOf("c", "dm", "e", "unknown").joinToString(",", "[", "]") {
            """{"id":"$it","channel_id":"$it","display_data":{"channel":{"channel_name":"room-$it"},"message":{"content":"text-$it"}}}"""
        })
        cache.db.close(erase = false)
        val restored = assertNotNull(DisplayCache(context, user).read(notices))
        assertTrue("room-c" in restored && "text-c" in restored)
        for (id in listOf("dm", "e", "unknown")) assertFalse("text-$id" in restored || "room-$id" in restored)
    }

    @Test fun filteredPageDoesNotClaimCoverage() {
        val input = """{"rows":[{"id":"m","channel_id":"c","content":"plain"}],"has_older":true,"oldest_id":"m","oldest_time":"time"}"""
        val filtered = DisplayWindow.messages("key", "c", input, true, false)
        assertEquals("""{"rows":[]}""", filtered.json)
        assertFalse(filtered.hasOlder)
        assertTrue(DisplayWindow.messages("key", "c", input, false, false).hasOlder)
    }

    @Test fun tombstoneWithRetainedMembershipCannotRestoreOrGrantAccess() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        cache.write(messages, raw)
        assertEquals(raw, cache.read(messages))
        val deleted = zoo.obj("id" to "c", "deleted_at" to "2026-12-01")
        cache.write(rooms, "[$deleted]")
        cache.allow(setOf("c"), listOf(deleted), listOf(zoo.obj("channel_id" to "c", "user_id" to "me")))
        cache.write(messages, raw)
        assertEquals("[]", cache.read(rooms))
        assertNull(cache.read(messages))
    }

    @Test fun incompleteLegacyChannelNeverImportsPlaintextOrAttachments() {
        legacy.write(rooms, """[{"id":"c"}]""")
        legacy.write(messages, """[{"id":"m","channel_id":"c","content":"private-text","attachments":["private-url"]}]""")
        val cache = DisplayCache(context, user)
        assertEquals("""{"rows":[]}""", cache.read(messages))
        assertFalse("private-" in cache.db.file.readBytes().decodeToString())
    }

    @Test fun viewingBeforeFirstImportProtectsTheWindowAcrossReaders() {
        val list = """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]"""
        val db = DisplayDatabase.open(context, user, budget = (list.length + raw.length).toLong())
        legacy.write(rooms, list)
        legacy.write(messages, raw)
        val cache = DisplayCache(context, user)
        cache.show("c", true)
        assertEquals(raw, DisplayCache(context, user).read(messages))
        db.transaction { put(DisplayWindow.messages("next", "c", raw, false, false)) }
        assertEquals(raw, cache.read(messages))
        assertNull(db.transaction { read("next") })
    }

    @Test fun evictingEmptyHomeCannotResurrectTheLegacyStartupWindow() {
        val key = zoo.homeTimelineCacheKey("home")
        val empty = """{"timeline":"home","posts":[]}"""
        val db = DisplayDatabase.open(context, user, budget = 64)
        legacy.write(zoo.legacyStartupHomeCacheKey, """{"timeline":"home","posts":[{"id":"old"}]}""")
        val cache = DisplayCache(context, user)
        // Leave the legacy file untouched: no migration mark exists for the fallback itself.
        cache.write(key, empty)
        db.transaction { put(DisplayWindow.messages("next", "c", raw, false, false)) }
        assertNotNull(legacy.read(zoo.legacyStartupHomeCacheKey))
        assertNull(cache.read(zoo.homeTimelineCacheKey("local")))
        assertNotNull(legacy.read(zoo.legacyStartupHomeCacheKey))
        assertNull(cache.read(key))
        assertNull(legacy.read(zoo.legacyStartupHomeCacheKey))
        assertNull(cache.read(zoo.legacyStartupHomeCacheKey))
    }

    @Test fun migrationRollsBackEvictionsWhenTheSourceCannotFitAndRetriesAfterSpaceIsFreed() {
        val trace = mutableListOf<String>()
        val db = DisplayDatabase.open(context, user, budget = 128) { sql, args ->
            trace += traceSql(sql, args)
        }
        val cache = DisplayCache(context, user)
        val key = instanceColorsCacheKey
        val source = """{"host":"${"x".repeat(69)}"}"""
        val cold = """{"other":"cached"}"""
        legacy.write(key, source)
        legacy.write("unrecognized", "keep")
        val other = user.copy(userId = "other")
        val otherLegacy = AccountCache(accountCacheDirectory(context, other.server, other.userId))
        otherLegacy.write(key, """{"host":"other account"}""")
        db.transaction {
            put(DisplayWindow.projection("resident", "v1\n", "p".repeat(77)))
            put(DisplayWindow.snapshot("cold", "colors", zoo.json.parseToJsonElement(cold), { false }))
        }

        trace += "-- full"
        assertNull(cache.read(key))
        trace += "-- free"
        assertEquals(source, legacy.read(key))
        db.transaction {
            assertNull(meta("m:$key"))
            assertEquals(cold, read("cold"))
            delete("resident")
        }
        trace += "-- retry"
        assertEquals(source, cache.read(key))
        trace += "-- restored"
        assertEquals(source, cache.read(key))
        trace += "-- end"
        java.io.File("build/display-migration.sql").writeText(trace.joinToString("\n"))

        assertNull(legacy.read(key))
        legacy.write(key, """{"host":"older"}""") // Simulate a file left behind after committing.
        assertEquals(source, cache.read(key))
        assertNull(legacy.read(key))
        assertNull(cache.read("unrecognized"))
        cache.delete("unrecognized")
        assertEquals("keep", legacy.read("unrecognized"))
        assertEquals("""{"host":"other account"}""", otherLegacy.read(key))
    }

    /** Replay the exact bound statements on the large host SQLite fixtures. Synthetic data only. */
    @Test fun bulkRevocationRewritesEachSummaryOnceAndEvictsOnlyTheOldestWindow() {
        for (removed in listOf(1, 8)) {
            val account = user.copy(userId = "fixture$removed")
            val trace = mutableListOf<String>()
            val db = DisplayDatabase.open(context, account, budget = 16_384) { sql, args ->
                trace += traceSql(sql, args)
            }
            val cache = DisplayCache(context, account)
            val cfg = zoo.Config(account.server, "/api/shapes", account.userId, false)
            val ids = (1..32).map { "room$it" }
            cache.write(shapeCacheKey(cfg, "channels"), kotlinx.serialization.json.JsonArray(
                ids.map { zoo.obj("id" to it) }).toString())
            cache.write(shapeCacheKey(cfg, "channel_users"), kotlinx.serialization.json.JsonArray(
                ids.map { zoo.obj("channel_id" to it, "user_id" to account.userId) }).toString())
            val readPositions = channelReadPositionsCacheKey(cfg)
            cache.write(readPositions, encodeChannelReadPositions(ids.associateWith { ChannelReadPosition(1L, true) }))
            cache.write(joinedThreadsCacheKey,
                encodeJoinedThreads(ids.map { JoinedThread("thread-$it", it, "", 1) }))
            db.transaction {
                ids.take(removed).forEach { put(DisplayWindow.messages("ref-$it", it, raw, true, false)) }
            }
            trace += "-- revoke"
            cache.revoke(ids.take(removed).toSet())
            assertEquals(4, trace.dropWhile { it != "-- revoke" }.count { it.startsWith("INSERT INTO windows") })
            trace += "-- prepare"
            cache.delete(readPositions)
            cache.delete(joinedThreadsCacheKey)
            val page = raw.replace("body", "x".repeat(8000))
            db.transaction { put(DisplayWindow.messages("oldest", "c", page, false, false)) }
            trace += "-- trim"
            db.transaction { put(DisplayWindow.messages("latest", "c", page, false, false)) }
            assertEquals(listOf("DELETE FROM windows WHERE id='oldest'"),
                trace.dropWhile { it != "-- trim" }.filter { it.startsWith("DELETE FROM windows") })
            java.io.File("build/display-$removed.sql").writeText(trace.joinToString("\n"))
            assertNull(db.transaction { read("oldest") })
            assertNotNull(db.transaction { read("latest") })
            assertEquals(32 - removed, AndroidChannelCache(context, account, zoo.crypto.AndroidCachedMessages).channels().memberships.size)
        }
    }

    @Test fun invalidLegacyScopeDoesNotPoisonOtherVersionsOrComeBack() {
        legacy.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        legacy.write(messages, raw)
        val pins = channelPinCacheKey(user.server, user.userId)
        legacy.write(pins, "broken")
        val cache = DisplayCache(context, user)
        assertNull(cache.read(pins))
        legacy.write(pins, """{"version":1,"pins":["c"]}""")
        assertNull(cache.read(pins))
        assertEquals(raw, cache.read(messages))
        assertNull(legacy.read(messages))
        assertNull(legacy.read(rooms))
    }

    @Test fun encryptedAndDmSnapshotsKeepOnlyCiphertextAndRoutingFields() {
        val cache = DisplayCache(context, user)
        for (restriction in listOf("encrypted", "is_dm")) {
            cache.write(rooms, """[{"id":"c","$restriction":true}]""")
            cache.write(messages, """{"rows":[{"channel_id":"c","id":"m","ciphertext":{
                "algorithm":"m.megolm.v1.aes-sha2","sender_key":"sender","session_id":"session",
                "device_id":"device","ciphertext":"opaque","extra":"secret"},
                "content":"secret","display_data":{"excerpt":"secret"},"attachments":["secret"],
                "url":"secret","translation":"secret","search":"secret"},{"id":"p","channel_id":"c","content":"secret"}]}""")
            val saved = assertNotNull(cache.db.transaction { read(messages) })
            assertTrue("opaque" in saved)
            assertFalse("secret" in saved)
            assertFalse("secret" in cache.db.file.readBytes().decodeToString())
        }
    }
}
