package zoo.android

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.*

@Composable
internal fun notificationBadgeCount(app: Session): Int = key(app) {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectChannelState()
    val visible = app.env.visible && lifecycle.isAtLeast(Lifecycle.State.STARTED)
    val rows by app.repo.notifications.rows.collectChannelState()
    val federated = app.activityPubNotifications
    val items = federated.items
    val unread = federated.unreadCount
    val input = remember(FeedRef(rows), FeedRef(items), unread) {
        FeedInput<Int> { unifiedUnreadCount(rows, items, unread) }
    }
    // 一覧と同じ Session の通知だけを使い、バッジのための取得・ページ送りはしない。
    rememberPreparedFeed(Triple(app, app.env.homeVisible, federated.accessRevision), input.takeIf { visible })?.content ?: 0
}

private class InboxPage(val inbox: PreparedInbox, val items: List<InboxItem>) {
    val ids = items.associateBy { it.id }
    val follows = items.mapNotNull { item ->
        item.followActivity?.let { activity -> activity to item.followActor }
    }.toMap()
    val targets = items.mapNotNull { it.target }.toSet()
    val contexts = items.mapNotNull { it.reactionContext }.toSet()
}

internal class NotificationInboxBinding(private val app: Session) {
    private val inbox = app.notificationInbox
    private var displayed: InboxPage? = null

    @Composable
    fun screen(
        notifications: List<Row>, responses: Map<String, FollowResponse> = emptyMap(), visible: Boolean = app.env.visible,
    ): AndroidScreen.Notifications {
        val users by app.repo.users.rows.collectChannelState()
        val locale = app.env.locale
        val context = LocalContext.current.applicationContext
        val dictionary = remember(context, locale) { lazy { readAndroidDictionary(context, locale) } }
        val source by remember(FeedRef(notifications), FeedRef(users), inbox) {
            derivedStateOf { inbox.source(notifications, users) }
        }
        val actions = if (responses is androidx.compose.runtime.snapshots.SnapshotStateMap) responses.toMap() else responses
        val input = remember(source, dictionary, FeedRef(actions)) {
            val snapshot = source
            FeedInput<InboxPage> {
                val labels = withContext(Dispatchers.IO) { dictionary.value }
                val time = androidTimestampFormatter("HH:mm", locale)
                val date = androidTimestampFormatter("yyyy/MM/dd", locale)
                val ready = snapshot.prepare({ key, args ->
                    val count = args["count"]?.toIntOrNull()
                    translateDictionary(labels, locale, if (count == null) key else pluralKey(key, count), args)
                }, { stamp -> "${date(stamp)} ${time(stamp)}" })
                InboxPage(ready, ready.items.map { it.inboxItem(actions[it.followActivity]) })
            }
        }
        val prepared = rememberPreparedFeed(app to app.env.homeVisible, input.takeIf { visible })
        val page = prepared?.content?.takeIf { inbox.displayable(it.inbox) }
        if (visible) DisposableEffect(inbox) {
            val unsubscribe = inbox.observe()
            onDispose { unsubscribe() }
        }
        DisposableEffect(this, page, visible) {
            displayed = page.takeIf { visible }
            onDispose { displayed = null }
        }
        return AndroidScreen.Notifications(page?.items.orEmpty(), nextCursor = inbox.nextCursor,
            loadFailed = inbox.loadFailed, appendFailed = app.activityPubNotifications.appendError)
    }

    fun accepts(action: AndroidUiAction): Boolean {
        val page = displayed?.takeIf { inbox.current(it.inbox) } ?: return false
        return when (action) {
            is AndroidUiAction.ViewedNotification -> action.id in page.ids
            is AndroidUiAction.OpenNotification -> action.path in page.targets
            is AndroidUiAction.RespondFollow -> page.follows[action.activity] == action.actor
            else -> false
        }
    }

    fun loadReactions(context: InboxReactionContext) {
        val page = displayed ?: return
        if (inbox.current(page.inbox) && context in page.contexts) inbox.loadReactions(context)
    }

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        displayed?.let { inbox.viewed(it.inbox, action.id) }
    }
}

internal fun NotificationDisplay.inboxItem(response: FollowResponse? = null): InboxItem =
    InboxItem(id, actors.map { actor -> InboxActor(actor.id, actor.name, actor.avatar) },
        summary, snippet, time, unread, target, followActor, followActivity, kind, unreadIds, destination,
        reactions.map { reaction -> InboxReactionEmoji(reaction.emoji, reaction.image) },
        reactionContext, followResponse = response)
