package zoo.android

import kotlinx.serialization.json.*
import zoo.*

sealed interface ConversationSlot {
    data object Main : ConversationSlot
    data class Replies(val root: String) : ConversationSlot
    data class Focus(val target: String) : ConversationSlot
    data class Unread(val cursor: String?) : ConversationSlot
    data class Resume(val root: String?) : ConversationSlot
}

data class SavedConversation(
    val raw: String, val viewport: ConversationViewport?, val slot: ConversationSlot, val generation: Long,
)
