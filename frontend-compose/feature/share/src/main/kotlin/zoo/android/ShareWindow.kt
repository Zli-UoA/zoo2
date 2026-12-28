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
    val postFiles: AttachmentDrafts
    var postDraft: String
    var postSelection: TextRange?
    var forwardingId: String?
    fun closePreviews()
    fun purgeEncryptedDrafts(channels: List<Row>, synced: List<Row>? = app.repo.channels.synchronizedRows.value)
    fun attachmentDrafts(key: String, channelId: String): AttachmentDrafts
    fun draft(key: String): InputState
    fun putDraft(key: String, value: InputState, persist: Boolean = true)

    suspend fun receiveShare(
        share: IncomingShare, channelId: String?,
        directValid: (() -> Boolean)? = null,
        rooms: kotlinx.coroutines.flow.StateFlow<List<Row>?> = if (share.directRequested) app.repo.channels.connectionRows else app.repo.channels.synchronizedRows,
        membership: kotlinx.coroutines.flow.StateFlow<List<Row>?> = if (share.directRequested) app.repo.members.connectionRows else app.repo.members.synchronizedRows,
        receivedWithoutSession: Boolean = false,
    ): String? {
        // The signed-in picker already lists joined, writable channels, including offline drafts.
        if (channelId == null || (!share.directRequested && !receivedWithoutSession)) {
            return receiveShare(share, channelId, confirmed = null)
        }
        // A Direct Share shortcut can outlive the previous connection and its membership snapshot.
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
        val channel = available(channels, members)
        if (channel == null) {
            return app.t("android.share.destinationUnavailable")
        }
        return receiveShare(share, channelId, channel) {
            directValid?.invoke() != false && available(rooms.value, membership.value) == channel
        }
    }

    /** [confirmed] は、同期し終えた一覧で確かめた共有先の行（確かめていなければ null）。 */
    suspend fun receiveShare(
        share: IncomingShare, channelId: String?, confirmed: Row?, stillValid: () -> Boolean = { true },
    ): String? {
        if (channelId != null && confirmed != null) {
            // 確かめた共有先が DM・暗号化チャンネルなら、一覧の反映を待たずに、共有した本文を最初からメモリにだけ持つ。
            purgeEncryptedDrafts(listOf(confirmed))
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
            val attachments = if (channelId == null) postFiles else attachmentDrafts(channelId, channelId)
            attachments.addShare(files)?.let { return it }
        }
        closePreviews()
        if (channelId == null) {
            postDraft = share.appendTo(postDraft)
            postSelection = TextRange(postDraft.length)
            overlay = "new-post"
        } else {
            val old = draft(channelId)
            val text = share.appendTo(old.text)
            putDraft(channelId, old.copy(text = text, selection = TextRange(text.length)))
            navigation.thread = null
            overlay = null
            navigation.navigate("/channels/${channelId.encodeURLParameter()}")
        }
        return null
    }
}
