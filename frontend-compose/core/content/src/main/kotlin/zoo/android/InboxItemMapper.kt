package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

fun NotificationDisplay.inboxItem(response: FollowResponse? = null): InboxItem =
    InboxItem(id, actors.map { actor -> InboxActor(actor.id, actor.name, actor.avatar) },
        summary, snippet, time, unread, target, followActor, followActivity, kind, unreadIds, destination,
        reactions.map { reaction -> InboxReactionEmoji(reaction.emoji, reaction.image) },
        reactionContext, followResponse = response)
