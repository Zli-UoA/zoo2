package zoo

import kotlin.test.*
import kotlinx.serialization.json.*

class ModelTest {
    @Test
    fun homeDetailsKeepTheHomePaneWithoutMatchingOtherRoutes() {
        assertTrue(isHomePath("/home?frontend=compose"))
        assertTrue(isHomePath("/home/posts/remote%2Fpost"))
        assertTrue(isHomePath("/home/users/remote%3Aactor?frontend=compose"))
        assertFalse(isHomePath("/home-other"))
        assertFalse(isHomePath("/channels/home"))
    }

    private fun row(value: String): Row = json.parseToJsonElement(value).jsonObject

    @Test
    fun rowFieldsAcceptBothInlineAndStringEncodedJsonAndIgnoreMissingValues() {
        val author = obj("id" to "alice")
        val replies = JsonArray(listOf(author))
        for (message in listOf(
            obj("author" to author, "replies" to replies),
            obj("author" to author.toString(), "replies" to replies.toString()),
        )) {
            assertEquals(author, message.nested("author"))
            assertEquals(replies, message.array("replies"))
        }

        val incomplete = obj("null" to null, "blank" to " ", "broken" to "{", "number" to 1)
        for (key in listOf("missing", "null", "blank", "broken", "number")) {
            assertTrue(incomplete.nested(key).isEmpty())
            assertTrue(incomplete.array(key).isEmpty())
        }
    }

    @Test
    fun electricStringBooleansDoNotTreatFalseAsTrue() {
        assertFalse(row("""{"is_private":"false"}""").flag("is_private"))
        assertTrue(row("""{"is_private":"true"}""").flag("is_private"))
        assertTrue(row("""{"is_private":true}""").flag("is_private"))
    }

    @Test
    fun deletedMessagesAndRepliesAreExcludedFromTheRootFeed() {
        val root = row("""{"id":"r","parent_id":null,"created_at":"2026-10-01T00:00:00Z"}""")
        val reply = row("""{"id":"p","parent_id":"r","created_at":"2026-10-02T00:00:00Z"}""")
        val deleted = row("""{"id":"d","deleted_at":"2026-10-03T00:00:00Z"}""")
        assertEquals(listOf(root), visibleMessages(listOf(deleted, reply, root)))
        assertEquals(listOf(reply), visibleMessages(listOf(deleted, reply, root), "r"))
    }

    @Test
    fun membershipKeysAndPermissionsUseTheAuthenticatedIdentity() {
        val channel = row("""{"id":"c","created_user_id":"owner"}""")
        val membership = row("""{"user_id":"member","channel_id":"c"}""")
        assertEquals("member:c", rowKey(membership))
        assertTrue(isMember(listOf(membership), "c", "member"))
        assertFalse(isMember(listOf(membership), "c", "other"))
        assertTrue(canManage(channel, "owner", false))
        assertTrue(canManage(channel, "admin", true))
        assertFalse(canManage(channel, "member", false))
    }

    @Test
    fun notificationLevelIsUnknownUntilTheSettingsRowArrives() {
        val settings = listOf(row("""{"channel_id":"c","notification_level":"all"}"""))
        assertNull(channelNotificationLevel(emptyList(), "c"))
        assertEquals("all", channelNotificationLevel(settings, "c"))
        assertNull(channelNotificationLevel(settings, "other"))
    }
}
