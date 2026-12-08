package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Web の `composerHighlight.test.ts` と同じ判定を確認する。 */
class ComposerHighlightTest {
    private fun kinds(text: String, kind: ComposerHighlightKind) =
        composerHighlights(text).filter { it.kind == kind }.map { text.substring(it.start, it.end) }

    @Test fun emptyAndPlainTextHaveNoHighlight() {
        assertTrue(composerHighlights("").isEmpty())
        assertTrue(composerHighlights("hello").isEmpty())
    }

    @Test fun boldStylesTheInsideAndDimsTheMarkers() {
        assertEquals(listOf("b"), kinds("a **b** c", ComposerHighlightKind.Bold))
        assertEquals(listOf("**", "**"), kinds("a **b** c", ComposerHighlightKind.Marker))
    }

    @Test fun unclosedMarkersAreNotDecorated() {
        assertTrue(composerHighlights("a **b").isEmpty())
        assertTrue(composerHighlights("`a").isEmpty())
        assertTrue(composerHighlights("```\na").isEmpty())
    }

    @Test fun italicTagAndAsteriskAroundAsciiOnly() {
        assertEquals(listOf("重要"), kinds("<i>重要</i>", ComposerHighlightKind.Italic))
        assertEquals(listOf("abc"), kinds("*abc*", ComposerHighlightKind.Italic))
        assertTrue(composerHighlights("*重要*").isEmpty())
    }

    @Test fun nestsFormats() {
        val text = "**<i>x</i>**"
        assertEquals(listOf("<i>x</i>"), kinds(text, ComposerHighlightKind.Bold))
        assertEquals(listOf("x"), kinds(text, ComposerHighlightKind.Italic))
    }

    @Test fun tildesAndInlineCodeStayOnOneLineButTagsAndBoldMaySpanLines() {
        assertTrue(composerHighlights("~~a\nb~~").isEmpty())
        assertTrue(composerHighlights("`a\nb`").isEmpty())
        assertEquals(listOf("a\nb"), kinds("<s>a\nb</s>", ComposerHighlightKind.Strike))
        assertEquals(listOf("a\nb"), kinds("**a\nb**", ComposerHighlightKind.Bold))
    }

    @Test fun insideInlineCodeNothingElseIsDecorated() {
        assertEquals(listOf("**a**"), kinds("`**a**`", ComposerHighlightKind.Code))
        assertTrue(kinds("`**a**`", ComposerHighlightKind.Bold).isEmpty())
    }

    @Test fun linkStylesTheLabelAndDimsTheRest() {
        val text = "[docs](https://a.b)"
        assertEquals(listOf("docs"), kinds(text, ComposerHighlightKind.Link))
        assertEquals(listOf("[", "](https://a.b)"), kinds(text, ComposerHighlightKind.Marker))
        // 空の url の入力途中は、まだリンクではない。
        assertTrue(composerHighlights("[docs](https://)").isEmpty())
        assertTrue(composerHighlights("[docs](ftp://x)").isEmpty())
    }

    @Test fun quoteLinesAreStyledAfterTheMarker() {
        val text = "> a\nb"
        assertEquals(listOf("> "), kinds(text, ComposerHighlightKind.Marker))
        assertEquals(listOf("a"), kinds(text, ComposerHighlightKind.Quote))
    }

    @Test fun aClosedFencedBlockIsStyledAsAWholeAndItsInsideIsLeftAlone() {
        val text = "```js\n**a**\n```"
        assertEquals(listOf(text), kinds(text, ComposerHighlightKind.Block))
        assertEquals(listOf("```js", "```"), kinds(text, ComposerHighlightKind.Marker))
        assertTrue(kinds(text, ComposerHighlightKind.Bold).isEmpty())
    }

    @Test fun aClosedPlainTagIsLeftAloneButAnUnclosedOneIsNot() {
        assertTrue(composerHighlights("<plain>**重要**</plain>").isEmpty())
        assertEquals(listOf("b"), kinds("<plain>`x`</plain> **b**", ComposerHighlightKind.Bold))
        assertTrue(kinds("<plain>`x`</plain> **b**", ComposerHighlightKind.Code).isEmpty())
        assertEquals(listOf("a"), kinds("<plain>**a**", ComposerHighlightKind.Bold))
    }

    @Test fun mfmOnlySyntaxIsNotDecorated() {
        listOf("$[spin x]", "@user", "#tag", ":smile:", "<center>a</center>").forEach {
            assertTrue(composerHighlights(it).isEmpty(), it)
        }
    }

    @Test fun everyFormatIsReadByTheMfmParserToo() {
        listOf("**a**" to "bold", "<i>a</i>" to "italic", "*a*" to "italic", "~~a~~" to "strike",
            "<s>a</s>" to "strike", "[a](https://x.y)" to "link").forEach { (text, kind) ->
            assertTrue(parseInline(text).any { it.kind == kind }, text)
            assertTrue(composerHighlights(text).isNotEmpty(), text)
        }
    }

    @Test fun rangesStayInsideTheText() {
        val text = "a **b** `c` <i>d</i>\n> q [l](https://x.y)\n```\nz\n```\n~~s~~ *e*"
        composerHighlights(text).forEach { assertTrue(it.start >= 0 && it.end <= text.length && it.start < it.end) }
    }
}
