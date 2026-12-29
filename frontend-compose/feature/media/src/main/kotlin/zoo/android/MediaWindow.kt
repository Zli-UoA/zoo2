package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.EmptyCoroutineContext
import zoo.*
import zoo.android.ui.*

/** 画像の表示と PDF・HTML の復号は、操作したウィンドウでのみ続ける。 */
class MediaWindow(
    private val app: Session,
    private val platform: ScreenPlatform,
    val navigation: NavigationHistory,
    val attachments: AttachmentActions,
    private val searchAccess: SearchPreviewAccess,
) {
    var mediaPreview by mutableStateOf<TimelineMediaSelection?>(null)
    /** アプリ内で開いている PDF・HTML。 */
    private var previewSource by mutableStateOf<DocumentSource?>(null)
    /** 開いている PDF・HTML。復号中のものを閉じる・置き換えるときは、その取得を取り消す。 */
    var documentPreview: DocumentSource?
        get() = previewSource
        set(value) {
            (previewSource as? DocumentSource.Decrypting)?.takeIf { it !== value }?.job?.cancel()
            previewSource = value
        }

    /** 開いた暗号化添付の平文（メモリだけ。この画面の状態といっしょに、ログアウト・アカウント切替で捨てる。#945）。 */
    private val decryptedAttachments = DecryptedAttachmentCache()
    private var stopEvicting: (() -> Unit)? = null

    /**
     * 暗号化した添付を取得して復号し、開くか保存する。[preview] で PDF・HTML ならアプリ内のビューアー、それ以外は Android の対応ビューアーで開く（ハッシュが合わなければ開かない）。平文の添付ならサーバーが
     * 拒否する種類は、取得も保存もしない（Web の `receivedAttachmentView`）。
     */
    private fun openEncryptedAttachment(raw: String, preview: Boolean) {
        if (stopEvicting == null) stopEvicting = app.attachmentLinks.onRevoked { id ->
            withContext(attachmentDecryption) { decryptedAttachments.remove(id) }
        }
        openEncryptedFile(app, platform, this, decryptedAttachments, raw, preview)
    }

    var attachmentAction by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)

    fun downloadAttachment() {
        val action = attachmentAction ?: return
        attachmentAction = null
        openAttachment(action, preview = false)
    }

    fun openAttachment(action: AndroidUiAction.ActOnEntry, preview: Boolean) {
        if (closed) return
        action.item.encryptedFiles[action.value]?.let { openEncryptedAttachment(it, preview); return }
        val name = action.item.attachments.firstOrNull { it.first == action.value }?.second ?: return
        val type = action.item.attachmentTypes[action.value].orEmpty()
        if (preview && isHtmlAttachment(name, type)) {
            if ((action.item.attachmentSizes[action.value]?.toLongOrNull() ?: 0) > MaxHtmlBytes) {
                app.toast = app.t("attachments.previewLimit")
            } else {
                documentPreview = DocumentSource.Signed(DocumentAccess(app, action.value), name, type)
            }
            return
        }
        if (preview && (isPdfAttachment(name) || action.value in action.item.pdfAttachments)) {
            documentPreview = DocumentSource.Signed(DocumentAccess(app, action.value), name)
            return
        }
        fetchAttachment(action.value, name, type, preview)
    }

    /**
     * アプリ内のビューアーが接続先（VPN の中のストレージなど、公開の HTTPS でないもの）を断った PDF を、
     * ほかの添付と同じ経路（署名付き URL から取得して、対応するアプリに渡す）で開く。
     */
    internal fun openPdfExternally(source: DocumentSource.Signed) {
        if (documentPreview !== source || !source.access.allowed(app)) return
        documentPreview = null
        fetchAttachment(source.attachmentId, source.name, "application/pdf", preview = true)
    }

    private var closed = false
    private var generation by mutableStateOf(0L)

    internal fun fileVisit(access: DocumentAccess, requireSameNetwork: Boolean = true): () -> Boolean {
        val visit = navigation.visitId
        val window = generation
        val network = app.networkRevision
        return {
            window == generation && !closed && app.scope.isActive && visit == navigation.visitId &&
                (!requireSameNetwork || network == app.networkRevision) && !access.revoked(app)
        }
    }

    private class AttachmentSave(val current: () -> Boolean, val job: Job)

    private val savingAttachments = mutableMapOf<String, AttachmentSave>()

    internal fun attachmentJob(
        access: DocumentAccess, preview: Boolean, current: () -> Boolean,
        operation: suspend CoroutineScope.() -> Unit,
    ): Job? {
        if (preview) return app.scope.launch(start = CoroutineStart.LAZY, block = operation)
        if (!current()) return null
        savingAttachments[access.id]?.let { active ->
            if (active.current() && !active.job.isCompleted) return null
            active.job.cancel()
        }
        val job = app.scope.launch(start = CoroutineStart.LAZY) {
            val saving = coroutineContext.job
            val stopOnExit = launch(start = CoroutineStart.UNDISPATCHED) {
                snapshotFlow { current() }.first { !it }
                saving.cancel()
            }
            try {
                if (current()) operation()
            } finally {
                stopOnExit.cancel()
                if (savingAttachments[access.id]?.job === saving) savingAttachments.remove(access.id)
            }
        }
        savingAttachments[access.id] = AttachmentSave(current, job)
        return job
    }

    internal suspend fun awaitAttachmentWindow(preview: Boolean, current: () -> Boolean): Boolean {
        // 保存先を選ぶ前にアプリが隠れた場合は、前面に戻るまで待つ。
        if (!preview) snapshotFlow { !current() || app.env.visible }.first { it }
        return current() && app.env.visible
    }

    private fun fetchAttachment(id: String, name: String, declared: String, preview: Boolean) {
        val access = DocumentAccess(app, id)
        val current = fileVisit(access, requireSameNetwork = preview)
        attachmentJob(access, preview, current) {
            try {
                DisplayRead {
                    val link = app.attachmentLinks.get(id)
                    withContext(app.platform.dataDispatcher ?: EmptyCoroutineContext) { app.api.getBytes(link) }
                }.collect(current) { bytes, _ ->
                    if (!awaitAttachmentWindow(preview, current) || !access.allowed(app)) return@collect
                    if (preview) {
                        attachments.previewFile(bytes, name, attachmentViewerType(name, declared))
                    } else {
                        attachments.saveFile(bytes, name, attachmentType(name, declared) ?: "application/octet-stream")
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (current() && (!preview || app.env.visible)) app.toast = app.t(if (preview) "attachments.loadError" else "attachments.downloadError")
            }
        }?.start()
    }

    internal fun dismissDeniedVideo(selection: TimelineMediaSelection) {
        if (mediaPreview !== selection) return
        mediaPreview = null
        platform.toast(app.t("android.media.video") + " — " + app.t("android.media.previewFailed"))
    }

    internal fun canKeepMediaPreview(selection: TimelineMediaSelection) =
        selection.searchTarget == null || searchAccess.canKeepMediaPreview(selection)

    internal fun dismissUnavailableSearchPreview(selection: TimelineMediaSelection, message: LinkedMessageState) {
        if (mediaPreview == selection && searchAccess.unavailable(selection, message)) mediaPreview = null
    }

    fun close() {
        closed = true
        closePreviews()
        val stop = stopEvicting ?: return
        stop()
        stopEvicting = null
        app.scope.launch(attachmentDecryption) { decryptedAttachments.clear() }
    }

    fun closePreviews() {
        generation++
        val saves = savingAttachments.values.toList()
        savingAttachments.clear()
        saves.forEach { it.job.cancel() }
        mediaPreview = null
        documentPreview = null
    }
}
