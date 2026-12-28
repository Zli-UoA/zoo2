package zoo.android

import androidx.compose.runtime.*
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

/**
 * 入力欄に戻した送信。本文・添付・センシティブ指定が同じまま送り直すときだけ、元の送信 ID を使う
 * （サーバーは同じ ID で本文と添付が同じなら既存の投稿を返す。センシティブ指定は照合しないので、ここで比べる）。
 */
data class RecoveredSend(val id: String, val text: String, val attachmentIds: List<String>, val sensitiveIds: Set<String>) {
    fun matches(text: String, attachmentIds: List<String>, sensitiveIds: Set<String>): Boolean =
        this.text == text && this.attachmentIds == attachmentIds && this.sensitiveIds == sensitiveIds

    /** 送信待ちの記録に足す、添付とセンシティブ指定。 */
    fun attachments(): Map<String, JsonElement> = mapOf(
        "attachment_ids" to JsonArray(attachmentIds.map(::JsonPrimitive)),
        "sensitive_ids" to JsonArray(sensitiveIds.map(::JsonPrimitive)),
    )

    fun json(): JsonObject = JsonObject(mapOf("id" to JsonPrimitive(id), "text" to JsonPrimitive(text)) + attachments())

    companion object {
        private fun JsonObject.ids(name: String): List<String> =
            (this[name] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

        /** 送信待ちの記録（[id] の送信）から。 */
        fun of(id: String, record: JsonObject) =
            RecoveredSend(id, record.text("text"), record.ids("attachment_ids"), record.ids("sensitive_ids").toSet())

        fun from(saved: JsonObject): RecoveredSend? = saved.text("id").takeIf { it.isNotBlank() }?.let { of(it, saved) }
    }
}
