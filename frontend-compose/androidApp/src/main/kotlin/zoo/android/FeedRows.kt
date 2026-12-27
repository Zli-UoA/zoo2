package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import java.time.ZoneId
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonObject
import zoo.*
import zoo.android.ui.*

internal class FeedOptions(
    val colors: Map<String, Int?> = emptyMap(),
    val operations: Map<Pair<String, EntryOperation>, EntryOperationStatus> = emptyMap(),
    val readOnly: Boolean = false,
)

internal class FeedAppearance(
    val base: String, val user: String, val locale: String, val zone: ZoneId,
    val labels: (String) -> String, val users: Map<String, Row>, val emoji: Map<String, String>,
    val colors: Map<String, Int?>,
) {
    fun mapper() = TimelineEntryMapper(base, user, androidTimestampFormatter("HH:mm", locale, zone = zone),
        androidTimestampFormatter("yyyy/MM/dd", locale, zone = zone), emoji, colors,
        mediaName = { kind -> translatedTimelineMediaName(kind, labels) })
}

internal class FeedRow(val source: Row, val parentDisplay: Row?, val plain: TimelineItem, val shown: TimelineItem)

internal class FeedResources(entries: List<TimelineItem>, includeParents: Boolean, bubble: Boolean) {
    val needsWorkspaceEmoji = entries.any { it.needsWorkspaceEmoji }
    val instanceHosts = if (bubble) emptyList() else buildSet {
        fun collect(item: TimelineItem) {
            item.postHeader?.takeIf { it.remoteServer && it.channel == null }?.server?.let(::add)
        }
        for (entry in entries) {
            collect(entry)
            if (includeParents) entry.replyTo?.post?.let(::collect)
        }
    }.sorted()
}

internal class FeedRows(
    val appearance: FeedAppearance, val source: List<Row>, val entries: List<TimelineItem>,
    val byKey: Map<String, FeedRow>, val parents: Map<String, TimelineItem>,
    val root: TimelineItem?, val replies: List<TimelineItem>, val changed: List<PreparedEntry>,
    val newNoteCount: Int, val resources: FeedResources,
) {
    val byId = parents + entries.associateBy { it.id }
    val authors = byId.values.mapNotNull { it.postAuthor }.associateBy { it.text("id") }

    fun find(item: TimelineItem): TimelineItem? =
        byKey[item.entryKey]?.shown?.takeIf { it.id == item.id } ?: parents[item.id]
}

/** 一覧・詳細・親の情報を同じ入力から組み立てる。セッションや可変のキャッシュには触れない。 */
internal class FeedRowsInput(
    val rows: List<Row>, private val appearance: FeedAppearance, private val options: FeedOptions,
    private val home: List<Row>, private val profile: List<Row>, private val detail: List<Row>,
    private val cached: Map<String, List<Row>>, private val rootId: String?, private val bubble: Boolean,
    private val pending: List<Row>,
) : FeedInput<FeedRows> {
    override suspend fun prepare(previous: FeedRows?): FeedRows {
        val mapper = appearance.mapper()
        val old = previous?.takeIf { it.appearance === appearance }
        val index = if (bubble) emptyMap() else postInteractionIndex(home, profile, detail)
        val cachedParents = mutableMapOf<String, Row?>()
        fun parent(id: String): Row? {
            if (id in cachedParents) return cachedParents[id]
            val saved = cached[id]?.firstNotNullOfOrNull { row ->
                val post = row.nested("post").ifEmpty { row }
                if (post.text("id") == id) row.nested("display").ifEmpty { post } else null
            }
            val current = index[id]
            return (if (current == null) saved else if (saved == null) current else JsonObject(saved + current))
                .also { cachedParents[id] = it }
        }

        val byKey = LinkedHashMap<String, FeedRow>(rows.size)
        val parents = mutableMapOf<String, TimelineItem>()
        val changed = mutableListOf<PreparedEntry>()
        val entries = rows.map { row ->
            currentCoroutineContext().ensureActive()
            val data = row.nested("post").ifEmpty { row }
            val key = HomeTimeline.key(row).ifBlank { data.text("user_id") }
            val parent = data.text("parent_id").takeIf(String::isNotBlank)?.let(::parent)
            val previousRow = old?.byKey?.get(key)
            val unchanged = previousRow != null && previousRow.source == row && previousRow.parentDisplay == parent
            val plain = if (unchanged) checkNotNull(previousRow).plain else mapper.entry(
                row, appearance.users, unknownAuthor = appearance.labels("sync.user"), parentDisplay = { parent })
            val shown = applyStatus(plain, rootId != null && options.readOnly)
            val item = previousRow?.shown?.takeIf { it == shown } ?: shown
            val result = FeedRow(row, parent, plain, item)
            byKey[key] = result
            item.replyTo?.post?.let { parents[it.id] = it }
            if (!unchanged) {
                val update = PreparedEntry(row, item)
                if (update.preview != null || update.emojiNames.isNotEmpty()) changed += update
            }
            item
        }
        val root = rootId?.let { id -> entries.firstOrNull { it.id == id } }
        val replies = if (root == null) emptyList() else entries.filterNot { it.id == root.id }
        val count = pending.indexOfFirst { HomeTimeline.key(it) in byKey }.takeIf { it >= 0 } ?: pending.size
        val shared = old?.entries?.takeIf { it == entries }
        val resources = if (shared != null) old.resources else FeedResources(entries, rootId == null, bubble)
        return FeedRows(appearance, rows, shared ?: entries, byKey, parents, root,
            old?.replies?.takeIf { it == replies } ?: replies, changed, count, resources)
    }

    private fun applyStatus(item: TimelineItem, readOnly: Boolean): TimelineItem {
        fun statuses(id: String) = buildMap {
            for (operation in listOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.Delete)) {
                options.operations[id to operation]?.let { put(operation, it) }
            }
        }
        val marked = if (options.operations.isEmpty()) item else item.copy(
            operationStatus = statuses(item.id),
            replyTo = item.replyTo?.post?.let { ReplyParent(it.copy(operationStatus = statuses(it.id))) } ?: item.replyTo)
        if (!readOnly) return marked
        fun restricted(post: TimelineItem) = post.copy(
            editable = false, canReact = false, canRepost = false, canQuoteRenote = false, readOnlyPost = true)
        val parent = marked.replyTo?.post ?: return restricted(marked)
        return restricted(marked).copy(replyTo = ReplyParent(restricted(parent)))
    }
}

@Composable
internal fun rememberFeedRows(
    session: Session, state: ConnectedScreenState, platform: AndroidPlatform, users: Map<String, Row>,
    locale: String, visit: Any, rows: List<Row>, options: FeedOptions, enabled: Boolean,
    rootId: String? = null, bubble: Boolean = false, pending: List<Row> = emptyList(), preview: Boolean = false,
): FeedRows? {
    val zone = ZoneId.systemDefault()
    val emoji = state.workspaceEmojiIndex
    val appearance = remember(session, platform, FeedRef(users), locale, zone, FeedRef(emoji), FeedRef(options.colors)) {
        FeedAppearance(session.config.apiBaseUrl, session.config.userId, locale, zone,
            platform.conversationLabels(locale), users, emoji, options.colors)
    }
    val home = if (bubble) emptyList() else state.home.posts
    val profile = if (bubble) emptyList() else state.profileTimeline?.posts.orEmpty()
    val detail = if (bubble) emptyList() else state.postDetail
    val cached = if (bubble) emptyMap() else session.homeDetailWindows()
    val source = remember(FeedRef(rows), appearance, FeedRef(home), FeedRef(profile), FeedRef(detail),
        FeedRef(cached), rootId, bubble, options.readOnly, FeedRef(options.operations), FeedRef(pending)) {
        FeedRowsInput(rows, appearance, options, home, profile, detail, cached, rootId, bubble, pending)
    }
    val result = rememberPreparedFeed(visit to rows.isEmpty(), source.takeIf { (enabled || preview) && rows.isNotEmpty() })
    // 許可がなくなった行を残さない。更新中は同じ訪問・閲覧世代の表示だけを維持する。
    if (rows.isEmpty() || result == null) return null
    if (enabled && result.input === source) {
        LaunchedEffect(result) {
            result.content.changed.forEach(state::rememberEntry)
        }
    }
    return result.content
}
