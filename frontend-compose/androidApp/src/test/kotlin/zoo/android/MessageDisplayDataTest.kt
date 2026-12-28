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
    fun restoredMessageReflectsReactionChangesButRejectsOtherStaleContent() {
        val data = obj(
            "attachments" to JsonArray(listOf(obj("id" to "map", "content_type" to "image/png"))),
            "reactions" to JsonArray(listOf(obj("emoji" to "👍", "user_id" to "me"))),
        )
        val row = obj("id" to "m", "content" to "@viewer 地図 https://example.org/map", "display_data" to data)
        val mapper = TimelineEntryMapper("https://zoo.example", "me", { "12:00" }, { "2026/04/10" },
            mediaName = { "画像" })
        val users = mapOf("me" to obj("user_name" to "viewer"))
        fun conditions(writable: Boolean, forward: Boolean = true) =
            ConversationRowMapper(users, writable, "不明", canForward = forward, mentionUsernames = setOf("viewer")) { mapper }
        val active = conditions(true)
        val prepared = active.prepare(listOf(row))
        val restored = assertNotNull(prepared.find(active, row))
        assertEquals("map", restored.media.single().attachmentId)
        assertEquals("👍", restored.reactions.single().value)
        assertEquals("https://example.org/map", restored.link)
        assertTrue(restored.canReact)
        assertTrue(restored.canForward)
        assertTrue(restored.mentionsCurrentUser)
        val reactions = JsonArray(listOf(
            obj("emoji" to "👍", "user_id" to "other"), obj("emoji" to "👍", "user_id" to "third"),
            obj("emoji" to ":star:", "user_id" to "me"),
        ))
        val updated = JsonObject(row + obj("display_data" to JsonObject(data + obj("reactions" to reactions))))
        val refreshed = assertNotNull(prepared.find(active, updated))
        assertEquals(active.prepare(listOf(updated)).find(active, updated), refreshed)
        assertEquals("2", refreshed.reactions.first().count)
        assertFalse(refreshed.reactions.first().selected)
        assertTrue(refreshed.needsWorkspaceEmoji)
        assertNull(prepared.find(active, JsonObject(updated + obj("content" to "訂正"))))
        assertNull(prepared.find(active, JsonObject(row + obj("display_data" to obj("reactions" to reactions)))))
        assertNull(prepared.find(conditions(false), row))
        val restricted = conditions(true, forward = false)
        assertNull(prepared.find(restricted, row))
        assertFalse(assertNotNull(restricted.prepare(listOf(row)).find(restricted, row)).canForward)
        assertNull(prepared.find(null, row))
        assertNull(prepared.find(active, JsonObject(row + obj("display_data" to obj()))))
        assertNull(prepared.find(active, JsonObject(row + obj("deleted_at" to "2026-04-10T10:00:00Z"))))
    }

    @Test
    fun savedCardsUseTheInitialViewportAndSkipCiphertextAndDeletedRows() {
        val mapper = TimelineEntryMapper("https://zoo.example", "me", { "" }, { "" }, mediaName = { "画像" })
        val rows = (1..12).map { id ->
            obj("id" to "$id", "content" to "地図 https://example.org/$id",
                "ciphertext" to "opaque".takeIf { id == 7 }, "deleted_at" to "removed".takeIf { id == 8 })
        }
        val prepared = ConversationRowMapper(emptyMap(), true, "不明") { mapper }.prepare(rows)
        fun urls(vararg ids: Int) = ids.map { "https://example.org/$it" }
        assertEquals(urls(5, 6, 9, 10, 11, 12), prepared.initialLinks(rows, ConversationSlot.Main, null))
        assertEquals(urls(1, 2, 3, 4, 5, 6), prepared.initialLinks(rows, ConversationSlot.Replies("root"), null))
        assertEquals(urls(3, 4, 5, 6, 9, 10), prepared.initialLinks(rows, ConversationSlot.Main,
            zoo.ConversationViewport("3", 0, false)))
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
