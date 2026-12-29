package zoo.android

import io.ktor.http.encodeURLParameter
import zoo.*
import zoo.android.ui.AndroidUiAction

/** 会話とスレッドで共通の書き込み。転送カードは元の本文が変わった後で失効させる。 */
class ConversationMessages(
    private val session: Session,
    private val invalidateForward: (String) -> Unit,
) {
    suspend fun react(action: AndroidUiAction.ActOnEntry) {
        val path = "/api/messages/${action.item.id.encodeURLParameter()}/reactions"
        val remove = action.removeReaction ?: (action.selectedReaction != null)
        if (remove) session.api.request("$path?emoji=${action.value.encodeURLParameter()}", "DELETE")
        else session.api.request(path, "POST", obj("emoji" to action.value))
    }

    suspend fun edit(channelId: String, id: String, rows: List<Row>, text: String): Boolean {
        val row = rows.firstOrNull { it.text("id") == id } ?: return false
        if (session.isEncryptedChannel(channelId)) {
            val encryption = session.platform.messageEncryption ?: error("Encryption unavailable")
            val names = session.repo.users.displayRows.value.map { it.text("id") to it.text("user_name") }
            encryption.edit(row, text, encryptedMentions(text, names))
        } else {
            session.requirePlaintextChannel(channelId)
            session.api.request("/api/messages/${id.encodeURLParameter()}", "PATCH", obj("content" to text))
            invalidateForward(id)
        }
        return true
    }

    suspend fun delete(id: String) {
        session.api.request("/api/messages/${id.encodeURLParameter()}", "DELETE")
        invalidateForward(id)
    }
}
