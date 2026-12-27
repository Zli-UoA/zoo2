package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.*

internal fun forwardChannelAvailable(channel: Row, knownEncrypted: Boolean): Boolean =
    channel.channelPolicy(knownEncrypted = knownEncrypted).allowsForwarding

internal fun forwardDestination(channel: Row, encrypted: Set<String>, userId: String, isAdmin: Boolean): Boolean =
    channel.channelPolicy(userId, isAdmin, channel.text("id") in encrypted).run {
        allowsForwarding && !archived && allowsPosting
    }

internal fun Session.forwardDestination(channel: Row, encrypted: Set<String>) =
    forwardDestination(channel, encrypted, config.userId, canAdminister)

private fun Session.forwardEncryptedIds(channels: List<Row>): Set<String> =
    encryptedChannelIds(channels) + channels.mapNotNull { row -> row.text("id").takeIf(repo::hasLoadedCiphertext) }

internal fun forwardContent(base: String, channelId: String, source: Row, comment: String) = buildString {
    append(base.trimEnd('/')).append("/channels/").append(channelId.encodeURLParameter()).append('?')
    source.text("parent_id").takeIf(String::isNotBlank)?.let { append("thread=").append(it.encodeURLParameter()).append('&') }
    append("message=").append(source.text("id").encodeURLParameter())
    comment.trim().takeIf(String::isNotEmpty)?.let { append('\n').append(it) }
}

// 転送先の会話を開かず、下書きにも触れずに通常の投稿を1件送る。
private suspend fun Session.sendForward(id: String, from: String, to: String, content: String) {
    api.request("/api/messages", "POST", obj("id" to id, "channel_id" to to, "content" to content), beforeSend = {
        val channels = checkNotNull(repo.channels.synchronizedRows.value)
        val members = checkNotNull(repo.members.synchronizedRows.value)
        val destination = channels.first { it.text("id") == to }
        val source = channels.first { it.text("id") == from }
        val encrypted = forwardEncryptedIds(listOf(source, destination))
        check(env.online && from !in repo.channelsWithoutAccess.value && to !in repo.channelsWithoutAccess.value)
        check(currentEncryptionRecords == EncryptionRecords.Loaded)
        check(forwardChannelAvailable(source, from in encrypted))
        check(shareChannelAvailable(destination, members, config.userId))
        check(forwardDestination(destination, encrypted))
        check(!destination.supersededDm(config.userId, encryptedDmsByPeer(channels, config.userId, encryptedChannelIds(channels))))
    })
}

@Composable
internal fun ForwardRoute(
    session: Session, state: ConnectedScreenState, env: Environment, channel: Row?, channels: List<Row>,
    lists: ChannelLinkLists, members: List<Row>, rows: Map<String, Row>, canForward: (String) -> Boolean,
) {
    val id = state.forwardingId ?: return
    val source = rows[id]
    val visit = state.navigation.visitId
    val from = channel?.text("id")
    val current by rememberUpdatedState(canForward)
    fun sameVisit() = state.navigation.visitId == visit && state.navigation.channelId == from && state.forwardingId == id
    val dismiss = { if (sameVisit()) state.forwardingId = null }
    if (channel == null || source == null || !canForward(id)) {
        SideEffect { if (state.forwardingId == id) state.forwardingId = null }
    } else key(session, visit, from, id) {
        ForwardSheet(session, source, channel, channels, lists, members, dismiss, env.visible) {
            sameVisit() && current(id)
        }
    }
}

@Composable
internal fun ForwardSheet(
    session: Session, source: Row, channel: Row, channels: List<Row>, lists: ChannelLinkLists,
    memberships: List<Row>, dismiss: () -> Unit, visible: Boolean = session.env.visible,
    current: () -> Boolean = { true },
) {
    val config = session.config
    val colors = remember(session.env.dark) { AndroidColors(session.env.dark) }
    val list = remember { ShareDestinationListState() }
    val owner = rememberCoroutineScope()
    val from = channel.text("id")
    val users = lists.users.value
    val active by rememberUpdatedState(visible)
    val close by rememberUpdatedState(dismiss)
    val isCurrent by rememberUpdatedState(current)
    val latest by rememberUpdatedState(source)
    val message = source.text("id")
    var selectedTitle by remember { mutableStateOf("") }
    val store = remember(session, from, message) {
        forwardStore(owner, submit = { draft, id, complete ->
            val to = requireNotNull(draft.destination)
            val content = forwardContent(config.apiBaseUrl, from, latest, draft.comment)
            val key = "forward:$from:$message:$to"
            if (!active || !isCurrent() || !session.env.online || content.codePointCount() > 40_000 ||
                latest.present("deleted_at") || key in session.pending) {
                complete(false)
            } else {
                val title = selectedTitle
                // 投稿の寿命は訪問から分離する。旧画面の完了で次の転送シートを閉じない。
                session.run(key) {
                    try {
                        session.sendForward(id, from, to, content)
                        session.toast = session.t("messages.forwardedTo", "channel" to title)
                        complete(true)
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { complete(false) }
                }
            }
        }, close = { close() })
    }
    DisposableEffect(store) { onDispose { store.close() } }
    val draft by store.state.collectChannelState()
    if (!visible || draft.closed) return
    val ciphertext by session.repo.linkedMessages.channelsWithCiphertext.collectChannelState()
    val records by remember(session) { session.encryptionRecords() }.collectAsState(session.currentEncryptionRecords)
    val preview = when (records) {
        EncryptionRecords.Loading -> channelLinkView(session, ChannelLinkInfo.Loading)
        EncryptionRecords.Unreadable -> channelLinkView(session, ChannelLinkInfo.EncryptionCheckFailed)
        EncryptionRecords.Loaded -> forwardMessageView(session, source, linkedChannel(listOf(channel), from) ?: return, lists)
    }
    val encrypted = remember(session, channels, ciphertext, records) { session.forwardEncryptedIds(channels) }
    val admin = session.canAdminister
    val locale = session.env.locale
    val read = remember(channels, users, memberships, encrypted, locale, admin) { Any() }
    var sections by remember { mutableStateOf<List<ChannelSection>>(emptyList()) }
    rememberScreenStore<Any, Nothing, Any>(store, read, { setOf(it) }, {
        sections = withContext(Dispatchers.Default) {
            channelSections(channels, users, memberships, config.userId, locale, config.apiBaseUrl,
                translate = { session.t(it) }, encryptedIds = encrypted,
                eligible = { forwardDestination(it, encrypted, config.userId, admin) })
        }
    }) { _, _ -> }
    val destination = sections.firstNotNullOfOrNull { section -> section.channels.find { it.id == draft.destination } }
    if (destination == null) {
        ShareDestinationSheet(locale, "", 0, sections, colors, draft.busy, null,
            { store.dispatch(ForwardIntent.Close) },
            preview = { ChannelLinkCardContent(preview, colors, open = null) },
            state = list, forwarding = true) { id -> store.dispatch(ForwardIntent.Choose(id)) }
        return
    }
    SideEffect { selectedTitle = destination.title }
    val length = forwardContent(config.apiBaseUrl, from, source, draft.comment).codePointCount()
    val canSend = session.env.online && preview is ChannelLinkView.Message && from !in encrypted && length <= 40_000
    ForwardConfirmation(destination, preview, draft.comment, colors, draft.busy, draft.failed, length,
        canSend = canSend,
        change = { store.dispatch(ForwardIntent.Edit(it)) },
        back = { store.dispatch(ForwardIntent.Choose(null)) },
        submit = { if (canSend) store.dispatch(ForwardIntent.Submit(draft, draft.requestId ?: session.platform.uuid())) })
}
