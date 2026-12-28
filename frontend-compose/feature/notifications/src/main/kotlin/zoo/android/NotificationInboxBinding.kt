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

private class InboxPage(
    val inbox: PreparedInbox, val items: List<InboxItem>,
    val people: List<Row>, val language: String, val responses: Map<String, FollowResponse>,
) {
    val ids = items.associateBy { it.id }
    val follows = items.mapNotNull { item ->
        item.followActivity?.let { activity -> activity to item.followActor }
    }.toMap()
    val targets = items.mapNotNull { it.target }.toSet()
    val contexts = items.mapNotNull { it.reactionContext }.toSet()
}

class NotificationInboxBinding(private val app: Session) : InboxContent {
    private val inbox = app.notificationInbox
    private var displayed: InboxPage? = null
    private var last: InboxPage? = null

    // ジェスチャー中は購読や既読処理を始めない。通知・閲覧権限・表示条件が変わった場合は使わない。
    private fun previous(responses: Map<String, FollowResponse>) = last?.takeIf {
        it.language == app.env.locale && it.people === app.repo.users.rows.value &&
            it.responses == responses && inbox.current(it.inbox)
    }

    fun preview(responses: Map<String, FollowResponse>): AndroidScreen.Notifications? =
        previous(responses)?.let { notificationScreen(it.items) }

    private fun notificationScreen(items: List<InboxItem>) = AndroidScreen.Notifications(items, nextCursor = inbox.nextCursor,
        loadFailed = inbox.loadFailed, appendFailed = app.activityPubNotifications.appendError)

    @Composable
    override fun screen(
        notifications: List<Row>, responses: Map<String, FollowResponse>, visible: Boolean,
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
            val people = users
            FeedInput<InboxPage> {
                val labels = withContext(Dispatchers.IO) { dictionary.value }
                val time = androidTimestampFormatter("HH:mm", locale)
                val date = androidTimestampFormatter("yyyy/MM/dd", locale)
                val ready = snapshot.prepare({ key, args ->
                    val count = args["count"]?.toIntOrNull()
                    translateDictionary(labels, locale, if (count == null) key else pluralKey(key, count), args)
                }, { stamp -> "${date(stamp)} ${time(stamp)}" })
                InboxPage(ready, ready.items.map { it.inboxItem(actions[it.followActivity]) }, people, locale, actions)
            }
        }
        val prepared = rememberPreparedFeed(app to app.env.homeVisible, input.takeIf { visible })
        val page = prepared?.content?.takeIf { inbox.displayable(it.inbox) } ?: previous(actions)
        if (visible) DisposableEffect(inbox) {
            val unsubscribe = inbox.observe()
            onDispose { unsubscribe() }
        }
        DisposableEffect(this, page, visible) {
            displayed = page.takeIf { visible }
            if (visible) last = page
            onDispose { displayed = null }
        }
        return notificationScreen(page?.items.orEmpty())
    }

    override fun accepts(action: AndroidUiAction): Boolean {
        val page = displayed?.takeIf { inbox.current(it.inbox) } ?: return false
        return when (action) {
            is AndroidUiAction.ViewedNotification -> action.id in page.ids
            is AndroidUiAction.OpenNotification -> action.path in page.targets
            is AndroidUiAction.RespondFollow -> page.follows[action.activity] == action.actor
            else -> false
        }
    }

    override fun loadReactions(context: InboxReactionContext) {
        val page = displayed ?: return
        if (inbox.current(page.inbox) && context in page.contexts) inbox.loadReactions(context)
    }

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        displayed?.let { inbox.viewed(it.inbox, action.id) }
    }
}
