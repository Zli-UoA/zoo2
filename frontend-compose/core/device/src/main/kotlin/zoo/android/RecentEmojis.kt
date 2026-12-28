package zoo.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** この端末の履歴。復元と選択を一つのログインの全窓で共有する。 */
class RecentEmojis(private val read: () -> List<String>, private val write: (List<String>) -> Unit) {
    private val changes = Mutex()
    private var saved by mutableStateOf<List<String>?>(null)
    val values get() = saved.orEmpty()

    suspend fun restore() = changes.withLock { restoreOnce() }

    private suspend fun restoreOnce() {
        if (saved == null) saved = try {
            withContext(Dispatchers.IO) { read().take(Maximum) }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { emptyList() }
    }

    suspend fun select(value: String) = changes.withLock {
        restoreOnce()
        val next = (listOf(value) + (values - value)).take(Maximum)
        saved = next
        try { withContext(Dispatchers.IO) { write(next) } }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { /* 次の選択で一覧を再度保存する。 */ }
    }

    private companion object { const val Maximum = 24 }
}
