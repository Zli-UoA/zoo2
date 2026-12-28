package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.*
import zoo.DecodedImageCache
import zoo.endpoint
import zoo.android.ui.*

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
