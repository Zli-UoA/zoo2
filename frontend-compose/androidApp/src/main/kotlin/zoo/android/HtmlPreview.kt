package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import zoo.Session
import zoo.android.ui.HtmlPage
import zoo.android.ui.HtmlViewer

@Composable
internal fun HtmlPreview(
    session: Session, attachments: AndroidPlatform.Attachments, source: DocumentSource,
    type: String, dark: Boolean, active: Boolean, dismiss: () -> Unit,
) {
    var original by remember(source) { mutableStateOf<ByteArray?>(null) }
    var document by remember(source) { mutableStateOf<HtmlDocument?>(null) }
    var failed by remember(source) { mutableStateOf(false) }
    var attempt by remember(source) { mutableIntStateOf(0) }
    LaunchedEffect(source, attempt) {
        if (source is DocumentSource.Decrypting) return@LaunchedEffect
        failed = false
        document = nullOnFailure {
            withTimeoutOrNull(15_000) {
                val bytes = original ?: when (source) {
                    is DocumentSource.Decrypted -> source.bytes
                    is DocumentSource.Signed -> session.api.getBytes(session.attachmentLinks.get(source.attachmentId), MaxHtmlBytes)
                    is DocumentSource.Decrypting -> return@withTimeoutOrNull null
                }
                original = bytes
                // withTimeoutOrNull の期限と、ビューアーを閉じたときの取り消しを同期処理にも伝える。
                withContext(Dispatchers.Default) { htmlDocument(bytes, type) { ensureActive() } }
            }
        }
        failed = document == null
    }
    val pageScroll = remember(source) { android.graphics.Point() }
    fun export(share: Boolean) {
        val bytes = original ?: return
        session.run {
            try {
                if (share) attachments.shareFile(bytes, source.name, "text/html")
                else attachments.saveToDownloads(bytes, source.name, "text/html")
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { session.toast = session.t("attachments.downloadError") }
        }
    }
    val page = document
    val retryFetch = (source as? DocumentSource.Decrypting)?.retry
    HtmlViewer(source.name, dark, page?.source, failed || retryFetch != null, original != null, dismiss,
        { export(true) }, { export(false) }, retry = retryFetch ?: { attempt += 1 }, active = active) {
        if (page != null) HtmlPage(page.rendered, pageScroll) { failed = true }
    }
}
