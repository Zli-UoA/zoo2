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
 * 保留した行も含めて捨て、再開後や期限後にも出さない（サーバーの Push と同じ）。停止していなければ保留した行を出すが、
 * この端末が知っていた停止の終わり [pauseEnd] より前に作られた行（`created_at`。読めなければ受け取った時刻）は出さない。
 * API は期限を過ぎた `dnd_until` を null で返し、再開の時刻も通知ごとの抑止の結果も返さないため、この端末が知らない
 * 停止や、ほかの端末での早めの再開は区別できない。読み込んだ後に届いた行は、その時点の停止の状態だけで判断する。
 */
internal class PausedArrivals {
    private class Held(val row: Row, val at: Long)
    private val held = LinkedHashMap<String, Held>()
    private var loadedBefore = false

    fun admit(arrivals: List<Row>, loaded: Boolean, paused: Boolean, pauseEnd: Long?, now: Long): List<Row> {
        if (loaded && paused) {
            held.clear()
            loadedBefore = true
            return emptyList()
        }
        if (loaded && loadedBefore) return arrivals
        for (row in arrivals) {
            val id = row.text("id")
            if (id !in held) held[id] = Held(row, statusInstantMillis(row.text("created_at")) ?: now)
        }
        if (!loaded) return emptyList()
        loadedBefore = true
        val admitted = held.values.filter { pauseEnd == null || it.at >= pauseEnd }.map { it.row }
        held.clear()
        return admitted
    }
}
