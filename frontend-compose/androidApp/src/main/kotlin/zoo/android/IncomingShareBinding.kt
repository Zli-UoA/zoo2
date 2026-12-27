package zoo.android

import android.content.Context
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.ChannelSection
import zoo.android.ui.ShareDestinationListState
import zoo.mvi.StateMachine
import zoo.mvi.Transition

/** 一覧はセッションが受け取った行だけから作る。新しい一覧の準備中も既存の候補を保つ。 */
@Composable
internal fun IncomingShareRoute(
    session: Session, state: ConnectedScreenState, incoming: IncomingShare, env: Environment,
    channels: List<Row>, users: Map<String, Row>, members: List<Row>, loading: Boolean,
    cached: List<ChannelSection>, list: ShareDestinationListState, pending: PendingShareDestination?,
    consume: () -> Unit, receivedWithoutSession: Boolean, finish: () -> Unit, zap: ZapPresentation,
    unreadVisit: UnreadVisit, pins: List<String> = emptyList(),
) {
    val config = session.config
    val admin = session.canAdminister
    // 履歴への暗号化の記録はセッションの所有スレッドで行う。
    val encrypted = session.encryptedChannelIds(channels)
    val read = remember(channels, users, members, env.locale, admin, encrypted, pins) { Any() }
    val showCached = loading && cached.any { it.channels.isNotEmpty() }
    var prepared by remember(session, incoming) { mutableStateOf<List<ChannelSection>?>(null) }
    rememberScreenStore<Any?, Nothing, Any>(incoming, read.takeIf { env.visible && !showCached },
        { setOfNotNull(it) }, {
            prepared = withContext(Dispatchers.Default) {
                channelSections(channels, users, members, config.userId, env.locale, config.apiBaseUrl, pins,
                    translate = { session.t(it) }, encryptedIds = encrypted,
                    eligible = { it.allowsPosting(config.userId, admin) })
            }
        }) { _, _ -> }
    HandleIncomingShare(session, state, incoming, if (showCached) cached else prepared ?: cached,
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

internal class ShareChoice(val channel: String?, val direct: ConversationTarget? = null)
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
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { failed }
            ensureActive()
            dispatch(ShareIntent.Result(intent.target, error))
        }
        else -> finish(intent is ShareIntent.Result)
    }
}

@Composable
internal fun ShareShortcutBinding(
    context: Context, session: Session, channelId: String?, channel: Row?, member: Boolean,
    title: String, encrypted: Boolean, visible: Boolean,
) {
    if (channelId == null || channel == null || !member || android.os.Build.VERSION.SDK_INT < 30) return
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
            context.recordConversation(ShareAccount(session.config.apiBaseUrl, session.config.userId), room,
                label, hidden = session.hideConversation(channelId, records))
        }
    }) { _, _ -> }
}
