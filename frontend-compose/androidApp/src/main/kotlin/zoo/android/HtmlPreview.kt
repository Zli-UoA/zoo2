package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import zoo.Session
import zoo.android.ui.HtmlPage
import zoo.android.ui.HtmlViewer

private class HtmlDisplay(val source: String, val encoded: String)

@Composable
internal fun HtmlPreview(
    session: Session, attachments: AndroidPlatform.Attachments, source: DocumentSource,
    type: String, dark: Boolean, active: Boolean, allowed: () -> Boolean, dismiss: () -> Unit,
) {
    var original by remember(session, source) { mutableStateOf<ByteArray?>(null) }
    val pageScroll = remember(source) { android.graphics.Point() }
    val store = rememberDocumentPreview(session to source, active, load = {
        if (source is DocumentSource.Decrypting) awaitCancellation()
        withTimeoutOrNull(15_000) {
            val bytes = original ?: when (source) {
                is DocumentSource.Decrypted -> source.bytes
                is DocumentSource.Signed -> session.api.getBytes(session.attachmentLinks.get(source.attachmentId), MaxHtmlBytes)
                is DocumentSource.Decrypting -> awaitCancellation()
            }
            ensureActive()
            original = bytes
            withContext(Dispatchers.Default) {
                val page = htmlDocument(bytes, type) { ensureActive() }
                HtmlDisplay(page.source, java.util.Base64.getEncoder().encodeToString(page.rendered.encodeToByteArray()))
            }
        }
    }) { action ->
        if (action == PreviewAction.Dismiss) dismiss()
        if (action == PreviewAction.RetryDecryption) (source as? DocumentSource.Decrypting)?.retry?.invoke()
        if (action == PreviewAction.Save || action == PreviewAction.Share) {
            val bytes = original ?: return@rememberDocumentPreview
            session.run("html-export:$action:${System.identityHashCode(source)}") {
                try {
                    if (!allowed()) return@run
                    if (action == PreviewAction.Share) attachments.shareFile(bytes, source.name, "text/html")
                    else attachments.saveToDownloads(bytes, source.name, "text/html")
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { session.toast = session.t("attachments.downloadError") }
            }
        }
    }
    val frame by store.state.collectChannelState()
    val attempt = frame.attempt
    fun dispatch(action: PreviewAction) = store.dispatch(PreviewIntent(attempt, action))
    val page = frame.content
    val retryFetch = (source as? DocumentSource.Decrypting)?.retry
    HtmlViewer(source.name, dark, page?.source, frame.failed || retryFetch != null, original != null,
        { dispatch(PreviewAction.Dismiss) }, { dispatch(PreviewAction.Share) }, { dispatch(PreviewAction.Save) },
        retry = { dispatch(if (retryFetch != null) PreviewAction.RetryDecryption else PreviewAction.Retry) }, active = active) {
        if (page != null) key(attempt) { HtmlPage(page.encoded, pageScroll) { dispatch(PreviewAction.RenderFailed) } }
    }
}
