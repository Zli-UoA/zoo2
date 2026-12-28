package zoo.android

import zoo.*

fun unreadMentionsByChannel(rows: List<Row>): Map<String, Int> = rows.asSequence()
    .filter { it.text("notification_type") == "mention" && !it.flag("is_read") }
    .map { it.text("channel_id") }
    .filter { it.isNotBlank() }
    .groupingBy { it }.eachCount()
