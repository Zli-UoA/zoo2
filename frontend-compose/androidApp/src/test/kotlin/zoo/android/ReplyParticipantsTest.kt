package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.ReplyParticipant
import zoo.android.ui.TimelineItem
import zoo.obj

class ReplyParticipantsTest {
    @Test fun recentDistinctAuthorsComeFromSyncedRepliesEvenWhenOnlyParentsAreDisplayed() {
        val root = obj("id" to "root")
        fun reply(user: String) = obj("parent_id" to "root", "user_id" to user,
            "display_data" to obj("author" to obj("display_name" to user, "avatar_url" to "/$user.png")))
        val rows = listOf(root, reply("older"), reply("alice"), reply("bob"), reply("bob"))
        val users = mapOf("alice" to obj("display_name" to "Alice"))
        val item = conversationEntries(listOf(root), rows, users, "https://zoo.test") {
            TimelineItem("root", "Carol", "Hello", "12:00", replyCount = 8)
        }.single()
        assertEquals(8, item.replyCount)
        assertEquals(listOf(ReplyParticipant("bob", "https://zoo.test/bob.png"),
            ReplyParticipant("Alice", "https://zoo.test/alice.png")), item.replyParticipants)
    }
}
