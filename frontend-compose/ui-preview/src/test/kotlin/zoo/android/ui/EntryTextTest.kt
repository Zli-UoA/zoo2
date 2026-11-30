package zoo.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Test
import kotlinx.coroutines.runBlocking
import zoo.obj

class EntryTextTest {
    @Test
    fun kitchenFallbackUsesTheOriginalEmojiOutsideLiteralRegions() {
        val code = ":kitchen_1f431_1f600:"
        val formatted = formatEntry("**$code** `$code` <plain>$code</plain>")
        assertEquals("🐱 + 😀 $code $code", formatted.text)
        assertEquals(code, formatEntry(code, emoji = setOf(code)).text)
    }

    @Test
    fun parsesNestedFormattingAndRetainsLiteralText() {
        val text = formatEntry("**bold ~~gone~~** <plain>**literal**</plain> `code`")
        assertEquals("bold gone **literal** code", text.text)
        assertTrue(text.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough && it.start == 5 && it.end == 9 })
    }

    @Test
    fun showsCodeFencesWithoutTheLanguageAndKeepsLinkAnnotations() {
        val text = formatEntry("[Guide](https://example.test/guide)\n```kotlin\nval a = 1\n```")
        assertEquals("Guide\nval a = 1\n", entryAccessibilityText(text).text)
        assertEquals("https://example.test/guide", (text.getLinkAnnotations(0, 5).single().item as LinkAnnotation.Url).url)
    }

    @Test
    fun consecutiveQuoteLinesShareOneBlock() {
        val text = formatEntry("> first\n> second\n> third\nnormal\n> separate")
        val quotes = text.getStringAnnotations("zoo-entry-quote", 0, text.length)
        assertEquals(listOf("first\nsecond\nthird", "separate"), quotes.map {
            entryAccessibilityText(text).text.substring(it.start, it.end).removeSuffix("\n")
        })
    }

    @Test
    fun codeHighlightingUsesTheSpecifiedLanguageAndTheme() = runBlocking {
        fun block(language: String) = formatEntry("```$language\nval x = 42\n```")
        fun keywordColor(text: androidx.compose.ui.text.AnnotatedString) =
            text.spanStyles.singleOrNull { it.start == 0 && it.end == 3 && it.item.color != Color.Unspecified }?.item?.color

        val kotlin = block("kt")
        assertEquals(Color(0xffa62635), keywordColor(highlightEntryCode(kotlin, dark = false)))
        assertEquals(Color(0xffff7b72), keywordColor(highlightEntryCode(kotlin, dark = true)))
        assertEquals(null, keywordColor(highlightEntryCode(block("python"), dark = false)))
        assertEquals(block("unknown"), highlightEntryCode(block("unknown"), dark = false))
        assertEquals(kotlin.text, highlightEntryCode(kotlin, dark = false).text)
    }

    @Test
    fun mathKeepsItsOwnBoundariesAndLiteralRegionsStayLiteral() {
        val inline = """\frac{a}{b}"""
        val block = """\begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}"""
        val text = formatEntry("**before \\($inline\\) after**\n\n\\[$block\\]\n\ntail \\[x\\] `\\(y\\)`")
        assertEquals("before $inline after\n$block\ntail \\[x\\] \\(y\\)", entryAccessibilityText(text).text)
        assertEquals(inline, text.getStringAnnotations("zoo-entry-math", 0, text.length).single().item)
        val display = text.getStringAnnotations("zoo-entry-display-math", 0, text.length).single()
        assertEquals(block, display.item)
        assertEquals(androidx.compose.ui.text.style.TextAlign.Center, text.paragraphStyles.single().item.textAlign)
        assertTrue(text.spanStyles.any { it.item.fontWeight == AndroidWeights.emphasis && it.end == display.start - 1 })
    }

    @Test
    fun multilineMathKeepsItsSourceUnlessItHasAnInlinePlaceholder() {
        val first = "a + b\n= c"
        val second = "x + y\n= z"
        val text = formatEntry("\\[$first\\]\n\\[$second\\]")
        val formulae = text.getStringAnnotations("zoo-entry-display-math", 0, text.length)
        assertEquals(listOf(first, second), formulae.map { text.text.substring(it.start, it.end) })

        val laidOut = flattenMathPlaceholders(text, formulae.take(1))
        assertEquals(first.replace('\n', ' ') + "\n" + second, entryAccessibilityText(laidOut).text)
        assertEquals(formulae, laidOut.getStringAnnotations("zoo-entry-display-math", 0, laidOut.length))
    }

    @Test
    fun quotedCodeKeepsTheLeadingRedirectionOperator() {
        val text = formatEntry("> ```sh\n> > output.txt\n> ```")
        assertEquals("> output.txt\n", text.text)
    }

    @Test
    fun linkLabelsKeepEmojiWhileCodeAndPlainRegionsKeepShortcodes() {
        val text = formatEntry("[**:お祝い 猫:**](https://example.test/emoji) `:お祝い 猫:` <plain>:お祝い 猫:</plain>",
            emoji = setOf(":お祝い 猫:"))
        assertEquals(":お祝い 猫: :お祝い 猫: :お祝い 猫:", text.text)
        assertEquals("https://example.test/emoji", (text.getLinkAnnotations(0, text.length).single().item as LinkAnnotation.Url).url)
        val emoji = text.getStringAnnotations("zoo-entry-emoji", 0, text.length).single()
        assertEquals(0, emoji.start)
        assertEquals(7, emoji.end)
    }

    @Test
    fun marksSearchTermsOnlyInTextParts() {
        val mark = SpanStyle(background = Color.Yellow)
        val text = formatEntry(
            "**Rust** と `rust` と \$[x2 rust] と @rust と [Rust の本](https://example.test) と <plain>**rust**</plain>\n```\nrust\n```",
            highlight = EntryHighlight(listOf("rust"), mark),
        )
        assertEquals("Rust と rust と rust と @rust と Rust の本 と **rust**\nrust\n", entryAccessibilityText(text).text)
        // The bold, effect, link-label and `<plain>` words are marked (the `<plain>` syntax stays literal, as on Web);
        // inline code, the mention and the code fence are not.
        val marked = text.spanStyles.filter { it.item == mark }.map { it.start until it.end }
        assertEquals(listOf(0 until 4, 14 until 18, 29 until 33, 41 until 45), marked)
    }

    @Test
    fun snippetsCanDrawLinksAsText() {
        val text = formatEntry("[**Guide**](https://example.test/guide) と https://example.test/raw", links = false)
        assertEquals("Guide と https://example.test/raw", text.text)
        assertTrue(text.getLinkAnnotations(0, text.length).isEmpty())
        assertTrue(text.spanStyles.any { it.item.fontWeight == AndroidWeights.emphasis && it.start == 0 && it.end == 5 })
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
    @Test
    fun dottedUsernameTakesPrecedenceOverPunctuationFallback() {
        val style = SpanStyle(background = Color.Yellow)
        val usernames = setOf("alice", "alice.")
        val result = formatEntry("@alice. @alice", mentionStyle = style,
            allowedMentions = setOf("alice."), mentionUsernames = usernames)
        val span = result.spanStyles.single { it.item == style }
        assertEquals("@alice.", result.text.substring(span.start, span.end))
    }
    @Test
    fun mentionDisplayPreservesLiteralAtSignsAndRemoteHosts() {
        val result = formatEntry("@nagi@social.example と desk@example.test と `@nagi`")
        assertEquals("@nagi@social.example と desk@example.test と @nagi", result.text)
    }

    @Test
    fun rowHighlightUsesOnlyRenderedAndAllowedMentions() {
        assertFalse(bodyMentionsUser("`example: @alice`", "alice", setOf("alice"), null, emptySet()))
        assertFalse(bodyMentionsUser("<plain>@alice</plain>", "alice", setOf("alice"), setOf("alice"), emptySet()))
        assertFalse(bodyMentionsUser("@alice", "alice", setOf("alice"), setOf("bob"), emptySet()))
        assertTrue(bodyMentionsUser("**@alice**", "alice", setOf("alice"), setOf("alice"), emptySet()))
        assertTrue(bodyMentionsUser("@HERE", "alice", setOf("alice"), setOf("here"), emptySet()))
    }
}
