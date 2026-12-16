package zoo.crypto

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

class BackupPagesTest {
    private fun page(next: kotlinx.serialization.json.JsonElement?, rows: Int = 0): JsonObject = buildJsonObject {
        put("sessions", JsonArray(List(rows) { JsonPrimitive(it) }))
        if (next != null) put("next", next)
    }

    private fun read(fetch: suspend (String?) -> JsonObject): Int = runBlocking {
        var rows = 0
        readBackupPages("1", fetch) { rows += it.size }
        rows
    }

    @Test
    fun readsEveryPageUntilExplicitNull() {
        assertEquals(3, read { after -> if (after == null) page(JsonPrimitive("a"), 1) else if (after == "a") page(JsonPrimitive("b"), 1) else page(JsonNull, 1) })
    }

    @Test
    fun missingNextIsNotATerminator() {
        assertFailsWith<BackupPageException> { read { page(null) } }
    }

    @Test
    fun rejectsNonStringNext() {
        for (next in listOf(JsonPrimitive(1), JsonPrimitive(true), buildJsonObject {}, JsonArray(emptyList()))) {
            assertFailsWith<BackupPageException> { read { page(next) } }
        }
    }

    @Test
    fun rejectsCycles() {
        var calls = 0
        assertFailsWith<BackupPageException> { read { calls += 1; page(JsonPrimitive("loop")) } }
        assertEquals(2, calls)
    }

    @Test
    fun acceptsExactlyTheMaximumNumberOfPages() {
        var n = 0
        assertEquals(MAX_BACKUP_PAGES, read { n += 1; page(if (n < MAX_BACKUP_PAGES) JsonPrimitive("p$n") else JsonNull, 1) })
    }

    @Test
    fun stopsWithoutRequestingBeyondTheMaximumNumberOfPages() {
        var n = 0
        assertFailsWith<BackupPageException> { read { n += 1; page(JsonPrimitive("p$n")) } }
        assertEquals(MAX_BACKUP_PAGES, n)
    }

    @Test
    fun rejectsOversizedPages() {
        assertFailsWith<BackupPageException> { read { page(JsonNull, MAX_BACKUP_PAGE_ROWS + 1) } }
    }
}
