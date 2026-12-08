package zoo

import androidx.compose.ui.text.TextRange
import kotlin.test.*

class ComposerFormattingTest {
    private fun run(text: String, start: Int, end: Int, format: ComposerFormat) =
        applyComposerFormat(text, TextRange(start, end), format)
    private fun ComposerEdit.selected() = text.substring(selection.min, selection.max)

    @Test fun wrapsTheSelection() {
        assertEquals(ComposerEdit("hello **world**", TextRange(8, 13)), run("hello world", 6, 11, ComposerFormat.Bold))
    }
    @Test fun reversedJapaneseSelectionKeepsTheSelectedTextAndSurroundingDraft() {
        val edit = applyComposerFormat("前日本語後", TextRange(4, 1), ComposerFormat.Bold)
        assertEquals("前**日本語**後", edit.text)
        assertEquals("日本語", edit.selected())
    }
    @Test fun putsTheCaretBetweenMarkersWhenNothingIsSelected() {
        val edit = run("ab", 1, 1, ComposerFormat.Strike)
        assertEquals("a~~~~b", edit.text)
        assertEquals(TextRange(3), edit.selection)
    }
    @Test fun togglesOffWhenTheSelectionIncludesTheMarkers() {
        assertEquals(ComposerEdit("x", TextRange(0, 1)), run("**x**", 0, 5, ComposerFormat.Bold))
    }
    @Test fun togglesOffWhenTheMarkersSurroundTheSelection() {
        assertEquals(ComposerEdit("a b c", TextRange(2, 3)), run("a <i>b</i> c", 5, 6, ComposerFormat.Italic))
    }

    @Test fun italicUsesTheTagFormWhichAlsoWorksAroundJapanese() {
        assertEquals("<i>重要</i>", run("重要", 0, 2, ComposerFormat.Italic).text)
    }
    @Test fun italicKeepsBoldMarkersApart() {
        val edit = run("**text**", 2, 6, ComposerFormat.Italic)
        assertEquals("**<i>text</i>**", edit.text)
        assertEquals("text", edit.selected())
        assertEquals("**text**", run(edit.text, edit.selection.min, edit.selection.max, ComposerFormat.Italic).text)
    }

    @Test fun strikeUsesTildesForOneLineAndTagsAcrossLines() {
        assertEquals("~~a~~", run("a", 0, 1, ComposerFormat.Strike).text)
        assertEquals("<s>A\nB</s>", run("A\nB", 0, 3, ComposerFormat.Strike).text)
    }
    @Test fun strikeTogglesEitherFormOff() {
        assertEquals("A\nB", run("<s>A\nB</s>", 3, 6, ComposerFormat.Strike).text)
        assertEquals("a", run("~~a~~", 0, 5, ComposerFormat.Strike).text)
    }

    @Test fun inlineCodeWrapsEachNonEmptyLine() {
        assertEquals("`A`\n\n`B`", run("A\n\nB", 0, 4, ComposerFormat.InlineCode).text)
    }
    @Test fun inlineCodeTogglesEveryWrappedLineOff() {
        assertEquals("A\nB", run("`A`\n`B`", 0, 7, ComposerFormat.InlineCode).text)
        assertEquals("x y z", run("x `y` z", 3, 4, ComposerFormat.InlineCode).text)
    }
    @Test fun inlineCodeWrapsASingleSelection() {
        val edit = run("abc", 1, 2, ComposerFormat.InlineCode)
        assertEquals("a`b`c", edit.text)
        assertEquals("b", edit.selected())
    }

    @Test fun quotesEverySelectedLineAndTogglesBack() {
        val quoted = run("a\nb\nc", 0, 3, ComposerFormat.Quote)
        assertEquals("> a\n> b\nc", quoted.text)
        assertEquals("a\nb\nc", applyComposerFormat(quoted.text, quoted.selection, ComposerFormat.Quote).text)
    }
    @Test fun quoteDoesNotTouchTheLineBeforeACaretAtTheStart() {
        assertEquals("> \na", run("\na", 0, 0, ComposerFormat.Quote).text)
    }
    @Test fun quoteLeavesOutTheNextLineWhenTheSelectionEndsRightAfterALineBreak() {
        assertEquals("> a\nb", run("a\nb", 0, 2, ComposerFormat.Quote).text)
    }

    @Test fun codeBlockWrapsTheWholeLineSoNoLineBreakOfItsOwnIsAdded() {
        val edit = run("a b c", 2, 3, ComposerFormat.CodeBlock)
        assertEquals("```\na b c\n```", edit.text)
        assertEquals("a b c", edit.selected())
    }
    @Test fun codeBlockMadeInTheMiddleOfALineComesOffWithoutLeftoverLineBreaks() {
        val made = run("abc", 1, 2, ComposerFormat.CodeBlock)
        assertEquals("abc", run(made.text, made.selection.min, made.selection.max, ComposerFormat.CodeBlock).text)
        val inText = run("x\nabc\ny", 3, 4, ComposerFormat.CodeBlock)
        assertEquals("x\n```\nabc\n```\ny", inText.text)
        assertEquals("x\nabc\ny", run(inText.text, inText.selection.min, inText.selection.max, ComposerFormat.CodeBlock).text)
    }
    @Test fun codeBlockTogglesOffWhetherTheSelectionIncludesTheFencesOrNot() {
        val made = run("a", 0, 1, ComposerFormat.CodeBlock)
        assertEquals("```\na\n```", made.text)
        assertEquals("a", run(made.text, made.selection.min, made.selection.max, ComposerFormat.CodeBlock).text)
        assertEquals("a", run(made.text, 0, made.text.length, ComposerFormat.CodeBlock).text)
    }
    @Test fun inlineCodeWithNothingSelectedInsertsAnEmptyPairAndPlacesTheCaretBetween() {
        val edit = run("ab", 1, 1, ComposerFormat.InlineCode)
        assertEquals("a``b", edit.text)
        assertEquals(TextRange(2), edit.selection)
    }
    @Test fun linkJustMadeComesOffWithTheSameButton() {
        val made = run("docs", 0, 4, ComposerFormat.Link)
        assertEquals("https://", made.selected())
        val back = run(made.text, made.selection.min, made.selection.max, ComposerFormat.Link)
        assertEquals("docs", back.text)
        assertEquals("docs", back.selected())
    }

    @Test fun selectsTheUrlPlaceholderOfALink() {
        val edit = run("see docs", 4, 8, ComposerFormat.Link)
        assertEquals("see [docs](https://)", edit.text)
        assertEquals("https://", edit.selected())
    }
    @Test fun removesTheLinkAroundASelectedLabelOrTheWholeLink() {
        assertEquals("docs", run("[docs](https://a.b)", 1, 5, ComposerFormat.Link).text)
        assertEquals("docs", run("[docs](https://a.b)", 0, 19, ComposerFormat.Link).text)
    }

    @Test fun everyFormatProducesMfmThatParsesAsTheSameKind() {
        val kinds = mapOf(
            ComposerFormat.Bold to "bold", ComposerFormat.Italic to "italic", ComposerFormat.Strike to "strike",
            ComposerFormat.InlineCode to "code", ComposerFormat.Link to "link",
        )
        kinds.forEach { (format, kind) ->
            val text = run("重要", 0, 2, format).text.replace("https://)", "https://a.b)")
            assertTrue(parseInline(text).any { it.kind == kind }, "$format → $text → ${parseInline(text)}")
        }
    }
    @Test fun emojiInsertionReplacesSelectionAndKeepsTheUtf16CaretAfterTheEmoji() {
        val edit = insertComposerText("前日本語後", TextRange(1, 4), "😀")
        assertEquals("前😀後", edit.text)
        assertEquals(TextRange(3), edit.selection)
    }

    @Test fun quoteWithoutASelectionKeepsTypingAfterTheMarker() {
        val edit = run("予定", 2, 2, ComposerFormat.Quote)
        assertEquals("> 予定", edit.text)
        assertEquals(TextRange(4), edit.selection)
        val back = run(edit.text, 4, 4, ComposerFormat.Quote)
        assertEquals("予定", back.text)
        assertEquals(TextRange(2), back.selection)
        assertEquals(TextRange(2), run("", 0, 0, ComposerFormat.Quote).selection)
    }

    @Test fun codeBlockLeavesTheDraftAloneWhenTheLinesAlreadyContainAFence() {
        val text = "説明\n```\ncode\n```"
        val edit = run(text, 0, text.length, ComposerFormat.CodeBlock)
        assertEquals(text, edit.text)
        assertEquals(TextRange(0, text.length), edit.selection)
    }

    @Test fun unlinkingKeepsTheWholeDestinationWithParentheses() {
        val text = "[資料](https://example.com/A_(B))"
        assertEquals("資料", run(text, 1, 3, ComposerFormat.Link).text)
        assertEquals("資料", run(text, 0, text.length, ComposerFormat.Link).text)
    }

    @Test fun boldOnAnItalicAsteriskUsesTheBTagAndComesOffAgain() {
        val edit = run("*abc*", 1, 4, ComposerFormat.Bold)
        assertEquals("<i><b>abc</b></i>", edit.text)
        assertEquals("<i>abc</i>", run(edit.text, edit.selection.min, edit.selection.max, ComposerFormat.Bold).text)
    }

    @Test fun pressingInlineCodeTwiceWithoutASelectionRemovesTheEmptyPair() {
        val first = run("ab", 1, 1, ComposerFormat.InlineCode)
        assertEquals("a``b", first.text)
        val second = run(first.text, first.selection.min, first.selection.max, ComposerFormat.InlineCode)
        assertEquals("ab", second.text)
        assertEquals(TextRange(1), second.selection)
    }

    @Test fun codeBlockLeavesTwoBlocksSelectedTogetherAlone() {
        val text = "```\na\n```\n```\nb\n```"
        val edit = run(text, 0, text.length, ComposerFormat.CodeBlock)
        assertEquals(text, edit.text)
    }

    @Test fun boldInsideAnItalicAsteriskKeepsBothFormats() {
        val edit = run("*abc*", 1, 4, ComposerFormat.Bold)
        assertEquals("<i><b>abc</b></i>", edit.text)
        assertEquals("abc", edit.selected())
    }

    @Test fun boldKeepsMultiplicationAsterisksThatAreNotItalic() {
        val edit = run("2*3*4", 2, 3, ComposerFormat.Bold)
        assertEquals("2*<b>3</b>*4", edit.text)
    }

    @Test fun aSingleBlockWhoseBodyHasALanguageLineComesOffAgain() {
        val text = "```\n```kotlin\nval x = 1\n```"
        assertEquals("```kotlin\nval x = 1", run(text, 0, text.length, ComposerFormat.CodeBlock).text)
    }

    @Test fun anOpeningFenceLineAloneIsNotWrappedAgain() {
        val text = "```kotlin\nval x = 1\n```"
        assertEquals(text, run(text, 0, 5, ComposerFormat.CodeBlock).text)
    }

    @Test fun boldOnAnItalicWithAFullWidthSpaceKeepsItItalicButAnEscapedAsteriskIsLeftAlone() {
        assertEquals("<i><b>A\u3000B</b></i>", run("*A\u3000B*", 1, 4, ComposerFormat.Bold).text)
        assertEquals("\\*<b>abc</b>*", run("\\*abc*", 2, 5, ComposerFormat.Bold).text)
    }

    @Test fun asteriskItalicComesOffWithTheItalicButton() {
        assertEquals("abc", run("*abc*", 1, 4, ComposerFormat.Italic).text)
        // 掛け算の `*` は斜体ではないので残し、新しく `<i>` で囲む。
        assertEquals("2*<i>3</i>*4", run("2*3*4", 2, 3, ComposerFormat.Italic).text)
    }

    @Test fun twoSeparateBoldRangesAreNotUnwrappedTogether() {
        val text = "**a** **b**"
        assertEquals("<b>$text</b>", run(text, 0, text.length, ComposerFormat.Bold).text)
        assertEquals("a", run("**a**", 0, 5, ComposerFormat.Bold).text)
    }

    @Test fun aFenceFollowedByTextIsNotACloseFence() {
        val text = "```\na\n```kotlin\nb\n```"
        assertEquals("```\n```\na\n```\n```kotlin\nb\n```", run(text, 4, 5, ComposerFormat.CodeBlock).text)
    }

    @Test fun aUrlSelectionThatStopsInsideTheDestinationDoesNotUnlink() {
        val text = "[docs](https://a(b)c)"
        assertTrue(!run(text, 7, 18, ComposerFormat.Link).text.startsWith("docsc"))
    }

    @Test fun boldOnAnItalicWithAnEvenNumberOfBackslashesKeepsTheItalic() {
        assertEquals("\\\\<i><b>abc</b></i>", run("\\\\*abc*", 3, 6, ComposerFormat.Bold).text)
    }

    @Test fun boldWithACodeSpanContainingMarkersComesOffAsOne() {
        val text = "**手順 `a**b` を確認**"
        assertEquals("手順 `a**b` を確認", run(text, 0, text.length, ComposerFormat.Bold).text)
    }

    @Test fun aCloseFenceWithTrailingSpaceStillComesOff() {
        assertEquals("abc", run("```\nabc\n``` ", 4, 7, ComposerFormat.CodeBlock).text)
        val all = "```\nabc\n``` "
        assertEquals("abc", run(all, 0, all.length, ComposerFormat.CodeBlock).text)
    }

    @Test fun italicDoesNotRemoveAsterisksThatAreInsideInlineCode() {
        val edit = run("`*abc*`", 2, 5, ComposerFormat.Italic)
        assertEquals("`*<i>abc</i>*`", edit.text)
    }

    @Test fun boldWithAPlainInsideComesOffAsOne() {
        val text = "**例 <plain>a**b</plain> 終**"
        assertEquals("例 <plain>a**b</plain> 終", run(text, 0, text.length, ComposerFormat.Bold).text)
    }

    @Test fun strikeEndingInABackslashComesOff() {
        assertEquals("C:\\", run("~~C:\\~~", 0, 7, ComposerFormat.Strike).text)
    }

    @Test fun unwrappingABlockKeepsTheBreakBeforeTheNextParagraph() {
        val text = "```\nabc\n```\n補足"
        assertEquals("abc\n補足", run(text, 0, 12, ComposerFormat.CodeBlock).text)
    }

    @Test fun twoLinesWithATildeOnEachEndAreWrappedWithTheTagNotUnwrapped() {
        val text = "~~対象\nC:\\~~"
        assertEquals("<s>$text</s>", run(text, 0, text.length, ComposerFormat.Strike).text)
    }

    @Test fun unwrappingABlockKeepsEveryBreakAfterTheClosingFence() {
        val text = "```\nabc\n```\n\n補足"
        assertEquals("abc\n\n補足", run(text, 0, 13, ComposerFormat.CodeBlock).text)
    }

    @Test fun aMultiLineBodyInsideTildesIsWrappedWithTheTagAndTheTildesStay() {
        val text = "~~上段\n下段~~"
        assertEquals("~~<s>上段\n下段</s>~~", run(text, 2, 7, ComposerFormat.Strike).text)
    }
}
