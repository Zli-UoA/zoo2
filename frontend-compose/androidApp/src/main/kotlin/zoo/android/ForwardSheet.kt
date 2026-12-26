package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*

internal fun forwardChannelAvailable(channel: Row, knownEncrypted: Boolean): Boolean =
    !channel.present("deleted_at") && !channel.indicatesEncryption() && !knownEncrypted

internal fun forwardDestination(channel: Row, encrypted: Set<String>, userId: String, isAdmin: Boolean): Boolean =
    forwardChannelAvailable(channel, channel.text("id") in encrypted) && !channel.present("archive_at") &&
        channel.allowsPosting(userId, isAdmin)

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
        check(currentEncryptionRecords == EncryptionRecords.Loaded)
        check(forwardChannelAvailable(source, from in encrypted))
        check(shareChannelAvailable(destination, members, config.userId))
        check(forwardDestination(destination, encrypted))
    })
}

@Composable
internal fun ForwardSheet(
    session: Session, source: Row, channel: Row, channels: List<Row>, lists: ChannelLinkLists,
    memberships: List<Row>, dismiss: () -> Unit,
) {
    val config = session.config
    val colors = remember(session.env.dark) { AndroidColors(session.env.dark) }
    val list = remember { ShareDestinationListState() }
    val scope = rememberCoroutineScope()
    val from = channel.text("id")
    val users = lists.users.value
    val ciphertext by session.repo.linkedMessages.channelsWithCiphertext.collectAsState()
    val records by remember(session) { session.encryptionRecords() }.collectAsState(session.currentEncryptionRecords)
    // 本文を表示しない種類の投稿でも、転送する前に元と宛先の暗号化記録が必要。
    val preview = when (records) {
        EncryptionRecords.Loading -> channelLinkView(session, ChannelLinkInfo.Loading)
        EncryptionRecords.Unreadable -> channelLinkView(session, ChannelLinkInfo.EncryptionCheckFailed)
        EncryptionRecords.Loaded -> forwardMessageView(session, source, linkedChannel(listOf(channel), from) ?: return, lists)
    }
    val encrypted = remember(session, channels, ciphertext, records) {
        session.forwardEncryptedIds(channels)
    }
    val sections = remember(channels, users, memberships, encrypted, session.env.locale, session.canAdminister) {
        channelSections(channels, users, memberships, config.userId, session.env.locale, config.apiBaseUrl,
            translate = { session.t(it) }, encryptedIds = encrypted,
            eligible = { session.forwardDestination(it, encrypted) })
    }
    var destinationId by remember { mutableStateOf<String?>(null) }
    var comment by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val destination = sections.firstNotNullOfOrNull { section -> section.channels.find { it.id == destinationId } }
    val content = forwardContent(config.apiBaseUrl, from, source, comment)
    val length = content.codePointCount()
    val requestId = remember(destinationId, content) { session.platform.uuid() }
    if (destination == null) {
        ShareDestinationSheet(session.env.locale, "", 0, sections, colors, busy, null, dismiss,
            preview = { ChannelLinkCardContent(preview, colors, open = null) },
            state = list, forwarding = true) { destinationId = it }
        return
    }
    ForwardConfirmation(destination, preview, comment, colors, busy, failed, length,
        canSend = session.env.online && preview is ChannelLinkView.Message && from !in encrypted && length <= 40_000,
        change = { comment = it; failed = false },
        back = { destinationId = null; failed = false },
        submit = {
            if (!busy) {
                busy = true
                failed = false
                scope.launch {
                    try {
                        session.sendForward(requestId, from, destination.id, content)
                        session.toast = session.t("messages.forwardedTo", "channel" to destination.title)
                        dismiss()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        failed = true
                    } finally {
                        busy = false
                    }
                }
            }
        })
}
