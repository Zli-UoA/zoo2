package zoo.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import zoo.obj
import zoo.text

class HomePostChannelsTest {
    @Test
    fun repliesKeepSavedAudienceAndApplyParentRestrictions() {
        val saved = obj("visibility" to "followers", "apub" to true)
        val public = obj("visibility" to "public", "apub" to true)
        val unlisted = obj("visibility" to "unlisted", "apub" to true)
        assertEquals(HomeReplyOptions("followers", true), homeReplyOptions(saved, public, true))
        assertEquals(HomeReplyOptions("unlisted", true),
            homeReplyOptions(obj("visibility" to "public", "apub" to true), unlisted, true))
    }

    @Test
    fun localRepliesDoNotWaitForFederationAvailability() {
        val saved = obj("visibility" to "unlisted", "apub" to true)
        val localOnly = obj("visibility" to "public", "apub" to false)
        val local = obj("visibility" to "local", "apub" to false)
        val federated = obj("visibility" to "public", "apub" to true)
        assertEquals(HomeReplyOptions("unlisted", false), homeReplyOptions(saved, localOnly, null))
        assertEquals(HomeReplyOptions("local", false), homeReplyOptions(saved, local, null))
        assertEquals(HomeReplyOptions("unlisted", false),
            homeReplyOptions(obj("visibility" to "unlisted", "apub" to false), federated, null))
        assertNull(homeReplyOptions(saved, federated, null))
    }

    @Test
    fun onlyMembersOfTheSyncedChannelCanReceiveWarmMentionsFromHome() {
        val memberships = listOf(
            obj("user_id" to "me", "channel_id" to "linked"),
            obj("user_id" to "alice", "channel_id" to "linked"),
            obj("user_id" to "bob", "channel_id" to "other"),
            obj("user_id" to "left", "channel_id" to "linked", "deleted_at" to "2026-12-01"),
            obj("user_id" to "", "channel_id" to "linked"),
        )
        val channel = homeReplyOptions(obj("visibility" to "public"),
            obj("channel_id" to "linked", "visibility" to "public"), false)?.channelId
        assertEquals(setOf("me", "alice"), homeWarmRecipients(channel, memberships, "me"))
        assertEquals(emptySet<String>(), homeWarmRecipients(null, memberships, "me"))
        assertEquals(emptySet<String>(), homeWarmRecipients(channel, null, "me"))
        assertEquals(emptySet<String>(), homeWarmRecipients(channel, memberships, "bob"))
        assertEquals(emptySet<String>(), homeWarmRecipients(channel, memberships, "left"))
        assertEquals(emptySet<String>(), homeWarmRecipients("other", memberships, "me"))
    }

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
