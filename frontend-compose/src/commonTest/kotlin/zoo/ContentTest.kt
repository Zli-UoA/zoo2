package zoo

import kotlin.test.*
import kotlinx.serialization.json.*

class ContentTest {
    @Test
    fun mentionAfterJapaneseSentenceFollowingUrl() {
        val tokens = parseInline("詳しくはhttps://example.com/です。@alice")
        assertEquals("https://example.com/", tokens.single { it.kind == "link" }.url)
        assertEquals(listOf("@alice"), tokens.filter { it.kind == "mention" }.map { it.value })
    }

    @Test
    fun hashtagAfterJapaneseTextFollowingUrl() {
        val tokens = parseInline("https://example.com/を見て#雑談")
        assertEquals("https://example.com/", tokens.single { it.kind == "link" }.url)
        assertEquals(listOf("#雑談"), tokens.filter { it.kind == "hashtag" }.map { it.value })
    }

    @Test
    fun inlineReferencesRespectJapaneseDelimitersAndLiteralRegions() {
        val tokens = parseInline(
            "文中@alice、（@bob.k）「@HERE」 !@bad user@example.com #123 abc#foo 文中#雑談、（#dev_2-a）。" +
                " #dev/#ops https://example.com/#foo https://example.com/@user `@alice #foo`\n```\n@alice #foo\n```"
        )
        assertEquals(listOf("@bob.k", "@HERE", "#雑談", "#dev_2-a", "#dev", "#ops"),
            tokens.filter { it.kind == "mention" || it.kind == "hashtag" }.map { it.value })
    }

    @Test
    fun authzAvatarShortcodesAreDistinctFromMentionsAndPreserveCode() {
        val tokens = parseInline(":@alice: @alice `:@alice: @alice` <plain>:@alice:</plain>")
        assertEquals(1, tokens.count { it.kind == "accountEmoji" })
        assertEquals(1, tokens.count { it.kind == "mention" })
        assertEquals(":@alice: @alice", tokens.single { it.kind == "code" }.value)
        assertEquals(":@alice:", tokens.single { it.kind == "plain" }.value)
    }

    @Test
    fun webhookListsReadTheActualApiEnvelope() {
        val rows = JsonArray(listOf(obj("id" to "hook", "name" to "Webhook")))
        assertEquals(
            rows.rows(),
            buildJsonObject {
                    put("data", rows)
                    put("txid", JsonNull)
                }
                .rows(),
        )
        assertEquals("hook", rows.rows().single().text("id"))
        assertTrue(obj("data" to "unrelated").rows().isEmpty())
    }

    @Test
    fun completionHonorsCodeAndChannelMembershipAndKeepsTheCaretInsideMfm() {
        assertNull(completionAt("`$[sp", 5))
        assertNull(completionAt("https://example.test/\$sp", 23))
        val range = completionAt("hello $[sp", 10)!!
        val (value, caret) = insertCompletion("hello $[sp", range, "spin")
        assertEquals("hello $[spin ]", value)
        assertEquals(value.lastIndex, caret)
        val users =
            listOf(obj("id" to "a", "user_name" to "alice"), obj("id" to "b", "user_name" to "bob"))
        assertEquals(
            listOf("alice"),
            completionOptions(CompletionRange(0, 2, "a", false), users, setOf("a"))
                .map { it.name }
                .filter { it !in listOf("channel", "here") },
        )
    }
}
