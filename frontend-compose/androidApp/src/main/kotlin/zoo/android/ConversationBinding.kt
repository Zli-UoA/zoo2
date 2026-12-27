package zoo.android

import androidx.compose.runtime.*
import java.time.LocalDate
import java.time.ZoneId
import zoo.*
import zoo.android.ui.*
import zoo.conversation.*
import zoo.domain.ConversationTarget

/** 外部の処理は呼び出し時にだけ触る。変換中は辞書と入力のスナップショットだけを読む。 */
@Composable
internal fun rememberConversationAppearance(
    session: Session, platform: AndroidPlatform, state: ConnectedScreenState, channelId: String,
    users: Map<String, Row>, names: Set<String>, day: Pair<ZoneId, LocalDate>, locale: String,
    encrypted: Boolean, cryptoRevision: Long, interactive: Boolean, forward: Boolean,
    canTranslate: Boolean, detector: TranslationDetector,
): ConversationAppearance {
    val emoji = state.workspaceEmojiIndex
    val encryption = platform.messageEncryption
    return remember(session, platform, channelId, users, names, emoji, day, locale, encrypted, encryption, cryptoRevision,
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
    private val state: ConnectedScreenState,
    private val session: Session,
    private val table: SyncedTable,
) : ConversationActions {
    override fun send(target: ConversationTarget) = state.sendConversation(target, table)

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

internal class BoundConversation(
    val store: ConversationStore<ConversationSnapshot>,
    val view: ConversationState<ConversationSnapshot>,
    val parent: ConversationSnapshot?,
    val currentWindow: Boolean,
)

@Composable
internal fun bindConversation(
    state: ConnectedScreenState, session: Session, table: SyncedTable, target: ConversationTarget,
    batch: MessageBatch, window: ConversationWindow, appearance: ConversationAppearance,
    read: ChannelReadPosition?, writable: Boolean, failed: Boolean, visible: Boolean,
    focusRequest: String?, unreadVisit: String?, cryptoRevision: Long,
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
    val view by store.state.collectChannelState()
    val key = target.threadId?.let { "${target.channelId}:$it" } ?: target.channelId
    val outgoing by remember(state, key) { derivedStateOf(structuralEqualityPolicy()) { state.outgoingFor(key) } }
    val input = remember(store, batch.revision, window, appearance, read, outgoing, writable, failed) {
        val known = view.body?.hasThreadRoot ?: (target.threadId?.let { snapshot?.item(it) } != null)
        PrepareConversation(batch, window, appearance, read, outgoing.takeUnless { window.unreadOpen && window.thread == null }.orEmpty(),
            snapshot?.prepared, writable, known, failed)
    }
    SideEffect {
        if (visible) store.update(input)
        if (target.threadId == null && view.body != null && !window.unreadOpen) parent.last = view.body
    }
    val body = view.body
    LaunchedEffect(store, body) {
        if (body == null || target.channelId in session.repo.channelsWithoutAccess.value) return@LaunchedEffect
        state.forgetSearchPreviews(body.forgotten)
        for ((row, item) in body.changed) state.rememberEntry(row, item)
        state.reconcileOutgoing(body.batch.confirmed)
    }
    // 先読みは端末内のカードに限り、画面に表示した行の通信は従来の共有経路に任せる。
    LaunchedEffect(store, visible, body?.initialLinks) {
        if (!visible || body == null || appearance.encrypted) return@LaunchedEffect
        for (url in body.initialLinks) session.previews.saved(session.previews.summalyEndpoint.value, url)
    }
    return BoundConversation(store, view, snapshot, body != null && body.window === window && body.appearance === appearance)
}
