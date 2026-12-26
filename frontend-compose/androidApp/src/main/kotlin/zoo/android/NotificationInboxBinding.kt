package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import zoo.unifiedUnreadCount
import zoo.NotificationDisplay
import zoo.Session
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InboxItem
import zoo.android.ui.InboxActor
import zoo.android.ui.InboxReactionContext
import zoo.android.ui.InboxReactionEmoji
import zoo.android.ui.FollowResponse

@Composable
internal fun notificationBadgeCount(app: Session): Int = key(app) {
    val rows by app.repo.notifications.rows.collectAsState()
    val federated = app.activityPubNotifications
    remember(rows, federated.items, federated.unreadCount) { federated.unifiedUnreadCount(rows) }
}

internal class NotificationInboxBinding(private val app: Session) {
    private val inbox = app.notificationInbox

    @Composable
    fun screen(responses: Map<String, FollowResponse> = emptyMap()): AndroidScreen.Notifications {
        val notifications by app.repo.notifications.rows.collectAsState()
        val users by app.repo.users.rows.collectAsState()
        return AndroidScreen.Notifications(
            inbox.snapshot(notifications, users).map { it.inboxItem(responses[it.followActivity]) },
            nextCursor = inbox.nextCursor,
            loadFailed = inbox.loadFailed,
            appendFailed = app.activityPubNotifications.appendError,
        )
    }

    fun loadReactions(context: InboxReactionContext) = inbox.loadReactions(context)

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        inbox.viewed(action.id)
    }
}


internal fun NotificationDisplay.inboxItem(response: FollowResponse? = null): InboxItem =
    InboxItem(id, actors.map { actor -> InboxActor(actor.id, actor.name, actor.avatar) },
        summary, snippet, time, unread, target, followActor, followActivity, kind, unreadIds, destination,
        reactions.map { reaction -> InboxReactionEmoji(reaction.emoji, reaction.image) },
        reactionContext, followResponse = response)
