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
