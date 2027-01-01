package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.android.ui.SelectionItem
import zoo.obj

class DirectoryInputTest {
    private val me = obj("id" to "me", "user_name" to "mine", "display_name" to "本人")
    private val other = obj("id" to "other", "user_name" to "alice", "display_name" to "別の人")

    private fun rows(kind: DirectoryKind, query: String = "", canInvite: Boolean = true) = DirectoryInput(
        kind, query, "team", "me", listOf(me, other),
        channels = listOf(
            obj("id" to "revoked", "channel_name" to "Dev-secret"),
            obj("id" to "team", "channel_name" to "Dev-team"),
            obj("id" to "former", "channel_name" to "Dev-old", "deleted_at" to "2026-12-01"),
            obj("id" to "dm", "channel_name" to "Dev-direct", "is_dm" to true),
            obj("id" to "music", "channel_name" to "Music"),
        ),
        members = listOf(
            obj("channel_id" to "team", "user_id" to "me"),
            obj("channel_id" to "team", "user_id" to "other", "deleted_at" to "2026-12-01"),
            obj("channel_id" to "music", "user_id" to "other"),
        ),
        denied = setOf("revoked"), people = listOf(other),
        bubble = listOf(SelectionItem("me", "本人"), SelectionItem("guest", "Guest")),
        thread = obj(), targets = emptySet(), encrypted = false, pending = emptyList(), canInvite = canInvite,
        text = { it },
    ).prepare().items

    @Test fun browseExcludesUnavailableAndDirectChannelsBeforeReturningMatches() {
        assertEquals(listOf("team"), rows(DirectoryKind.Browse, "dev").map { it.id })
    }

    @Test fun invitationsCheckTheCurrentRosterAndManagerEvenWhenFilteringByHandle() {
        assertEquals(listOf("me"), rows(DirectoryKind.Members).map { it.id })
        val choices = rows(DirectoryKind.Invite)
        assertEquals(listOf("other", "me"), choices.map { it.id })
        assertNull(choices.first().unavailable)
        assertEquals("android.members.alreadyJoined", choices.last().unavailable)
        assertEquals("android.members.cannotInvite", rows(DirectoryKind.Invite, "ALICE", false).single().unavailable)
    }

    @Test fun remotePeopleAndLocalBubbleParticipantsUseTheirOwnSource() {
        assertEquals("other", rows(DirectoryKind.People, "@alice").single().id)
        assertEquals("guest", rows(DirectoryKind.Bubble, "guest").single().id)
    }

    @Test fun channelAndThreadMutationsRequireTheCorrespondingCurrentPermission() {
        val manager = ChannelAccess(member = true, dm = false, archived = false, manager = true, privateChannel = false,
            canPost = true, threadMembership = "joined", threadArchived = false)
        assertTrue(manager.permits("add-member"))
        assertFalse(manager.copy(manager = false).permits("add-member"))
        assertFalse(manager.copy(dm = true).permits("archive"))
        assertTrue(manager.permits("notification:mentions"))
        assertFalse(manager.copy(member = false).permits("notification:mentions"))
        assertTrue(manager.permits("thread-leave"))
        val archived = manager.copy(threadMembership = "left", threadArchived = true)
        assertFalse(archived.permits("thread-leave"))
        assertTrue(archived.permits("thread-reopen-and-join"))
        assertFalse(archived.copy(canPost = false).permits("thread-reopen-and-join"))
        assertFalse(archived.copy(archived = true).permits("thread-unarchive"))
    }
}
