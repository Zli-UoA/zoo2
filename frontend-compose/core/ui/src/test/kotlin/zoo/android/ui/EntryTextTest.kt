package zoo.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import zoo.obj

class EntryTextTest {
    @Test
    fun parsesNestedFormattingAndRetainsLiteralText() {
        val text = formatEntry("**bold ~~gone~~** <plain>**literal**</plain> `code`")
        assertEquals("bold gone **literal** code", text.text)
        assertTrue(text.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough && it.start == 5 && it.end == 9 })
    }

    @Test
    fun encryptedBodyDecoratesOnlyListedMentionsAndKeepsPunctuationOutside() {
        val style = SpanStyle(background = Color.Yellow)
        val result = formatEntry(
            "@alice. @bob @HERE", mentionStyle = style, allowedMentions = setOf("alice", "here"),
            mentionProfiles = mapOf("alice" to obj("display_name" to "Alice")),
        )

        assertEquals("\u202F\uFFFC\u202FAlice\u202F. @bob \u202F@HERE\u202F", result.text)
        assertEquals(listOf("\uFFFC\u202FAlice", "@HERE"), result.spanStyles.filter { it.item == style }
            .map { result.text.substring(it.start, it.end) })
    }
}
