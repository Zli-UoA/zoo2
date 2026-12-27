package zoo.android

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.obj
import zoo.pageCovers

class MessageDisplayDataTest {
    @Test
    fun restoredMessageKeepsItsMediaAndReactionsOnlyUntilTheRowOrDisplayConditionsChange() {
        val data = obj(
            "attachments" to JsonArray(listOf(obj("id" to "map", "content_type" to "image/png"))),
            "reactions" to JsonArray(listOf(obj("emoji" to "👍", "user_id" to "me"))),
        )
        val row = obj("id" to "m", "content" to "地図 https://example.org/map", "display_data" to data)
        val mapper = TimelineEntryMapper("https://zoo.example", "me", { "12:00" }, { "2026/04/10" },
            mediaName = { "画像" })
        fun conditions(writable: Boolean) = ConversationRowMapper(mapper, emptyMap(), writable, "不明")
        val active = conditions(true)
        val prepared = active.prepare(listOf(row))
        val restored = assertNotNull(prepared.find(active, row))
        assertEquals("map", restored.media.single().attachmentId)
        assertEquals("👍", restored.reactions.single().value)
        assertEquals("https://example.org/map", restored.link)
        assertTrue(restored.canReact)
        assertNull(prepared.find(conditions(false), row))
        assertNull(prepared.find(null, row))
        assertNull(prepared.find(active, JsonObject(row + obj("display_data" to obj()))))
        assertNull(prepared.find(active, JsonObject(row + obj("deleted_at" to "2026-04-10T10:00:00Z"))))
    }

    @Test
    fun pageCoversATargetOnlyWhenTheOldestLoadedRowIsNotNewerThanIt() {
        assertFalse(pageCovers(null, "2026-11-01", "b"))
        assertTrue(pageCovers("2026-10-01" to "z", "2026-11-01", "b"))
        assertFalse(pageCovers("2026-12-01" to "a", "2026-11-01", "b"))
        // 同じ時刻は id で決める。
        assertTrue(pageCovers("2026-11-01" to "a", "2026-11-01", "b"))
        assertFalse(pageCovers("2026-11-01" to "c", "2026-11-01", "b"))
    }
}
