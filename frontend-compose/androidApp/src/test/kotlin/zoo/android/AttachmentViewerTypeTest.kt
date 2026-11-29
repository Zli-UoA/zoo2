package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals

class AttachmentViewerTypeTest {
    @Test
    fun viewerUsesTheTypeIndicatedByTheFileName() {
        assertEquals("application/pdf", attachmentViewerType("議事録.pdf", "text/html"))
        assertEquals("text/plain", attachmentViewerType("server.log", "text/plain; charset=UTF-8"))
        assertEquals("application/octet-stream", attachmentViewerType("unknown", "text/html"))
    }
}
