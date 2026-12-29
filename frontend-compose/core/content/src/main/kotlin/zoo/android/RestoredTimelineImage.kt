package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import zoo.DecodedImageCache
import zoo.endpoint
import zoo.android.ui.*

fun restoredTimelineImage(base: String, decoded: DecodedImageCache?, media: TimelineMedia): ImageBitmap? {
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
