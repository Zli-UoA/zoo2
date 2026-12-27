package zoo.android

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import zoo.ChannelReadPosition
import zoo.PageState
import zoo.Row
import zoo.text
import zoo.android.ui.TimelineItem
import zoo.timestampMillis

// Same adjacent-message gap as the Web channel feed.
private const val MESSAGE_GROUP_GAP_MS = 5 * 60 * 1000L

internal fun Map<String, Long>.millis(timestamp: String): Long? =
    get(timestamp) ?: timestampMillis(timestamp)

/** Preserve message keys and scroll indexes when a divider appears or older history is prepended. */
internal fun withConversationDividers(
    entries: List<TimelineItem>,
    unreadId: String?,
    zone: ZoneId,
    dateLabel: (String) -> String,
    unreadLabel: String,
): List<TimelineItem> {
    return ConversationDividers(zone, dateLabel, unreadLabel).applyTo(entries, unreadId)
}

/**
 * 親会話の直近の表示範囲だけを保持する。日付の区切りは当該行と直前の行で決まり、
 * 本文やリアクションは関係しない。並びや未読位置が変わっても、同じ日時は解析し直さない。
 * 端末の日付・時間帯・言語が変わると呼び出し側で作り直す。
 */
internal class ConversationDividers(
    private val zone: ZoneId,
    private val dateLabel: (String) -> String,
    private val unreadLabel: String,
) {
    private class Stamp(val timestamp: String, zone: ZoneId, val time: Long?) {
        val day = time?.let { Instant.ofEpochMilli(it).atZone(zone).toLocalDate() }
    }

    // 前の行自体を参照すると古い表示範囲まで残るため、境界に必要な値だけを控える。
    private class Boundary(
        val stamp: Stamp, val author: String, val separated: Boolean, val unread: Boolean,
        val previousTimestamp: String?, val previousAuthor: String?,
        val dateDivider: String?, val continuesGroup: Boolean,
    )

    private var previous = emptyMap<String, Boundary>()

    fun applyTo(
        entries: List<TimelineItem>, unreadId: String?, restoredTimes: Map<String, Long> = emptyMap(),
    ): List<TimelineItem> {
        val next = HashMap<String, Boundary>(entries.size)
        var before: Boundary? = null
        val result = entries.map { entry ->
            val boundary = boundary(entry, before, entry.id == unreadId, restoredTimes)
            next[entry.entryKey] = boundary
            before = boundary
            val unread = unreadLabel.takeIf { boundary.unread }
            if (entry.dateDivider == boundary.dateDivider && entry.unreadDivider == unread &&
                entry.continuesGroup == boundary.continuesGroup) entry
            else entry.copy(dateDivider = boundary.dateDivider, unreadDivider = unread,
                continuesGroup = boundary.continuesGroup)
        }
        previous = next
        return result
    }

    private fun boundary(
        entry: TimelineItem, before: Boundary?, unread: Boolean, restoredTimes: Map<String, Long>,
    ): Boundary {
        val timestamp = entry.createdAt
        val old = previous[entry.entryKey]
        val separated = entry.divider != null
        val prior = before?.stamp
        if (old != null && old.stamp.timestamp == timestamp && old.author == entry.authorId &&
            old.separated == separated && old.unread == unread &&
            old.previousTimestamp == prior?.timestamp && old.previousAuthor == before?.author) return old

        val stamp = old?.stamp?.takeIf { it.timestamp == timestamp }
            ?: Stamp(timestamp, zone, restoredTimes.millis(timestamp))
        val sameDay = if (stamp.day != null) stamp.day == prior?.day
            else timestamp.isNotBlank() && timestamp == prior?.timestamp
        val gap = stamp.time?.let { current -> prior?.time?.let { current - it } }
        val continues = sameDay && !unread && !separated && entry.authorId.isNotBlank() &&
            entry.authorId == before?.author && gap != null && gap in 0..MESSAGE_GROUP_GAP_MS
        val date = if (timestamp.isNotBlank() && !sameDay) dateLabel(timestamp) else null
        return Boundary(stamp, entry.authorId, separated, unread, prior?.timestamp, before?.author, date, continues)
    }
}

internal fun firstUnreadRow(
    rows: Sequence<Row>, position: ChannelReadPosition?, userId: String, restoredTimes: Map<String, Long> = emptyMap(),
): String? {
    if (position == null) return null
    return rows.firstOrNull {
        it.text("user_id") != userId &&
            (restoredTimes.millis(it.text("created_at")) ?: Long.MIN_VALUE) > position.timestamp
    }?.text("id")
}

internal fun unreadHistoryOutsideWindow(page: PageState?, position: ChannelReadPosition?): Boolean {
    if (position?.hasUnread != true) return false
    val oldest = page?.oldest?.first?.takeIf { page.hasOlder }?.let(::timestampMillis)
    return zoo.domain.ReadCoverage(page?.loaded == true, page?.hasOlder == true, oldest)
        .missingUnreadStart(position.hasUnread, position.timestamp)
}
