package zoo.android

import kotlinx.coroutines.CoroutineScope
import zoo.mvi.StateMachine
import zoo.mvi.Transition

internal data class ForwardDraft(
    val destination: String? = null, val comment: String = "", val requestId: String? = null,
    val busy: Boolean = false, val failed: Boolean = false, val closed: Boolean = false,
)

internal sealed interface ForwardIntent {
    class Choose(val id: String?) : ForwardIntent
    class Edit(val comment: String) : ForwardIntent
    class Submit(val draft: ForwardDraft, val requestId: String) : ForwardIntent
    class Completed(val requestId: String, val success: Boolean) : ForwardIntent
    data object Close : ForwardIntent
}

/** 同じ本文の再試行には同じ送信 ID を使う。受理後は閉じるまで次の操作を受け付けない。 */
internal fun forwardStore(
    owner: CoroutineScope,
    submit: (ForwardDraft, String, (Boolean) -> Unit) -> Unit,
    close: () -> Unit,
) = StateMachine<ForwardDraft, ForwardDraft, ForwardIntent, ForwardIntent>(
    owner, ForwardDraft(), { it }, { state, intent ->
        when {
            state.closed -> Transition(state)
            intent is ForwardIntent.Completed && state.busy && state.requestId == intent.requestId ->
                Transition(state.copy(busy = false, failed = !intent.success, closed = intent.success),
                    ForwardIntent.Close.takeIf { intent.success })
            state.busy -> Transition(state)
            intent is ForwardIntent.Choose -> Transition(ForwardDraft(intent.id, state.comment))
            intent is ForwardIntent.Edit -> Transition(if (state.comment == intent.comment) state
                else ForwardDraft(state.destination, intent.comment))
            intent is ForwardIntent.Submit && state === intent.draft && state.destination != null -> {
                val id = state.requestId ?: intent.requestId
                Transition(state.copy(requestId = id, busy = true, failed = false), ForwardIntent.Submit(state, id))
            }
            intent is ForwardIntent.Close -> Transition(state.copy(closed = true), intent)
            else -> Transition(state)
        }
    },
) { intent, dispatch ->
    when (intent) {
        is ForwardIntent.Submit -> submit(intent.draft, intent.requestId) {
            dispatch(ForwardIntent.Completed(intent.requestId, it))
        }
        ForwardIntent.Close -> close()
        else -> Unit
    }
}
