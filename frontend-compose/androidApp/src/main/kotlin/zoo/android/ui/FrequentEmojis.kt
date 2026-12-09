package zoo.android.ui

/** 回数を保存する絵文字の上限。超えたら回数の少ないものから捨てる（Web の `MAX_TRACKED_EMOJIS` と同じ）。 */
internal const val MAX_TRACKED_EMOJIS = 200

/** ピッカーに出す「よく使う絵文字」の件数。 */
internal const val FREQUENT_EMOJI_LIMIT = 8

/** `value` を1回使ったことを数える。上限を超えたら回数の少ないものから捨て、今回使ったものは必ず残す。 */
internal fun recordEmojiUse(usage: Map<String, Int>, value: String): Map<String, Int> {
    val next = usage.toMutableMap()
    next[value] = (next[value] ?: 0) + 1
    if (next.size <= MAX_TRACKED_EMOJIS) return next
    val kept = next.entries.filter { it.key != value }.sortedByDescending { it.value }.take(MAX_TRACKED_EMOJIS - 1)
    return buildMap { put(value, next.getValue(value)); kept.forEach { put(it.key, it.value) } }
}

/**
 * 使用回数の多い順に返す。同数のときは最近使った方を先にする。
 * 2回以上使ったものだけを対象にし、1回だけの絵文字は「最近」に任せる。
 */
internal fun frequentEmojiValues(usage: Map<String, Int>, recent: List<String>): List<String> =
    usage.filter { it.value >= 2 }.keys.sortedWith(
        compareByDescending<String> { usage.getValue(it) }
            .thenBy { recent.indexOf(it).let { index -> if (index < 0) Int.MAX_VALUE else index } }
            .thenBy { it },
    )
