package zoo.android

import zoo.*
import zoo.android.ui.*

interface ConversationHost {
    val navigation: NavigationHistory
    val workspaceEmojiIndex: Map<String, String>
    val outbox: ConversationOutbox
    fun forgetSearchPreviews(rows: List<Row>)
    fun rememberEntry(entry: PreparedEntry)
}
