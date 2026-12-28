package zoo.android

import zoo.*

internal sealed interface NotificationInput {
    data object Read : NotificationInput
    data object Dismiss : NotificationInput
    class Reply(val text: String) : NotificationInput
}

internal fun notificationInput(action: String, text: String?): NotificationInput? = when (action) {
    "dismiss" -> NotificationInput.Dismiss
    "read" -> NotificationInput.Read
    "reply" -> text?.trim()?.takeIf(String::isNotEmpty)?.let(NotificationInput::Reply)
    else -> null
}

/** Missing/deleted targets require opening the channel before replying, never guessing a root. */
internal fun notificationReplyParent(notification: Row, messages: List<Row>): String? {
    val target = messages.find {
        it.text("id") == notification.text("message_id") &&
            it.text("channel_id") == notification.text("channel_id") && !it.present("deleted_at")
    } ?: return null
    val parent = target.text("parent_id")
    if (parent.isEmpty()) return target.text("id")
    return messages.find {
        it.text("id") == parent && it.text("channel_id") == notification.text("channel_id") &&
            !it.present("deleted_at") && it.text("parent_id").isEmpty()
    }?.text("id")
}
