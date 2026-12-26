package zoo.android

import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import kotlinx.serialization.json.JsonObject
import zoo.ChannelLinkTarget
import zoo.channelLinkDestination
import zoo.Environment
import zoo.Row
import zoo.channelIdFromPath
import zoo.linkedThread
import zoo.obj

/** Each entry owns its state; Back must not retain metadata from the page being left. */
internal class NavigationHistory(initialPath: String = "/home", val conversation: String? = null) {
    data class Origin(
        val thread: String?,
        val overlay: String?,
        val feed: List<ConnectedScreenState.FeedOrigin>,
    )
    data class Entry(val path: String, val state: Row, val origin: Origin? = null)

    companion object {
        val Saver = saver(homeVisible = true)

        /** [homeVisible] が false（設定でホームを隠している）なら、復元した履歴のホームをチャンネル一覧にする。 */
        fun saver(homeVisible: Boolean) = listSaver<NavigationHistory, String>(
            save = { history -> history.entries.map { it.path.substringBefore('?') }
                .filter { it in setOf("/", "/home", "/search", "/notifications", "/bubble", "/settings") } },
            restore = { paths -> NavigationHistory(paths.firstOrNull() ?: if (homeVisible) "/home" else "/").apply {
                paths.drop(1).forEach { navigate(it) }
                if (!homeVisible) withoutHome()
            } },
        )
    }

    private val entries = mutableStateListOf(entry(initialPath, JsonObject(emptyMap()), 0))
    val current: Entry get() = entries.last()
    val previous: Entry? get() = entries.getOrNull(entries.lastIndex - 1)
    val canGoBack: Boolean get() = entries.size > 1
    val channelId get() = channelIdFromPath(current.path)
    var thread by mutableStateOf(linkedThread(initialPath))
    var notificationNavigation by mutableIntStateOf(0)
        private set

    fun openNotification(path: String) {
        navigate(path)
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
        if (current.path.substringBefore('?') != path.substringBefore('?')) thread = linkedThread(path)
    }

    var revision = 0L
        private set

    private fun entry(path: String, state: Row, index: Int) =
        Entry(path, JsonObject(state + obj("__TSR_index" to index)))

    fun navigate(path: String, state: Row = JsonObject(emptyMap())): Entry {
        if (conversation != null && channelIdFromPath(path) != conversation) return current
        if (path == current.path) return current
        changePath(path)
        revision++
        return entry(path, state, entries.size).also { entries.add(it) }
    }

    /** スレッドと投稿詳細はパスに含まれないので、リンクを開いた時点の表示を残す。 */
    fun openHashtag(id: String, overlay: String?, feed: List<ConnectedScreenState.FeedOrigin> = emptyList()) {
        if (id == channelId && thread == null && overlay == null) return
        val from = Origin(thread, overlay, feed)
        val path = channelLinkDestination(ChannelLinkTarget(id), null, kotlin.time.Clock.System.now().toEpochMilliseconds())
        val before = current
        val target = navigate(path)
        if (before === target) return
        thread = null
        entries[entries.lastIndex] = target.copy(origin = from)
    }

    /** 退避した投稿やプロフィールにも、表示中の履歴と同じ送信結果・削除を反映する。 */
    fun updateSavedFeeds(transform: (ConnectedScreenState.FeedOrigin) -> ConnectedScreenState.FeedOrigin?) {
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
        changePath(path)
        if (path != current.path) revision++
        return entry(path, current.state, entries.lastIndex).copy(origin = current.origin).also { entries[entries.lastIndex] = it }
    }

    fun reset(path: String = "/home") {
        if (conversation != null && channelIdFromPath(path) != conversation) return
        thread = linkedThread(path)
        entries[0] = entry(path, JsonObject(emptyMap()), 0)
        entries.removeRange(1, entries.size)
        revision++
    }

    /**
     * 設定でホームを隠したとき、履歴のホームをチャンネル一覧に置き換え、続けて同じ画面が並ばないようにする。
     * 戻る操作で隠したホームに戻らないようにするため。履歴を書き換えたら true。
     */
    fun withoutHome(): Boolean {
        if (entries.none { it.path.substringBefore('?') == "/home" }) return false
        val paths = entries.map { if (it.path.substringBefore('?') == "/home") "/" to JsonObject(emptyMap()) else it.path to it.state }
            .fold(mutableListOf<Pair<String, Row>>()) { kept, entry ->
                if (kept.lastOrNull()?.first != entry.first) kept += entry
                kept
            }
        entries.clear()
        paths.forEachIndexed { index, (path, state) -> entries += entry(path, state, index) }
        revision++
        return true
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
