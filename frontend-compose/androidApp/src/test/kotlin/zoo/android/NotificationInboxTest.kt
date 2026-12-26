package zoo.android

import kotlin.test.*
import zoo.*

class NotificationInboxTest {
    @Test fun messageReadsKeepRepliesSeparateAndIncludeOnlyMatchingUnreadMirrors() {
        fun notice(id: String, message: String, kind: String, channel: String = "c") =
            obj("id" to id, "user_id" to "me", "actor_id" to "alice", "channel_id" to channel,
                "message_id" to message, "notification_type" to kind, "is_read" to false)
        val rows = listOf(notice("reaction", "m", "reaction"), notice("reply", "child", "reply"),
            notice("foreign", "m", "mention", "other"), notice("call", "m", "missed_call"),
            notice("follow", "m", "follow_request"))
        val mirror = obj("id" to "mirror", "actor_id" to "local:alice", "post_id" to "m",
            "kind" to "like", "is_read" to false)
        assertEquals(mapOf("m" to setOf("reaction", "mirror"), "child" to setOf("reply")),
            messageNoticeIds(rows, listOf(mirror), "me", "c"))
    }

    @Test fun homeReadsUsePostIdsAndOnlyMatchingLocalMirrors() {
        fun notice(id: String, kind: String, post: String = "root", read: Boolean = false) =
            obj("id" to id, "actor_id" to "local:a", "kind" to kind, "post_id" to post, "is_read" to read)
        fun reaction(actor: String, id: String = actor, read: Boolean = false) = obj("id" to id, "is_read" to read, "user_id" to "me", "actor_id" to actor,
            "message_id" to "root", "notification_type" to "reaction")
        val items = listOf(notice("like", "like", read = true), notice("boost", "repost"),
            notice("child", "reply", "reply-id"), notice("call", "missed_call"), notice("follow", "follow_request"))
        assertEquals(mapOf("root" to setOf("a", "second", "boost"), "reply-id" to setOf("child")),
            postNoticeIds(listOf(reaction("a"), reaction("a", "second"), reaction("a", "old", true), reaction("b")), items, "me"))
    }

    @Test fun countsOnlyUnreadMentionNotificationsForEachChannel() {
        fun notice(channel: String, type: String = "mention", read: Boolean = false) =
            obj("channel_id" to channel, "notification_type" to type, "is_read" to read)
        val rows = listOf(notice("dev"), notice("chat"), notice("dev"), notice("chat", read = true),
            notice("dev", "reply"), notice("dev", "reaction"), notice("dm", "dm"), notice(""))
        assertEquals(mapOf("dev" to 2, "chat" to 1), unreadMentionsByChannel(rows))
    }

    @Test fun firstSuccessfulSnapshotAfterErrorsIsHistory() {
        val inbox = NotificationInbox()
        val old = obj("id" to "old", "is_read" to false)
        val next = obj("id" to "new", "is_read" to false)
        repeat(3) { assertTrue(inbox.update(null).isEmpty()) }
        assertTrue(inbox.update(listOf(old)).isEmpty())
        assertEquals(listOf(next), inbox.update(listOf(old, next)))
        assertTrue(inbox.update(null).isEmpty())
        assertTrue(inbox.update(listOf(old, next)).isEmpty())
    }

    @Test fun successfulEmptyHistoryStillAllowsTheNextArrival() {
        val inbox = NotificationInbox()
        val next = obj("id" to "new", "is_read" to false)
        assertTrue(inbox.update(emptyList()).isEmpty())
        assertEquals(listOf(next), inbox.update(listOf(next)))
    }

    @Test fun suppressesHistoryDuplicatesAndReadNotifications() {
        val inbox = NotificationInbox()
        val old = obj("id" to "old", "is_read" to false)
        val next = obj("id" to "new", "is_read" to false)
        val read = obj("id" to "read", "is_read" to true)
        assertTrue(inbox.update(listOf(old, read)).isEmpty())
        assertEquals(listOf(next), inbox.update(listOf(old, next, next, read)))
        assertTrue(inbox.update(listOf(next, old)).isEmpty())
        assertTrue(inbox.update(listOf(obj("id" to "read", "is_read" to false))).isEmpty())
        assertTrue(inbox.update(emptyList()).isEmpty())
        assertTrue(inbox.update(listOf(old)).isEmpty())
    }
}
