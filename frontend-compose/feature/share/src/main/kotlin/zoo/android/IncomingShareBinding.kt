package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.ChannelSection
import zoo.android.ui.ShareDestinationListState
import zoo.mvi.StateMachine
import zoo.mvi.Transition

/** 一覧はセッションが受け取った行だけから作る。新しい一覧の準備中も既存の候補を保つ。 */
@Composable
fun IncomingShareRoute(
    session: Session, state: ShareWindow, incoming: IncomingShare, env: Environment,
    channels: List<Row>, users: Map<String, Row>, members: List<Row>, loading: Boolean,
    cached: List<ChannelSection>, list: ShareDestinationListState, pending: PendingShareDestination?,
    consume: () -> Unit, receivedWithoutSession: Boolean, finish: () -> Unit, zap: ZapPresentation,
    unreadVisit: UnreadVisit, pins: List<String> = emptyList(),
    denied: Set<String> = emptySet(),
) {
    val showCached = loading && cached.any { it.channels.isNotEmpty() }
    val encrypted = remember(session, channels) { session.encryptedChannelIds(channels) }
    val prepared = key(incoming) {
        rememberShareTargets(session, SharePurpose.Incoming, env.visible && !showCached, channels, members,
            encrypted, users, pins)
    }
    // 同期結果を組み立てる途中でも、権限を失った候補は直ちに除く。
    val sections = prepared?.sections ?: cached
    val allowed = remember(sections, denied) {
        if (denied.isEmpty()) sections else sections.mapNotNull { section ->
            val kept = section.channels.filterNot { it.id in denied }
            if (kept.isEmpty()) null else section.copy(channels = kept)
        }
    }
    val destinations = allowed.takeUnless { it.isEmpty() && (loading || prepared == null) }
    HandleIncomingShare(session, state, incoming, destinations,
        env.locale, env.dark, list, pending, consume, receivedWithoutSession, finish, zap, unreadVisit,
        visible = env.visible)
}

/** 共有先は端末でのファイル情報の読み取り前と、下書きを変更する直前で照合する。 */
internal fun shareDestination(
    id: String, channels: List<Row>, members: List<Row>, user: String, admin: Boolean, encrypted: Set<String>,
): Row? = channels.find { it.text("id") == id }?.takeIf {
    it.allowsPosting(user, admin) && shareChannelAvailable(it, members, user) &&
        !it.supersededDm(user, encryptedDmsByPeer(channels, user, encrypted))
}

internal class ShareChoice(
    val channel: String?, val direct: ConversationTarget? = null, val visit: String? = null,
)
internal data class SharePicker(
    val opening: ShareChoice? = null, val error: String? = null, val finished: Boolean = false,
)
internal sealed interface ShareIntent {
    class Select(val target: ShareChoice) : ShareIntent
    class Result(val target: ShareChoice, val error: String?) : ShareIntent
    data object Cancel : ShareIntent
}

/** pending と手動選択のどちらから来ても、同時に下書きを変更できる要求は一つ。 */
internal fun incomingShareStore(
    owner: CoroutineScope, failed: String, receive: suspend (ShareChoice) -> String?, finish: (Boolean) -> Unit,
) = StateMachine<SharePicker, SharePicker, ShareIntent, ShareIntent>(
    owner, SharePicker(), { it }, { state, intent ->
        when {
            state.finished -> Transition(state)
            intent is ShareIntent.Result && intent.target === state.opening ->
                Transition(SharePicker(error = intent.error, finished = intent.error == null), intent.takeIf { it.error == null })
            state.opening != null -> Transition(state)
            intent is ShareIntent.Select -> Transition(SharePicker(intent.target), intent)
            intent is ShareIntent.Cancel -> Transition(state.copy(finished = true), intent)
            else -> Transition(state)
        }
    },
) { intent, dispatch ->
    when (intent) {
        is ShareIntent.Select -> launch {
            val error = try { receive(intent.target) }
            catch (cancelled: CancellationException) {
                // Direct Share が Activity 側で取り消されても、同じ一覧で手動選択に戻れる。
                dispatch(ShareIntent.Result(intent.target, failed))
                throw cancelled
            }
            catch (_: Exception) { failed }
            ensureActive()
            dispatch(ShareIntent.Result(intent.target, error))
        }
        else -> finish(intent is ShareIntent.Result)
    }
}

@Composable
fun ShareShortcutBinding(
    shortcut: ShareShortcut?, session: Session, channelId: String?, channel: Row?, member: Boolean,
    title: String, encrypted: Boolean, visible: Boolean,
) {
    if (shortcut == null || channelId == null || channel == null || !member || android.os.Build.VERSION.SDK_INT < 30) return
    val read = remember(channelId, channel, title, encrypted) { Any() }
    rememberScreenStore<Any?, Nothing, Any>(session, read.takeIf { visible }, { setOfNotNull(it) }, {
        val rooms = session.repo.channels.connectionRows
        val members = session.repo.members.connectionRows
        combine(rooms, members, ::Pair).first { (rooms, members) -> rooms != null && members != null }
        session.encryptionRecords().collect { records ->
            val room = rooms.value?.find { it.text("id") == channelId } ?: return@collect
            if (room != channel || !shareChannelAvailable(room, members.value.orEmpty(), session.config.userId)) return@collect
            val label = if (room.text("channel_name").startsWith("dm:group:", ignoreCase = true)) {
                session.groupShortcutTitle(channelId)
            } else title
            currentCoroutineContext().ensureActive()
            shortcut.record(ShareAccount(session.config.apiBaseUrl, session.config.userId), room,
                label, hidden = session.hideConversation(channelId, records))
        }
    }) { _, _ -> }
}
