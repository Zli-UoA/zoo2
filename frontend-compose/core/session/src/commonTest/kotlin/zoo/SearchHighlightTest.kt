package zoo

import kotlin.test.Test
import kotlin.test.assertEquals

class SearchHighlightTest {
    private fun hit(text: String) = HighlightSegment(text, true)

    private fun plain(text: String) = HighlightSegment(text, false)

    @Test
    fun marksEveryHitCaseInsensitively() {
        assertEquals(
            listOf(hit("Rust"), plain(" と "), hit("rust"), plain(" と "), hit("RUST")),
            highlightSegments("Rust と rust と RUST", listOf("rust")),
        )
        assertEquals(listOf(hit("Ärger")), highlightSegments("Ärger", listOf("ärger")))
    }

    @Test
    fun returnsTheTextUnchangedWithoutTermsOrHits() {
        assertEquals(listOf(plain("本文")), highlightSegments("本文", emptyList()))
        assertEquals(listOf(plain("本文")), highlightSegments("本文", listOf("なし")))
    }
}
