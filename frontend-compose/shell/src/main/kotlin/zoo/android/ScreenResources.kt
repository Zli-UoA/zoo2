package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import zoo.Session
import zoo.android.ui.AndroidScreen
import zoo.android.ui.TimelineItem

private sealed interface ResourceRead {
    data class Profiles(val connection: Int, val online: Boolean) : ResourceRead
    data class Emoji(val picker: Boolean, val entries: Boolean, val link: Long?, val connection: Int, val online: Boolean) : ResourceRead
    data class Colors(val hosts: List<String>, val connection: Int, val online: Boolean) : ResourceRead
}

private class Resources(val emoji: Boolean = false, val hosts: List<String> = emptyList())

private fun prepareResources(screen: AndroidScreen): Resources {
    val needsWorkspaceEmoji = when (screen) {
        is AndroidScreen.Home -> screen.posts.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Profile -> screen.posts.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Post -> screen.root.needsWorkspaceEmoji || screen.replies.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Thread -> screen.root.needsWorkspaceEmoji || screen.replies.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Conversation -> screen.entries.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Bubble -> screen.entries.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Search -> screen.state.results.any { it.needsWorkspaceEmoji }
        else -> false
    }
    return Resources(needsWorkspaceEmoji, instanceHosts(screen))
}

internal fun instanceHosts(screen: AndroidScreen): List<String> {
    val posts = when (screen) {
        is AndroidScreen.Home -> screen.posts
        is AndroidScreen.Profile -> screen.posts
        is AndroidScreen.Post -> listOf(screen.root) + screen.replies
        else -> return emptyList()
    }
    return buildSet {
        fun collect(entry: TimelineItem) {
            entry.postHeader?.takeIf { it.remoteServer && it.channel == null }?.server?.let { add(it) }
        }
        for (entry in posts) {
            collect(entry)
            if (screen !is AndroidScreen.Post) entry.replyTo?.post?.let(::collect)
        }
    }.sorted()
}

private suspend fun loadEmoji(session: Session, online: Boolean, force: Boolean = false) {
    try {
        session.loadWorkspaceEmojis(force = force, refresh = online)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // 取得に失敗した場合はショートコードを残し、選択画面からの再試行を受け付ける。
    }
}

/** 表示中の一覧で必要な読み取りだけを維持する。入力欄の変更では投稿を調べ直さない。 */
@Composable
internal fun rememberScreenResources(
    session: Session, state: ConnectedScreenState, screen: AndroidScreen, active: Boolean, online: Boolean,
    pickerOpen: Boolean, allowAccountEmoji: Boolean, feed: FeedResources?,
    /** 表示中のステータスか編集中の下書きに、一覧で引けていないカスタム絵文字がある。 */
    statusEmoji: Boolean = false,
    /** 表示中のステータスか編集中の下書きに、アカウント絵文字（`:@username:`）がある。 */
    statusAccountEmoji: Boolean = false,
): () -> Unit {
    val usesAccountProfiles = when (screen) {
        is AndroidScreen.Conversation, is AndroidScreen.Thread, is AndroidScreen.Notifications,
        is AndroidScreen.Home, is AndroidScreen.Post, is AndroidScreen.Profile, is AndroidScreen.Bubble -> true
        else -> pickerOpen && allowAccountEmoji || statusAccountEmoji
    }
    val entries = when (screen) {
        is AndroidScreen.Home -> screen.posts
        is AndroidScreen.Profile -> screen.posts
        is AndroidScreen.Post -> screen.replies
        is AndroidScreen.Thread -> screen.replies
        is AndroidScreen.Conversation -> screen.entries
        is AndroidScreen.Bubble -> screen.entries
        is AndroidScreen.Search -> screen.state.results
        else -> null
    }
    val root = when (screen) {
        is AndroidScreen.Thread -> screen.root
        is AndroidScreen.Post -> screen.root
        else -> null
    }
    val resources = remember(screen::class, ListRef(entries), ListRef(root), active, feed) {
        mutableStateOf(if (feed == null) Resources() else Resources(feed.needsWorkspaceEmoji, feed.instanceHosts))
    }
    if (active && feed == null && (root != null || !entries.isNullOrEmpty())) {
        LaunchedEffect(resources) {
            resources.value = withContext(Dispatchers.Default) { prepareResources(screen) }
        }
    }
    val demand by resources
    val reads = buildSet<ResourceRead> {
        if (!active) return@buildSet
        val connection = session.networkRevision
        if (usesAccountProfiles) add(ResourceRead.Profiles(connection, online))
        val link = state.linkEmojiDemandVersion.takeIf { state.linkEmojiDemandCount > 0 }
        val entries = demand.emoji || statusEmoji
        if (pickerOpen || entries || link != null) add(ResourceRead.Emoji(pickerOpen, entries, link, connection, online))
        if (demand.hosts.isNotEmpty()) add(ResourceRead.Colors(demand.hosts, connection, online))
    }
    val owner = rememberCoroutineScope()
    val requests = rememberScreenStore<Set<ResourceRead>, Unit, ResourceRead>(
        state, reads, { it }, { read ->
            when (read) {
                is ResourceRead.Profiles -> if (read.online) session.accountProfileUpdates.collect()
                    else session.loadAccountProfiles(refresh = false)
                is ResourceRead.Emoji -> loadEmoji(session, read.online)
                is ResourceRead.Colors -> state.feed.loadInstanceColors(read.hosts, read.online)
            }
        },
    ) { current, _ ->
        if (current.any { it is ResourceRead.Emoji && it.picker && it.online }) owner.launch { loadEmoji(session, online = true, force = true) }
    }
    return remember(requests) { { requests.dispatch(Unit) } }
}
