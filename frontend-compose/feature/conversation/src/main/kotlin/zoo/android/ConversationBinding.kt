package zoo.android

import androidx.compose.runtime.*
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import zoo.*
import zoo.android.ui.*
import zoo.conversation.*
import zoo.domain.ConversationTarget

/** 外部の処理は呼び出し時にだけ触る。変換中は辞書と入力のスナップショットだけを読む。 */
@Composable
fun rememberConversationAppearance(
    session: Session, platform: ScreenPlatform, state: ConversationHost, channelId: String,
    users: Map<String, Row>, names: Set<String>, day: Pair<ZoneId, LocalDate>, locale: String,
    encrypted: Boolean, cryptoRevision: Long, interactive: Boolean, forward: Boolean,
    canTranslate: Boolean, detector: TranslationDetector,
): ConversationAppearance {
    val emoji = state.workspaceEmojiIndex
    val encryption = platform.messageEncryption
    val directory by session.repo.conversationDirectory.collectChannelState()
    val permission = directory.access
    return remember(session, platform, channelId, users, names, emoji, day, locale, encrypted, encryption, cryptoRevision, permission,
        interactive, forward, canTranslate, detector) {
        val text = platform.conversationLabels(locale)
        val base = session.config.apiBaseUrl
        val user = session.config.userId
        val target = translationTarget(locale)
        val plain = ConversationRowMapper(users, interactive, text("sync.user"), forward, names,
            allowPreview = !encrypted, translation = { row, item ->
                if (!canTranslate || row.text("channel_id") != channelId || item.richContent.hidesBody || item.body.isBlank()) null
                else {
                    val source = TranslationDetector.Source(item.id, row.text("updated_at"), item.body, target)
                    val own = row.text("user_id") == user
                    MessageTranslation(source.version, target,
                        suggest = { !own && !translationTooLong(item.body) && detector.suggest(source) },
                        load = { session.translations.message(row, target) },
                        cachedText = { session.translations.cached(row, target) }, permission = permission,
                        cachedSuggestion = { if (own) false else detector.cached(source) })
                }
            }) { parse ->
            TimelineEntryMapper(base, user, androidTimestampFormatter("HH:mm", locale, parse, day.first),
                androidTimestampFormatter("yyyy/MM/dd", locale, parse, day.first), emoji,
                mediaName = { kind -> translatedTimelineMediaName(kind, text) })
        }
        ConversationAppearance(base, user, locale, day, text, plain, encrypted, interactive, names,
            encryption?.let { it::decrypt })
    }
}

private class VisitActions(
    private val state: ConversationHost,
    private val session: Session,
    private val table: SyncedTable,
) : ConversationActions {
    override fun send(target: ConversationTarget) = state.outbox.sendConversation(target, table)

    override suspend fun loadOlder(target: ConversationTarget) {
        val navigation = state.navigation
        if (navigation.visitId != target.visitId || !navigation.visible || !session.env.online ||
            navigation.channelId != target.channelId || navigation.thread != target.threadId ||
            target.channelId in session.repo.channelsWithoutAccess.value) return
        table.loadOlder(target.threadId?.let(PageScope::Replies) ?: PageScope.Main)
    }
}

/** 同じ訪問でスレッドを開くときだけ、直前に確認した親の行を使う。 */
private class ParentWindow {
    var last: ConversationSnapshot? = null
}

/** 既読候補や変換中の印だけが変わっても、表示中の一覧は組み立て直さない。 */
data class ConversationContent(
    val body: ConversationSnapshot?, val status: BodyStatus, val canSend: Boolean,
)

private fun ConversationState<ConversationSnapshot>.content() = ConversationContent(body, status, canSend)

class BoundConversation(
    val store: ConversationStore<ConversationSnapshot>,
    val view: ConversationContent,
    val parent: ConversationSnapshot?,
    val matchesWindow: Boolean,
)

/**
 * 通常の訪問は同期と保存位置を直接受け取る。差分が届くたびに Compose の次のフレームを待たない。
 * リンク・未読・過去の履歴は各 HistoryReader が決めた範囲に限定する。
 */
internal fun baseConversationWindows(
    batches: StateFlow<MessageBatch>, saved: StateFlow<ConversationRestore?>, useSaved: Flow<Boolean>,
    thread: String?, parent: MessageHistoryWindow?, online: Boolean,
): Flow<Pair<MessageBatch, ConversationWindow>> {
    val scope = thread?.let(PageScope::Replies) ?: PageScope.Main
    return combine(batches, saved, useSaved) { batch, restore, enabled ->
        val viewport = restore?.saved?.viewport
        val fromCache = if (!enabled || restore?.rows.isNullOrEmpty()) false else {
            val coverage = ResumeCoverage(thread, viewport?.messageId, batch.rows, batch.pages[scope])
            !coverage.confirmed || !coverage.anchorCovered
        }
        batch to ConversationWindow(thread, restore, null, parent, null, unreadOpen = false,
            savedBase = fromCache, fromDisk = false, focus = null, online = online, liveFocusCovered = false,
            cachedFocusCovered = false, viewport = viewport)
    }.distinctUntilChanged { (oldBatch, old), (newBatch, new) ->
        oldBatch.revision == newBatch.revision && old.restore === new.restore && old.savedBase == new.savedBase
    }
}

@Composable
fun bindConversation(
    state: ConversationHost, session: Session, table: SyncedTable, target: ConversationTarget,
    batch: MessageBatch, window: ConversationWindow, appearance: ConversationAppearance,
    read: ChannelReadPosition?, writable: Boolean, failed: Boolean, visible: Boolean,
    focusRequest: String?, unreadVisit: String?, cryptoRevision: Long,
    baseSource: StateFlow<ConversationRestore?>?, useSavedBase: Boolean, headings: DisplaySources<ConversationHeading>?,
): BoundConversation {
    val parent = remember(state, session, table, target.visitId, appearance.encrypted, cryptoRevision) { ParentWindow() }
    val snapshot = parent.last?.takeIf { it.appearance === appearance }
    val owner = rememberCoroutineScope()
    val store = remember(parent, target, focusRequest, unreadVisit) {
        ConversationStore<ConversationSnapshot>(owner, target, VisitActions(state, session, table))
    }
    DisposableEffect(store) {
        onDispose {
            if (target.channelId in session.repo.channelsWithoutAccess.value) store.deny()
            store.close()
        }
    }
    val observed = store.state.collectChannelState()
    val view by remember(store) { derivedStateOf(structuralEqualityPolicy()) { observed.value.content() } }
    val key = target.threadId?.let { "${target.channelId}:$it" } ?: target.channelId
    val outgoing by remember(state, key) { derivedStateOf(structuralEqualityPolicy()) { state.outbox.outgoingFor(key) } }
    val useSaved by rememberUpdatedState(useSavedBase)
    val source = if (baseSource != null) {
        remember(store, baseSource, window.parent, window.online) {
            baseConversationWindows(table.messageBatch, baseSource, snapshotFlow { useSaved },
                target.threadId, window.parent, window.online)
        }
    } else remember(store, batch.revision, window) { flowOf(batch to window) }
    LaunchedEffect(store, visible, source, appearance, read, outgoing, writable, failed, headings) {
        if (!visible) return@LaunchedEffect
        source.collect { (latest, selected) ->
            val known = store.state.value.body?.hasThreadRoot ?: (target.threadId?.let { snapshot?.item(it) } != null)
            store.update(PrepareConversation(latest, selected, appearance, read,
                outgoing.takeUnless { selected.unreadOpen && selected.thread == null }.orEmpty(),
                snapshot?.prepared, writable, known, failed, headings))
        }
    }
    SideEffect {
        if (target.threadId == null && view.body != null && !window.unreadOpen) parent.last = view.body
    }
    val body = view.body
    LaunchedEffect(store, body) {
        if (body == null || target.channelId in session.repo.channelsWithoutAccess.value) return@LaunchedEffect
        state.forgetSearchPreviews(body.forgotten)
        body.changed.forEach(state::rememberEntry)
        state.outbox.reconcileOutgoing(body.batch.confirmed)
    }
    // 最初の配置と並行して端末内のカードだけを読む。通信は表示範囲を確認してから開始する。
    LaunchedEffect(store, visible, appearance.encrypted) {
        if (!visible || appearance.encrypted) return@LaunchedEffect
        store.state.map { it.body?.initialLinks.orEmpty() }.distinctUntilChanged().collectLatest { urls ->
            if (target.channelId in session.repo.channelsWithoutAccess.value) return@collectLatest
            for (url in urls) session.previews.saved(session.previews.summalyEndpoint.value, url)
        }
    }
    val matchesWindow = body != null && body.appearance === appearance && if (baseSource == null) {
        body.window === window
    } else {
        body.window.restore === window.restore && body.window.history == null &&
            body.window.savedBase == window.savedBase && body.window.parent === window.parent
    }
    return BoundConversation(store, view, snapshot, matchesWindow)
}
