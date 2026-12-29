package zoo.android

import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import kotlinx.serialization.json.JsonObject
import zoo.ChannelLinkTarget
import zoo.channelLinkDestination
import zoo.Environment
import zoo.Row
import zoo.SyncedTable
import zoo.channelIdFromPath
import zoo.linkedThread
import zoo.obj

/** Each entry owns its state; Back must not retain metadata from the page being left. */
class NavigationHistory(initialPath: String = "/home", val conversation: String? = null) {
    data class Origin(
        val thread: String?,
        val overlay: String?,
        val feed: List<FeedOrigin>,
    )
    data class Entry(
        val path: String,
        val state: Row,
        val id: String = java.util.UUID.randomUUID().toString(),
        val restored: Boolean = false,
        val origin: Origin? = null,
        private val latestRequest: MutableState<String?> = mutableStateOf(null),
    ) {
        // 戻ったときに投稿リンクを再実行しないよう、最新へ移動した要求だけをこの項目に残す。
        fun unreadVisit() = UnreadVisit(latestRequest)

        // 退避した投稿の更新で Entry をコピーしても、同じ履歴項目の未読表示は維持する。
        @Composable
        fun rememberUnreadVisit(messageTable: SyncedTable?) =
            remember(messageTable, latestRequest) { unreadVisit() }

        fun atIndex(index: Int) = copy(state = JsonObject(state + obj("__TSR_index" to index)))
    }

    companion object {
        private const val savedHistoryVersion = "entries-v1"
        private const val savedEntryLimit = 32
        private val topLevelPaths = setOf("/", "/home", "/search", "/notifications", "/bubble", "/settings")

        val Saver = listSaver<NavigationHistory, String>(
            save = { history ->
                val top = history.entries.filter { it.path.substringBefore('?') in topLevelPaths }
                val candidates = history.entries.filter {
                    it.path.substringBefore('?') in topLevelPaths ||
                        (history.account != null && channelIdFromPath(it.path) != null)
                }
                val recent = candidates.takeLast(savedEntryLimit)
                val account = history.account?.takeIf {
                    recent.any { channelIdFromPath(it.path) != null && focusMessageId(it.path) != null }
                }
                val eligible = if (account == null) top.takeLast(savedEntryLimit) else recent
                val start = top.firstOrNull()
                val entries = if (start != null && start !in eligible) {
                    listOf(start) + eligible.takeLast(savedEntryLimit - 1)
                } else eligible
                buildList {
                    add(savedHistoryVersion)
                    add(account?.server.orEmpty())
                    add(account?.userId.orEmpty())
                    for (item in entries) {
                        val base = item.path.substringBefore('?')
                        val path = when {
                            base in topLevelPaths -> base
                            account != null && channelIdFromPath(item.path) != null -> item.path
                            else -> continue
                        }
                        add(path)
                        add(item.id)
                        add(item.unreadVisit().latestRequest.orEmpty())
                    }
                }
            },
            restore = { saved ->
                if (saved.firstOrNull() != savedHistoryVersion) {
                    NavigationHistory(saved.firstOrNull() ?: "/home").apply {
                        saved.drop(1).forEach { navigate(it) }
                    }
                } else {
                    val savedEntries = saved.drop(3).chunked(3).filter { it.size == 3 }
                    NavigationHistory(savedEntries.firstOrNull()?.first() ?: "/home").apply {
                        account = saved[1].takeIf { it.isNotEmpty() }?.let { ShareAccount(it, saved[2]) }
                        if (savedEntries.isNotEmpty()) {
                            entries.clear()
                            savedEntries.forEachIndexed { index, (path, id, latest) ->
                                entries += Entry(path, JsonObject(emptyMap()), id = id, restored = true,
                                    latestRequest = mutableStateOf(latest.ifEmpty { null })).atIndex(index)
                            }
                            thread = linkedThread(current.path)
                        }
                    }
                }
            },
        )
    }

    private val entries = mutableStateListOf(entry(initialPath, JsonObject(emptyMap()), 0))
    val current: Entry get() = entries.last()
    val previous: Entry? get() = entries.getOrNull(entries.lastIndex - 1)
    val canGoBack: Boolean get() = entries.size > 1
    val entryIds by derivedStateOf { entries.map(Entry::id).toSet() }
    private var account: ShareAccount? = null

    // 復元した会話の URL は、保存したアカウントでだけ使う。
    fun bindAccount(account: ShareAccount) {
        if (this.account != null && this.account != account) {
            val safePath = entries.lastOrNull { it.path.substringBefore('?') in topLevelPaths }
                ?.path?.substringBefore('?') ?: "/"
            reset(safePath)
        }
        this.account = account
    }

    val channelId get() = channelIdFromPath(current.path)
    var thread by mutableStateOf(linkedThread(initialPath))
    var notificationNavigation by mutableIntStateOf(0)
        private set

    fun openNotification(path: String, origin: Origin? = null) {
        val selected = navigate(path, origin = origin)
        // 同じチャンネルでも通知が指定したメッセージを優先する。返信の親は照合後に開く。
        if (selected.path == path && focusMessageId(path) != null) thread = linkedThread(path)
        notificationNavigation++
    }

    // セッションが前面でも、この画面が隠れていれば既読を進めない。
    var visible by mutableStateOf(true)

    fun environment(base: Environment) = base.copy(
        path = current.path,
        historyState = current.state,
        visible = visible && base.visible,
    )

    private fun changePath(path: String) {
        val targetThread = linkedThread(path)
        if (targetThread != null || current.path.substringBefore('?') != path.substringBefore('?')) thread = targetThread
    }

    // 非同期処理の結果は遷移ごとに照合する。戻っても同じ値を使う Entry.id とは別に持つ。
    private val historyId = java.util.UUID.randomUUID()
    val visitId get() = "$historyId:$revision"

    var revision by mutableStateOf(0L)
        private set

    private fun entry(path: String, state: Row, index: Int, origin: Origin? = null) =
        Entry(path, state, origin = origin).atIndex(index)

    fun navigate(path: String, state: Row = JsonObject(emptyMap()), origin: Origin? = null): Entry {
        if (conversation != null && channelIdFromPath(path) != conversation) return current
        if (path == current.path && focusMessageId(path) == null) return current
        changePath(path)
        revision++
        return entry(path, state, entries.size, origin).also { entries.add(it) }
    }

    fun openChannelThread(channelId: String, threadId: String) {
        if (conversation != null && channelId != conversation) return
        thread = threadId
        navigate(channelLinkDestination(ChannelLinkTarget(channelId), threadId,
            kotlin.time.Clock.System.now().toEpochMilliseconds()))
    }

    /** スレッドと投稿詳細はパスに含まれないので、リンクを開いた時点の表示を残す。 */
    fun openHashtag(id: String, overlay: String?, feed: List<FeedOrigin> = emptyList()) {
        if (id == channelId && thread == null && overlay == null) return
        val from = Origin(thread, overlay, feed)
        val path = channelLinkDestination(ChannelLinkTarget(id), null, kotlin.time.Clock.System.now().toEpochMilliseconds())
        val before = current
        val target = navigate(path, origin = from)
        if (before === target) return
        thread = null
    }

    /** 退避した投稿やプロフィールにも、表示中の履歴と同じ送信結果・削除を反映する。 */
    fun updateSavedFeeds(transform: (FeedOrigin) -> FeedOrigin?) {
        for (index in entries.indices) {
            val entry = entries[index]
            val origin = entry.origin ?: continue
            if (origin.feed.isEmpty()) continue
            val feed = origin.feed.mapNotNull(transform)
            if (feed != origin.feed) {
                entries[index] = entry.copy(origin = origin.copy(feed = feed, overlay = origin.overlay.takeIf { feed.isNotEmpty() }))
            }
        }
    }

    fun replace(path: String): Entry {
        if (conversation != null && channelIdFromPath(path) != conversation) return current
        if (path == current.path) return current
        changePath(path)
        revision++
        return Entry(path, current.state, id = current.id, origin = current.origin).also { entries[entries.lastIndex] = it }
    }

    fun reset(path: String = "/home") {
        if (conversation != null && channelIdFromPath(path) != conversation) return
        thread = linkedThread(path)
        entries[0] = entry(path, JsonObject(emptyMap()), 0)
        entries.removeRange(1, entries.size)
        revision++
    }

    /** 閲覧できなくなった会話は戻る先にも残さない。会話に固定した吹き出しは閉じる。 */
    fun removeDeniedChannels(denied: Set<String>, closeBubble: () -> Unit) {
        if (denied.isEmpty()) return
        if (conversation != null) {
            if (conversation in denied) closeBubble()
            return
        }
        val kept = mutableListOf<Entry>()
        var removedPrevious = false
        for (item in entries) {
            if (channelIdFromPath(item.path) in denied) {
                removedPrevious = true
                continue
            }
            // origin は直前の画面で開いていたスレッドや投稿を指す。
            kept += if (removedPrevious) item.copy(origin = null) else item
            removedPrevious = false
        }
        if (kept.size == entries.size) return
        if (kept.isEmpty()) return reset("/")
        if (removedPrevious) thread = linkedThread(kept.last().path)
        entries.clear()
        kept.forEachIndexed { index, item -> entries += item.atIndex(index) }
        revision++
    }

    /** 起動中も会話内の返信は履歴を増やさず閉じる。リンクは同じ会話からでも元の画面に戻す。 */
    fun backFromStartup(restoreOrigin: (Origin) -> Unit = {}) {
        if (thread != null && (linkedThread(current.path) == null || !canGoBack)) {
            backFromContent(focusParent = null) {}
        } else {
            // 同じ会話内のリンクを離れる場合にも、戻り先のリンクや origin だけから返信先を復元する。
            thread = null
            back(restoreOrigin)
        }
    }

    fun back(restoreOrigin: (Origin) -> Unit = {}): Entry? {
        if (entries.size == 1) return null
        changePath(entries[entries.lastIndex - 1].path)
        val leaving = entries.removeAt(entries.lastIndex)
        leaving.origin?.let {
            thread = it.thread
            restoreOrigin(it)
        }
        revision++
        return current
    }
}
