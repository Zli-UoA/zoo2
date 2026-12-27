package zoo.android

import android.app.Notification
import android.app.Notification.MessagingStyle
import android.app.Notification.MessagingStyle.Message
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import androidx.annotation.RequiresApi

private const val DELIVERY = "zoo.delivery"
private const val OPEN = "zoo.open"
private const val READ_SESSION = "zoo.read.session"
private const val READ = "zoo.read"
private const val MAX_MESSAGES = 10
// 10件の送信者画像をまとめても、ARGB_8888 の画素は合計 360 KiB 以内に収める。
internal const val SENDER_ICON_EDGE = 96

internal fun NotificationManager.messageExtras(user: String, id: String): Bundle? {
    for (item in activeNotifications) {
        if (item.id != 0) continue
        if (item.tag == notificationTag(user, id)) return item.notification.extras
        if (item.tag?.startsWith("zoo:$user:conversation:") != true) continue
        if (item.notification.extras.getString(CONVERSATION_NOTICE) == id) return item.notification.extras
        item.notification.conversationMessages().find { it.noticeId == id }?.let { return it.extras }
    }
    return null
}

internal fun Message.clearSessionAction() {
    // FCM actions are bound to the delivery registration, not an Activity session.
    if (extras.getString(READ_SESSION) == null) return
    extras.remove(READ)
    extras.remove(READ_SESSION)
}

internal val Message.noticeId: String get() = extras.getString(CONVERSATION_NOTICE).orEmpty()

// Keep receipt and delivery information on each message, including across process restarts.
@Suppress("DEPRECATION")
internal fun Notification.conversationMessages(): List<Message> {
    if (Build.VERSION.SDK_INT < 30 || !extras.containsKey(CONVERSATION_NOTICE) ||
        bubbleMetadata?.isNotificationSuppressed == true) return emptyList()
    val messages = extras.getParcelableArray(Notification.EXTRA_MESSAGES) ?: return emptyList()
    return Message.getMessagesFromBundleArray(messages).filter { it.noticeId.isNotEmpty() }
}

internal fun Notification.withUnread(
    context: Context, previous: Notification?, newPost: Boolean = false, session: String? = null,
    hideAvatars: Boolean = false,
): Notification {
    if (Build.VERSION.SDK_INT < 30) return this
    val id = extras.getString(CONVERSATION_NOTICE) ?: return this
    val style = Notification.Builder.recoverBuilder(context, this).style as? MessagingStyle ?: return this
    val incoming = style.messages.lastOrNull() ?: return this
    incoming.extras.apply {
        putString(CONVERSATION_NOTICE, id)
        putString(DELIVERY, channelId)
        putParcelable(OPEN, contentIntent)
        putParcelable(READ, actions?.firstOrNull())
        putString(READ_SESSION, session ?: this@withUnread.extras.getString(READ_SESSION))
        copyReceipt(this@withUnread.extras)
        val source = this@withUnread.extras
        putString(PUSH_KIND, source.getString(PUSH_KIND))
        putString(PUSH_RENDER, source.getString(PUSH_RENDER))
        putString(PUSH_ACTION_RENDER, source.getString(PUSH_ACTION_RENDER) ?: source.getString(PUSH_RENDER))
        putBoolean(PUSH_REPLIED, source.getBoolean(PUSH_REPLIED))
        putString(REPLY_TARGET, source.getString(REPLY_TARGET))
        putBoolean(PUSH_ROOT, source.getBoolean(PUSH_ROOT))
    }
    val messages = previous?.conversationMessages().orEmpty().associateByTo(linkedMapOf()) { it.noticeId }
    val fresh = messages.put(id, incoming) == null
    val ordered = messages.values.sortedBy { it.timestamp }
    val latest = if (ordered.last() === incoming) this else previous ?: this
    return latest.renderMessages(context, ordered, hideAvatars, arrival = incoming.takeIf { newPost && fresh && previous != null })
}

private fun Bundle.copyReceipt(source: Bundle) {
    for (key in listOf(READ_CHANNEL, READ_MESSAGE, PUSH_DECRYPTED_BODY)) putString(key, source.getString(key))
    if (source.containsKey(READ_ROOT_AT)) putLong(READ_ROOT_AT, source.getLong(READ_ROOT_AT)) else remove(READ_ROOT_AT)
}

@RequiresApi(30)
@Suppress("DEPRECATION")
private fun Notification.renderMessages(context: Context, messages: List<Message>, hideAvatars: Boolean = false, arrival: Message? = null): Notification {
    val manager = context.getSystemService(NotificationManager::class.java)
    fun Message.delivery() = extras.getString(DELIVERY)!!
    val channels = messages.map { it.delivery() }.distinct().associateWith { manager.getNotificationChannel(it) }
    fun importance(message: Message) = channels[message.delivery()]?.importance ?: NotificationManager.IMPORTANCE_DEFAULT
    val priority = compareBy<Message>(::importance).thenByDescending { message ->
        DeliveryChannel.entries.indexOfFirst { "zoo.${it.id}" == message.delivery() }
    }
    // Reserve space for the newest post. Prefer mentions and replies when the window fills.
    val latest = messages.last()
    val kept = messages.dropLast(1).sortedWith(priority).takeLast(MAX_MESSAGES - 1).toSet()
    val timeline = messages.filter { it === latest || it in kept }
    val highest = timeline.maxWith(priority)
    // An older mention must not make a muted post audible, even at equal importance.
    val alert = arrival != null && arrival in timeline && importance(arrival) == importance(highest) &&
        channels[arrival.delivery()]?.sound == channels[highest.delivery()]?.sound
    val builder = Notification.Builder.recoverBuilder(context, this)
    val original = builder.style as MessagingStyle
    val style = MessagingStyle(original.user).setGroupConversation(original.isGroupConversation)
        .setConversationTitle(original.conversationTitle)
    val activeSession = AndroidNotifications.active?.token
    // 展開時に Android は各投稿の Person から画像を読む。非公開に変わった会話では全件から除く。
    if (hideAvatars) builder.setLargeIcon(null as Bitmap?)
    timeline.forEach { message ->
        if (activeSession == null || message.extras.getString(READ_SESSION) != activeSession) message.clearSessionAction()
        if (hideAvatars) message.extras.remove(PUSH_RENDER)
        val sender = message.senderPerson
        if (!hideAvatars || sender?.icon == null) style.addMessage(message)
        else style.addMessage(Message(message.text, message.timestamp, sender.toBuilder().setIcon(null).build())
            .apply { extras.putAll(message.extras) })
    }
    val changed = latest.noticeId != extras.getString(CONVERSATION_NOTICE)
    if (changed) {
        builder.setSmallIcon(notificationSmallIcon(latest.extras.getString(PUSH_KIND)))
            .setContentIntent(latest.extras.getParcelable<PendingIntent>(OPEN))
            .setDeleteIntent(null).setLargeIcon(latest.senderPerson?.icon.takeUnless { hideAvatars })
            .setContentText(latest.text).setWhen(latest.timestamp)
    }
    val result = builder.setStyle(style).setOnlyAlertOnce(!alert)
        .setChannelId(highest.delivery()).build()
    if (changed || result.actions.isNullOrEmpty() || latest.extras.getParcelable<Notification.Action>(READ) == null) {
        val read = timeline.asReversed().firstNotNullOfOrNull { it.extras.getParcelable<Notification.Action>(READ) }
        result.actions = read?.let { arrayOf(it) }
    }
    result.extras.putString(READ_SESSION, latest.extras.getString(READ_SESSION))
    result.extras.putString(CONVERSATION_NOTICE, latest.noticeId)
    result.extras.copyReceipt(latest.extras)
    if (changed) {
        result.extras.putString(PUSH_KIND, latest.extras.getString(PUSH_KIND))
        result.extras.remove(PUSH_RENDER)
        result.extras.putString(REPLY_TARGET, latest.extras.getString(REPLY_TARGET))
        result.extras.putBoolean(PUSH_ROOT, latest.extras.getBoolean(PUSH_ROOT))
        result.extras.putString(PUSH_ACTION_RENDER, latest.extras.getString(PUSH_ACTION_RENDER))
        result.extras.putBoolean(PUSH_REPLIED, latest.extras.getBoolean(PUSH_REPLIED))
    }
    return result
}

// 同じ通知に新着が加わっても、取得中だった画像は元の投稿にだけ反映する。
@RequiresApi(30)
internal fun Notification.withEarlierAvatar(context: Context, render: String, avatar: Bitmap): Notification? {
    val messages = conversationMessages()
    val target = messages.dropLast(1).find { it.extras.getString(PUSH_RENDER) == render } ?: return null
    val person = target.senderPerson ?: return null
    val updated = Message(target.text, target.timestamp, person.toBuilder().setIcon(Icon.createWithBitmap(avatar)).build())
        .apply { extras.putAll(target.extras) }
    return renderMessages(context, messages.map { if (it === target) updated else it })
}

internal fun NotificationManager.removeMessages(context: Context, tag: String, current: Notification, ids: Set<String>) {
    val remaining = current.conversationMessages().filterNot { it.noticeId in ids }
    if (Build.VERSION.SDK_INT < 30 || remaining.isEmpty()) {
        dismissMessage(context, tag, current)
    } else {
        try { notify(tag, 0, current.renderMessages(context, remaining)) }
        catch (_: SecurityException) { cancel(tag, 0) }
    }
}

internal fun NotificationManager.dismissPost(context: Context, user: String, id: String, tag: String? = null) {
    val active = activeNotifications
    val item = active.firstOrNull { item ->
        item.id == 0 && item.tag?.startsWith("zoo:$user:conversation:") == true &&
            (item.notification.extras.getString(CONVERSATION_NOTICE) == id ||
                item.notification.conversationMessages().any { it.noticeId == id })
    }
    if (item != null) removeMessages(context, item.tag, item.notification, setOf(id))
    else if (tag != null && active.none { it.id == 0 && it.tag == tag }) cancel(tag, 0)
    else dismissMessage(context, notificationTag(user, id))
}
