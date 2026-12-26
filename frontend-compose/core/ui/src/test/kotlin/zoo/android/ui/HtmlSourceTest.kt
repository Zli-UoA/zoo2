package zoo.android.ui

import kotlin.test.*

class HtmlSourceTest {
    @Test fun preservesLinesAcrossChunksAndSplitsOnlyOversizedLines() {
        val lines = listOf("a".repeat(2047), "<p>本文</p>", "", "b".repeat(2040), "末尾")
        val chunks = htmlSourceChunks(lines.joinToString("\r\n"))
        assertEquals(lines, chunks.flatMap { it.lines() })
        val long = "x".repeat(2047) + "🐘終"
        assertEquals(listOf("x".repeat(2047), "🐘終"), htmlSourceChunks(long))
    }
}
