package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.EmojiChoice
import zoo.android.ui.rankEmojiChoices

class EmojiRankTest {
    private fun choice(name: String, keywords: String = "") = EmojiChoice(":$name:", "", name, keywords = keywords)

    @Test
    fun exactNameMatchesComeFirstThenPrefixThenSubstring() {
        val choices = listOf(
            choice("kusa_hayasu"), choice("big_kusa"), choice("kusa"), choice("kusaa"),
            choice("w", "kusa"), choice("other"),
        )
        assertEquals(
            listOf("kusa", "kusaa", "kusa_hayasu", "big_kusa", "w"),
            rankEmojiChoices(choices, "kusa").map { it.name },
        )
    }

    @Test
    fun keywordMatchesRankByExactThenPrefixThenSubstring() {
        val choices = listOf(
            choice("x", "kusaa"), choice("long_name", "kusa"), choice("y", "bigkusa"), choice("z", "kusa"),
        )
        assertEquals(listOf("z", "long_name", "x", "y"), rankEmojiChoices(choices, "kusa").map { it.name })
    }

    @Test
    fun emptyQueryKeepsTheOriginalOrder() {
        val choices = listOf(choice("longer_name"), choice("a"), choice("mid"))
        assertEquals(listOf("longer_name", "a", "mid"), rankEmojiChoices(choices, "  ").map { it.name })
    }

    @Test
    fun matchesCodepointValue() {
        val choices = listOf(EmojiChoice("1f602", "😂", "face with tears of joy"), EmojiChoice("1f600", "😀", "grinning face"))
        assertEquals(listOf("face with tears of joy"), rankEmojiChoices(choices, "1f602").map { it.name })
    }

    @Test
    fun normalizesFullWidthQuery() {
        val choices = listOf(EmojiChoice("1f602", "😂", "face with tears of joy"), EmojiChoice("1f600", "😀", "grinning face"))
        assertEquals(listOf("face with tears of joy"), rankEmojiChoices(choices, "１ｆ６０２").map { it.name })
    }

    @Test
    fun matchesGlyphThatNfkcExpands() {
        val choices = listOf(EmojiChoice("2049", "⁉️", "interrobang"), EmojiChoice("1f600", "😀", "grinning face"))
        assertEquals(listOf("interrobang"), rankEmojiChoices(choices, "⁉️").map { it.name })
    }

    @Test
    fun ranksFullWidthKeywordsLikeAscii() {
        val a = EmojiChoice(":a:", "", "a", keywords = "ｋｕｓａ")
        val b = EmojiChoice(":b:", "", "b", keywords = "kusaa")
        assertEquals(listOf("a", "b"), rankEmojiChoices(listOf(b, a), "ｋｕｓａ").map { it.name })
    }
}
