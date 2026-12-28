package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

interface ConversationHost {
    val navigation: NavigationHistory
    val workspaceEmojiIndex: Map<String, String>
    fun sendConversation(target: zoo.domain.ConversationTarget, table: SyncedTable)
    fun outgoingFor(key: String): List<TimelineItem>
    fun reconcileOutgoing(confirmed: List<Row>)
    fun forgetSearchPreviews(rows: List<Row>)
    fun rememberEntry(entry: PreparedEntry)
}
