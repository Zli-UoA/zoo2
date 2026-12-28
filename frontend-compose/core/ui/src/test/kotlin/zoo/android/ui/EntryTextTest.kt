package zoo.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import zoo.obj

class EntryTextTest {
    @Test
    fun remoteMentionLinksUseActorHostEvenWhenLocalUsernameExists() {
        val preview = formatEntry("@alice @bob@other.example", links = false, remoteHost = "peer.example")
        assertEquals("@alice @bob@other.example", preview.text)
        assertTrue(preview.getLinkAnnotations(0, preview.length).isEmpty())
        val text = formatEntry("@alice. @bob@other.example `@code`", remoteHost = "peer.example",
            mentionUsernames = setOf("alice"))
        assertEquals(listOf("https://peer.example/@alice", "https://other.example/@bob"),
            text.getLinkAnnotations(0, text.length).map { (it.item as LinkAnnotation.Url).url })
    }

    @Test
    fun onlyKnownUsersAndBroadcastsReceiveMentionStyling() {
        val style = SpanStyle(background = Color.Yellow)
        val text = formatEntry("（@Bob.k.） @bob.k @all @missing @HERE. @Channel @Bob.k@example.com",
            mentionStyle = style, mentionUsernames = setOf("Bob.k"))
        assertEquals(listOf("@Bob.k", "@HERE", "@Channel"), text.spanStyles.filter { it.item == style }
            .map { text.text.substring(it.start, it.end) })
    }

    @Test
    fun plainMessagesKeepPunctuationAndStillHighlightSearchTerms() {
        val body = "会議は 12 時です。資料は届きましたか？"
        assertEquals(AnnotatedString(body), formatEntry(body))

        val style = SpanStyle(background = Color.Yellow)
        val highlighted = formatEntry(body, highlight = EntryHighlight(listOf("資料"), style))
        assertEquals(body, highlighted.text)
        val hit = highlighted.spanStyles.single { it.item == style }
        assertEquals("資料", highlighted.text.substring(hit.start, hit.end))
    }

    @Test
    fun parsesNestedFormattingAndRetainsLiteralText() {
        val text = formatEntry("**bold ~~gone~~** <plain>**literal**</plain> `code`")
        assertEquals("bold gone **literal** code", text.text)
        assertTrue(text.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough && it.start == 5 && it.end == 9 })
    }

    @Test
    fun warmMentionsRespectTheEncryptedAllowlistAndUsernameBoundaries() {
        val names = setOf("alice", "bob")
        val message = "@@alice. @@bob @@here @@channel @@bob１"
        assertTrue(bodyMentionsUser(message, "alice", names, setOf("alice"), emptySet()))
        assertEquals(false, bodyMentionsUser(message, "bob", names, setOf("alice"), emptySet()))
        assertEquals(false, bodyMentionsUser("@@here @@channel @@bob１", "bob", names, null, emptySet()))
        val text = formatEntry(message, allowedMentions = setOf("alice"),
            mentionProfiles = mapOf("alice" to obj("display_name" to "Alice")))
        assertTrue(text.text.contains("@@Alice. @@bob @@here @@channel @@bob１"))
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
