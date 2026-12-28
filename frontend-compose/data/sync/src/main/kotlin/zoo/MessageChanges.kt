package zoo

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** Shape が受理した不変の行から、各画面や保存処理が必要とする変更を同期側で算出する。 */
internal class MessageChanges(
    val current: Map<String, Row>,
    previous: List<Row>,
    batch: JsonArray,
    persist: Boolean,
    subset: Boolean,
) {
    class Reply(val parent: String, val id: String, val change: JsonElement)

    val rows = current.values.toList().let { if (it == previous) previous else it }
    val changedRoots: Set<String>
    val deletes: Set<String>
    val unresolvedDeletion: Boolean
    val insertedReplies: List<Reply>
    val encrypted: Row?

    init {
        val roots = mutableSetOf<String>()
        val unresolved = mutableSetOf<String>()
        val removed = mutableSetOf<String>()
        val replies = mutableListOf<Reply>()
        var ciphertext: Row? = null
        for (entry in batch) {
            val change = entry.jsonObject
            val operation = change["headers"]?.jsonObject?.text("operation")
            val row = change["value"] as? JsonObject
            val id = row?.text("id").orEmpty().ifBlank { change.text("key").substringAfterLast('/').trim('"') }
            if (row != null && ciphertext == null && (row.present("ciphertext") || row.present("epoch"))) ciphertext = row
            if (id.isBlank()) continue
            if (persist && (operation == "delete" || row?.present("deleted_at") == true)) removed += id
            if (row?.containsKey("parent_id") == true) {
                val parent = row.text("parent_id")
                roots += parent.ifEmpty { id }
                // 空の初回ページに追加できるのは、subset の結果より新しいライブの返信だけ。
                if (!subset && operation == "insert" && parent.isNotEmpty()) replies += Reply(parent, id, entry)
            } else {
                unresolved += id
            }
        }
        // 差分に parent_id がなければ、削除の前後どちらかの行から返信先を復元する。
        for (source in listOf(rows, previous)) {
            if (unresolved.isEmpty()) break
            for (row in source) {
                val id = row.text("id")
                if (unresolved.remove(id)) roots += row.text("parent_id").ifEmpty { id }
                if (unresolved.isEmpty()) break
            }
        }
        changedRoots = roots
        deletes = removed
        unresolvedDeletion = unresolved.any { it in removed }
        insertedReplies = replies
        encrypted = ciphertext
    }
}
