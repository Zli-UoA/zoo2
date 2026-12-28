package zoo.android

import android.graphics.BitmapFactory
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.layout.*
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleResumeEffect
import zoo.isPublicPreviewAddress
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import zoo.ApiException
import zoo.AttachmentImageLinks
import zoo.DecodedImageCache
import zoo.endpoint
import zoo.Session
import zoo.android.ui.*

internal fun cachedTimelineImage(session: Session, media: TimelineMedia): ImageBitmap? {
    val thumbnail = media.thumbnailUrl.takeIf { media.useThumbnail }
    thumbnail?.let { session.cachedImageBitmap(it, includeRestoredPreview = media.useThumbnail) }?.let { return it }
    val publicUrl = media.previewUrl ?: media.url
    publicUrl?.let { session.cachedImageBitmap(it, includeRestoredPreview = media.useThumbnail) }?.let { return it }
    media.url?.takeUnless { it == publicUrl }?.let { session.cachedImageBitmap(it, includeRestoredPreview = media.useThumbnail) }?.let { return it }
    val id = media.attachmentId ?: return null
    if (session.attachmentLinks.isDenied(id)) return null
    if (media.useThumbnail) {
        session.cachedImageBitmap("", signedAttachment = true, cacheKey = "$id:thumbnail")?.let { return it }
    }
    return session.cachedImageBitmap("", signedAttachment = true, cacheKey = "$id:original", includeRestoredPreview = media.useThumbnail)
}

internal fun restoredTimelineImage(base: String, decoded: DecodedImageCache?, media: TimelineMedia): ImageBitmap? {
    if (decoded == null) return null
    val thumbnail = media.thumbnailUrl.takeIf { media.useThumbnail }
    for (url in listOfNotNull(thumbnail, media.previewUrl, media.url)) {
        val key = if (url.startsWith('/')) endpoint(base, url) else url
        decoded.getIfPresent(key)?.let { return it }
        decoded.getRestoredPreviewIfPresent(key)?.let { return it }
    }
    val id = media.attachmentId ?: return null
    val variants = if (media.useThumbnail) listOf("thumbnail", "original") else listOf("original", "thumbnail")
    return variants.firstNotNullOfOrNull { decoded.getRestoredPreviewIfPresent(DecodedImageCache.attachmentKey(0, "$id:$it")) }
}

internal suspend fun cachedHomeImage(
    base: String, cache: AndroidImageCache, media: TimelineMedia, decoded: DecodedImageCache? = null,
): ImageBitmap? = withContext(Dispatchers.IO) {
    suspend fun read(key: String, bytes: suspend () -> ByteArray?): ImageBitmap? {
        suspend fun decode(): ImageBitmap = withContext(Dispatchers.IO) {
            val image = bytes() ?: throw IOException("Image is not cached")
            decodeOrientedBitmap(image, maxEdge = 1024).asImageBitmap()
        }
        return try {
            if (decoded == null) decode() else decoded.restoredPreview(key) { decode() }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }
    media.attachmentId?.let { id ->
        val variants = if (media.useThumbnail) listOf("thumbnail", "original") else listOf("original", "thumbnail")
        for (variant in variants) {
            val key = "$id:$variant"
            // The signed-in cache verifies access against a per-attachment version before using this preview.
            read(DecodedImageCache.attachmentKey(0, key)) { cache.cachedAttachmentPreview(key) }?.let { return@withContext it }
        }
    }
    val urls = (listOfNotNull(media.thumbnailUrl.takeIf { media.useThumbnail }, media.previewUrl, media.url, media.thumbnailUrl) +
        media.cachedPublicUrls).distinct()
    for (url in urls) {
        val source = normalizedImageSource(base, url)?.toString() ?: continue
        val key = media.attachmentId?.let {
            DecodedImageCache.attachmentKey(0, "$it:${if (media.useThumbnail) "thumbnail" else "original"}")
        } ?: if (url.startsWith('/')) endpoint(base, url) else url
        read(key) { cache.cachedPublicImage(source, limit = 20 * 1024 * 1024) }?.let { return@withContext it }
    }
    null
}

internal suspend fun timelineImage(
    session: Session,
    media: TimelineMedia,
    retry: Boolean = false,
    onCached: ((ImageBitmap) -> Unit)? = null,
): ImageBitmap? {
    suspend fun load(url: String): ImageBitmap? = try {
        session.imageBitmap(url, retry = retry)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    val publicUrl = media.previewUrl ?: media.url
    val thumbnailUrl = media.thumbnailUrl
    if (publicUrl != null || thumbnailUrl != null) {
        if (media.useThumbnail) thumbnailUrl?.let { load(it) }?.let { return it }
        val original = publicUrl?.let { load(it) }
        if (original == null && onCached != null && !media.useThumbnail) {
            thumbnailUrl?.let { load(it) }?.let(onCached)
        }
        return original
    }
    val id = media.attachmentId ?: return null
    return coroutineScope {
        val access = session.attachmentLinks
        val previewVersion = access.accessVersion(id)
        fun canUseCached(): Boolean = !access.isDenied(id) && access.accessVersion(id) == previewVersion
        fun canConfirm(): Boolean = session.env.online && session.env.visible

        // 直近（AttachmentLinks.RECONFIRM_AFTER_MILLIS 以内）に確かめた添付は、オンライン・表示中なら、スクロールで
        // 再マウントしても `/url` を呼び直さない（#945）。再試行・確認の失敗のあとの確認と、オフラインでの再表示
        // （再接続を待って確かめる）は、必ず取り直す。
        suspend fun verify(
            force: Boolean = retry || !canConfirm() || !access.recentlyConfirmed(id),
        ): Result<AttachmentImageLinks> {
            if (force) snapshotFlow { canConfirm() }.first { it }
            return try {
                Result.success(access.getLinks(id, force = force))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                Result.failure(failure)
            }
        }
        val verification = async { verify() }

        var cachedThumbnail: ImageBitmap? = null
        val cached = if (onCached != null && !retry && canUseCached()) {
            suspend fun decode(key: String): ImageBitmap? = try {
                session.cachedAttachmentBitmap(key)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            val memory = cachedTimelineImage(session, media)
            val thumbnail = if (memory == null && media.useThumbnail) decode("$id:thumbnail") else null
            val preferred = (memory ?: thumbnail ?: decode("$id:original"))?.takeIf { canUseCached() }
            if (preferred == null && !media.useThumbnail) {
                cachedThumbnail = (session.cachedImageBitmap("", signedAttachment = true, cacheKey = "$id:thumbnail")
                    ?: decode("$id:thumbnail")).takeIf { canUseCached() }
            }
            (preferred ?: cachedThumbnail)?.let(onCached)
            preferred
        } else null

        var result = verification.await()
        var retryDelay = 5_000L
        while ((cached != null || cachedThumbnail != null) && canUseCached() &&
            (result.exceptionOrNull() as? Exception)?.isTemporaryImageFailure() == true
        ) {
            withTimeoutOrNull(retryDelay) { snapshotFlow { canConfirm() }.first { !it } }
            result = verify(force = true)
            retryDelay = (retryDelay * 2).coerceAtMost(60_000L)
        }
        val links = result.getOrNull()
            ?: access.cachedLinks(id)?.takeIf { !access.isDenied(id) && access.accessVersion(id) != previewVersion }
            ?: return@coroutineScope cached?.takeIf { canUseCached() }
        if (cached != null && canUseCached()) return@coroutineScope cached

        suspend fun loadAttachment(url: String, variant: String): ImageBitmap? = try {
            session.imageBitmap(url, signedAttachment = true, retry = retry, cacheKey = "$id:$variant")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }

        if (media.useThumbnail) links.thumbnail?.let { loadAttachment(it, "thumbnail") }?.let { return@coroutineScope it }
        val original = loadAttachment(links.original, "original")
        if (original == null && onCached != null && !media.useThumbnail && cachedThumbnail == null) {
            links.thumbnail?.let { loadAttachment(it, "thumbnail") }
                ?.takeUnless { access.isDenied(id) }?.let(onCached)
        }
        original
    }
}

internal fun requestTimelineImageExport(
    session: Session, attachments: AndroidPlatform.Attachments, item: TimelineMedia, action: ImageExport, allowed: () -> Boolean,
) {
    session.run("image-export:$action:${item.key}") {
        exportTimelineImage(session, attachments, item, action, allowed)
    }
}

// 表示と同じキャッシュキーで画像本体を取り出す。署名付き URL を共有先に渡さない。
internal suspend fun exportTimelineImage(
    session: Session, attachments: AndroidPlatform.Attachments, item: TimelineMedia, action: ImageExport, allowed: () -> Boolean,
) {
    try {
        val id = item.attachmentId
        fun canExport() = allowed() && id?.let(session.attachmentLinks::isDenied) != true
        check(canExport())
        val url = item.previewUrl ?: item.url
        val bytes = if (url != null) session.image(url) else {
            val link = session.attachmentLinks.get(requireNotNull(id), force = true)
            session.image(link, signedAttachment = true, cacheKey = "$id:original")
        }
        val type = withContext(Dispatchers.IO) {
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            require(options.outWidth > 0 && options.outHeight > 0)
            requireNotNull(options.outMimeType).also { require(it.startsWith("image/")) }
        }
        val extension = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(type)
        val name = item.name.substringBeforeLast('.').ifBlank { "image" } + (extension?.let { ".$it" } ?: "")
        check(canExport())
        when (action) {
            ImageExport.Save -> attachments.saveToDownloads(bytes, name, type)
            ImageExport.Share -> attachments.shareFile(bytes, name, type)
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        attachments.toast(session.t("attachments.downloadError"))
    }
}

private fun Exception.isTemporaryImageFailure(): Boolean = when (this) {
    is ApiException -> status == 429 || status in 500..599
    is ImageHttpFailure -> status == 429 || status in 500..599
    is IOException -> true
    else -> false
}

// Activity の再作成では表示中の動画を消さず、プロセスの初回だけ前回の残りを回収する。
internal class VideoPreviewFiles {
    private var initialized = false

    @Synchronized
    fun directory(cacheDir: File): File {
        if (!initialized) {
            clear(cacheDir)
            initialized = true
        }
        return File(cacheDir, "video-preview").apply { mkdirs() }
    }

    @Synchronized
    fun clear(cacheDir: File) {
        File(cacheDir, "video-preview").listFiles()?.forEach { it.delete() }
        // 旧版でキャッシュ直下に作った動画も対象にする。
        cacheDir.listFiles()?.forEach {
            if (it.name.startsWith("zoo-preview-") && it.name.endsWith(".video") && it.isFile) it.delete()
        }
    }
}

internal val videoPreviewFiles = VideoPreviewFiles()

/** ファイルは閲覧中だけ所有する。VideoView は復帰ごとに作り直す。 */
internal class PreviewPlayback(private val remove: (File) -> Unit = { it.delete() }) {
    private var file: File? = null
    private var player: VideoView? = null
    private var position = 0
    private var play = true

    suspend fun open(resolve: suspend () -> String, download: suspend (String) -> File): File {
        // ファイルが手元にあっても、添付の閲覧権限を確かめるまで再生に渡さない。
        val url = try {
            resolve()
        } catch (failure: ApiException) {
            if (failure.status in setOf(401, 403, 404, 410)) close()
            throw failure
        }
        currentCoroutineContext().ensureActive()
        val saved = file
        if (saved != null && withContext(Dispatchers.IO) { saved.isFile }) return saved
        val downloaded = download(url)
        try {
            currentCoroutineContext().ensureActive()
            file = downloaded
            return downloaded
        } catch (cancelled: CancellationException) {
            remove(downloaded)
            throw cancelled
        }
    }

    fun prepared(view: VideoView) {
        player = view
        if (position > 0) view.seekTo(position)
        if (play) view.start()
    }

    fun pause() {
        val view = player ?: return
        position = view.currentPosition
        play = view.isPlaying
        view.pause()
        player = null
    }

    fun close() {
        player?.stopPlayback()
        player = null
        file?.let(remove)
        file = null
    }
}

@Composable
internal fun TimelineVideoPreview(
    session: Session, media: TimelineMedia, colors: AndroidColors, dismiss: () -> Unit,
    visible: Boolean = session.env.visible, openOriginal: () -> Unit,
) {
    val context = LocalContext.current
    val playback = remember(session, media) { PreviewPlayback { file -> previewCleanup { file.delete() } } }
    DisposableEffect(playback) { onDispose { playback.close() } }
    var foreground by remember(playback) { mutableStateOf<Any?>(null) }
    LifecycleResumeEffect(playback) {
        foreground = Any()
        onPauseOrDispose {
            // ON_STOP の再構成を待つと、Surface が先に破棄されて再生位置を読めなくなる。
            foreground = null
            playback.pause()
        }
    }
    val visit = foreground
    val store = rememberDocumentPreview(playback, visible && visit != null, revalidate = true, load = {
        playback.open(resolve = {
            media.attachmentId?.let { session.attachmentLinks.getAfterResume(it) } ?: requireNotNull(media.url)
        }) { url ->
            val directory = withContext(Dispatchers.IO) { videoPreviewFiles.directory(context.cacheDir) }
            downloadPreviewFile(url, directory, ".video", MaxVideoBytes, ::supportedVideoContainer)
        }
    }) { action ->
        when (action) {
            PreviewAction.Dismiss -> dismiss()
            PreviewAction.OpenOriginal -> openOriginal()
            else -> Unit
        }
    }
    val frame by store.state.collectChannelState()
    if (visit == null || !visible || !frame.visible) return
    val attempt = frame.attempt
    fun dispatch(action: PreviewAction) = store.dispatch(PreviewIntent(attempt, action))
    ZooDialog(
        colors,
        onDismissRequest = { dispatch(PreviewAction.Dismiss) },
        title = { Text(media.name, color = colors.foreground) },
        text = {
            Box(Modifier.fillMaxWidth().heightIn(min = 80.dp, max = 340.dp), contentAlignment = Alignment.Center) {
                val file = frame.content
                when {
                    frame.failed -> Text(session.t("android.media.previewFailed"), color = colors.foreground)
                    file != null -> AndroidView(
                        factory = { ctx ->
                            VideoView(ctx).apply {
                                val controls = MediaController(ctx)
                                controls.setAnchorView(this)
                                setMediaController(controls)
                                setOnErrorListener { _, _, _ -> dispatch(PreviewAction.RenderFailed); true }
                                setOnPreparedListener {
                                    if (foreground === visit && store.state.value.attempt == attempt && session.env.visible) playback.prepared(this)
                                }
                                setVideoPath(file.absolutePath)
                            }
                        },
                        modifier = Modifier.fillMaxWidth().height(220.dp),
                        onRelease = {
                            it.setOnPreparedListener(null)
                            it.setOnErrorListener(null)
                            it.stopPlayback()
                        },
                    )
                    else -> CircularProgressIndicator(color = colors.accent)
                }
            }
        },
        confirmButton = { DialogAction(session.t("common.close"), UiIcon.Close) { dispatch(PreviewAction.Dismiss) } },
        dismissButton = { DialogAction(session.t("attachments.openOriginal"), UiIcon.External) { dispatch(PreviewAction.OpenOriginal) } },
    )
}

private const val MaxVideoBytes = 64L * 1024 * 1024
/**
 * 接続先の条件を外して取る（テストで手元の HTTP のサーバーから取るときだけ使う。アプリの経路は [previewVideoClient]）。
 * リダイレクトは [downloadPreviewFile] で 1 回ずつ確かめるので、ここでは追わない。
 */
private val attachmentFileClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .callTimeout(90, TimeUnit.SECONDS)
    .build()

private val previewVideoClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .callTimeout(90, TimeUnit.SECONDS)
    .dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            val addresses = Dns.SYSTEM.lookup(hostname)
            if (addresses.isEmpty() || !addresses.all(::isPublicPreviewAddress)) {
                throw NonPublicPreviewDestination("Video host must resolve to public addresses")
            }
            return addresses
        }
    }).build()

/**
 * プレビューの取得を、接続先が公開の HTTPS でない（HTTP・IP アドレスの直接指定・内部のアドレスに解決される名前）ために断った。
 * VPN の中のストレージなど、端末からは開ける接続先もあるので、呼び出し元は対応するアプリで開く経路に切り替えてよい。
 */
internal class NonPublicPreviewDestination(message: String) : UnknownHostException(message)

internal fun Throwable.isNonPublicPreviewDestination(): Boolean =
    generateSequence(this) { it.cause }.any { it is NonPublicPreviewDestination }

/**
 * Download to an app-private bounded file so the platform player (or PDF renderer) never follows a remote redirect.
 * [accept] checks the first 12 bytes, so only the expected kind of file is opened.
 * [publicOnly] = false skips the HTTPS / public-host check; only tests use it (against a local HTTP server).
 */
internal suspend fun downloadPreviewFile(
    rawUrl: String, cacheDir: File, suffix: String, maxBytes: Long, accept: (ByteArray) -> Boolean,
    publicOnly: Boolean = true,
): File =
    suspendCancellableCoroutine { continuation ->
        val url = rawUrl.toHttpUrl()
        val active = AtomicReference<Call?>()
        continuation.invokeOnCancellation { active.get()?.cancel() }
        fun start(target: HttpUrl, depth: Int) {
            if (!continuation.isActive) return
            if (target.username.isNotEmpty() || target.password.isNotEmpty() || depth >= 6) {
                continuation.resumeWithException(IOException("Invalid preview destination"))
                return
            }
            if (publicOnly && (!target.isHttps || target.host.none { it in 'a'..'z' } || ':' in target.host)) {
                continuation.resumeWithException(NonPublicPreviewDestination("Preview destination must be a public HTTPS host"))
                return
            }
            val call = (if (publicOnly) previewVideoClient else attachmentFileClient).newCall(Request.Builder().url(target).build())
            active.set(call)
            if (!continuation.isActive) call.cancel()
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (continuation.isActive) continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        var partial: File? = null
                        try {
                            if (response.isRedirect) {
                                val next = response.header("Location")?.let(target::resolve) ?: error("Missing preview redirect")
                                start(next, depth + 1)
                                return
                            }
                            require(response.isSuccessful)
                            val body = requireNotNull(response.body)
                            require(body.contentLength() <= maxBytes)
                            val file = File.createTempFile("zoo-preview-", suffix, cacheDir)
                            partial = file
                            var bytes = 0L
                            body.byteStream().use { input ->
                                file.outputStream().buffered().use { output ->
                                    val buffer = ByteArray(32 * 1024)
                                    while (continuation.isActive) {
                                        val count = input.read(buffer)
                                        if (count < 0) break
                                        bytes += count
                                        require(bytes <= maxBytes)
                                        output.write(buffer, 0, count)
                                    }
                                }
                            }
                            if (continuation.isActive && bytes > 0) {
                                val header = file.inputStream().buffered().use { stream ->
                                    ByteArray(12) { stream.read().toByte() }
                                }
                                require(accept(header))
                                continuation.resume(file) { _, unused, _ -> unused.delete() }
                                partial = null
                            } else if (continuation.isActive) error("Empty preview")
                        } catch (e: Exception) {
                            // 呼び出し元へ失敗を返す前に、途中のファイルを消す（返したあとに消すと、呼び出し元から一時的に見える）。
                            partial?.delete()
                            partial = null
                            if (continuation.isActive) continuation.resumeWithException(e)
                        } finally {
                            partial?.delete()
                        }
                    }
                }
            })
        }
        start(url, 0)
    }


internal fun supportedVideoContainer(header: ByteArray): Boolean =
    header.size >= 8 && (
        header.decodeToString(4, 8) == "ftyp" ||
            header.decodeToString(0, 4) == "OggS" ||
            header[0] == 0x1a.toByte() && header[1] == 0x45.toByte() &&
            header[2] == 0xdf.toByte() && header[3] == 0xa3.toByte()
        )
