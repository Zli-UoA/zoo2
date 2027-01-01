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
 * ただし、この端末の時計で期限に達しただけで、サーバーの設定でまだ確かめていない停止（[unconfirmedUntil]）では、
 * ほかの端末で早めに再開していたかが分からないので、その期限より前に作られた行を捨てずに保留し続ける（期限以後の行は出す）。
 * 渡すのは OS 通知の対象の行だけにする。保留する行だけを [MAX_HELD] 件までとし、超えたら古く届いた行から捨てる
 * （停止中に作られた可能性が高い）。判断できるときに受け取った行は、件数によらず判断する。
 */
internal class PausedArrivals {
    private class Held(val row: Row, val at: Long)
    private val held = LinkedHashMap<String, Held>()
    /** 判断を保留している新着があるか。 */
    val holding: Boolean get() = held.isNotEmpty()

    /**
     * 保留している行のうち、もう OS 通知の対象でない行（ほかの端末で既読にした、消えた）を捨てる。上限で古い行を捨てる前に
     * 呼び、既読の行が保留の枠を占めて未読の行を押し出さないようにする。
     */
    fun prune(live: Set<String>) {
        held.keys.retainAll(live)
    }

    fun admit(
        arrivals: List<Row>, loaded: Boolean, paused: Boolean, pauseEnd: Long?, now: Long,
        unconfirmedUntil: Long? = null,
    ): List<Row> {
        for (row in arrivals) {
            val id = row.text("id")
            if (id !in held) held[id] = Held(row, statusInstantMillis(row.text("created_at")) ?: now)
        }
        if (!loaded || paused) {
            trim()
            return emptyList()
        }
        val admitted = mutableListOf<Row>()
        val iterator = held.values.iterator()
        while (iterator.hasNext()) {
            val item = iterator.next()
            when {
                // 停止の終わりをサーバーで確かめるまで残す（終わりの記録がなくても）。
                unconfirmedUntil != null && item.at < unconfirmedUntil -> Unit
                pauseEnd == null || item.at >= pauseEnd -> {
                    admitted += item.row
                    iterator.remove()
                }
                else -> iterator.remove()
            }
        }
        trim()
        return admitted
    }

    private fun trim() {
        while (held.size > MAX_HELD) held.remove(held.keys.first())
    }

    companion object {
        const val MAX_HELD = 500
    }
}
