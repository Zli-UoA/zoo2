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
fun notificationBadgeCount(app: Session, initial: CachedNotifications? = null): Int = key(app) {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectChannelState()
    val visible = app.env.visible && lifecycle.isAtLeast(Lifecycle.State.STARTED)
    val window by app.notificationInbox.display.collectChannelState()
    val blocked by app.repo.channelsWithoutAccess.collectChannelState()
    val channels by app.repo.notifications.displaySources.collectChannelState()
    var startup by remember { mutableStateOf(initial) }
    val input = remember(window) {
        window?.let { page -> FeedInput<Pair<DisplayOrigin, Int>> {
            page.origin to unifiedUnreadCount(page.notices, page.federated, page.unread)
        } }
    }
    // 一覧と同じ Session の通知だけを使い、バッジのための取得・ページ送りはしない。
    val prepared = rememberPreparedFeed(Triple(app, app.env.homeVisible, app.activityPubNotifications.accessRevision),
        input.takeIf { visible })?.content
    val saved = startup?.takeIf {
        app.env.homeVisible && !channels.denied && blocked.isEmpty() && app.activityPubNotifications.accessRevision == 0
    }
    if (saved != null && prepared?.first != DisplayOrigin.Current) {
        saved.unreadCount
    } else {
        if (startup != null) SideEffect { startup = null }
        prepared?.second ?: 0
    }
}

class NotificationInboxBinding(private val app: Session, startup: CachedNotifications? = null) : InboxContent {
    private var initial = startup?.page
    private val inbox = app.notificationInbox
    private var displayed: InboxPage? = null
    private var displayedRestored = false
    private data class Preview(
        val page: InboxPage, val restored: Boolean, val locale: String, val responses: Map<String, FollowResponse>,
    )
    private var last: Preview? = null

    // 戻る途中と確定直後で同じ行を表示する。購読を始めず、削除や失効を確認する。
    private fun previous(responses: Map<String, FollowResponse>): Preview? {
        val saved = last?.takeIf { it.locale == app.env.locale && it.responses == responses } ?: return null
        if (!app.env.homeVisible || app.repo.users.displaySources.value.denied) return null
        return saved
    }

    private fun returnItems(previous: Preview): List<InboxItem> {
        val page = previous.page
        val missing = inbox.missingOnReturn(page.inbox, previous.restored)
        return if (missing.isEmpty()) page.items else page.items.filterNot { it.id in missing }
    }

    fun preview(responses: Map<String, FollowResponse>): AndroidScreen.Notifications? =
        previous(responses)?.let { saved ->
            val items = returnItems(saved)
            if (items.isEmpty() && saved.page.items.isNotEmpty()) null else notificationScreen(saved.page, items)
        }

    private fun notificationScreen(page: InboxPage?, items: List<InboxItem>) =
        AndroidScreen.Notifications(items, nextCursor = page?.inbox?.source?.window?.cursor,
            loadFailed = inbox.loadFailed, appendFailed = app.activityPubNotifications.appendError)

    @Composable
    override fun screen(
        responses: Map<String, FollowResponse>, visible: Boolean,
    ): AndroidScreen.Notifications {
        val window by inbox.display.collectChannelState()
        val users by app.repo.users.displaySources.collectChannelState()
        val blocked by app.repo.channelsWithoutAccess.collectChannelState()
        val channels by app.repo.notifications.displaySources.collectChannelState()
        val locale = app.env.locale
        val context = LocalContext.current.applicationContext
        val dictionary = remember(context, locale) { lazy { readAndroidDictionary(context, locale) } }
        val source by remember(window, inbox) {
            derivedStateOf { window?.let(inbox::source) }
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
        val prepared = rememberPreparedFeed(Triple(app, app.env.homeVisible, users.denied), input.takeIf { visible })
        val saved = initial?.takeIf { app.env.homeVisible && !users.denied }
        val ready = prepared?.content
        val selected = DisplaySources(saved, ready?.takeIf {
            saved == null || it.inbox.source.window.origin == DisplayOrigin.Current
        }).select(null)?.value
        if (initial != null && selected !== initial) SideEffect { initial = null }
        DisposableEffect(this) {
            saved?.let { app.activityPubNotifications.restoreStartup(it.inbox) }
            onDispose { initial = null }
        }
        val previous = if (selected == null) previous(actions) else null
        val page = selected ?: previous?.page
        val restored = if (selected != null) selected === saved else previous?.restored == true
        val revoked = remember(selected, blocked, channels.denied, inbox) {
            derivedStateOf { selected?.let { inbox.revoked(it.inbox) }.orEmpty() }
        }.value
        val items = previous?.let(::returnItems) ?: remember(selected, revoked) {
            if (revoked.isEmpty()) selected?.items.orEmpty()
            else selected?.items.orEmpty().filterNot { it.id in revoked }
        }
        if (visible) DisposableEffect(inbox) {
            val unsubscribe = inbox.observe()
            onDispose { unsubscribe() }
        }
        val returnPage = selected?.takeIf { it === saved || prepared?.input === input }
        DisposableEffect(this, page, returnPage, restored, visible, locale, FeedRef(actions)) {
            displayed = page.takeIf { visible }
            displayedRestored = restored
            if (visible && returnPage != null) last = Preview(returnPage, restored, locale, actions)
            onDispose { displayed = null }
        }
        return notificationScreen(page, items)
    }

    override fun accepts(action: AndroidUiAction): Boolean {
        val page = displayed ?: return false
        if (displayedRestored) return action is AndroidUiAction.OpenNotification &&
            page.targets[action.path].orEmpty().any { inbox.canOpenRestored(page.inbox, it.id) }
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
        if (!displayedRestored && context in page.contexts) inbox.loadReactions(context)
    }

    fun dispatch(action: AndroidUiAction.ViewedNotification) {
        if (!displayedRestored) displayed?.let { inbox.viewed(it.inbox, action.id) }
    }
}
