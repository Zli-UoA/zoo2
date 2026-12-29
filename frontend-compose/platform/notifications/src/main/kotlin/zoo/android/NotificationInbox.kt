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
 * 保留した行も含めて捨て、再開後や期限後にも出さない（サーバーの Push と同じ）。停止していなければ、保留した行と
 * 後から届いた行のうち、停止の終わり [pauseEnd] 以後に作られた行（`created_at`。読めなければ受け取った時刻）だけを出す。
 * 停止中に作られ、同期が遅れて期限の後に届いた行も出さない。API は期限を過ぎた `dnd_until` を null で返し、通知ごとの
 * 抑止の結果も返さないため、[pauseEnd] はこの端末が知った停止の期限と、サーバーが返す再開の時刻（`dnd_resumed_at`）から決める。
 */
internal class PausedArrivals {
    private class Held(val row: Row, val at: Long)
    private val held = LinkedHashMap<String, Held>()

    fun admit(arrivals: List<Row>, loaded: Boolean, paused: Boolean, pauseEnd: Long?, now: Long): List<Row> {
        if (loaded && paused) {
            held.clear()
            return emptyList()
        }
        for (row in arrivals) {
            val id = row.text("id")
            if (id !in held) held[id] = Held(row, statusInstantMillis(row.text("created_at")) ?: now)
        }
        if (!loaded) return emptyList()
        val admitted = held.values.filter { pauseEnd == null || it.at >= pauseEnd }.map { it.row }
        held.clear()
        return admitted
    }
}
