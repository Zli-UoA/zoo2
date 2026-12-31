package zoo.android

import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import zoo.Session
import zoo.android.ui.*

/** URL の文字列が変わらなくても、いったん失効した本文は再利用しない。 */
data class DocumentAccess(val id: String, val version: Long) {
    constructor(app: Session, id: String) : this(id, app.attachmentLinks.accessVersion(id))

    fun revoked(app: Session) = app.attachmentLinks.accessVersion(id) != version
    fun allowed(app: Session) = !revoked(app) && !app.attachmentLinks.isDenied(id)
}

/** 添付の PDF と HTML をアプリ内で開く。平文の添付は署名付き URL から、暗号化した添付は復号した内容から開く。 */
sealed interface DocumentSource {
    val name: String
    /** HTML は文字コードを含む元の MIME 宣言を保持する。null は PDF。 */
    val htmlType: String?
    val access: DocumentAccess?
    data class Signed(
        override val access: DocumentAccess, override val name: String, override val htmlType: String? = null,
    ) : DocumentSource {
        val attachmentId get() = access.id
    }
    class Decrypted(
        override val access: DocumentAccess, val bytes: ByteArray, override val name: String, override val htmlType: String?,
    ) : DocumentSource
    /** 暗号化した添付を取得・復号している間。ビューアーは読み込み中を出し、閉じると [job] を取り消す。 */
    class Decrypting(
        override val name: String, override val htmlType: String? = null, override val access: DocumentAccess? = null,
    ) : DocumentSource {
        var job: kotlinx.coroutines.Job? = null
        var retry by mutableStateOf<(() -> Unit)?>(null)
        var restart: (() -> Unit)? = null
    }
}

/** PDF として開く添付か（名前で判定する。中身は開くときに `%PDF-` で確かめる）。 */
fun isPdfAttachment(name: String): Boolean = name.substringAfterLast('.', "").equals("pdf", ignoreCase = true)

internal fun isPdfHeader(header: ByteArray): Boolean = header.size >= 5 && header.decodeToString(0, 5) == "%PDF-"

/**
 * [open] で開いたものを返す。開き終えたあとに呼び出し元が取り消され、`withContext` が戻り値を捨てるときも、
 * 開いたものを閉じてから取り消しを伝える（PdfRenderer とファイル記述子を残さない）。
 */
internal suspend fun <T : AutoCloseable> openClosingOnCancel(
    context: kotlin.coroutines.CoroutineContext, open: () -> T,
): T {
    val opened = java.util.concurrent.atomic.AtomicReference<T?>()
    try {
        return withContext(context) { open().also(opened::set) }
    } catch (failure: Throwable) {
        opened.getAndSet(null)?.close()
        throw failure
    }
}

/** ページの描画などの失敗だけを null にする。取り消し（拡大で描き直すときなど）は失敗として扱わず、そのまま伝える。 */
internal suspend fun <T> nullOnFailure(block: suspend () -> T): T? =
    try { block() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { null }

/**
 * 端末の [PdfRenderer] で 1 ページずつ描く。PdfRenderer は同時に 1 ページしか開けないので、描画を順に行う。
 * 描いたページは表示幅に合わせた大きさ（画素数に上限あり）で、最大 [MAX_CACHED_PAGES] 枚・[MAX_CACHED_BYTES] まで残す。
 */
internal class PdfPages(file: File) : AutoCloseable {
    private val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    private val renderer = try { PdfRenderer(descriptor) } catch (failure: Exception) { descriptor.close(); throw failure }
    private val lock = Mutex()
    private val closed = java.util.concurrent.atomic.AtomicBoolean(false)
    private var released = false
    private var cachedBytes = 0L
    private val cache = LinkedHashMap<Pair<Int, Int>, Bitmap>(8, 0.75f, true)
    val count: Int = renderer.pageCount

    /** ページの縦横比（高さ ÷ 幅）。 */
    suspend fun ratio(index: Int): Float = withRenderer {
        renderer.openPage(index).use { it.height.toFloat() / it.width.coerceAtLeast(1) }
    }

    suspend fun render(index: Int, width: Int): Bitmap {
        locked { cache[index to width] }?.let { return it }
        return withRenderer {
            renderer.openPage(index).use { page ->
                val (target, height) = pageSize(page.width, page.height, width)
                Bitmap.createBitmap(target, height, Bitmap.Config.ARGB_8888).also { bitmap ->
                    bitmap.eraseColor(android.graphics.Color.WHITE)
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                }
            }
        }.also { bitmap -> locked { if (!closed.get()) remember(index to width, bitmap) } }
    }

    /** キャッシュは枚数とバイト数の両方で抑える。古く使ったものから捨てる。 */
    private fun remember(key: Pair<Int, Int>, bitmap: Bitmap) {
        cache.put(key, bitmap)?.let { cachedBytes -= it.allocationByteCount }
        cachedBytes += bitmap.allocationByteCount
        val entries = cache.entries.iterator()
        while ((cache.size > MAX_CACHED_PAGES || cachedBytes > MAX_CACHED_BYTES) && cache.size > 1 && entries.hasNext()) {
            val eldest = entries.next()
            if (eldest.key == key) continue
            cachedBytes -= eldest.value.allocationByteCount
            entries.remove()
        }
    }

    /**
     * レンダラーを使う処理を 1 つずつ行う。閉じたあとは新しく始めない。描画中に閉じられたら、
     * そのページを閉じ終えてから（ロックを離したところで）レンダラーを解放する。
     */
    private suspend fun <T> withRenderer(block: () -> T): T = locked {
        check(!closed.get()) { "closed" }
        withContext(Dispatchers.IO + kotlinx.coroutines.NonCancellable) { block() }
    }

    private suspend inline fun <T> locked(block: () -> T): T = try { lock.withLock { block() } } finally { releaseIfClosed() }

    private fun releaseIfClosed() {
        if (!closed.get() || !lock.tryLock()) return
        try {
            if (released) return
            released = true
            cache.clear()
            cachedBytes = 0
            renderer.close()
            descriptor.close()
        } finally { lock.unlock() }
    }

    /** 画面から外すときに呼ぶ（UI スレッドから呼んでも、描画中のページを待たない）。 */
    override fun close() {
        closed.set(true)
        releaseIfClosed()
    }

    companion object {
        const val MAX_CACHED_PAGES = 6
        /** 拡大したときの描画幅の上限（等倍の表示幅ではこれより小さい）。 */
        const val MAX_PAGE_WIDTH = 3072
        /** 1 ページの画素数の上限（ARGB_8888 で 32 MiB。拡大したときだけ届く）。縦長のページは幅を縮めて収める。 */
        const val MAX_PAGE_PIXELS = 8L * 1024 * 1024
        /** ビットマップの一辺の上限。端末のテクスチャの上限（多くは 4096 以上）を超えると表示できない。 */
        const val MAX_PAGE_SIDE = 4096
        /** 拡大して描いた大きいページは 2 枚ほどしか残さない（古いものから捨てる）。 */
        const val MAX_CACHED_BYTES = 64L * 1024 * 1024

        /** 表示幅に合わせた描画の大きさ。縦横比を保ち、幅は [MAX_PAGE_WIDTH]、各辺は [MAX_PAGE_SIDE]、画素数は [MAX_PAGE_PIXELS] までにする。 */
        fun pageSize(pageWidth: Int, pageHeight: Int, width: Int): Pair<Int, Int> {
            val ratio = pageHeight.coerceAtLeast(1).toDouble() / pageWidth.coerceAtLeast(1)
            var target = width.coerceIn(1, MAX_PAGE_WIDTH)
            val byPixels = kotlin.math.sqrt(MAX_PAGE_PIXELS / ratio).toInt().coerceAtLeast(1)
            val bySide = (MAX_PAGE_SIDE / ratio).toInt().coerceAtLeast(1)
            target = minOf(target, byPixels, bySide)
            val limit = minOf(MAX_PAGE_SIDE.toLong(), MAX_PAGE_PIXELS / target).toInt().coerceAtLeast(1)
            val height = (target * ratio).toInt().coerceIn(1, limit)
            return target to height
        }
    }
}

/**
 * プレビュー用の一時ファイルの置き場所。表示中にプロセスが終わると onDispose で消せないので、
 * プロセスで最初に使うとき（起動時にも呼ぶ）に前回の残りを消す。
 */
object DocumentPreviewFiles {
    private val purged = java.util.concurrent.atomic.AtomicBoolean(false)

    fun directory(cacheDir: File): File {
        val directory = File(cacheDir, "document-preview")
        if (purged.compareAndSet(false, true)) directory.listFiles()?.forEach { it.delete() }
        directory.mkdirs()
        return directory
    }
}

/**
 * プレビューで取得した一時ファイル。画面と、画面を閉じたあとも続く保存・共有の写しが共有して持ち、
 * 全員が使い終えたときに消す（保存・共有の途中で閉じても、写し終えるまでは残す）。
 */
internal class SharedPreviewFile(val file: File) {
    // 画面が 1 人目の持ち主。
    private var holders = 1

    /** 保存・共有の前に持ち主に加わる。すでに消したあとなら false。 */
    @Synchronized fun retain(): Boolean = (holders > 0).also { if (it) holders++ }

    @Synchronized fun release() {
        if (holders == 0) return
        if (--holders == 0) file.delete()
    }
}

/**
 * [active] が false の間（アプリが裏にある、全画面の通話を出している）は描画をやめるが、取得したファイルと
 * 閲覧位置は利用者が閉じるまで保つ（復帰時に取り直さない）。
 */
@Composable
internal fun DocumentPreview(
    session: Session, attachments: AttachmentActions, source: DocumentSource, dark: Boolean, active: Boolean = true,
    /** 平文の PDF の接続先が公開の HTTPS でない（VPN の中のストレージなど）ときに、対応するアプリで開く経路。 */
    openExternally: ((DocumentSource.Signed) -> Unit)? = null,
    dismiss: () -> Unit,
) {
    fun allowed() = source.access?.allowed(session) == true
    source.htmlType?.let { type ->
        HtmlPreview(session, attachments, source, type, dark, active, ::allowed, dismiss)
        return
    }
    val context = LocalContext.current
    val currentOpenExternally by rememberUpdatedState(openExternally)
    var file by remember(source) { mutableStateOf<SharedPreviewFile?>(null) }
    // 閲覧位置（縦・拡大率・横）は文書ごとに持つ。裏に回ってビューアーを外しても、戻ったら読んでいた所から続ける。
    val list = remember(source) { androidx.compose.foundation.lazy.LazyListState() }
    val zoom = remember(source) { DocumentZoom() }
    val selectedPage = remember(source) { mutableIntStateOf(-1) }
    val horizontal = remember(source) { androidx.compose.foundation.ScrollState(0) }
    // 画面の持ち分だけ外す。保存・共有が写している間は、写し終えたときに消える。
    DisposableEffect(source) { onDispose { file?.let { held -> previewCleanup { held.release() } } } }
    suspend fun read(): PdfPages? {
        if (source is DocumentSource.Decrypting) awaitCancellation()
        try {
            val downloaded = file?.file ?: when (source) {
                is DocumentSource.Signed -> downloadPdf(session.attachmentLinks.get(source.attachmentId),
                    withContext(Dispatchers.IO) { DocumentPreviewFiles.directory(context.cacheDir) })
                is DocumentSource.Decrypted -> {
                    require(isPdfHeader(source.bytes.copyOf(minOf(source.bytes.size, 8))))
                    var temporary: File? = null
                    try {
                        withContext(Dispatchers.IO) {
                            File.createTempFile("zoo-preview-", ".pdf", DocumentPreviewFiles.directory(context.cacheDir))
                                .also { temporary = it; it.writeBytes(source.bytes) }
                        }
                    } catch (failure: Throwable) {
                        withContext(NonCancellable + Dispatchers.IO) { temporary?.delete() }
                        throw failure
                    }
                }
                is DocumentSource.Decrypting -> awaitCancellation()
            }
            // 暗号化やパスワードで開けない PDF も、取得と検査が済んでいれば共有できる。
            if (file == null) file = SharedPreviewFile(downloaded)
            return openClosingOnCancel(Dispatchers.IO) { PdfPages(downloaded) }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (source is DocumentSource.Signed && file == null && failure.isNonPublicPreviewDestination()) {
                currentOpenExternally?.invoke(source)
            }
            return null
        }
    }
    val saveKey = "pdf-save:${System.identityHashCode(source)}"
    val shareKey = "pdf-share:${System.identityHashCode(source)}"
    val save = {
        val fetched = file
        // 画面を閉じても写し終えるまでファイルを残すよう、押した時点で持ち主に加わる（閉じたあとなら取り直す）。
        val held = fetched?.takeIf { source is DocumentSource.Signed && it.retain() }
        when (source) {
            // 表示のために取得したファイルがあれば、それを保存先へ写す（取り直さない）。まだ無いときだけ署名付き URL から保存する。
            is DocumentSource.Signed -> if (held != null) session.run(saveKey) {
                try { if (allowed()) attachments.saveToDownloads(held.file, source.name, "application/pdf") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { session.toast = session.t("attachments.downloadError") }
                finally { withContext(NonCancellable + Dispatchers.IO) { held.release() } }
            } else session.attachmentLinks.download(
                zoo.obj("id" to source.attachmentId, "file_name" to source.name), save = { url, name -> if (allowed()) attachments.downloadAttachment(url, name) },
            )
            is DocumentSource.Decrypted -> session.run(saveKey) {
                try { attachments.saveToDownloads(source.bytes, source.name, "application/pdf") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { session.toast = session.t("attachments.downloadError") }
            }
            is DocumentSource.Decrypting -> Unit
        }
    }
    // 平文の PDF は取得が終わるまで共有できない（取得したファイルから写す）。復号した PDF は手元の内容から共有する。
    // 取得に失敗したとき（通信の途中で切れたなど）は、共有のときにプレビューと同じ条件（HTTPS・公開アドレス・先頭が %PDF-）で
    // 一時ファイルへ取り直して渡す。条件を満たさない接続先や、PDF でない応答（HTML のエラーページなど）は共有しない。
    // 取得と検証は済んで描画だけ失敗した PDF（パスワード付きなど）は、手元のファイルをそのまま共有する。
    val downloaded = file
    val share: () -> Unit = {
        val held = downloaded?.takeIf { it.retain() }
        session.run(shareKey) {
            try {
                when {
                    held != null -> try { if (allowed()) attachments.shareFile(held.file, source.name, "application/pdf") } finally { withContext(NonCancellable + Dispatchers.IO) { held.release() } }
                    source is DocumentSource.Decrypted -> attachments.shareFile(source.bytes, source.name, "application/pdf")
                    source is DocumentSource.Signed -> {
                        val fetched = downloadPdf(session.attachmentLinks.get(source.attachmentId),
                            withContext(Dispatchers.IO) { DocumentPreviewFiles.directory(context.cacheDir) })
                        try { if (allowed()) attachments.shareFile(fetched, source.name, "application/pdf") } finally { withContext(NonCancellable + Dispatchers.IO) { fetched.delete() } }
                    }
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { session.toast = session.t("attachments.downloadError") }
        }
    }
    val store = rememberDocumentPreview(session to source, active, load = ::read,
        release = { pages -> previewCleanup { pages.close() } }) { action ->
        when (action) {
            PreviewAction.Dismiss -> dismiss()
            PreviewAction.Save -> if (allowed() && saveKey !in session.pending) save()
            PreviewAction.Share -> if (allowed() && shareKey !in session.pending) share()
            else -> Unit
        }
    }
    val frame by store.state.collectChannelState()
    val attempt = frame.attempt
    fun dispatch(action: PreviewAction) = store.dispatch(PreviewIntent(attempt, action))
    val document = frame.content
    val canShare = downloaded != null || source is DocumentSource.Decrypted || (frame.failed && source is DocumentSource.Signed)
    if (!active) return
    DocumentViewer(
        source.name, dark,
        state = when {
            frame.failed -> DocumentViewerState.Failed
            document == null -> DocumentViewerState.Loading
            // ページがないと報告された文書は、開けないものとして失敗の画面にする。
            document.count <= 0 -> DocumentViewerState.Failed
            else -> DocumentViewerState.Ready(document.count)
        },
        ratio = { index -> document?.let { nullOnFailure { it.ratio(index) } } },
        // 描けなかったページは null を返し、ビューアーがそのページに「再試行」を出す（取り消しは失敗にしない）。
        page = { index, width -> document?.let { nullOnFailure { it.render(index, width).asImageBitmap() } } },
        save = { dispatch(PreviewAction.Save) }, retry = { dispatch(PreviewAction.Retry) },
        dismiss = { dispatch(PreviewAction.Dismiss) }, share = { dispatch(PreviewAction.Share) }, canShare = canShare,
        // 復号が終わるまでは保存するものがないので、押せないようにする。
        canSave = source !is DocumentSource.Decrypting, list = list, zoom = zoom, horizontal = horizontal, selectedPage = selectedPage,
    )
}

// 画面を閉じる処理を待たせず、既に取り消された画面のスコープにも依存しない。
internal fun previewCleanup(block: () -> Unit) {
    Dispatchers.IO.dispatch(kotlin.coroutines.EmptyCoroutineContext, Runnable(block))
}

private const val MaxDocumentBytes = 64L * 1024 * 1024

/** 平文の PDF を取得する（プレビューと共有で共通）。HTTPS の公開アドレスだけに接続し、先頭が `%PDF-` のものだけを受け付ける。 */
internal suspend fun downloadPdf(url: String, directory: File): File =
    downloadPreviewFile(url, directory, ".pdf", MaxDocumentBytes, ::isPdfHeader)
