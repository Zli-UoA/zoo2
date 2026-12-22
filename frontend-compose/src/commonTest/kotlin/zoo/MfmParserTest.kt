package zoo

import kotlin.test.*

class MfmParserTest {
    @Test
    fun formattingRetainsEmbeddedFunctionsAsChildren() {
        val outer = parseInline("**before $[spin inner] after**").single()
        assertEquals("bold", outer.kind)
        assertEquals(listOf("text", "effect", "text"), parseInline(outer.value).map { it.kind })
        assertEquals("`x*y` tail", parseInline("*`x*y` tail*").single().value)
        assertEquals("outer **inner** end", parseInline("*outer **inner** end*").single().value)
        val nested = "outer $[fg.color=fff **inner**] end"
        assertEquals(Inline(nested, "bold"), parseInline("**$nested**").single())
    }

    @Test
    fun inlineLinksAcceptHttpsAndRejectJavascript() {
        assertEquals("https://example.test", parseInline("[x](https://example.test)").single().url)
        assertFalse(parseInline("[x](javascript:alert(1))").any { it.url != null })
    }

    @Test
    fun malformedInputPreservesSource() {
        for (source in listOf("$[spin unclosed", "<plain>unclosed", "`unclosed", "**unclosed")) {
            assertEquals(source, richSegments(source).joinToString("") { it.first })
            assertEquals(source, parseInline(source).joinToString("") { it.value })
        }
    }

    @Test
    fun everyTruncationOfNestedInputRemainsParseableWithoutSourceLoss() {
        val source = "$[ruby **base $[fg.color=f00 `a]b`]** reading]\n<center>x</center>"
        for (length in 0..source.length) {
            val prefix = source.take(length)
            assertEquals(prefix, richSegments(prefix).joinToString("") { it.first })
            parseInline(prefix)
        }
    }
}
