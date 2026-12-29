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
 * 新着の OS 通知を、停止の終わりが分かるまで保留する。本人のプロフィールを読む前と、停止中（この端末が持つ設定で）は
 * 判断せずに保留し続ける。ほかの端末やこの端末の再開が設定に届く前に、再開の後に作られた行が同期することがあるので、
 * 停止中に届いた行も捨てない。停止していないと分かったら、保留した行と後から届いた行のうち、停止の終わり [pauseEnd]
 * （サーバーの `dnd_resumed_at`、なければ知っている `dnd_until`）以後に作られた行（`created_at`。読めなければ受け取った
 * 時刻）だけを出し、それより前の行（停止中に作られた行。サーバーも Push を送らない）は出さない。
 * 保留は [MAX_HELD] 件までとし、超えたら古く届いた行から捨てる（停止中に作られた可能性が高い）。
 */
internal class PausedArrivals {
    private class Held(val row: Row, val at: Long)
    private val held = LinkedHashMap<String, Held>()
    /** 判断を保留している新着があるか。 */
    val holding: Boolean get() = held.isNotEmpty()

    fun admit(arrivals: List<Row>, loaded: Boolean, paused: Boolean, pauseEnd: Long?, now: Long): List<Row> {
        for (row in arrivals) {
            val id = row.text("id")
            if (id !in held) held[id] = Held(row, statusInstantMillis(row.text("created_at")) ?: now)
        }
        while (held.size > MAX_HELD) held.remove(held.keys.first())
        if (!loaded || paused) return emptyList()
        val admitted = held.values.filter { pauseEnd == null || it.at >= pauseEnd }.map { it.row }
        held.clear()
        return admitted
    }

    companion object {
        const val MAX_HELD = 500
    }
}
