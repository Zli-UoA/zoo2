package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Web の `composerHighlight.test.ts` と同じ判定を確認する。 */
class ComposerHighlightTest {
    private fun kinds(text: String, kind: ComposerHighlightKind) =
        composerHighlights(text).filter { it.kind == kind }.map { text.substring(it.start, it.end) }

    @Test fun boldStylesTheInsideAndDimsTheMarkers() {
        for ((open, close) in listOf("**" to "**", "<b>" to "</b>")) {
            val text = "a ${open}重要${close} c"
            assertEquals(listOf("重要"), kinds(text, ComposerHighlightKind.Bold))
            assertEquals(listOf(open, close), kinds(text, ComposerHighlightKind.Marker))
        }
    }

    @Test fun unclosedMarkersAreNotDecorated() {
        assertTrue(composerHighlights("a **b").isEmpty())
        assertTrue(composerHighlights("`a").isEmpty())
        assertTrue(composerHighlights("```\na").isEmpty())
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

    @Test fun rangesStayInsideTheText() {
        val text = "a **b** `c` <i>d</i>\n> q [l](https://x.y)\n```\nz\n```\n~~s~~ *e*"
        composerHighlights(text).forEach { assertTrue(it.start >= 0 && it.end <= text.length && it.start < it.end) }
    }
}
