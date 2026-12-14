package zoo.android

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AttachmentViewerTypeTest {
    @Test
    fun viewerUsesTheTypeIndicatedByTheFileName() {
        assertEquals("application/pdf", attachmentViewerType("議事録.pdf", "text/html"))
        assertEquals("text/plain", attachmentViewerType("server.log", "text/plain; charset=UTF-8"))
        assertEquals("text/plain", attachmentViewerType("README", "text/plain; charset=UTF-8"))
        assertEquals("text/csv", attachmentViewerType("売上一覧", "text/csv; charset=UTF-8"))
        assertEquals("application/octet-stream", attachmentViewerType("unknown", "application/x-executable"))
        assertEquals("application/octet-stream", attachmentViewerType("請求書", "text/html"))
        assertEquals("application/octet-stream", attachmentViewerType("report.htm", "application/xhtml+xml"))
        assertEquals("application/octet-stream", attachmentViewerType("図", "image/svg+xml"))
        // 拡張子があれば、アプリ内では描かない SVG・TIFF も正しい型で外部のビューアーへ渡す。
        assertEquals("image/svg+xml", attachmentViewerType("図.svg", "image/svg+xml"))
        assertEquals("image/tiff", attachmentViewerType("scan.tiff", "image/x-tiff"))
        assertEquals("image/tiff", attachmentViewerType("scan", "image/x-tiff"))
        assertEquals("application/octet-stream", attachmentViewerType("blocked.exe", "text/plain"))
    }

    @Test
    fun legacyPreviewCleanupKeepsAccountDirectories() {
        val root = Files.createTempDirectory("preview-files").toFile()
        try {
            val legacy = root.resolve("legacy.pdf").apply { writeText("legacy") }
            val staged = root.resolve("account").apply { mkdir() }.resolve("current.pdf")
                .apply { writeText("current") }
            deleteLegacyPreviewFiles(root)
            assertFalse(legacy.exists())
            assertTrue(staged.isFile)
        } finally {
            root.deleteRecursively()
        }
    }
}
