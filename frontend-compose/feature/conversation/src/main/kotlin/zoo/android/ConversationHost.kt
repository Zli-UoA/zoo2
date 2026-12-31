package zoo.android

import zoo.*
import zoo.android.ui.*
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue

interface ConversationHost {
    val navigation: NavigationHistory
    val workspaceEmojiIndex: Map<String, String>
    val outbox: ConversationOutbox
    fun forgetSearchPreviews(rows: List<Row>)
    fun rememberEntry(entry: PreparedEntry)
    val saving: Boolean
    val typing: TypingPresence
    fun withOperationStatus(entry: TimelineItem): TimelineItem
    fun withOperationStatuses(entries: List<TimelineItem>): List<TimelineItem>

    /** [typing] に渡す、会話・スレッドの下書きの本文（スナップショットの読み取り）。 */
    fun draftText(key: String): String = outbox.draft(key).text

    fun input(
        key: String, canPost: Boolean, candidates: MentionCandidates? = null, sensitiveChannel: Boolean = false,
        notices: List<String> = emptyList(), typing: String? = null,
    ): TimelineInput = object : TimelineInput {
        override val lastSend by derivedStateOf { outbox.draft(key).lastSend }

        override fun current() = outbox.attachments.inputState(key, outbox.draft(key), canPost && !saving, sensitiveChannel).copy(
            mentionCandidates = candidates, notices = notices, typing = typing,
            draftKey = key,
        )
    }
}
