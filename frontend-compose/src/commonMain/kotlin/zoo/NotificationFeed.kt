package zoo

import kotlinx.serialization.json.*

fun notificationGroups(rows: List<Row>): List<List<Row>> =
    rows
        .sortedWith(
            compareByDescending<Row> { notificationTimestamp(it.text("created_at")) }
                .thenByDescending { it.text("id") }
        )
        .groupBy {
            if (it.text("notification_type") == "reaction")
                "reaction:${it.text("user_id")}:${it.text("channel_id")}:${it.text("message_id")}"
            else "notification:${it.text("id")}"
        }
        .values
        .toList()

private fun notificationGroupKey(rows: List<Row>): String {
    val row = rows.first()
    return if (row.text("notification_type") == "reaction")
        "reaction:${row.text("user_id")}:${row.text("channel_id")}:${row.text("message_id")}"
    else "notification:${row.text("id")}"
}

internal fun notificationTimestamp(value: String): Long {
    val fraction = Regex("""[T ]\d{2}:\d{2}:\d{2}\.(\d+)""").find(value)?.groupValues?.get(1).orEmpty()
    return (timestampMillis(value) ?: 0L) * 1000 + (fraction.padEnd(6, '0').substring(3, 6).toLongOrNull() ?: 0L)
}

internal data class NotificationMirror(val channelId: String, val item: Row, val channelUnread: Boolean)
internal data class UnifiedNotificationEntry(val key: String, val createdAt: String, val channel: List<Row>? = null, val item: Row? = null, val mirrors: List<NotificationMirror> = emptyList())
internal data class UnifiedNotificationFeed(val entries: List<UnifiedNotificationEntry>, val mirrors: List<NotificationMirror>, val duplicateUnreadCount: Int)

private fun Row.channelMirrorKey(): String? {
    val kind = when (text("notification_type")) {
        "reaction" -> "like"
        "reply", "mention" -> "reply"
        else -> return null
    }
    return "$kind:${text("actor_id")}:${text("message_id")}"
}

private fun Row.federatedMirrorKey(): String? {
    val actor = text("actor_id")
    if (!actor.startsWith("local:")) return null
    return "${text("kind")}:${actor.removePrefix("local:")}:${text("post_id")}"
}

/** Count unread rows without building, sorting or grouping the inbox. */
fun ActivityPubNotificationsState.unifiedUnreadCount(notifications: List<Row>): Int =
    unifiedUnreadCount(notifications, items, unreadCount)

fun unifiedUnreadCount(notifications: List<Row>, items: List<Row>, unreadCount: Int): Int {
    if (unreadCount == 0 || items.isEmpty()) return unreadCount + notifications.count { !it.flag("is_read") }
    val unreadMirrors = mutableSetOf<String>()
    var channelUnread = 0
    for (row in notifications) {
        if (row.flag("is_read")) continue
        channelUnread++
        row.channelMirrorKey()?.let(unreadMirrors::add)
    }
    val duplicates = if (unreadMirrors.isEmpty()) 0 else items.count { item ->
        !item.flag("is_read") && item.federatedMirrorKey() in unreadMirrors
    }
    return channelUnread + unreadCount - duplicates
}

internal fun unifiedNotificationFeed(rows: List<Row>, federated: List<Row>, hasOlder: Boolean = false): UnifiedNotificationFeed {
    val channels = notificationGroups(rows).map { UnifiedNotificationEntry("channel:${notificationGroupKey(it)}", it.first().text("created_at"), channel = it) }.toMutableList()
    val matches = mutableMapOf<String, Pair<Int, Row>>()
    channels.forEachIndexed { index, entry -> entry.channel!!.forEach { row ->
        row.channelMirrorKey()?.let { matches[it] = index to row }
    } }
    val remote = mutableListOf<UnifiedNotificationEntry>()
    federated.forEach { item ->
        val match = item.federatedMirrorKey()?.let(matches::get)
        if (match != null) {
            val entry = channels[match.first]
            channels[match.first] = entry.copy(
                mirrors = entry.mirrors + NotificationMirror(match.second.text("id"), item, !match.second.flag("is_read")),
            )
        } else remote += UnifiedNotificationEntry("activitypub:${item.text("id")}", item.text("created_at"), item = item)
    }
    val mirrors = channels.flatMap { it.mirrors }
    val cutoff = if (hasOlder) federated.minOfOrNull { notificationTimestamp(it.text("created_at")) } ?: Long.MIN_VALUE else Long.MIN_VALUE
    val entries = channels.map { entry -> entry.copy(channel = entry.channel!!.map { row ->
        if (entry.mirrors.any { it.channelId == row.text("id") && !it.item.flag("is_read") }) JsonObject(row + ("is_read" to JsonPrimitive(false))) else row
    }) } + remote
    return UnifiedNotificationFeed(entries.filter { notificationTimestamp(it.createdAt) >= cutoff }.sortedWith(compareByDescending<UnifiedNotificationEntry> { notificationTimestamp(it.createdAt) }.thenByDescending { it.key }), mirrors, mirrors.count { !it.item.flag("is_read") && it.channelUnread })
}

/** A preview may reuse the active channel, but must not open a new sync subscription. */
fun notificationCachedMessage(channel: Row, messageId: String, cached: List<Row>): Row? =
    cached.firstOrNull {
        it.text("id") == messageId && !it.present("deleted_at") &&
            it["ciphertext"].let { value -> value == null || value == kotlinx.serialization.json.JsonNull } &&
            !channel.flag("encrypted")
    }

fun notificationPreviewImage(message: Row?): Row? =
    message?.nested("display_data")?.array("attachments")?.rows()?.firstOrNull {
        it.text("id").isNotEmpty() && !it.flag("is_sensitive") &&
            it.text("content_type") in imageTypes
    }


/** Keep each event separate even when several reactions share a card. */
fun messageNoticeIds(rows: List<Row>, federated: List<Row>, user: String, channel: String): Map<String, Set<String>> {
    val local = rows.filter { it.text("user_id") == user && it.text("channel_id") == channel &&
        it.text("message_id").isNotBlank() && it.text("notification_type") != "missed_call" &&
        !it.text("notification_type").startsWith("follow_") }
    val mirrors = unifiedNotificationFeed(local, federated).mirrors.groupBy { it.channelId }
    val result = mutableMapOf<String, MutableSet<String>>()
    for (row in local) {
        val id = row.text("id")
        val message = row.text("message_id")
        if (!row.flag("is_read")) result.getOrPut(message) { mutableSetOf() }.add(id)
        for (mirror in mirrors[id].orEmpty()) if (!mirror.item.flag("is_read")) {
            result.getOrPut(message) { mutableSetOf() }.add(mirror.item.text("id"))
        }
    }
    return result
}

/** Replies use the reply's own post_id. A local mirror can remain unread after its counterpart was read. */
fun postNoticeIds(
    rows: List<Row>, federated: List<Row>, user: String,
    recordKind: (id: String, kind: String) -> Unit = { _, _ -> },
): Map<String, Set<String>> {
    val local = rows.filter { it.text("user_id") == user && !it.flag("is_read") }.groupBy { it.channelMirrorKey() }
    val result = mutableMapOf<String, MutableSet<String>>()
    for (item in federated) {
        val post = item.text("post_id")
        if (post.isBlank() || item.text("kind") !in setOf("like", "repost", "reply")) continue
        fun addUnread(row: Row) {
            val id = row.text("id")
            if (id.isNotBlank() && !row.flag("is_read")) {
                result.getOrPut(post) { mutableSetOf() }.add(id)
                recordKind(id, item.text("kind"))
            }
        }
        addUnread(item)
        item.federatedMirrorKey()?.let { local[it]?.forEach(::addUnread) }
    }
    return result
}
