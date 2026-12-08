package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class MfmKtAdapterTest {
    @Test
    fun adaptsUpstreamInlineNodes() {
        val url = "https://example.test/docs"
        assertEquals(Inline("bold", "bold"), parseStandardMfm("**bold**", "bold"))
        assertEquals(Inline("$[tada tada]", "effect"), parseStandardMfm("***tada***", "tada"))
        assertEquals(Inline("$[fg.color=F0A body]", "effect"), parseStandardMfm("$[fg.color=F0A body]", "body"))
        assertEquals(Inline("docs", "link", url), parseStandardMfm("?[docs]($url)", "docs"))
        assertEquals(Inline(url, "link", url, bare = true), parseStandardMfm(url))
        assertEquals(Inline("x*y", "code"), parseStandardMfm("`x*y`"))
        assertEquals(Inline("@alice", "mention"), parseStandardMfm("@alice"))
        assertEquals(Inline(":party:", "emoji"), parseStandardMfm(":party:"))
    }

    @Test
    fun returnsNoTokenWhenUpstreamOnlyConsumesPartOfTheZooSpan() {
        assertNull(parseStandardMfm("@first.last"))
        assertNull(parseStandardMfm("**bold**suffix", "bold"))
    }
}
