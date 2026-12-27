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

/** Preserve message keys and scroll indexes when a divider appears or older history is prepended. */
internal fun withConversationDividers(
    entries: List<TimelineItem>,
    unreadId: String?,
    zone: ZoneId,
    dateLabel: (String) -> String,
    unreadLabel: String,
): List<TimelineItem> {
    var previousDay: LocalDate? = null
    var previousTimestamp: String? = null
    var previousAuthor: String? = null
    var previousTime: Long? = null
    return entries.map { entry ->
        val timestamp = entry.createdAt
        val time = timestampMillis(timestamp)
        val currentDay = time?.let { Instant.ofEpochMilli(it).atZone(zone).toLocalDate() }
        val sameDay = if (currentDay != null) currentDay == previousDay
            else timestamp.isNotBlank() && timestamp == previousTimestamp
        val author = entry.authorId.takeIf { it.isNotBlank() }
        val gap = time?.let { current -> previousTime?.let { current - it } }
        val unreadDivider = unreadLabel.takeIf { entry.id == unreadId }
        val continuesGroup = sameDay && unreadDivider == null && entry.divider == null &&
            author != null && author == previousAuthor && gap != null && gap in 0..MESSAGE_GROUP_GAP_MS
        previousDay = currentDay
        previousTimestamp = timestamp
        previousAuthor = author
        previousTime = time
        val dateDivider = if (timestamp.isNotBlank() && !sameDay) dateLabel(timestamp) else null
        if (dateDivider == entry.dateDivider && unreadDivider == entry.unreadDivider &&
            continuesGroup == entry.continuesGroup) entry
        else entry.copy(
            dateDivider = dateDivider,
            unreadDivider = unreadDivider,
            continuesGroup = continuesGroup,
        )
    }
}

internal fun firstUnreadRow(rows: Sequence<Row>, position: ChannelReadPosition?, userId: String): String? {
    if (position == null) return null
    return rows.firstOrNull {
        it.text("user_id") != userId &&
            (timestampMillis(it.text("created_at")) ?: Long.MIN_VALUE) > position.timestamp
    }?.text("id")
}

internal fun unreadHistoryOutsideWindow(page: PageState?, position: ChannelReadPosition?): Boolean {
    if (position?.hasUnread != true) return false
    if (page?.loaded != true) return true
    if (!page.hasOlder) return false
    val oldest = page.oldest?.first?.let(::timestampMillis) ?: return true
    return oldest > position.timestamp
}
