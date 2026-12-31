package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.ReplyParticipant
import zoo.android.ui.TimelineItem
import zoo.obj

class ReplyParticipantsTest {
    @Test fun firstThreeDistinctAuthorsAreShownInReplyOrder() {
        val root = obj("id" to "root")
        fun reply(user: String) = obj("parent_id" to "root", "user_id" to user,
            "display_data" to obj("author" to obj("display_name" to user, "avatar_url" to "/$user.png")))
        val rows = listOf(root, reply("alice"), reply("bob"), reply("alice"), reply("carol"), reply("dan"))
        val users = mapOf("alice" to obj("display_name" to "Alice"))
        val item = conversationEntries(listOf(root), rows, users, "https://zoo.test") {
            TimelineItem("root", "Carol", "Hello", "12:00", replyCount = 8)
        }.single()
        assertEquals(8, item.replyCount)
        assertEquals(listOf(
            ReplyParticipant("Alice", "https://zoo.test/alice.png"),
            ReplyParticipant("bob", "https://zoo.test/bob.png"),
            ReplyParticipant("carol", "https://zoo.test/carol.png"),
        ), item.replyParticipants)
        val withoutReplies = conversationEntries(listOf(root), listOf(root), users, "https://zoo.test") { item }.single()
        assertEquals(emptyList(), withoutReplies.replyParticipants)
        assertEquals(8, withoutReplies.replyCount)
    }
}
