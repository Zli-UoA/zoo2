package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ComposerHighlightTest {
    private fun kinds(text: String, kind: ComposerHighlightKind) =
        composerHighlights(text).filter { it.kind == kind }.map { text.substring(it.start, it.end) }

    @Test fun boldKeepsTheMarkersAndStylesTheBody() {
        assertEquals(listOf("太字"), kinds("a **太字** b", ComposerHighlightKind.Bold))
        assertEquals(listOf("**", "**"), kinds("a **太字** b", ComposerHighlightKind.Marker))
    }

    @Test fun unclosedMarkersAreNotDecorated() {
        assertTrue(composerHighlights("**太字").isEmpty())
        assertTrue(composerHighlights("**").isEmpty())
        assertTrue(composerHighlights("`code").isEmpty())
        assertTrue(composerHighlights("```\ncode").isEmpty())
    }

    @Test fun italicTagAndAsciiAsterisk() {
        assertEquals(listOf("斜体"), kinds("<i>斜体</i>", ComposerHighlightKind.Italic))
        assertEquals(listOf("abc d"), kinds("x *abc d* y", ComposerHighlightKind.Italic))
        assertTrue(kinds("*日本語*", ComposerHighlightKind.Italic).isEmpty())
        assertTrue(kinds("a*b*c", ComposerHighlightKind.Italic).isEmpty())
    }

    @Test fun strikeIsOneLineForTildesAndAllowedWithTags() {
        assertEquals(listOf("消す"), kinds("~~消す~~", ComposerHighlightKind.Strike))
        assertTrue(kinds("~~消\nす~~", ComposerHighlightKind.Strike).isEmpty())
        assertEquals(listOf("消す"), kinds("<s>消す</s>", ComposerHighlightKind.Strike))
    }

    @Test fun inlineCodeIsOneLineAndLiteral() {
        assertEquals(listOf("**x**"), kinds("`**x**`", ComposerHighlightKind.Code))
        assertTrue(kinds("**x**", ComposerHighlightKind.Bold).isNotEmpty())
        assertTrue(kinds("`**x**`", ComposerHighlightKind.Bold).isEmpty())
        assertTrue(composerHighlights("`a\nb`").isEmpty())
        assertTrue(composerHighlights("``").isEmpty())
    }

    @Test fun codeBlockFenceCoversTheContents() {
        val text = "```\n**x**\n```"
        assertEquals(listOf("\n**x**\n"), kinds(text, ComposerHighlightKind.Code))
        assertTrue(kinds(text, ComposerHighlightKind.Bold).isEmpty())
    }

    @Test fun quoteStylesTheLineAndKeepsInlineFormats() {
        val text = "> 引用 **太字**\n本文"
        assertEquals(listOf(" 引用 **太字**"), kinds(text, ComposerHighlightKind.Quote))
        assertEquals(listOf("太字"), kinds(text, ComposerHighlightKind.Bold))
    }

    @Test fun linkNeedsAnHttpDestination() {
        assertEquals(listOf("ラベル"), kinds("[ラベル](https://example.com/a)", ComposerHighlightKind.Link))
        assertTrue(kinds("[ラベル](ftp://x)", ComposerHighlightKind.Link).isEmpty())
        assertTrue(kinds("[ラベル](https://)x", ComposerHighlightKind.Link).isNotEmpty())
        assertTrue(kinds("[ラベル](https://a b)", ComposerHighlightKind.Link).isEmpty())
    }

    @Test fun mfmOnlySyntaxIsNotDecorated() {
        listOf("$[spin 回る]", "@user", ":smile:", "#tag", "<center>中央</center>").forEach {
            assertTrue(composerHighlights(it).isEmpty(), it)
        }
    }

    @Test fun nestedFormatsAndEscapes() {
        assertEquals(listOf("斜体"), kinds("**a <i>斜体</i>**", ComposerHighlightKind.Italic))
        assertTrue(composerHighlights("\\**x**").none { it.kind == ComposerHighlightKind.Bold && it.start == 0 })
    }

    @Test fun rangesStayInsideTheText() {
        val text = "**a** `b` ~~c~~ [d](https://e) <i>f</i> > g"
        composerHighlights(text).forEach { assertTrue(it.start >= 0 && it.end <= text.length && it.start < it.end) }
    }
}
