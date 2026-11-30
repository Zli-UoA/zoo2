package zoo.android

import org.junit.Assert.assertEquals
import org.junit.Test
import zoo.obj
import zoo.text

class HomePostChannelsTest {
    @Test
    fun onlyJoinedActivePublicChannelsAreOffered() {
        val channels = listOf(
            obj("id" to "public", "channel_name" to "general"),
            obj("id" to "private", "is_private" to true),
            obj("id" to "dm", "is_dm" to true),
            obj("id" to "archived", "archive_at" to "2026-10-01"),
            obj("id" to "deleted", "deleted_at" to "2026-10-01"),
            obj("id" to "restricted", "posting_policy" to "managers", "created_user_id" to "bob"),
            obj("id" to "other", "channel_name" to "other"),
        )
        val memberships = channels.map {
            val id = it.text("id")
            obj("channel_id" to id, "user_id" to if (id == "other") "bob" else "alice")
        }

        val choices = homePostChannels(channels, memberships, "alice", isAdmin = false)

        assertEquals(listOf("public" to "general"), choices.map { it.id to it.title })
        val adminChoices = homePostChannels(channels, memberships, "alice", isAdmin = true)
        assertEquals(setOf("public", "restricted"), adminChoices.map { it.id }.toSet())
    }
}
