package zoo.android

import android.app.Notification
import android.app.Person
import android.content.Context
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.os.Build
import zoo.*

internal fun zooNotification(context: Context, channel: String) =
    Notification.Builder(context, channel)
        .setSmallIcon(works.zli.zoo.R.drawable.ic_notification)
        .setColor(context.getColor(works.zli.zoo.shared.R.color.zoo_brand_yellow))

internal enum class DeliveryChannel(val id: String, val label: Int) {
    Mentions("mentions", works.zli.zoo.R.string.channel_mentions),
    Replies("replies", works.zli.zoo.R.string.channel_replies),
    Messages("messages", works.zli.zoo.R.string.channel_dm),
    ChannelMessages("channel_messages", works.zli.zoo.R.string.channel_messages),
    Reactions("reactions", works.zli.zoo.R.string.channel_reactions);

    fun register(context: Context, manager: android.app.NotificationManager) {
        val importance = when {
            this == Reactions -> android.app.NotificationManager.IMPORTANCE_DEFAULT
            this == Replies || this == ChannelMessages ->
                manager.getNotificationChannel("zoo.mentions")?.importance ?: android.app.NotificationManager.IMPORTANCE_HIGH
            else -> android.app.NotificationManager.IMPORTANCE_HIGH
        }
        manager.createNotificationChannel(android.app.NotificationChannel("zoo.$id", context.getString(label), importance)
            .apply { enableVibration(true) })
    }
}

/** アプリが登録した通知チャンネルの、アプリの辞書のキー（設定の一覧で表示言語に合わせる）。知らない ID は null。 */
internal fun notificationChannelLabelKey(id: String): String? = when (id) {
    "zoo.${DeliveryChannel.Mentions.id}" -> "android.notificationChannel.mentions"
    "zoo.${DeliveryChannel.Replies.id}" -> "android.notificationChannel.replies"
    "zoo.${DeliveryChannel.Messages.id}" -> "android.notificationChannel.directMessages"
    "zoo.${DeliveryChannel.ChannelMessages.id}" -> "android.notificationChannel.channelMessages"
    "zoo.${DeliveryChannel.Reactions.id}" -> "android.notificationChannel.reactions"
    zoo.android.phone.INCOMING_CHANNEL -> "sip.status.incoming"
    zoo.android.phone.CALL_CHANNEL -> "androidPhone.nativeCalls"
    else -> null
}

internal fun deliveryChannel(kind: String) = when (kind) {
    "reaction" -> DeliveryChannel.Reactions
    "dm" -> DeliveryChannel.Messages
    "reply" -> DeliveryChannel.Replies
    "channel_message", "keyword" -> DeliveryChannel.ChannelMessages
    else -> DeliveryChannel.Mentions
}

internal fun notificationChannel(row: Row) = deliveryChannel(row.text("notification_type")).id

// Keep reactions separate from messages, and never combine different channels/accounts.
internal fun notificationGroup(row: Row): String =
    "${notificationChannel(row)}:${row.text("channel_id")}"

internal fun notificationActor(row: Row): String =
    row.nested("display_data").nested("actor").dmUserName() ?: "Zoo"

internal fun notificationAvatar(row: Row): String =
    row.nested("display_data").nested("actor").text("avatar_url")

internal fun conversationName(row: Row): String? =
    row.notificationChannelName().trim().trimStart('#').takeIf { it.isNotEmpty() }?.let { "#$it" }

internal const val REACTION_LABEL = "zoo.notification.reaction"

internal fun reactionKey(row: Row): String {
    if (reactionHidden(row)) return ""
    return row.text("reaction").ifBlank {
        displayReactions(row).firstOrNull {
            it.text("user_id") == row.text("actor_id")
        }?.text("emoji").orEmpty()
    }
}

internal fun reactionHidden(row: Row): Boolean {
    val channel = row.nested("display_data").nested("channel")
    return row.isDmNotification() || channel.flag("encrypted") || channel.flag("is_nsfw")
}

internal fun reactionLabel(key: String): String {
    // Federated keys contain an image ID before the :shortcode:.
    return if (key.startsWith("apub:")) key.removePrefix("apub:").substringAfter(':', "") else key
}

internal fun notificationSender(row: Row, reaction: String? = null): String {
    val actor = notificationActor(row)
    return when (row.text("notification_type")) {
        "reaction" -> reactionLabel(reaction ?: reactionKey(row)).takeUnless { reactionHidden(row) }?.takeIf { it.isNotBlank() }?.let { "$it  $actor" } ?: actor
        else -> actor
    }
}

internal fun notificationTitle(row: Row, reaction: String? = null) =
    listOfNotNull(notificationSender(row, reaction), conversationName(row)).joinToString(" · ")

internal fun notificationBody(row: Row, translate: (String, String) -> String): String {
    val content = row.nested("display_data").nested("message").text("content")
    return content.ifBlank { notificationKindText(row.text("notification_type"), notificationActor(row), translate) }
}

internal fun notificationSmallIcon(kind: String?) = when (kind) {
    "mention" -> works.zli.zoo.R.drawable.ic_notification_mention
    "reply" -> works.zli.zoo.R.drawable.ic_notification_reply
    else -> works.zli.zoo.R.drawable.ic_notification
}

// The public version must not inherit messages, names, images, extras or actions.
internal fun messageNotification(context: Context, channel: String, row: Row, summary: Boolean = false): Notification.Builder {
    val kind = row.text("notification_type")
    val icon = notificationSmallIcon(kind.takeUnless { summary })
    return zooNotification(context, channel)
        .setSmallIcon(icon)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setPublicVersion(zooNotification(context, channel).setContentTitle("Zoo").setShowWhen(false).build())
        .setCategory(if (kind == "reaction") Notification.CATEGORY_SOCIAL else Notification.CATEGORY_MESSAGE)
        .setContentTitle(notificationTitle(row))
        .setWhen(timestampMillis(row.text("created_at")) ?: System.currentTimeMillis())
        .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
        .setOnlyAlertOnce(true)
}

/**
 * 投稿通知のキーが辞書に無いとき [translate] はキー名を返すので、
 * 全ロケールに既存の `notifications.channelMessage` へ落とし、それも無いときは固定文言を使う。
 * いずれの場合も翻訳キー名を通知に出さない。
 */
private fun notificationKindText(kind: String, actor: String, translate: (String, String) -> String): String {
    val key = "notifications.$kind"
    val text = translate(key, actor)
    if (text != key || (kind != "channel_message" && kind != "keyword")) return text
    val previousKey = "notifications.channelMessage"
    return translate(previousKey, actor).takeIf { it != previousKey } ?: "新しいメッセージ"
}

/** Native styles let Android handle expansion, accessibility and conversation layout. */
internal fun notificationStyle(row: Row, body: String, self: String, avatar: Bitmap?, groupDm: Boolean = false): Notification.Style {
    if (row.text("notification_type") == "reaction") return Notification.BigTextStyle().bigText(body)
    val conversation = conversationName(row)
    val style = if (Build.VERSION.SDK_INT >= 28)
        Notification.MessagingStyle(Person.Builder().setName(self).build())
    else Notification.MessagingStyle(self)
    // On API 26/27 the presence of a title implies a group conversation.
    if (conversation != null) style.setConversationTitle(conversation)
    val time = timestampMillis(row.text("created_at")) ?: 0L
    if (Build.VERSION.SDK_INT >= 28) {
        style.setGroupConversation(groupDm || conversation != null)
        val person = Person.Builder().setName(notificationActor(row))
            .setKey(row.text("actor_id"))
            .apply { avatar?.let { setIcon(Icon.createWithBitmap(it)) } }.build()
        style.addMessage(Notification.MessagingStyle.Message(body, time, person))
    } else {
        style.addMessage(body, time, notificationActor(row))
    }
    return style
}

internal fun Notification.Builder.conversationSummary(
    group: String,
    title: String,
    count: Int,
    lines: List<String>,
    destination: android.app.PendingIntent,
): Notification.Builder {
    val style = Notification.InboxStyle().setBigContentTitle(title)
    lines.takeLast(5).forEach { style.addLine(it) }
    return setContentTitle(title).setNumber(count).setStyle(style)
        .setContentIntent(destination).setGroup(group).setGroupSummary(true)
}
