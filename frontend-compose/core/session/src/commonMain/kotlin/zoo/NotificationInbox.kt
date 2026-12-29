package zoo

import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.combine
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

private val proxiedReaction = Regex("apub:([a-f0-9]{64}):(:[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:)")

data class NotificationReaction(val emoji: String, val image: String? = null)
data class NotificationReactionContext(
    val id: String,
    val actorId: String,
    val display: Row,
    val networkRevision: Int = 0,
    val channelId: String = "",
    val messageId: String = "",
) {
    internal fun displayKey() = if (networkRevision == 0) this else copy(networkRevision = 0)
}

internal data class ReactionPreview(val available: Boolean, val badge: NotificationReaction?, val checkedAt: Int)

/** 絵文字の補完や再接続をまたいで、古いグループを既読にしないための表示入力。 */
class InboxSource internal constructor(
    val window: NotificationWindow, private val people: List<Row>, internal val revision: Int,
    internal val previewRevision: Int, internal val deniedRevision: Int,
    private val previews: Map<NotificationReactionContext, ReactionPreview>,
) {
    fun prepare(translate: (String, Map<String, String>) -> String, time: (String) -> String): PreparedInbox {
        val groups = unifiedNotificationFeed(window.notices, window.federated, window.cursor != null).entries.associateBy { it.key }
        return PreparedInbox(this, groups,
            notificationDisplays(groups, people, translate, time, revision) { previews[it.displayKey()] })
    }
}

class PreparedInbox internal constructor(
    val source: InboxSource, internal val groups: Map<String, UnifiedNotificationEntry>,
    val items: List<NotificationDisplay>,
)

private fun Row.missingReactionContext(revision: Int, display: Row = nested("display_data")): NotificationReactionContext? {
    if (text("notification_type") != "reaction" || text("id").isBlank()) return null
    if (display["reactions"] is JsonArray) return null
    return NotificationReactionContext(text("id"), text("actor_id"), display, revision, text("channel_id"), text("message_id"))
}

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

class NotificationInbox internal constructor(private val session: Session) {
    private val windows = NotificationWindows(session)
    val display get() = windows.state
    fun confirmed(window: NotificationWindow): Boolean = windows.confirmed(window)
    private val targetFields = listOf("user_id", "actor_id", "channel_id", "message_id", "post_id", "target_post_id",
        "activity_id", "notification_type", "kind", "pending")
    private val previews = mutableStateMapOf<NotificationReactionContext, ReactionPreview>()
    private val pending = mutableMapOf<NotificationReactionContext, Job>()
    private var previewRevision by mutableIntStateOf(0)
    private var deniedRevision by mutableIntStateOf(0)
    private var readers = 0

    /** 複数のウィンドウで同じ補完を使う。最後の一覧を離れたら未完の読み取りだけを止める。 */
    fun observe(): () -> Unit {
        readers++
        return {
            readers--
            if (readers == 0) cancelPending()
        }
    }

    // Keep read receipts out of the key. A removed notification must also lose its cached permission.
    private val changes = session.scope.launch {
        combine(session.repo.notifications.displayRows, session.repo.channelsWithoutAccess, ::Pair).collect { (rows, blocked) ->
            if (previews.isEmpty() && pending.isEmpty()) return@collect
            val current = session.prepareDisplay {
                rows.asSequence().filterNot { it.text("channel_id") in blocked }
                    .mapNotNull { it.missingReactionContext(0) }.toSet()
            }
            if (rows !== session.repo.notifications.displayRows.value || blocked !== session.repo.channelsWithoutAccess.value) return@collect
            previews.keys.retainAll(current)
            pending.keys.filterNot { it.displayKey() in current }.forEach { pending.remove(it)?.cancel() }
            previewRevision++
        }
    }

    private fun cancelPending() {
        pending.values.toList().forEach { it.cancel() }
        pending.clear()
    }

    internal fun reset() {
        cancelPending()
        // 次の接続で照合し直す。転送先や権限が変わっていない表示用バッジはその間も使える。
        previewRevision++
    }

    internal fun close() {
        windows.close()
        changes.cancel()
        previews.clear()
        reset()
    }

    val loadFailed: Boolean get() = session.activityPubNotifications.error
    val nextCursor: String? get() = session.activityPubNotifications.nextCursor

    fun source(page: NotificationWindow) = InboxSource(page,
        page.people, session.networkRevision, previewRevision, deniedRevision, previews.toMap())

    /** 削除・失効だけを即時に除く。新着・既読・画像の更新時は次の表示ができるまで読み続けられる。 */
    fun revoked(inbox: PreparedInbox): Set<String> {
        val shown = inbox.source
        val blocked = session.repo.channelsWithoutAccess.value
        val denied = session.repo.notifications.displaySources.value.denied
        if (shown.window.access == session.activityPubNotifications.accessRevision &&
            shown.deniedRevision == deniedRevision && blocked === shown.window.deniedChannels && !denied) return emptySet()
        return inbox.groups.filterValues { group ->
            if (group.item != null) !current(group.item, session.activityPubNotifications.items)
            else denied || group.channel.orEmpty().any { row ->
                row.text("channel_id") in blocked || deniedTarget(row)
            }
        }.keys
    }

    private fun deniedTarget(row: Row) = row.missingReactionContext(0)?.let { previews[it]?.available == false } == true

    private fun current(row: Row, rows: List<Row>): Boolean {
        val id = row.text("id")
        return current(row, rows.firstOrNull { it.text("id") == id })
    }

    private fun current(row: Row, now: Row?): Boolean {
        if (now == null || deniedTarget(row) || row.text("channel_id") in session.repo.channelsWithoutAccess.value) return false
        if (row === now) return true
        val display = now.nested("display_data")
        if ("message" in display && display.nested("message").isEmpty()) return false
        return targetFields.all { row[it] == now[it] }
    }

    /** 同じ通知の操作先と参加資格を照合する。別の行の既読・プレビュー更新には依存しない。 */
    fun current(inbox: PreparedInbox, id: String): Boolean {
        val group = inbox.groups[id] ?: return false
        val remote = session.activityPubNotifications.items
        group.item?.let { return current(it, remote) }
        val table = session.repo.notifications
        if (table.displaySources.value.denied) return false
        val rows = table.connectionRows.value ?: table.displayRows.value
        return group.channel.orEmpty().all { current(it, rows) } &&
            group.mirrors.all { current(it.item, remote) }
    }

    /** 離れていた画面をもう一度描く前に、削除や移動も含めて表示内容を照合する。 */
    fun missingOnReturn(inbox: PreparedInbox, restored: Boolean): Set<String> {
        val table = session.repo.notifications
        val local = table.displaySources.value
        val notices = if (restored) local.current else table.connectionRows.value ?: table.displayRows.value
        val activity = session.activityPubNotifications
        val remote = if (restored) activity.displaySources.value.current?.items else activity.items
        val noticesById = notices?.associateBy { it.text("id") }
        val remoteById = remote?.associateBy { it.text("id") }
        val revoked = if (restored) revoked(inbox) else emptySet()
        return inbox.groups.filter { (id, group) ->
            val item = group.item
            when {
                id in revoked -> true
                item != null -> remoteById != null && !current(item, remoteById[item.text("id")])
                else -> local.denied ||
                    (noticesById != null && group.channel.orEmpty().any { !current(it, noticesById[it.text("id")]) }) ||
                    (remoteById != null && group.mirrors.any { !current(it.item, remoteById[it.item.text("id")]) })
            }
        }.keys
    }

    /** 復元画面からの遷移だけを許す。接続後の確認で消えた行への遷移は受け付けない。 */
    fun canOpenRestored(inbox: PreparedInbox, id: String): Boolean {
        val group = inbox.groups[id] ?: return false
        if (id in revoked(inbox)) return false
        group.item?.let {
            if (!session.env.homeVisible) return false
            val head = session.activityPubNotifications.displaySources.value.current ?: return true
            return current(it, head.items)
        }
        val notices = session.repo.notifications.displaySources.value
        if (notices.denied) return false
        val rows = notices.current ?: return true
        return group.channel.orEmpty().all { current(it, rows) }
    }

    fun viewed(inbox: PreparedInbox, id: String) {
        if (session.env.visible && session.env.focused && session.env.online && current(inbox, id)) {
            inbox.groups[id]?.let(session.notificationReads::viewed)
        }
    }

    fun snapshot(
        notifications: List<Row> = session.repo.notifications.displayRows.value,
        people: List<Row> = session.repo.users.displayRows.value,
    ): List<NotificationDisplay> = notificationDisplays(
        groups(notifications), people, { key, args ->
            val count = args["count"]?.toIntOrNull()
            if (count == null) session.t(key) else session.tCount(key, count, *args.minus("count").toList().toTypedArray())
        },
        session.platform::notificationTime, session.networkRevision,
    ) { previews[it.displayKey()] }

    fun loadReactions(context: NotificationReactionContext) {
        val key = context.displayKey()
        if (previews[key]?.checkedAt == context.networkRevision || context in pending || !session.env.online) return
        if (!isCurrent(context)) return
        // 画面内の複数のカードや複数窓で、表示中の通知だけを補う。
        val job = session.scope.launch(start = CoroutineStart.LAZY) {
            val reader = coroutineContext[Job]
            fun current() = pending[context] === reader && isCurrent(context)
            fun publish(preview: ReactionPreview) {
                if (!current()) return
                if (!preview.available) deniedRevision++
                previews[key] = preview
                previewRevision++
            }
            try {
                DisplayRead { fetchPreview(context) }.collect(::current,
                    onDenied = { publish(ReactionPreview(false, null, context.networkRevision)) },
                ) { preview, _ -> publish(preview) }
                // 絵文字画像は個別に補う。取得前に文字と閲覧可否を確定する。
                val preview = previews[key]?.takeIf { it.checkedAt == context.networkRevision } ?: return@launch
                val badge = preview.badge ?: return@launch
                if (badge.image != null || !badge.emoji.startsWith(":") || !badge.emoji.endsWith(":")) return@launch
                session.loadWorkspaceEmojis()
                val image = session.workspaceEmojiIndex[badge.emoji] ?: return@launch
                if (previews[key] === preview) publish(preview.copy(badge = badge.copy(image = image)))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                // 既存の連続再試行の抑制。直前の表示には影響しない。
                if (!failure.deniesDisplayAccess && current()) delay(5_000)
            } finally {
                if (pending[context] === reader) pending.remove(context)
            }
        }
        pending[context] = job
        job.start()
    }

    private fun isCurrent(context: NotificationReactionContext): Boolean =
        context.networkRevision == session.networkRevision && context.channelId !in session.repo.channelsWithoutAccess.value &&
            session.repo.notifications.displayRows.value.firstOrNull { it.text("id") == context.id }
                ?.missingReactionContext(session.networkRevision) == context

    private suspend fun fetchPreview(context: NotificationReactionContext): ReactionPreview {
        val data = session.readDisplay("/api/notifications/${context.id.encodeURLPathPart()}/context").jsonObject
        val images = session.workspaceEmojiIndex
        return session.prepareDisplay {
            val message = data.getValue("message")
            if (message is JsonNull) return@prepareDisplay ReactionPreview(false, null, context.networkRevision)
            require(context.messageId.isNotBlank() && message.jsonObject.text("id") == context.messageId)
            val emoji = data.getValue("reactions").confirmedRows().firstOrNull { it.text("user_id") == context.actorId }
                ?.text("emoji")?.takeIf { it.isNotBlank() }
            ReactionPreview(true, emoji?.let { reactionBadge(it, images[it]) }, context.networkRevision)
        }
    }

    fun viewedIds(ids: Collection<String>) {
        if (session.env.visible && session.env.focused && session.env.online) session.notificationReads.viewedIds(ids)
    }

    fun viewed(id: String) {
        if (!session.env.visible || !session.env.focused || !session.env.online) return
        groups(session.repo.notifications.displayRows.value)[id]?.let(session.notificationReads::viewed)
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
    federated: List<Row> = emptyList(),
): List<NotificationDisplay> = cachedNotificationPage(notifications, people, translate, time, federated, 0).items

fun cachedNotificationPage(
    notifications: List<Row>, people: List<Row>, translate: (String, Map<String, String>) -> String,
    time: (String) -> String, federated: List<Row>, unread: Int,
): PreparedInbox {
    val window = NotificationWindow(notifications, federated, unread, null, 0, emptySet(), people, DisplayOrigin.Saved)
    return InboxSource(window, people, 0, 0, 0, emptyMap()).prepare(translate, time)
}

// DM は送信者名をすでに表示する。返信・リアクションでも内部名を #チャンネル名として付けない。
fun Row.isDmNotification(): Boolean =
    text("notification_type") == "dm" || nested("display_data").nested("channel").isDmChannel()

fun Row.notificationChannelName(): String =
    if (isDmNotification()) "" else nested("display_data").nested("channel").text("channel_name")

private fun notificationDisplays(
    groups: Map<String, UnifiedNotificationEntry>,
    people: List<Row>,
    translate: (String, Map<String, String>) -> String,
    time: (String) -> String,
    revision: Int = 0,
    preview: (NotificationReactionContext) -> ReactionPreview? = { null },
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
        val context = item.missingReactionContext(revision, display)
        val fallback = context?.let(preview)
        val targetUnavailable = fallback?.available?.not()
            ?: ("message" in display && display.nested("message").isEmpty())
        // An empty array is authoritative after the last reaction was removed.
        val embedded = display["reactions"] as? JsonArray
        val badge = if (item.text("notification_type") == "reaction" && !targetUnavailable) {
            embedded?.rows()?.firstOrNull { it.text("user_id") == item.text("actor_id") }
                ?.text("emoji")?.takeIf { it.isNotBlank() }?.let { emoji ->
                    val image = if (emoji.startsWith(":") && emoji.endsWith(":")) {
                        display.nested("message").nested("emojis")
                            .nested(emoji.removeSurrounding(":")).text("url").ifBlank { null }
                    } else null
                    reactionBadge(emoji, image)
                }
        } else null
        NotificationDisplay(
            id, actors,
            summary, if (targetUnavailable) null else item.text("content").ifBlank { display.nested("message").text("content") }
                .ifBlank { null },
            time(latest.createdAt), unreadIds.isNotEmpty(),
            item.text("channel_id").takeIf { kind == "missed_call" && it.isNotBlank() }?.let { "/channels/$it" }
                ?: item.text("channel_id").takeIf { !targetUnavailable && it.isNotBlank() && item.text("message_id").isNotBlank() }
                ?.let { "/channels/$it?message=${item.text("message_id")}" }
                ?: item.text("post_id").takeIf { it.isNotBlank() }?.let { "post:$it" },
            item.text("actor_id").takeIf { noticeKind(item) == "follow_request" && item.flag("pending") && it.isNotBlank() },
            item.text("activity_id").takeIf { noticeKind(item) == "follow_request" && item.flag("pending") && it.isNotBlank() },
            kind, unreadIds,
            item.notificationChannelName().takeIf { it.isNotBlank() }
                ?.let { "#${it.trimStart('#')}" } ?: publicUrl(item.text("post_id"))?.host,
            reactions = listOfNotNull(badge ?: fallback?.badge ?: latest.item?.takeIf { noticeKind(it) == "like" }?.let(::federatedReaction)),
            reactionContext = context?.takeIf { fallback?.checkedAt != revision },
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
        user?.dmUserName() ?: actor.text("user_name").ifBlank { if (item.isDmNotification()) "" else id }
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
    "keyword" -> "notifications.keywordContext"
    "dm" -> "notifications.dmContext"
    "follow_request", "follow_accepted" -> "home.follow"
    else -> "notifications.title"
}, emptyMap())
