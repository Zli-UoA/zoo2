package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.jsonObject
import zoo.*
import zoo.android.ui.*

interface ShareWindow : WindowNavigation {
    val app: Session
    val platform: ScreenPlatform
    val pendingDmRows: Collection<Row>
    val composer: PostDraft
    val outbox: ConversationDrafts
    var forwardingId: String?
    fun closePreviews()
    fun attachmentDrafts(key: String, channelId: String): AttachmentDrafts

    suspend fun receiveShare(
        share: IncomingShare, channelId: String?,
        directValid: (() -> Boolean)? = null,
        rooms: kotlinx.coroutines.flow.StateFlow<List<Row>?> = app.repo.channels.connectionRows,
        membership: kotlinx.coroutines.flow.StateFlow<List<Row>?> = app.repo.members.connectionRows,
        receivedWithoutSession: Boolean = false,
    ): String? {
        // The signed-in picker already lists joined, writable channels, including offline drafts.
        if (channelId == null || (share.offlineText && !receivedWithoutSession)) {
            return receiveShare(share, channelId, confirmed = null)
        }
        if (!app.env.online || channelId in app.repo.channelsWithoutAccess.value) return app.t("android.share.destinationUnavailable")
        // ファイルと直接共有、ログイン前に届いた共有には、今の接続で確かめた宛先が必要。
        val (channels, members) = withTimeoutOrNull(10_000) {
            combine(rooms, membership, ::Pair).first { (channels, members) -> channels != null && members != null }
        } ?: return app.t("android.share.destinationUnverified")
        fun available(rows: List<Row>?, memberships: List<Row>?): Row? {
            val channel = rows?.firstOrNull { it.text("id") == channelId } ?: return null
            val user = app.config.userId
            if (!channel.allowsPosting(user, app.canAdminister) ||
                !shareChannelAvailable(channel, memberships.orEmpty(), user)) return null
            val known = rows + pendingDmRows
            val encrypted = encryptedDmsByPeer(known, user, app.encryptedChannelIds(known))
            return channel.takeUnless { it.supersededDm(user, encrypted) }
        }
        val connection = app.networkRevision
        val channel = available(channels, members)
        if (channel == null || !app.env.online || channelId in app.repo.channelsWithoutAccess.value) {
            return app.t("android.share.destinationUnavailable")
        }
        return receiveShare(share, channelId, channel) {
            directValid?.invoke() != false && connection == app.networkRevision && app.env.online &&
                channelId !in app.repo.channelsWithoutAccess.value && available(rooms.value, membership.value) == channel
        }
    }

    /** [confirmed] は、同期し終えた一覧で確かめた共有先の行（確かめていなければ null）。 */
    suspend fun receiveShare(
        share: IncomingShare, channelId: String?, confirmed: Row?, stillValid: () -> Boolean = { true },
    ): String? {
        if (channelId != null && confirmed != null) {
            // 確かめた共有先が DM・暗号化チャンネルなら、一覧の反映を待たずに、共有した本文を最初からメモリにだけ持つ。
            outbox.purgeEncryptedDrafts(listOf(confirmed), app.repo.channels.synchronizedRows.value)
            if (share.files.isNotEmpty()) {
                val records = app.encryptionRecords().first { it != EncryptionRecords.Loading }
                if (records != EncryptionRecords.Loaded) return app.t("common.writeError")
                if (confirmed.indicatesEncryption()) app.rememberEncryptedChannel(channelId)
            }
        }
        val files = if (share.files.isEmpty()) null else platform.registerFiles(share.files)
        // Reading provider metadata may suspend across logout or a membership change.
        if (!stillValid()) {
            files?.let { json.parseToJsonElement(it).jsonObject.array("files").rows() }
                ?.forEach { platform.action("fileRelease:${it.text("id")}") }
            return app.t("android.share.destinationUnavailable")
        }
        if (files != null) {
            val attachments = if (channelId == null) composer.postFiles else attachmentDrafts(channelId, channelId)
            attachments.addShare(files)?.let { return it }
        }
        closePreviews()
        if (channelId == null) {
            composer.postDraft = share.appendTo(composer.postDraft)
            composer.postSelection = TextRange(composer.postDraft.length)
            overlay = "new-post"
        } else {
            val old = outbox.draft(channelId)
            val text = share.appendTo(old.text)
            outbox.putDraft(channelId, old.copy(text = text, selection = TextRange(text.length)))
            navigation.thread = null
            overlay = null
            navigation.navigate("/channels/${channelId.encodeURLParameter()}")
        }
        return null
    }
}
