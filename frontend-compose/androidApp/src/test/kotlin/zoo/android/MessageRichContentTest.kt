package zoo.android

import androidx.compose.ui.graphics.Color
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.android.ui.EntryCard
import zoo.android.ui.EntryContentPanel
import zoo.android.ui.EntryContentText
import zoo.ChannelLinkInfo
import zoo.ChannelLinkTarget
import zoo.EncryptionRecords
import zoo.LinkedChannel
import zoo.LinkedMessageKind
import zoo.LinkedMessageState
import zoo.LinkedRow
import zoo.obj
import zoo.resolveChannelLink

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
    fun appLinkCardsKeepTheMessageBody() {
        val content = messageRichContent(obj("app_unfurls" to """
            [{"name":"GitHub","app_id":"github","url":"https://example.test/issue",
              "card":{"title":"Issue 42"}}]
        """.trimIndent()))
        assertFalse(content.hidesBody)
        val panel = content.blocks.single() as EntryContentPanel
        assertEquals("GitHub", panel.caption)
        assertEquals("https://example.test/issue", panel.url)
        assertEquals("Issue 42", (panel.blocks.single() as EntryCard).title)
    }

    @Test
    fun webhookAndSlackContainersKeepTheirAccentAndBody() {
        for ((accent, body) in listOf(0x5865f2 to "**Deploy**", 0xa30200 to "**Failed**")) {
            val content = messageRichContent(obj("components" to """
                {"flags":32768,"components":[{"type":17,"accent_color":$accent,"components":[
                  {"type":10,"content":"$body"}
                ]}]}
            """.trimIndent()))
            val panel = content.blocks.single() as EntryContentPanel
            assertTrue(content.hidesBody)
            assertTrue(panel.showAccent)
            assertEquals(Color(accent or 0xff000000.toInt()), panel.accent)
            assertEquals(listOf(EntryContentText(body)), panel.blocks)
        }
    }

    @Test
    fun containerWithOnlyATitleSurvivesAlongsideOtherComponents() {
        val content = messageRichContent(obj("components" to """
            {"flags":32768,"components":[
              {"type":10,"content":"Status"},
              {"type":17,"title":"[Details](https://example.test/)", "components":[{"type":14}]}
            ]}
        """.trimIndent()))
        assertTrue(content.hidesBody)
        assertEquals(EntryContentText("Status"), content.blocks.first())
        val panel = content.blocks.last() as EntryContentPanel
        assertEquals("[Details](https://example.test/)", panel.title)
        assertTrue(panel.blocks.isEmpty())
    }

    @Test
    fun imageContainerKeepsGalleryDescriptionsWhenReplacingFallback() {
        val content = messageRichContent(obj("components" to """
            {"flags":32768,"components":[{"type":17,"title":"監視結果","accent_color":10682880,"components":[
              {"type":12,"items":[{"media":{"url":"https://example.test/results.png"},"description":"異常を3件検出"},
                                  {"media":{"url":"https://example.test/detail.png"}}]}
            ]}]}
        """.trimIndent()))
        val panel = content.blocks.single() as EntryContentPanel

        assertTrue(content.hidesBody)
        assertTrue(panel.showAccent)
        assertEquals("監視結果", panel.title)
        assertEquals(listOf(
            EntryContentText("異常を3件検出"),
            EntryContentText("https://example.test/detail.png"),
        ), panel.blocks)
    }

    @Test
    fun imageAndVideoKeepTheirTextAndVideoLink() {
        val content = messageRichContent(obj("components" to """
            {"flags":32768,"components":[
              {"type":12,"items":[{"media":{"url":"https://example.test/graph.png"},"description":"監視結果"}]},
              {"type":1008,"title":"録画","video_url":"https://example.test/embed","title_url":"https://example.test/video"}
            ]}
        """.trimIndent()))

        assertTrue(content.hidesBody)
        assertEquals(listOf(
            EntryContentText("監視結果"),
            EntryContentText("録画 https://example.test/video"),
        ), content.blocks)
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

    @Test
    fun partialAppMessageKeepsFallbackInTimelineButNotInLinkPreview() {
        val row = obj("id" to "slack", "content" to "監視結果\n調査中", "components" to """
            {"flags":32768,"components":[
              {"type":9,"components":[{"type":10,"content":"監視結果"}]},
              {"type":1009,"rows":[[{"text":"調査中"}]]}
            ]}
        """.trimIndent())
        assertFalse(messageRichContent(row).hidesBody)

        val info = resolveChannelLink(
            ChannelLinkTarget("dev", messageId = "slack"),
            LinkedChannel("dev", "開発", "", isPrivate = false, isDm = false, encrypted = false),
            directoryReady = true,
            message = LinkedMessageState(LinkedRow.Found(row)),
            recorded = false,
            records = EncryptionRecords.Loaded,
            users = emptyMap(),
            hidesContent = ::isAppMessage,
        ) as ChannelLinkInfo.Message
        assertEquals(LinkedMessageKind.App, info.message.kind)
        assertEquals("", info.message.excerpt)
        assertFalse(isAppMessage(obj("app_unfurls" to """[{"name":"Slack","app_id":"slack","card":{"title":"監視結果"}}]""")))
    }

    @Test
    fun knownComponentsReplaceFallbackOnlyWhenTheyCanBeRendered() {
        val content = messageRichContent(obj("components" to """
            {"flags":32768,"components":[{"type":17,"title":"Integration","components":[
              {"type":10,"content":"**Status**"},{"type":1011,"title":"Build","body":"Passed"}
            ]}]}
        """.trimIndent()))
        assertTrue(content.hidesBody)
        val panel = content.blocks.single() as EntryContentPanel
        assertTrue(panel.showAccent)
        assertNull(panel.accent)
        assertEquals("Integration", panel.title)
        assertEquals(EntryContentText("**Status**"), panel.blocks.first())
        assertEquals("Passed", (panel.blocks.last() as EntryCard).description)

        assertFalse(messageRichContent(obj("components" to """{"flags":32768,"components":[{"type":9999}]}""")).hidesBody)
        assertFalse(messageRichContent(obj("card" to "{")).hidesBody)
    }
}
