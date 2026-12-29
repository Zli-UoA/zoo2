package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.awaitCancellation
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

fun forwardedMessageIds(row: Row): List<String> =
    row.array("forwarded_message_ids")
        .mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.content }
        .map(String::trim)
        .filter(::isMessageId)
        .distinct()
        .take(5)

private data class ForwardCard(val id: String, val enabled: Boolean, val result: ForwardedMessages.Result?)
private sealed interface ForwardCardIntent {
    data object Retry : ForwardCardIntent
    class Open(val row: Row) : ForwardCardIntent
}

@Composable
fun rememberForwardedMessages(
    session: Session,
    resolver: ForwardedMessages,
    lists: ChannelLinkLists,
    visible: Boolean,
    online: Boolean,
    open: (ChannelLinkTarget, String?) -> Unit,
): ForwardedMessageContent {
    return { id, colors, menu ->
        val card = ForwardCard(id, visible, resolver.result(id).takeIf { visible })
        val store = rememberScreenStore<ForwardCard, ForwardCardIntent, String>(resolver to id, card,
            { setOfNotNull(it.id.takeIf { _ -> it.enabled }) }, { target ->
                val stop = resolver.observe(target)
                try { awaitCancellation() } finally { stop() }
            }) { current, intent ->
            if (!current.enabled || !session.env.visible || resolver.result(current.id) !== current.result) return@rememberScreenStore
            when (intent) {
                ForwardCardIntent.Retry -> if (session.env.online && current.result == ForwardedMessages.Result.Failed) resolver.retry(current.id)
                is ForwardCardIntent.Open -> {
                    val row = (current.result as? ForwardedMessages.Result.Found)?.row ?: return@rememberScreenStore
                    val channel = row.text("channel_id")
                    if (row === intent.row && lists.channels.value[channel] != null &&
                        channel !in session.repo.channelsWithoutAccess.value && !row.present("deleted_at")) {
                        open(ChannelLinkTarget(channel, row.text("id")), row.text("parent_id").ifBlank { null })
                    }
                }
            }
        }
        when (val result = card.result) {
            null -> ForwardNotice(session.t(if (visible && online) "channelLink.loading" else "channelLink.loadFailed"), colors)
            ForwardedMessages.Result.Deleted, ForwardedMessages.Result.Unavailable ->
                ForwardNotice(session.t("channelLink.messageUnavailable"), colors)
            ForwardedMessages.Result.Failed -> ForwardNotice(
                session.t("channelLink.loadFailed"), colors, session.t("attachments.retry"),
            ) { store.dispatch(ForwardCardIntent.Retry) }
            is ForwardedMessages.Result.Found -> {
                val row = result.row
                val channelId = row.text("channel_id")
                val channel = linkedChannel(listOfNotNull(lists.channels.value[channelId]), channelId)
                if (channel == null) ForwardNotice(session.t(if (lists.synchronized.value) "channelLink.messageUnavailable" else "channelLink.loading"), colors)
                else {
                    val view = forwardMessageView(session, result.display, channel, lists)
                    ChannelLinkCardContent(view, colors, menu = menu) {
                        if (menu != null) store.dispatch(ForwardCardIntent.Open(row))
                    }
                }
            }
        }
    }
}

/** リンクの観測前に先読みした会話も、購読を増やさずに確認する。 */
fun forwardMessageState(
    row: Row, channelId: String, observed: Set<String>, hasLoadedCiphertext: (String) -> Boolean,
) = LinkedMessageState(
    LinkedRow.Found(row), hasCiphertext = channelId in observed || hasLoadedCiphertext(channelId),
)

@Composable
fun forwardMessageView(session: Session, row: Row, channel: LinkedChannel, lists: ChannelLinkLists): ChannelLinkView {
    val ciphertext by session.repo.linkedMessages.channelsWithCiphertext.collectAsState()
    return resolvedChannelLinkView(
        session, lists, ChannelLinkTarget(channel.id, row.text("id")), channel,
        forwardMessageState(row, channel.id, ciphertext, session.repo::hasLoadedCiphertext),
    )
}
