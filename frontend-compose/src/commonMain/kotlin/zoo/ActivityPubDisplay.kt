package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray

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

    fun rows(rows: List<Row>, limit: Int): JsonArray {
        var remaining = 4 * 1024 * 1024
        return JsonArray(rows.asSequence().take(limit).takeWhile {
            // Leave room for the window envelope and UTF-8 encoding.
            remaining -= it.toString().length.coerceAtMost(4 * 1024 * 1024) * 3 + 2
            remaining > 0
        }.toList())
    }
}

suspend fun Platform.readActivityPubDisplay(key: String): Row = try {
    readCache(key)?.let { json.parseToJsonElement(it).objectOrEmpty() } ?: obj()
} catch (e: CancellationException) {
    throw e
} catch (_: Exception) {
    obj()
}

suspend fun Platform.saveActivityPubDisplay(
    key: String, value: Row, generation: Long, unavailable: Set<String> = emptySet(),
) {
    try {
        val raw = value.toString()
        if (!writeActivityPubDisplay(key, raw, generation, unavailable) && !key.startsWith(ActivityPubDisplay.prefix)) {
            writeCache(key, raw)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        // The network result remains available when the device cannot cache it.
    }
}
