package zoo.android

import zoo.*

/** The first synchronized snapshot is history; later unseen IDs are new arrivals. */
internal class NotificationInbox {
    private val seen = mutableSetOf<String>()
    private var initialized = false

    fun update(rows: List<Row>?): List<Row> {
        // null means no successful snapshot yet, including after an initial sync failure.
        if (rows == null) return emptyList()
        val fresh = rows.filter { seen.add(it.text("id")) && !it.flag("is_read") }
        return if (initialized) fresh else {
            initialized = true
            emptyList()
        }
    }
}

/**
 * 新着の OS 通知を、本人の通知の一時停止が分かるまで（プロフィールの読み込みまで）保留する。分かったときに停止中なら、
 * 保留した行も含めて捨て、再開後や期限後にも出さない（サーバーの Push と同じ）。
 */
internal class PausedArrivals {
    private val held = LinkedHashMap<String, Row>()

    fun admit(arrivals: List<Row>, loaded: Boolean, paused: Boolean): List<Row> {
        if (loaded && paused) {
            held.clear()
            return emptyList()
        }
        for (row in arrivals) held[row.text("id")] = row
        if (!loaded) return emptyList()
        val admitted = held.values.toList()
        held.clear()
        return admitted
    }
}
