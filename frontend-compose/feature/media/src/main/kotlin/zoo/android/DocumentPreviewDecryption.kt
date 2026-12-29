package zoo.android

import kotlinx.coroutines.CancellationException
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.jsonObject
import zoo.*

// 同じメモリキャッシュへの読み書きを直列化する。鍵と平文を画面の保存状態に含めない。
internal val attachmentDecryption = Dispatchers.IO.limitedParallelism(1)

internal fun openEncryptedFile(
    app: Session, platform: ScreenPlatform, state: MediaWindow, decryptedAttachments: DecryptedAttachmentCache,
    raw: String, preview: Boolean,
) {
    with(state) {
        val encryption = platform.messageEncryption ?: return
        val info = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        val view = receivedAttachment(info)
        if (view.blocked) { app.toast = app.t("e2ee.attachments.blocked"); return }
        if ((info.text("size").toLongOrNull() ?: Long.MAX_VALUE) > MAX_ATTACHMENT_BYTES) {
            app.toast = app.t("attachments.downloadError")
            return
        }
        val name = view.name.ifBlank { "attachment" }
        // PDF・HTML は押した時点で読み込み中のビューアーを開く。閉じたり別の添付を開いたりしたら取得を取り消し、移動先の画面を覆わない。
        val html = info.text("mimetype").takeIf { preview && isHtmlAttachment(name, it) }
        if (html != null && info.text("size").toLong() > MaxHtmlBytes) {
            app.toast = app.t("attachments.previewLimit")
            return
        }
        val pdf = preview && (isPdfAttachment(view.name) || view.mimetype == "application/pdf")
        val access = DocumentAccess(app, info.text("attachment_id"))
        val pending = if (pdf || html != null) {
            DocumentSource.Decrypting(name, html, access).also { documentPreview = it }
        } else null
        val visit = fileVisit(access, requireSameNetwork = preview)
        fun current() = visit() && platform.messageEncryption === encryption &&
            (pending == null || documentPreview === pending)
        pending?.restart = {
            if (current()) openEncryptedFile(app, platform, this, decryptedAttachments, raw, preview)
            else if (documentPreview === pending) documentPreview = null
        }
        val job = attachmentJob(access, preview, ::current) {
            val owner = coroutineContext.minusKey(Job)
            var requestingLink = false
            suspend fun download(limit: Long? = null) = fetchEncryptedAttachment(
                app.api, encryption.attachmentCipher, info, decryptedAttachments, limit,
            ) { id ->
                requestingLink = true
                withContext(owner) {
                    val url = app.attachmentLinks.get(id, force = true)
                    check(access.allowed(app))
                    url
                }.also { requestingLink = false }
            }
            val bytes = try {
                withContext(attachmentDecryption) {
                    if (html == null) download() else withTimeoutOrNull(15_000) { download(MaxHtmlBytes) }
                } ?: run {
                    if (pending != null && current()) pending.retry = pending.restart
                    else if (pending != null && documentPreview === pending) documentPreview = null
                    return@attachmentJob
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) {
                ensureActive()
                val notify = current() && (!preview || app.env.visible)
                if (pending != null && documentPreview === pending) documentPreview = null
                if (notify) {
                    val error = if (requestingLink || failure is ApiException || failure is IOException)
                        "attachments.downloadError" else "e2ee.attachments.decryptFailed"
                    app.toast = app.t(error)
                }
                return@attachmentJob
            }
            ensureActive()
            if (!current()) {
                if (pending != null && documentPreview === pending) documentPreview = null
                return@attachmentJob
            }
            if (pending == null && (!awaitAttachmentWindow(preview, ::current) || !access.allowed(app))) return@attachmentJob
            try {
                when {
                    // 置き換えで自分の取得を取り消さないよう、先に job を外す。
                    pending != null -> if (documentPreview === pending) {
                        pending.job = null
                        documentPreview = DocumentSource.Decrypted(access, bytes, name, pending.htmlType)
                    }
                    preview -> attachments.previewFile(bytes, name, attachmentViewerType(view.name, view.mimetype))
                    else -> attachments.saveFile(bytes, name, view.mimetype)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { app.toast = app.t("attachments.downloadError") }
        } ?: return
        pending?.job = job
        job.start()
    }
}
