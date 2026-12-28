package zoo.android

import zoo.ConversationViewport

interface ConversationStorage {
    fun conversationRevision(channel: String): Long
    suspend fun readConversation(channel: String, slot: ConversationSlot): SavedConversation?
    suspend fun writeConversation(
        channel: String, slot: ConversationSlot, generation: Long, raw: String?, position: ConversationViewport?,
        live: Boolean = false, fallbackToResume: Boolean = false,
    ): Boolean
    suspend fun saveInferredFocusViewport(
        channel: String, focus: ConversationSlot.Focus, replies: ConversationSlot.Replies, generation: Long,
        position: ConversationViewport,
    ): Result<Unit?>
    suspend fun discardSavedMessage(channel: String, id: String, generation: Long)
    suspend fun discardConversation(channel: String, slot: ConversationSlot, epoch: Long)
    suspend fun observeConversationWindow(
        channel: String, slot: ConversationSlot, protect: Boolean, restore: suspend () -> Unit,
    )
}
