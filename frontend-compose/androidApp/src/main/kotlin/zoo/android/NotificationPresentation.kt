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
    "channel_message" -> DeliveryChannel.ChannelMessages
    else -> DeliveryChannel.Mentions
}

internal fun notificationChannel(row: Row) = deliveryChannel(row.text("notification_type")).id

// Keep reactions separate from messages, and never combine different channels/accounts.
internal fun notificationGroup(row: Row): String =
    "${notificationChannel(row)}:${row.text("channel_id")}"

internal fun notificationActor(row: Row): String =
    author(row.nested("display_data").nested("actor")).ifEmpty { "Zoo" }

internal fun notificationAvatar(row: Row): String =
    row.nested("display_data").nested("actor").text("avatar_url")

private fun conversationName(row: Row): String? {
    val channel = row.nested("display_data").nested("channel")
    if (channel.flag("is_dm") || row.text("notification_type") == "dm") return null
    return channel.text("channel_name").trim().trimStart('#').takeIf { it.isNotEmpty() }?.let { "#$it" }
}

private fun reactionKey(row: Row): String {
    val key = row.text("reaction").ifBlank {
        displayReactions(row).firstOrNull {
            it.text("user_id") == row.text("actor_id")
        }?.text("emoji").orEmpty()
    }
    // Federated keys contain an image ID before the :shortcode:.
    return if (key.startsWith("apub:")) key.removePrefix("apub:").substringAfter(':', "") else key
}

internal fun notificationSender(row: Row): String {
    val actor = notificationActor(row)
    return when (row.text("notification_type")) {
        "reaction" -> reactionKey(row).takeIf { it.isNotBlank() }?.let { "$it  $actor" } ?: actor
        else -> actor
    }
}

internal fun notificationBody(row: Row, translate: (String, String) -> String): String {
    val content = row.nested("display_data").nested("message").text("content")
    return content.ifBlank { notificationKindText(row.text("notification_type"), notificationActor(row), translate) }
}

// Android can hide subtext for grouped MessagingStyle children. Keep the reason in the title.
internal fun conversationTitle(context: Context, row: Row): String? {
    val reason = when (row.text("notification_type")) {
        "mention" -> "@ " + context.appText("notifications.mentionContext")
        "reply" -> "↩ " + context.appText("home.reply")
        else -> null
    }
    return listOfNotNull(reason, conversationName(row)).joinToString(" · ").ifEmpty { null }
}

// The public version must not inherit messages, names, images, extras or actions.
internal fun messageNotification(context: Context, channel: String, row: Row): Notification.Builder {
    val kind = row.text("notification_type")
    return zooNotification(context, channel)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setPublicVersion(zooNotification(context, channel).setContentTitle("Zoo").setShowWhen(false).build())
        .setCategory(if (kind == "reaction") Notification.CATEGORY_SOCIAL else Notification.CATEGORY_MESSAGE)
        .setContentTitle(listOfNotNull(notificationSender(row), conversationTitle(context, row)).joinToString(" · "))
        .setSubText(if (kind == "reaction") context.appText("notifications.reactionContext") else null)
        .setWhen(timestampMillis(row.text("created_at")) ?: System.currentTimeMillis())
        .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
        .setOnlyAlertOnce(true)
}

/**
 * `channel_message` のキーは新しい辞書だけに追加される。辞書に無いとき [translate] はキー名を返すので、
 * 全ロケールに既存の `notifications.channelMessage` へ落とし、それも無いときは固定文言を使う。
 * いずれの場合も翻訳キー名を通知に出さない。
 */
private fun notificationKindText(kind: String, actor: String, translate: (String, String) -> String): String {
    val key = "notifications.$kind"
    val text = translate(key, actor)
    if (text != key || kind != "channel_message") return text
    val previousKey = "notifications.channelMessage"
    return translate(previousKey, actor).takeIf { it != previousKey } ?: "新しいメッセージ"
}

/** Native styles let Android handle expansion, accessibility and conversation layout. */
internal fun notificationStyle(context: Context, row: Row, body: String, self: String, avatar: Bitmap?): Notification.Style {
    if (row.text("notification_type") == "reaction") return Notification.BigTextStyle().bigText(body)
    val conversation = conversationTitle(context, row)
    val style = if (Build.VERSION.SDK_INT >= 28)
        Notification.MessagingStyle(Person.Builder().setName(self).build())
    else Notification.MessagingStyle(self)
    // On API 26/27 the presence of a title implies a group conversation.
    if (conversation != null) style.setConversationTitle(conversation)
    val time = timestampMillis(row.text("created_at")) ?: 0L
    if (Build.VERSION.SDK_INT >= 28) {
        style.setGroupConversation(conversationName(row) != null)
        val person = Person.Builder().setName(notificationActor(row))
            .setKey(row.text("actor_id"))
            .apply { avatar?.let { setIcon(Icon.createWithBitmap(it)) } }.build()
        style.addMessage(Notification.MessagingStyle.Message(body, time, person))
    } else {
        style.addMessage(body, time, notificationActor(row))
    }
    return style
}
