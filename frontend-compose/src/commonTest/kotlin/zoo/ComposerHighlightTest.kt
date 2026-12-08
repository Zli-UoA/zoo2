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

    @Test fun theBTagIsBold() {
        assertEquals(listOf("重要"), kinds("<b>重要</b>", ComposerHighlightKind.Bold))
        assertEquals(listOf("<b>", "</b>"), kinds("<b>重要</b>", ComposerHighlightKind.Marker))
    }

    @Test fun multiLinePlainLeavesQuotesAndFencesAlone() {
        listOf("<plain>\n> 引用の例\n</plain>", "<plain>\n```\na\n```\n</plain>").forEach {
            assertTrue(composerHighlights(it).isEmpty(), it)
        }
        // フェンスが先に始まれば、中の <plain> はただの文字。
        val fenced = "```\n<plain>x</plain>\n```"
        assertEquals(listOf(fenced), kinds(fenced, ComposerHighlightKind.Block))
    }

    @Test fun inlineCodeWinsOverAPlainStartedInsideIt() {
        assertEquals(listOf("<plain>"), kinds("`<plain>` **b** </plain>", ComposerHighlightKind.Code))
        assertEquals(listOf("b"), kinds("`<plain>` **b** </plain>", ComposerHighlightKind.Bold))
    }

    @Test fun aLongLinkDestinationIsStillALink() {
        val url = "https://" + "a".repeat(5000)
        assertEquals(listOf("l"), kinds("[l]($url)", ComposerHighlightKind.Link))
    }

    @Test fun stayFastOnLongTextFullOfUnclosedOpeners() {
        // 解析の上限（6 万文字）の内側に収め、末尾の太字が装飾されること（早期リターンでないこと）も確認する。
        listOf(
            "[".repeat(50_000), "[a](http://".repeat(5_000), "<i>".repeat(19_000), "<plain>".repeat(8_000),
            "<b>a ".repeat(10_000), "**a ".repeat(10_000), "[".repeat(50_000) + "]", "[0],".repeat(14_000),
            "`<plain>\n".repeat(5_000) + "</plain>", "<i>x".repeat(9_000) + "\\</i>",
        ).forEach { base ->
            val text = "$base\n**確認**"
            assertTrue(text.length <= 60_000, "${base.take(12)} is too long for the test")
            var result = emptyList<ComposerHighlight>()
            val took = kotlin.time.measureTime { result = composerHighlights(text) }
            assertTrue(took.inWholeMilliseconds < 3000, "${base.take(12)} took $took")
            assertTrue(result.any { it.kind == ComposerHighlightKind.Bold && text.substring(it.start, it.end) == "確認" }, base.take(12))
        }
    }

    @Test fun aBackslashBeforeAPlainTagEscapesIt() {
        val text = "\\<plain>\n**x**\n</plain>"
        assertEquals(listOf("x"), kinds(text, ComposerHighlightKind.Bold))
    }

    @Test fun aClosedPlainInsideBoldDoesNotCloseIt() {
        assertEquals(listOf("前<plain>**</plain>後"), kinds("**前<plain>**</plain>後**", ComposerHighlightKind.Bold))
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

    @Test fun aClosingMarkerInsideCodeDoesNotEndTheOuterBold() {
        val text = "**手順 `a**b` を確認**"
        assertEquals(listOf("手順 `a**b` を確認"), kinds(text, ComposerHighlightKind.Bold))
        assertEquals(listOf("a**b"), kinds(text, ComposerHighlightKind.Code))
    }

    @Test fun anAsteriskInsideAWordAndAnEscapedMarkerAreLiteral() {
        assertTrue(composerHighlights("a*b*c").isEmpty())
        assertTrue(kinds("\\**x**", ComposerHighlightKind.Bold).isEmpty())
    }

    @Test fun aLinkDestinationWithBalancedParenthesesIsOneLink() {
        val text = "[資料](https://example.com/A_(B)) 後"
        assertEquals(listOf("](https://example.com/A_(B))"), kinds(text, ComposerHighlightKind.Marker).drop(1))
        assertEquals(listOf("資料"), kinds(text, ComposerHighlightKind.Link))
    }

    @Test fun aLinkLabelMayContainBrackets() {
        assertEquals(listOf("区間 [0,1)"), kinds("[区間 [0,1)](https://example.org)", ComposerHighlightKind.Link).take(1).map { it })
    }

    @Test fun boldAroundBracketsStaysFastOnALongLine() {
        val text = "**[項目]** ".repeat(5_000)
        var result = emptyList<ComposerHighlight>()
        val took = kotlin.time.measureTime { result = composerHighlights(text) }
        assertTrue(result.isNotEmpty() && took.inWholeMilliseconds < 3000, "took $took")
        val codes = "**" + "`a` ".repeat(10_000) + "**"
        val again = kotlin.time.measureTime { result = composerHighlights(codes) }
        assertTrue(result.isNotEmpty() && again.inWholeMilliseconds < 3000, "took $again")
    }

    @Test fun aLongLinkLabelIsStillALink() {
        val label = "a".repeat(400)
        assertEquals(listOf(label), kinds("[$label](https://example.org)", ComposerHighlightKind.Link))
    }

    @Test fun anEscapedMarkerDoesNotCloseBold() {
        assertEquals(listOf("前\\**後"), kinds("**前\\**後**", ComposerHighlightKind.Bold))
    }

    @Test fun anUnfinishedLinkDoesNotHideTheNextOne() {
        assertEquals(listOf("資料"), kinds("[未完](https://a([資料](https://b)", ComposerHighlightKind.Link))
    }

    @Test fun anInvalidBoldOpenerDoesNotHideALaterValidOne() {
        assertEquals(listOf("重要"), kinds("** メモ：**重要**", ComposerHighlightKind.Bold))
    }
}
