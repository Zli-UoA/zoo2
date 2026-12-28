package zoo.android.phone

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal data class MicrophoneState(
    val visible: Boolean = false, val testing: Boolean = false, val level: Float = 0f,
    val failed: Boolean = false, val revision: Long = 0,
)

internal sealed interface MicrophoneIntent {
    data class Visible(val value: Boolean) : MicrophoneIntent
    data class Toggle(val revision: Long) : MicrophoneIntent
}

private sealed interface MicrophoneEvent {
    data class Action(val intent: MicrophoneIntent) : MicrophoneEvent
    data class Peak(val revision: Long, val level: Float) : MicrophoneEvent
    data class Finished(val revision: Long, val failed: Boolean) : MicrophoneEvent
}

private fun reduce(state: MicrophoneState, event: MicrophoneEvent): Transition<MicrophoneState, Boolean> {
    val next = when (event) {
        is MicrophoneEvent.Action -> when (val intent = event.intent) {
            is MicrophoneIntent.Visible -> if (state.visible == intent.value) state else
                MicrophoneState(visible = intent.value, revision = state.revision + 1)
            is MicrophoneIntent.Toggle -> if (!state.visible || state.revision != intent.revision) state else
                MicrophoneState(visible = true, testing = !state.testing, revision = state.revision + 1)
        }
        is MicrophoneEvent.Peak -> if (!state.testing || state.revision != event.revision) state
            else state.copy(level = event.level)
        is MicrophoneEvent.Finished -> if (!state.testing || state.revision != event.revision) state
            else state.copy(testing = false, level = 0f, failed = event.failed, revision = state.revision + 1)
    }
    return Transition(next, next.testing.takeIf { it != state.testing })
}

internal class MicrophoneStore(
    owner: CoroutineScope, prepare: suspend () -> Unit, levels: () -> Flow<Float>,
) : Store<MicrophoneState, MicrophoneIntent> {
    private var recording: Job? = null
    private val machine = StateMachine(owner, MicrophoneState(), { it }, ::reduce) { start, send ->
        recording?.cancel()
        if (start) {
            val revision = revision()
            recording = launch {
                try {
                    prepare()
                    ensureActive()
                    withTimeoutOrNull(30_000) {
                        levels().collect { send(MicrophoneEvent.Peak(revision, it)) }
                    }
                    send(MicrophoneEvent.Finished(revision, false))
                } catch (cancel: CancellationException) { throw cancel }
                catch (_: Exception) { send(MicrophoneEvent.Finished(revision, true)) }
            }
        }
    }
    private fun revision(): Long = state.value.revision
    override val state = machine.state
    override fun dispatch(intent: MicrophoneIntent) = machine.dispatch(MicrophoneEvent.Action(intent))
    override fun close() = machine.close()
}
