package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MentionsTest {
    @Test
    fun completingTheRestOfANamePreservesSentencePunctuation() {
        for (prefix in listOf("@", "@@")) {
            val mixed = "${prefix}alice１です"
            val range = completionAt(mixed, prefix.length + 2)!!
            assertEquals("${prefix}alice1 です" to prefix.length + 7, insertCompletion(mixed, range, "alice1"))
            assertNull(completionAt("${prefix}alice１＠other", prefix.length + 2))
            val text = "Thanks ${prefix}alice.smith..."
            val caret = "Thanks ${prefix}al".length
            val next = "Thanks ${prefix}bob "
            assertEquals("${next}..." to next.length, insertCompletion(text, completionAt(text, caret)!!, "bob"))
        }
    }

    @Test
    fun searchesNormalizedNamesAndExcludesBotsThatCannotBeMentioned() {
        val users = listOf(
            obj("id" to "a", "user_name" to "alice", "avatar_url" to "/alice.png", "display_name" to "ガリ"),
            obj("id" to "b", "user_name" to "bot", "display_name" to "ガリ", "is_bot" to true),
            obj("id" to "c", "user_name" to "app", "display_name" to "ガリ", "is_bot" to true, "bot_mentionable" to true),
            obj("id" to "d", "user_name" to "dave", "display_name" to "ガリ"),
        )
        val text = "本文（@カ\u3099リ）"
        val range = completionAt(text, text.lastIndex)!!
        val options = completionOptions(range, users, setOf("a", "b", "c"))
        assertEquals(listOf("alice" to "/alice.png", "app" to null), options.map { it.name to it.avatarUrl })
        assertEquals("本文（@alice ）" to 10, insertCompletion(text, range, "alice"))
        assertEquals("alice", completionAt("@ＡＬＩＣＥ", 6)?.query)
        assertNull(completionAt("mail@alice", 10))
        assertNull(completionAt("＠alice", 6))
        assertNull(completionAt("@@alice", 1))
        assertNull(completionAt("@@alice@other", 4))
        val link = "[資料](https://example.org/a(b))~~@@al"
        assertEquals("al", completionAt(link, link.length)?.query)
        val path = "https://example.org/a(b[c])~~@@al"
        assertNull(completionAt(path, path.length))
        assertEquals("**@@alice **" to 10, insertCompletion("**@@al**", completionAt("**@@al**", 6)!!, "alice"))
        val warm = completionAt("@@", 2)!!
        assertEquals(listOf("alice"), completionOptions(warm, users, setOf("a", "b", "c")).map { it.name })
        assertEquals("@@alice に相談" to 8, insertCompletion("@@al.old-2に相談", completionAt("@@al", 4)!!, "alice"))
    }

    @Test
    fun completingInsideAUsernameReplacesItsSuffixAndKeepsTheFollowingText() {
        val text = "@alice に相談"
        assertEquals("@alice に相談" to 7, insertCompletion(text, completionAt(text, 3)!!, "alice"))
        val other = "@al.old-2に相談"
        assertEquals("@alice に相談" to 7, insertCompletion(other, completionAt(other, 3)!!, "alice"))
    }

    @Test
    fun usersWhoseNamesWouldBroadcastAreNeverOfferedAsPeople() {
        val names = setOf("channel.", "HeRe...", "alice.")
        val users = names.map { obj("id" to it, "user_name" to it, "avatar_url" to "/user.png") }
        val options = completionOptions(completionAt("@", 1), users, names)
        assertEquals(listOf("channel" to null, "here" to null, "alice." to "/user.png"),
            options.map { it.name to it.avatarUrl })
    }

    @Test
    fun completionUsesTheTokenAtTheCaretOutsideUrlsAndCode() {
        val text = "次は#開発、確認"
        val range = completionAt(text, 4)!!
        assertEquals(listOf("製品開発"), completionOptions(range, emptyList(), emptySet(),
            hashtagNames = listOf("general", "製品開発")).map { it.name })
        assertEquals("次は#製品開発 、確認" to 8, insertCompletion(text, range, "製品開発"))
        val link = "[資料](https://example.org/資料#開)"
        assertNull(completionAt(link, link.lastIndex))
        val composing = "[資料](https://example.org/資料(旧)。@al"
        assertNull(completionAt(composing, composing.length))
        assertEquals("開", completionAt("$link#開", link.length + 2)?.query)
        val afterUrl = "https://example.org/を見て#雑談"
        assertEquals("雑談", completionAt(afterUrl, afterUrl.length)?.query)
        for (prefix in listOf("a#dev", "##dev", "@#dev", "#dev ", "https://example.org/#dev",
            "https://example.org/(@al", "`x @al", "```\n@al", "前#dev。")) {
            assertNull(completionAt(prefix, prefix.length), prefix)
        }
    }

    @Test
    fun extractsEncryptedMentionsAndOnlyHighlightsVerifiedTargets() {
        val users = listOf(
            obj("id" to "2", "user_name" to "alice"),
            obj("id" to "1", "user_name" to "bob"),
        )
        val mentions = EncryptedMentions(listOf("1", "2"), channel = true, here = true)
        val allowed = allowedMentionNames(mentions, mapOf("2" to users.first()))
        assertTrue(isAllowedMention("alice", allowed))
        assertTrue(isAllowedMention("CHANNEL", allowed))
        assertTrue(isAllowedMention("here", allowed))
        assertFalse(isAllowedMention("bob", allowed))
        assertFalse(isAllowedMention("unknown", allowed))
    }
}
