package zoo.android

import kotlin.test.*
import zoo.*

class NotificationInboxTest {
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
