package zoo

import electric4k.EventMessage
import electric4k.MovePattern
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.*

// 通知の Shape は、限定チャンネルを退出しても各行の delete が届かない。
// Electric4k の Shape が扱わない move-out も、行の差分と同じ順序で反映する。
internal class NotificationRows {
    private class Notice(var row: Row) {
        private val tags = mutableSetOf<String>()
        private var conditions = mutableListOf<Boolean>()

        fun record(headers: JsonObject): Boolean {
            if (tags.isEmpty() && headers["tags"]?.jsonArray.isNullOrEmpty()) return true
            headers["tags"]?.jsonArray?.forEach { tags.add(it.jsonPrimitive.content) }
            headers["removed_tags"]?.jsonArray?.forEach { tags.remove(it.jsonPrimitive.content) }
            headers["active_conditions"]?.jsonArray?.takeIf { it.isNotEmpty() }?.let { active ->
                conditions = active.mapTo(mutableListOf()) { it.jsonPrimitive.boolean }
            }
            return visible()
        }

        // タグ間は OR、同じタグの空でない位置は AND。タグのない通常の行はそのまま残す。
        fun move(patterns: Set<MovePattern>, entering: Boolean): Boolean {
            if (tags.isEmpty()) return true
            tags.removeAll { tag ->
                for ((pos, value) in tag.split('/').withIndex()) {
                    if (value.isEmpty() || MovePattern(pos, value) !in patterns) continue
                    if (pos in conditions.indices) conditions[pos] = entering
                    else if (!entering) return@removeAll true
                }
                false
            }
            return visible()
        }

        private fun visible() = tags.any { tag ->
            conditions.isEmpty() || tag.split('/').withIndex().all { (pos, value) ->
                value.isEmpty() || conditions.getOrNull(pos) == true
            }
        }
    }

    private val notices = linkedMapOf<String, Notice>()
    private val snapshot = MutableStateFlow(emptyMap<String, Row>())
    val currentValue: Map<String, Row> get() = snapshot.value
    var isUpToDate = false
        private set

    fun apply(batch: JsonArray) {
        for (item in batch) {
            val message = item.jsonObject
            val headers = message["headers"]?.jsonObject ?: continue
            when (headers.text("control")) {
                "must-refetch" -> {
                    notices.clear()
                    isUpToDate = false
                }
                "up-to-date" -> isUpToDate = true
            }
            when (val event = headers.text("event")) {
                "move-out", "move-in" -> {
                    val patterns = EventMessage(headers).patterns.toSet()
                    notices.values.removeAll { !it.move(patterns, event == "move-in") }
                }
            }
            val key = message["key"]?.jsonPrimitive?.content ?: continue
            isUpToDate = false
            when (headers.text("operation")) {
                "insert" -> {
                    val notice = Notice(message.getValue("value").jsonObject)
                    if (notice.record(headers)) notices[key] = notice else notices.remove(key)
                }
                "update" -> notices[key]?.let { notice ->
                    // 退出後に遅れて届いた部分更新では、消した行を復活させない。
                    if (notice.record(headers)) notice.row = JsonObject(notice.row + message.getValue("value").jsonObject)
                    else notices.remove(key)
                }
                "delete" -> notices.remove(key)
            }
        }
        snapshot.value = notices.mapValues { it.value.row }
    }
}
