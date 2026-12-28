package zoo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Account preferences. The matched word is never copied to an inbox row. */
data class NotificationKeyword(val word: String, val inAppOnly: Boolean)

fun interface NotificationKeywordRpc {
    suspend fun notificationKeywords(base: String, authHeaders: Map<String, String>, change: KeywordChange?): List<NotificationKeyword>
}

sealed interface KeywordChange {
    data class Add(val value: NotificationKeyword) : KeywordChange
    data class SetDelivery(val value: NotificationKeyword) : KeywordChange
    data class Remove(val word: String) : KeywordChange
}

/** Windows on this account share reads. Reopening during a save waits for the mutation. */
class NotificationKeywordPreferences(scope: CoroutineScope, private val api: Platform) {
    private val reads = SharedReadRequests<Int, List<NotificationKeyword>>(scope)
    private val writer = Mutex()
    private var revision = 0

    suspend fun read(): List<NotificationKeyword> {
        while (true) {
            val before = writer.withLock { revision }
            val result = reads.read(before) { api.notificationKeywords(null) }
            if (writer.withLock { before == revision }) return result
        }
    }

    suspend fun update(change: KeywordChange) = writer.withLock {
        revision++
        api.notificationKeywords(change)
    }

    fun close() = reads.close()
}
