package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import zoo.NotificationDisplay
import zoo.NotificationInbox
import zoo.Session
import zoo.NotificationReactionContext
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InboxItem
import zoo.android.ui.InboxActor
import zoo.android.ui.InboxReactionContext
import zoo.android.ui.InboxReactionEmoji
import zoo.android.ui.FollowResponse

internal class NotificationInboxBinding(private val app: Session) {
    private val inbox = NotificationInbox(app)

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

    suspend fun loadReactions(context: InboxReactionContext): List<InboxReactionEmoji> =
        inbox.loadReactions(NotificationReactionContext(context.id, context.actorIds))
            .map { InboxReactionEmoji(it.emoji, it.image) }

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        inbox.viewed(action.id)
    }
}


internal fun NotificationDisplay.inboxItem(response: FollowResponse? = null): InboxItem =
    InboxItem(id, actors.map { actor -> InboxActor(actor.id, actor.name, actor.avatar) },
        summary, snippet, time, unread, target, followActor, followActivity, kind, unreadIds, destination,
        reactions.map { reaction -> InboxReactionEmoji(reaction.emoji, reaction.image) },
        reactionContext?.let { context -> InboxReactionContext(context.id, context.actorIds) }, followResponse = response)
