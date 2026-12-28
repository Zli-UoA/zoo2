package zoo.android

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AttachmentViewerTypeTest {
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
