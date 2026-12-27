package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.jsonObject
import zoo.*

// 同じメモリキャッシュへの読み書きを直列化する。鍵と平文を画面の保存状態に含めない。
private val attachmentDecryption = Dispatchers.IO.limitedParallelism(1)

internal fun openEncryptedFile(
    app: Session, platform: AndroidPlatform, state: ConnectedScreenState, decryptedAttachments: DecryptedAttachmentCache,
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
        val pending = if (pdf || html != null) DocumentSource.Decrypting(name, html).also { documentPreview = it } else null
        val visit = navigation.visitId
        pending?.restart = {
            if (documentPreview === pending) openEncryptedFile(app, platform, this, decryptedAttachments, raw, preview)
        }
        val job = app.scope.launch(start = CoroutineStart.LAZY) {
            val bytes = try {
                suspend fun read() = withContext(attachmentDecryption) {
                    fetchEncryptedAttachment(app.api, encryption.attachmentCipher, info, decryptedAttachments,
                        if (html == null) null else MaxHtmlBytes)
                }
                if (html == null) read() else withTimeoutOrNull(15_000) { read() } ?: run {
                    if (pending != null && documentPreview === pending) {
                        pending.retry = pending.restart
                    }
                    return@launch
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 取得や照合の失敗。ハッシュが合わない場合も含むので、中身が変わったおそれを伝える。
                ensureActive()
                if (pending != null && documentPreview !== pending) return@launch
                if (pending != null) documentPreview = null
                app.toast = app.t("e2ee.attachments.decryptFailed")
                return@launch
            }
            ensureActive()
            if (pending == null && (navigation.visitId != visit || !app.env.visible)) return@launch
            try {
                when {
                    // 置き換えで自分の取得を取り消さないよう、先に job を外す。
                    pending != null -> if (documentPreview === pending) {
                        pending.job = null
                        documentPreview = DocumentSource.Decrypted(bytes, name, pending.htmlType)
                    }
                    preview -> attachments.previewFile(bytes, name, attachmentViewerType(view.name, view.mimetype))
                    else -> attachments.saveFile(bytes, name, view.mimetype)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { app.toast = app.t("attachments.downloadError") }
        }
        pending?.job = job
        job.start()
    }
}
