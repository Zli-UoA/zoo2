package zoo.android

import android.util.Base64
import zoo.*
import zoo.android.ui.*

/** 添付の送信方法は下書きを開いたチャンネルで決まる。ホームの投稿欄とは共有しない。 */
class ConversationAttachments internal constructor(
    private val app: Session,
    private val platform: ScreenPlatform,
) {
    private val channelFiles = mutableMapOf<String, AttachmentDrafts>()
    /** 暗号化した添付として上げる下書き（[channelFiles] のキー）。 */
    private val encryptedFileKeys = mutableSetOf<String>()

    /**
     * チャンネルの添付の下書きを返す。チャンネルの暗号化の状態が、下書きを作ったときと違えば（既存のチャンネルを
     * 暗号化に切り替えた、など）、作り直す（古い上げ方を使い続けないため）。
     */
    fun forChannel(key: String, channelId: String): AttachmentDrafts {
        val encrypted = app.isEncryptedChannel(channelId)
        channelFiles[key]?.let { existing ->
            if ((key in encryptedFileKeys) == encrypted) return existing
            existing.close()
        }
        return channelAttachments(channelId).also {
            channelFiles[key] = it
            if (encrypted) encryptedFileKeys += key else encryptedFileKeys -= key
        }
    }

    /**
     * チャンネルの添付の下書き。暗号化チャンネルでは、端末で暗号化してから上げ、本文の `attachments` に入れる値を
     * `encrypted` に持つ（docs/e2ee.md の「暗号化した添付」。平文はサーバーにも S3 にも渡さない）。
     */
    private fun channelAttachments(channelId: String): AttachmentDrafts {
        val encryption = platform.messageEncryption
        val upload: (suspend (Row) -> Row)? = if (!app.isEncryptedChannel(channelId)) null else { file ->
            val cipher = checkNotNull(encryption) { "e2ee.sendUnavailable" }.attachmentCipher
            val bytes = Base64.decode(platform.invoke("fileRead", file.text("id")), Base64.DEFAULT)
            val info = uploadEncryptedAttachment(app.api, cipher, channelId, bytes,
                file.text("name").ifBlank { "attachment" },
                attachmentType(file.text("name"), file.text("type")) ?: "application/octet-stream")
            obj("id" to info.text("attachment_id"), "encrypted" to info)
        }
        return AttachmentDrafts(app, channelId, app.scope, upload).apply { enabled = true }
    }

    operator fun get(key: String) = channelFiles[key]

    fun toggleSensitive(key: String, fileId: String) {
        if (key in encryptedFileKeys) return
        channelFiles[key]?.items?.firstOrNull { it.file.text("id") == fileId }?.let { it.sensitive = !it.sensitive }
    }

    internal fun inputState(key: String, draft: InputState, canSend: Boolean, sensitiveChannel: Boolean): InputState {
        val files = channelFiles[key]
        return draft.copy(
            canSend = canSend && (files == null || files.canSend(draft.text)),
            hasAttachments = files?.items?.isNotEmpty() == true,
            thumbnails = files?.items.orEmpty().mapNotNull { item -> item.bitmap?.let { item.file.text("id") to it } }.toMap(),
            failedFiles = files?.items?.filter { it.failed }?.map { it.file.text("id") }?.toSet().orEmpty(),
            files = files?.items?.map { it.file.text("id") to it.name }.orEmpty(),
            // 暗号化チャンネルの添付は、本文に入れて暗号化するので、添付ごとのセンシティブ指定を送れない。
            sensitiveFiles = when {
                key in encryptedFileKeys -> null
                // NSFW チャンネルでは、サーバーがすべての添付をセンシティブにする。解除できないので、オンのまま固定する。
                sensitiveChannel -> files?.items?.map { it.file.text("id") }.orEmpty().toSet()
                else -> files?.items?.filter { it.sensitive }?.map { it.file.text("id") }.orEmpty().toSet()
            },
            sensitiveLocked = sensitiveChannel && key !in encryptedFileKeys,
        )
    }

    internal fun close() {
        channelFiles.values.forEach { it.close() }
    }
}
