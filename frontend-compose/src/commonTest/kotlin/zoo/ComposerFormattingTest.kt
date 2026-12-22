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

    @Test fun codeBlockLeavesTheDraftAloneWhenTheLinesAlreadyContainAFence() {
        val text = "説明\n```\ncode\n```"
        val edit = run(text, 0, text.length, ComposerFormat.CodeBlock)
        assertEquals(text, edit.text)
        assertEquals(TextRange(0, text.length), edit.selection)
    }
}
