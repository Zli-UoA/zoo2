package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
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
class NotificationKeywordPreferences(
    scope: CoroutineScope,
    private val request: suspend (KeywordChange?) -> List<NotificationKeyword>,
    private val connection: () -> Int,
) {
    private data class Request(val revision: Int, val connection: Int)
    private val reads = SharedReadRequests<Request, List<NotificationKeyword>>(scope)
    private val writer = Mutex()
    private var revision = 0
    private var visits = 0
    private var visit = 0

    // 本人限定の語は表示中の設定画面でだけ共有する。端末の表示用ストアには書かない。
    var entries by mutableStateOf<List<NotificationKeyword>?>(null)
        private set

    fun enter(): () -> Unit {
        visits++
        return {
            if (--visits == 0) {
                visit++
                revision++
                entries = null
            }
        }
    }

    suspend fun read(): Boolean {
        val network = connection()
        val opened = visit
        fun current() = opened == visit && network == connection() && visits > 0
        while (current()) {
            val key = writer.withLock { Request(revision, network) }
            if (!current()) return false
            var loaded = false
            DisplayRead {
                reads.read(key) { request(null) }
            }.collect({ current() && key.revision == revision },
                onDenied = { entries = null }) { result, _ ->
                entries = result
                loaded = true
            }
            if (loaded) return true
        }
        return false
    }

    suspend fun update(change: KeywordChange): Boolean = writer.withLock {
        val network = connection()
        val version = ++revision
        fun current() = network == connection() && version == revision && visits > 0
        try {
            val result = request(change)
            currentCoroutineContext().ensureActive()
            if (!current()) return@withLock false
            entries = result
            true
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (current() && failure.deniesDisplayAccess) entries = null
            throw failure
        }
    }

    fun close() {
        entries = null
        reads.close()
    }
}
