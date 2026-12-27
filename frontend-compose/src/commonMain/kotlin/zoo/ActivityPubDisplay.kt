package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

/** Keys and dependencies for account-local ActivityPub display snapshots. */
object ActivityPubDisplay {
    const val prefix = "apub-display:"
    const val notifications = "${prefix}notifications"
    const val audience = "apub-audience"
    const val navigation = "apub-navigation"
    fun profile(id: String) = "${prefix}profile:$id"
    fun profilePosts(id: String) = "${prefix}profile-posts:$id"
    fun thread(id: String) = "${prefix}thread:$id"
    fun actor(id: String) = "apub-actor:$id"
    private const val postPrefix = "apub-post:"
    fun post(id: String) = "$postPrefix$id"
    fun revokesHome(targets: Set<String>) = targets.any { it == audience || it == navigation || it.startsWith(postPrefix) }

    /** Patch the stored head and count each confirmed older notification once per snapshot. */
    fun acknowledge(head: Row, ids: Set<String>, all: Boolean, knownUnread: Set<String> = emptySet()): Row {
        val rows = head.array("items").rows()
        val count = (head["unread_count"] as? JsonPrimitive)?.intOrNull ?: 0
        val unread = rows.filter { !it.flag("is_read") && (all || it.text("id") in ids) }.toSet()
        val recorded = head.array("read_outside_head").mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.toSet()
        val outside = if (all) emptySet() else (knownUnread intersect ids) - rows.map { it.text("id") }.toSet() - recorded
        val applied = outside.take((count - unread.size).coerceAtLeast(0))
        if (unread.isEmpty() && applied.isEmpty() && (!all || count == 0)) return head
        val updated = rows.map { row ->
            if (row in unread) JsonObject(row + ("is_read" to JsonPrimitive(true))) else row
        }
        val result = head + obj("items" to JsonArray(updated),
            "unread_count" to if (all) 0 else (count - unread.size - applied.size).coerceAtLeast(0))
        return JsonObject(if (applied.isEmpty()) result else
            result + ("read_outside_head" to JsonArray((recorded + applied).map(::JsonPrimitive))))
    }

    suspend fun rows(rows: List<Row>, limit: Int, dispatcher: CoroutineDispatcher = Dispatchers.Default): JsonArray = withContext(dispatcher) {
        var remaining = 4 * 1024 * 1024 - 2 // Array brackets. The store budgets the whole window separately.
        buildJsonArray {
            for ((index, row) in rows.asSequence().take(limit).withIndex()) {
                val separator = if (index == 0) 0 else 1
                remaining -= row.toString().encodeToByteArray().size + separator
                if (remaining < 0) break
                add(row)
            }
        }
    }
}

suspend fun Platform.readActivityPubDisplay(key: String, dispatcher: CoroutineDispatcher = Dispatchers.Default): Row = try {
    val raw = readCache(key)
    withContext(dispatcher) { raw?.let { json.parseToJsonElement(it).objectOrEmpty() } ?: obj() }
} catch (e: CancellationException) {
    throw e
} catch (_: Exception) {
    obj()
}

suspend fun Platform.saveActivityPubDisplay(
    key: String, value: Row, generation: Long, unavailable: Set<String> = emptySet(), dispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    try {
        val raw = withContext(dispatcher) { value.toString() }
        if (!writeActivityPubDisplay(key, raw, generation, unavailable) && !key.startsWith(ActivityPubDisplay.prefix)) {
            writeCache(key, raw)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        // The network result remains available when the device cannot cache it.
    }
}
