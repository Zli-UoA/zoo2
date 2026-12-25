package zoo

import androidx.compose.runtime.mutableStateMapOf
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

private val proxiedReaction = Regex("apub:([a-f0-9]{64}):(:[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:)")

data class NotificationReaction(val emoji: String, val image: String? = null)
data class NotificationReactionContext(val id: String, val actorIds: Set<String>)

data class NotificationActor(val id: String, val name: String, val avatar: String?)

data class NotificationDisplay(
    val id: String,
    val actors: List<NotificationActor>,
    val summary: String,
    val snippet: String?,
    val time: String,
    val unread: Boolean,
    val target: String? = null,
    val followActor: String? = null,
    val followActivity: String? = null,
    val kind: String,
    val unreadIds: List<String> = emptyList(),
    val destination: String? = null,
    val reactions: List<NotificationReaction> = emptyList(),
    val reactionContext: NotificationReactionContext? = null,
)

private fun UnifiedNotificationEntry.representative(): Row = item ?: channel!!.first()

class NotificationInbox(private val session: Session) {
    private data class ContextAvailability(val available: Boolean, val display: Row)
    private val contextAvailability = mutableStateMapOf<String, ContextAvailability>()

    val loadFailed: Boolean get() = session.activityPubNotifications.error
    val nextCursor: String? get() = session.activityPubNotifications.nextCursor

    fun snapshot(
        notifications: List<Row> = session.repo.notifications.rows.value,
        people: List<Row> = session.repo.users.rows.value,
    ): List<NotificationDisplay> = notificationDisplays(
        groups(notifications), people, { key, args ->
            val count = args["count"]?.toIntOrNull()
            if (count == null) session.t(key) else session.tCount(key, count, *args.minus("count").toList().toTypedArray())
        },
        session.platform::notificationTime,
    ) { id, display -> contextAvailability[id]?.takeIf { it.display == display }?.available }

    suspend fun loadReactions(context: NotificationReactionContext): List<NotificationReaction> {
        val display = session.repo.notifications.rows.value.firstOrNull { it.text("id") == context.id }
            ?.nested("display_data")
        val response = try {
            session.api.request("/api/notifications/${context.id.encodeURLPathPart()}/context")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiException) {
            if (failure.status in setOf(403, 404) && display != null) recordAvailability(context.id, display, false)
            return emptyList()
        } catch (_: Exception) {
            return emptyList()
        }
        val data = response as? JsonObject
        if (display != null && data != null && "message" in data) {
            recordAvailability(context.id, display, data.nested("message").isNotEmpty())
        }
        val emojis = data?.array("reactions")?.rows().orEmpty()
            .filter { it.text("user_id") in context.actorIds }
            .map { it.text("emoji") }
            .filter { it.isNotBlank() }
            .distinct()
        if (emojis.any { it.startsWith(":") && it.endsWith(":") }) {
            try {
                session.loadWorkspaceEmojis()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Keep Unicode reactions and show the shortcode if its image is unavailable.
            }
        }
        return emojis.map { emoji ->
            val name = emoji.removeSurrounding(":")
            val image = session.workspaceEmojis.firstOrNull {
                name != emoji && (it.text("name") == name || it.array("aliases").any { alias -> alias.toString().trim('"') == name })
            }?.text("url")?.takeIf { it.isNotBlank() }
            reactionBadge(emoji, image)
        }
    }

    private fun recordAvailability(id: String, display: Row, available: Boolean) {
        if (id !in contextAvailability && contextAvailability.size >= 256) {
            contextAvailability.remove(contextAvailability.keys.first())
        }
        contextAvailability[id] = ContextAvailability(available, display)
    }

    fun viewed(id: String) {
        if (!session.env.visible || !session.env.focused || !session.env.online) return
        groups(session.repo.notifications.rows.value)[id]?.let(session.notificationReads::viewed)
    }

    private data class Grouping(
        val notifications: List<Row>,
        val federated: List<Row>,
        val hasOlder: Boolean,
        val groups: Map<String, UnifiedNotificationEntry>,
    )

    private var grouping: Grouping? = null

    private fun groups(notifications: List<Row>): Map<String, UnifiedNotificationEntry> {
        val federated = session.activityPubNotifications.items
        val hasOlder = session.activityPubNotifications.nextCursor != null
        val previous = grouping
        if (previous != null && previous.notifications === notifications &&
            previous.federated === federated && previous.hasOlder == hasOlder) {
            return previous.groups
        }
        val groups = unifiedNotificationFeed(notifications, federated, hasOlder).entries.associateBy { it.key }
        grouping = Grouping(notifications, federated, hasOlder, groups)
        return groups
    }

}


private fun noticeKind(row: Row): String = row.text("kind").ifBlank { row.text("notification_type") }
    .let { if (it == "reaction") "like" else it }

/** Renders the synchronized notification rows without fetching context or marking them read. */
fun cachedNotificationDisplays(
    notifications: List<Row>,
    people: List<Row>,
    translate: (String, Map<String, String>) -> String,
    time: (String) -> String,
): List<NotificationDisplay> = notificationDisplays(
    unifiedNotificationFeed(notifications, emptyList(), false).entries.associateBy { it.key },
    people, translate, time,
)

private fun notificationDisplays(
    groups: Map<String, UnifiedNotificationEntry>,
    people: List<Row>,
    translate: (String, Map<String, String>) -> String,
    time: (String) -> String,
    contextAvailable: (String, Row) -> Boolean? = { _, _ -> null },
): List<NotificationDisplay> {
    val users = people.associateBy { it.text("id") }
    return groups.map { (id, latest) ->
        val item = latest.representative()
        val rows = latest.channel ?: listOf(item)
        val actors = rows.distinctBy { it.text("actor_id").removePrefix("local:") }
            .map { notificationActor(it, users) }
        val kind = noticeKind(item)
        val summary = if (actors.size > 1)
            translate("notifications.reactionGroup", mapOf("count" to (actors.size - 1).toString(), "actor" to actors.first().name))
        else {
            val key = "home.notificationKinds.$kind"
            translate(key, emptyMap()).takeUnless { it == key } ?: activityLabel(kind, translate)
        }
        val unreadIds = rows.filterNot { it.flag("is_read") }.map { it.text("id") }
        val display = item.nested("display_data")
        val checked = contextAvailable(item.text("id"), display)
        val targetUnavailable = checked?.not()
            ?: ("message" in display && display.nested("message").isEmpty())
        val channelReaction = item.text("notification_type") == "reaction"
        // An empty array is authoritative after the last reaction was removed.
        val embedded = display["reactions"] as? JsonArray
        val badge = if (channelReaction && !targetUnavailable) {
            embedded?.rows()?.firstOrNull { it.text("user_id") == item.text("actor_id") }
                ?.text("emoji")?.takeIf { it.isNotBlank() }?.let { emoji ->
                    val image = display.nested("message").nested("emojis")
                        .nested(emoji.removeSurrounding(":")).text("url").ifBlank { null }
                    reactionBadge(emoji, image)
                }
        } else null
        NotificationDisplay(
            id, actors,
            summary, item.text("content").ifBlank { item.nested("display_data").nested("message").text("content") }
                .ifBlank { null },
            time(latest.createdAt), unreadIds.isNotEmpty(),
            item.text("channel_id").takeIf { kind == "missed_call" && it.isNotBlank() }?.let { "/channels/$it" }
                ?: item.text("channel_id").takeIf { !targetUnavailable && it.isNotBlank() && item.text("message_id").isNotBlank() }
                ?.let { "/channels/$it?message=${item.text("message_id")}" }
                ?: item.text("post_id").takeIf { it.isNotBlank() }?.let { "post:$it" },
            item.text("actor_id").takeIf { noticeKind(item) == "follow_request" && item.flag("pending") && it.isNotBlank() },
            item.text("activity_id").takeIf { noticeKind(item) == "follow_request" && item.flag("pending") && it.isNotBlank() },
            kind, unreadIds,
            item.nested("display_data").nested("channel").text("channel_name").takeIf { it.isNotBlank() }
                ?.let { "#${it.trimStart('#')}" } ?: publicUrl(item.text("post_id"))?.host,
            reactions = listOfNotNull(badge ?: latest.item?.takeIf { noticeKind(it) == "like" }?.let(::federatedReaction)),
            reactionContext = if (channelReaction && embedded == null && item.text("id").isNotBlank()) {
                NotificationReactionContext(item.text("id"), setOf(item.text("actor_id")))
            } else null,
        )
    }
}

private fun reactionBadge(emoji: String, image: String?): NotificationReaction {
    val match = proxiedReaction.matchEntire(emoji) ?: return NotificationReaction(emoji, image)
    val (id, label) = match.destructured
    return NotificationReaction(label, "/api/activitypub/emoji-images/$id")
}

private fun federatedReaction(row: Row): NotificationReaction {
    val emoji = row.text("reaction").ifBlank { "❤️" }
    val imageId = row.nested("emoji").text("image_id").takeIf { it.matches(Regex("[a-f0-9]{64}")) }
    return NotificationReaction(emoji, imageId?.let { "/api/activitypub/emoji-images/$it" })
}

private fun notificationActor(item: Row, users: Map<String, Row>): NotificationActor {
    val actor = item.nested("display_data").nested("actor")
    val id = item.text("actor_id").removePrefix("local:")
    val user = users[id]
    val name = item.text("display_name").ifBlank { actor.text("display_name") }.ifBlank {
        user?.let(::author).orEmpty().ifBlank { actor.text("user_name").ifBlank { id } }
    }.ifBlank { "Zoo" }
    val avatar = item.nested("avatar").text("image_id").takeIf { it.matches(Regex("[a-f0-9]{64}")) }
        ?.let { "/api/activitypub/emoji-images/$it" }
        ?: actor.text("avatar_url").ifBlank { user?.text("avatar_url").orEmpty() }
            .takeIf { publicUrl(it)?.protocol?.name == "https" }
    return NotificationActor(id, name, avatar)
}

private fun activityLabel(kind: String, translate: (String, Map<String, String>) -> String): String = translate(when (kind) {
    "like" -> "notifications.reactionContext"
    "reply" -> "home.reply"
    "mention" -> "notifications.mentionContext"
    "repost" -> "home.repost"
    "missed_call" -> "notifications.missedCallContext"
    "channel_message" -> "notifications.channelMessageContext"
    "dm" -> "notifications.dmContext"
    "follow_request", "follow_accepted" -> "home.follow"
    else -> "notifications.title"
}, emptyMap())
