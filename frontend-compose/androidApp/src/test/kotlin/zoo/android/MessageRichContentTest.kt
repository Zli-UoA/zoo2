package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.android.ui.EntryCard
import zoo.android.ui.EntryContentPanel
import zoo.obj

class MessageRichContentTest {
    @Test
    fun integrationCardsReplaceFallbackTextAndRejectUnsafeLinks() {
        val content = messageRichContent(obj("card" to """
            {"cards":[{"title":"Build","url":"javascript:alert(1)","fields":[
              {"title":"Branch","value":"main","code":true,"url":"https://example.test/branches"}
            ]}]}
        """.trimIndent()))
        val card = content.blocks.single() as EntryCard
        assertTrue(content.hidesBody)
        assertEquals("Build", card.title)
        assertNull(card.url)
        assertTrue(card.fields.single().code)
        assertEquals("https://example.test/branches", card.fields.single().url)
    }

    @Test
    fun partiallyRenderedComponentsKeepFallback() {
        val content = messageRichContent(obj("components" to """
            {"flags":32768,"components":[{"type":17,"title":"監視結果","components":[
              {"type":1000,"text":"詳細情報"}
            ]}]}
        """.trimIndent()))

        assertFalse(content.hidesBody)
        assertEquals("監視結果", (content.blocks.single() as EntryContentPanel).title)
    }
}
