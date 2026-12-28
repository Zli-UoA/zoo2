package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import zoo.KeywordChange
import zoo.NotificationKeyword
import zoo.Session
import zoo.android.ui.KeywordAction
import zoo.android.ui.KeywordSettings

/** Only SettingsBinding dispatches edits. The draft belongs to one visit, writes to the Session. */
internal class KeywordEditor(private val app: Session) {
    var state by mutableStateOf(KeywordSettings())
        private set
    var attempt by mutableIntStateOf(0)
        private set
    private var saving: Job? = null

    suspend fun read() {
        // A resumed visit must see changes made on other devices after the write's
        // snapshot. ScreenStore cancels this wait on hide and keeps one reader.
        saving?.join()
        currentCoroutineContext().ensureActive()
        state = state.copy(busy = true, failed = false)
        val result = request { app.notificationKeywords.read() }
        currentCoroutineContext().ensureActive()
        state = state.copy(entries = result ?: state.entries, busy = false, failed = result == null)
    }

    fun dispatch(action: KeywordAction) {
        if (state.busy || !app.scope.isActive) return
        when (action) {
            KeywordAction.Reload -> attempt++
            is KeywordAction.Draft -> if (state.enabled) state = state.copy(draft = action.value)
            is KeywordAction.Save -> if (state.enabled) save(action.change)
        }
    }

    private fun save(change: KeywordChange) {
        val entries = state.entries ?: return
        val valid = when (change) {
            is KeywordChange.Add -> state.canAdd && change.value == state.draft.copy(word = state.word)
            is KeywordChange.SetDelivery -> entries.any { it.word == change.value.word && it != change.value }
            is KeywordChange.Remove -> entries.any { it.word == change.word }
        }
        if (!valid) return
        state = state.copy(busy = true)
        saving = app.scope.launch {
            val result = request { app.notificationKeywords.update(change) }
            ensureActive()
            val clear = result != null && change is KeywordChange.Add
            state = state.copy(
                draft = if (clear) state.draft.copy(word = "") else state.draft,
                entries = result ?: state.entries, busy = false, failed = result == null,
            )
        }
    }

    private suspend fun request(block: suspend () -> List<NotificationKeyword>) = try {
        block()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }
}
