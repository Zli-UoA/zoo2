package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.MAX_TRACKED_EMOJIS
import zoo.android.ui.frequentEmojiValues
import zoo.android.ui.recordEmojiUse

class FrequentEmojisTest {
    @Test
    fun ordersByCountThenRecencyAndIgnoresOneOffUse() {
        val usage = mapOf("👍" to 3, "🔥" to 2, "🎉" to 2, "😂" to 1)
        assertEquals(listOf("👍", "🎉", "🔥"), frequentEmojiValues(usage, recent = listOf("🎉", "🔥")))
    }

    @Test
    fun keepsTheEmojiJustUsedWhenMoreThanTheLimitAreTracked() {
        val usage = (0 until MAX_TRACKED_EMOJIS).associate { "e$it" to 5 }
        val next = recordEmojiUse(recordEmojiUse(usage, "new"), "new")
        assertEquals(MAX_TRACKED_EMOJIS, next.size)
        assertEquals(2, next["new"])
    }
}
