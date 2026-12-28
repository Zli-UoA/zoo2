package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

fun attachmentViewerType(name: String, declared: String): String {
    val extension = name.trimEnd { it == '.' || it.isWhitespace() }.substringAfterLast('.', "").lowercase()
    // SVG・TIFF はアプリ内では描かず、対応する外部のビューアーへ正しい型で渡す。
    val inferred = when (extension) {
        "log" -> "text/plain"
        "svg" -> "image/svg+xml"
        "tif", "tiff" -> "image/tiff"
        else -> attachmentType(name, "")
    }
    val unknown = "application/octet-stream"
    if (inferred != unknown) return inferred ?: unknown
    val validated = attachmentType(name, declared) ?: return unknown
    return (if (validated == "image/x-tiff") "image/tiff" else validated).takeIf { it in extensionlessViewerTypes } ?: unknown
}

private val extensionlessViewerTypes = setOf(
    "text/plain", "text/csv", "application/pdf",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif", "image/tiff",
    "audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/flac",
    "video/mp4", "video/webm", "video/quicktime",
)
