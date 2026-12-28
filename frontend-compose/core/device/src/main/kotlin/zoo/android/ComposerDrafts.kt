package zoo.android

import androidx.compose.ui.text.TextRange
import zoo.*
import zoo.android.ui.*

/** アプリ外から届いた共有内容を、それぞれの入力欄へ渡す。 */
interface PostDraft {
    val postFiles: AttachmentDrafts
    var postDraft: String
    var postSelection: TextRange?
}

interface ConversationDrafts {
    fun draft(key: String): InputState
    fun putDraft(key: String, value: InputState, persist: Boolean = true)
    fun purgeEncryptedDrafts(channels: List<Row>, synced: List<Row>?)
}
