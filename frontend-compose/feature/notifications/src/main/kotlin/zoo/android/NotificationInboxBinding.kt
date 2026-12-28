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
fun notificationBadgeCount(app: Session): Int = key(app) {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectChannelState()
    val visible = app.env.visible && lifecycle.isAtLeast(Lifecycle.State.STARTED)
    val window by app.notificationInbox.display.collectChannelState()
    val input = remember(window) {
        window?.let { page -> FeedInput<Int> { unifiedUnreadCount(page.notices, page.federated, page.unread) } }
    }
    // 一覧と同じ Session の通知だけを使い、バッジのための取得・ページ送りはしない。
    rememberPreparedFeed(Triple(app, app.env.homeVisible, app.activityPubNotifications.accessRevision), input.takeIf { visible })?.content ?: 0
}

private class InboxPage(val inbox: PreparedInbox, val items: List<InboxItem>) {
    val ids = items.associateBy { it.id }
    val follows = items.mapNotNull { item -> item.followActivity?.let { it to item } }.toMap()
    val targets = items.filter { it.target != null }.groupBy { it.target }
    val contexts = items.mapNotNull { it.reactionContext }.toSet()
}

class NotificationInboxBinding(private val app: Session) : InboxContent {
    private val inbox = app.notificationInbox
    private var displayed: InboxPage? = null

    @Composable
    override fun screen(
        responses: Map<String, FollowResponse>, visible: Boolean,
    ): AndroidScreen.Notifications {
        val window by inbox.display.collectChannelState()
        val users by app.repo.users.displayRows.collectChannelState()
        val blocked by app.repo.channelsWithoutAccess.collectChannelState()
        val channels by app.repo.notifications.displaySources.collectChannelState()
        val locale = app.env.locale
        val context = LocalContext.current.applicationContext
        val dictionary = remember(context, locale) { lazy { readAndroidDictionary(context, locale) } }
        val source by remember(window, FeedRef(users), inbox) {
            derivedStateOf { window?.let { inbox.source(it, users) } }
        }
        val actions = if (responses is androidx.compose.runtime.snapshots.SnapshotStateMap) responses.toMap() else responses
        val input = remember(source, dictionary, FeedRef(actions)) {
            val snapshot = source ?: return@remember null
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
        val page = prepared?.content
        val revoked = remember(page, blocked, channels.denied, inbox) {
            derivedStateOf { page?.let { inbox.revoked(it.inbox) }.orEmpty() }
        }.value
        val items = remember(page, revoked) {
            if (revoked.isEmpty()) page?.items.orEmpty() else page?.items.orEmpty().filterNot { it.id in revoked }
        }
        if (visible) DisposableEffect(inbox) {
            val unsubscribe = inbox.observe()
            onDispose { unsubscribe() }
        }
        DisposableEffect(this, page, visible) {
            displayed = page.takeIf { visible }
            onDispose { displayed = null }
        }
        return AndroidScreen.Notifications(items, nextCursor = page?.inbox?.source?.window?.cursor,
            loadFailed = inbox.loadFailed, appendFailed = app.activityPubNotifications.appendError)
    }

    override fun accepts(action: AndroidUiAction): Boolean {
        val page = displayed ?: return false
        fun current(id: String) = inbox.current(page.inbox, id)
        return when (action) {
            is AndroidUiAction.ViewedNotification -> action.id in page.ids && current(action.id)
            is AndroidUiAction.OpenNotification -> page.targets[action.path].orEmpty().any { current(it.id) }
            is AndroidUiAction.RespondFollow -> page.follows[action.activity]?.let {
                it.followActor == action.actor && current(it.id)
            } == true
            else -> false
        }
    }

    override fun loadReactions(context: InboxReactionContext) {
        val page = displayed ?: return
        if (context in page.contexts) inbox.loadReactions(context)
    }

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        displayed?.let { inbox.viewed(it.inbox, action.id) }
    }
}
