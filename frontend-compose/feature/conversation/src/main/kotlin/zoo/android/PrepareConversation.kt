package zoo.android

import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.conversation.ConversationBody
import zoo.conversation.ConversationInput
import zoo.domain.UnreadBoundary

internal fun List<TimelineItem>.withPending(pending: List<TimelineItem>): List<TimelineItem> {
    if (pending.isEmpty()) return this
    val ids = pending.mapTo(mutableSetOf()) { it.id }
    return filterNot { it.id in ids } + pending
}

/** 表示する履歴とその初期位置。同じ購読でも、別の訪問の履歴や未読位置は混ぜない。 */
class ConversationWindow(
    val thread: String?,
    val restore: ConversationRestore?,
    val history: MessageHistoryWindow?,
    val parent: MessageHistoryWindow?,
    val unread: MessageHistoryWindow?,
    val unreadOpen: Boolean,
    val savedBase: Boolean,
    val fromDisk: Boolean,
    val focus: String?,
    val online: Boolean,
    val liveFocusCovered: Boolean,
    val cachedFocusCovered: Boolean,
    val viewport: ConversationViewport?,
) {
    val slot = thread?.let(ConversationSlot::Replies) ?: ConversationSlot.Main
    val scope = thread?.let(PageScope::Replies) ?: PageScope.Main

    fun select(rows: List<Row>) = conversationRows(
        rows, restore?.rows.orEmpty(), thread, unreadOpen, history, parent, unread,
        savedBase, fromDisk, focus, online, liveFocusCovered, cachedFocusCovered,
    )
}

/** ブラウザーや Activity に依存する操作はここでは実行しない。辞書、言語、日付は入力時のものを使う。 */
class ConversationAppearance(
    val base: String,
    val userId: String,
    val locale: String,
    val day: Pair<ZoneId, LocalDate>,
    val text: (String) -> String,
    val plain: ConversationRowMapper,
    val encrypted: Boolean,
    val interactive: Boolean,
    val mentionNames: Set<String>,
    val decrypt: (suspend (Row) -> DecryptedBody)?,
) {
    fun dividers(): ConversationDividers {
        val format = DateTimeFormatter.ofPattern("yyyy/MM/dd", java.util.Locale.forLanguageTag(locale))
        val today = format.format(day.second)
        val yesterday = format.format(day.second.minusDays(1))
        val date = androidTimestampFormatter("yyyy/MM/dd", locale, zone = day.first)
        return ConversationDividers(day.first, { raw ->
            when (val label = date(raw)) {
                today -> text("dates.today")
                yesterday -> text("dates.yesterday")
                else -> label
            }
        }, text("messages.new"))
    }

    /** 復号は端末の鍵ストアへ委譲する。復号した本文はこの訪問の表示以外に渡さない。 */
    suspend fun special(row: Row, mapper: TimelineEntryMapper): TimelineItem {
        val decoded = if (row.present("ciphertext")) {
            try {
                decrypt?.invoke(row) ?: DecryptedBody(notice = "e2ee.sendUnavailable")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                DecryptedBody(notice = "e2ee.undecryptable.failed")
            }
        } else null
        val data = if (decoded == null) row else JsonObject(row + ("content" to JsonPrimitive(decoded.body.orEmpty())))
        val mapped = mapper.entry(data, plain.users, if (decoded == null) displayAttachments(row) else emptyList(),
            displayReactions(row), interactive, allowPreview = !encrypted && isPlaintextBeforeEncryption(row),
            unknownAuthor = text("sync.user"))
        val item = encryptedEntry(mapped, row, decoded, encrypted, text)
        val allowed = decoded?.mentions?.let { allowedMentionNames(it, plain.users) }
        return item.copy(
            allowedMentions = allowed,
            mentionsCurrentUser = (decoded != null || isPlaintextBeforeEncryption(row)) &&
                bodyMentionsUser(item.body, plain.users[userId]?.text("user_name").orEmpty(), mentionNames, allowed, item.emoji.keys),
        )
    }
}

/** 同時に確定した行・順序・未読・位置。StateFlow は一覧の中身を比較しない。 */
class ConversationSnapshot(
    val batch: MessageBatch,
    val window: ConversationWindow,
    val appearance: ConversationAppearance,
    val rows: ConversationRows,
    val rowsById: Map<String, Row>,
    val prepared: PreparedConversation,
    val entries: List<TimelineItem>,
    val indexById: Map<String, Int>,
    val threadRoot: TimelineItem?,
    val deletedRoot: Boolean,
    val firstUnread: String?,
    val latestOther: Long?,
    val initialLinks: List<String>,
    val changed: List<PreparedEntry>,
    val forgotten: List<Row>,
    val dividers: ConversationDividers?,
    private val confirmed: Map<String, Long>,
) : ConversationBody {
    override val isEmpty = entries.isEmpty() && threadRoot == null && !deletedRoot
    override val hasThreadRoot = threadRoot != null && !deletedRoot
    override fun confirmedTime(messageId: String) = confirmed[messageId]
    fun item(id: String): TimelineItem? = threadRoot?.takeIf { it.id == id } ?: indexById[id]?.let(entries::get)
}

internal class PrepareConversation(
    val batch: MessageBatch,
    val window: ConversationWindow,
    private val appearance: ConversationAppearance,
    private val read: ChannelReadPosition?,
    private val pending: List<TimelineItem>,
    private val parent: PreparedConversation?,
    override val writable: Boolean,
    override val knownRoot: Boolean,
    override val failed: Boolean,
) : ConversationInput<ConversationSnapshot> {
    override val positionReady = window.restore != null
    override val generation = batch.generation
    override val revision = batch.revision
    override val loaded = batch.pages[window.scope]?.loaded == true || window.history != null || window.savedBase

    override suspend fun prepare(previous: ConversationSnapshot?, superseded: ConversationSnapshot?): ConversationSnapshot {
        val rows = window.select(batch.rows)
        val byId = rows.displayed.associateBy { it.text("id") }
        val thread = window.thread
        val root = thread?.let(byId::get)
        val deleted = root?.present("deleted_at") == true ||
            (rows.threadFromUnreadWindow && rows.historicalThreadParent == null && root == null)
        val oldest = batch.pages[window.scope]?.oldest
        val selected = rows.displayedOrder.filter { row ->
            (thread != null && row.text("id") == thread) ||
                row.text("parent_id") == thread.orEmpty() && (window.history != null || window.savedBase ||
                    oldest == null || pageCovers(oldest, row.text("created_at"), row.text("id")))
        }
        val reusable = previous?.takeIf { it.appearance === appearance }
        val restored = window.restore?.prepared?.takeIf { window.restore !== reusable?.window?.restore }
        val prior = superseded?.takeIf { it.appearance === appearance }?.prepared ?: restored ?: reusable?.prepared ?: parent
        val prepared = appearance.plain.prepare(selected, prior)
        val changed = mutableListOf<PreparedEntry>()
        val special = mutableMapOf<String, TimelineItem>()
        for (row in selected) {
            currentCoroutineContext().ensureActive()
            val item = prepared.find(appearance.plain, row) ?: appearance.special(row, prepared.mapper).also {
                special[row.text("id")] = it
            }
            if (reusable?.rowsById?.get(row.text("id")) != row) changed += PreparedEntry(row, item)
        }
        val mapped = conversationEntries(selected, rows.ordered, appearance.plain.users, appearance.base) { row ->
            special[row.text("id")] ?: checkNotNull(prepared.find(appearance.plain, row))
        }

        // 未読と既読の候補には同期で確定した親だけを使う。返信・削除・送信待ちを除く。
        val times = prepared.timestamps
        val confirmed = buildMap {
            for (row in batch.confirmed) {
                if (row.present("parent_id") || row.present("deleted_at")) continue
                val raw = row.text("created_at")
                times.millis(raw)?.let { put(row.text("id"), it) }
            }
        }
        val boundary = UnreadBoundary(appearance.userId, read?.timestamp)
        val main = batch.pages[PageScope.Main]
        val visible = main?.takeIf { it.loaded } ?: batch.cachedMainPage
        for (row in rows.ordered) {
            val id = row.text("id")
            val time = confirmed[id] ?: continue
            if (row.present("parent_id")) continue
            boundary.include(id, row.text("user_id"), time,
                main?.oldest == null || pageCovers(main.oldest, row.text("created_at"), id))
        }
        val first = boundary.firstUnread
        val unreadId = if (window.unreadOpen) window.unread?.targetId else first.takeUnless {
            unreadHistoryOutsideWindow(visible, read?.copy(hasUnread = read.hasUnread || first != null))
        }
        val rootItem = thread?.let { id -> mapped.find { it.id == id } }
        val ordered = if (thread == null) mapped else buildList {
            add(rootItem ?: TimelineItem(thread, "", appearance.text("threads.rootDeleted"), ""))
            for (item in mapped) if (item.id != thread) {
                add(if (rootItem != null) item else item.copy(editable = false, canReact = false, canRepost = false))
            }
        }
        val bounded = withEncryptionBoundary(ordered, byId, appearance.encrypted, appearance.text)
        val dividers = if (thread == null) reusable?.dividers ?: appearance.dividers() else null
        val entries = if (thread == null) bounded else bounded.drop(1)
        val withPending = entries.withPending(pending)
        val display = dividers?.applyTo(withPending, unreadId, times) ?: withPending
        // リアクションだけなら並びと変更のない行を共有する。比較は Default で終える。
        val stable = display.map { item -> reusable?.item(item.id)?.takeIf { it == item } ?: item }
            .let { next -> reusable?.entries?.takeIf { it == next } ?: next }
        val order = reusable?.indexById?.takeIf { old ->
            old.size == stable.size && stable.indices.all { old[stable[it].id] == it }
        } ?: stable.indices.associateBy { stable[it].id }
        return ConversationSnapshot(
            batch, window, appearance, rows, byId, prepared, stable, order,
            bounded.firstOrNull().takeIf { rootItem != null }, deleted, first, boundary.latestOther,
            prepared.initialLinks(selected, window.slot, window.viewport), changed,
            batch.rows.filter { it.present("deleted_at") || it.present("ciphertext") }, dividers, confirmed,
        )
    }
}
