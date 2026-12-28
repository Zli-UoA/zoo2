package zoo.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal data class BubbleState<S : Any>(
    val visible: Boolean = false,
    val visit: Long = 0,
    val ready: S? = null,
    val closed: Boolean = false,
)

internal sealed interface BubbleIntent {
    data class Visibility(val visible: Boolean) : BubbleIntent
    data class Back(val visit: Long) : BubbleIntent
    data class Open(val visit: Long, val channel: String) : BubbleIntent
}

internal interface BubbleAccess<S : Any> {
    /** null means access was revoked. Missing rows during a reconnect do not establish access. */
    suspend fun observe(emit: (S?) -> Unit)
    /** An existing window can keep its drafts across a reconnect, even before actions are authorized. */
    fun canRetain(session: S): Boolean
    fun current(session: S): Boolean
    fun open(channel: String)
    fun finish()
}

/** One bubble has a fixed source. Following a link always creates another window. */
internal class BubbleStore<S : Any>(
    owner: CoroutineScope,
    private val access: BubbleAccess<S>,
) : Store<BubbleState<S>, BubbleIntent> {
    private sealed interface Event<out S> {
        data class Action(val value: BubbleIntent) : Event<Nothing>
        class Checked<S>(val visit: Long, val session: S?) : Event<S>
    }

    private sealed interface Effect {
        data class Observe(val visit: Long) : Effect
        data object Stop : Effect
        data object Finish : Effect
        data class Open(val channel: String) : Effect
    }

    private var observation: Job? = null
    private val machine = StateMachine<BubbleState<S>, BubbleState<S>, Event<S>, Effect>(
        owner, BubbleState(), { it }, ::reduce,
    ) { effect, send ->
        when (effect) {
            is Effect.Observe -> observation = launch {
                access.observe { result ->
                    if (result == null || access.current(result)) send(Event.Checked(effect.visit, result))
                }
            }
            Effect.Stop -> observation?.cancel()
            Effect.Finish -> {
                observation?.cancel()
                access.finish()
            }
            is Effect.Open -> access.open(effect.channel)
        }
    }

    override val state = machine.state

    fun sessionForDisplay(state: BubbleState<S>): S? = state.ready?.takeIf(access::canRetain)

    override fun close() = machine.close()
    override fun dispatch(intent: BubbleIntent) {
        if (intent is BubbleIntent.Open && state.value.ready?.let(access::current) != true) return
        machine.dispatch(Event.Action(intent))
    }

    private fun reduce(state: BubbleState<S>, event: Event<S>): Transition<BubbleState<S>, Effect> {
        if (state.closed) return Transition(state)
        fun finish() = Transition(state.copy(ready = null, closed = true), Effect.Finish)
        return when (event) {
            is Event.Checked -> when {
                !state.visible || state.visit != event.visit -> Transition(state)
                event.session == null -> finish()
                else -> Transition(state.copy(ready = event.session))
            }
            is Event.Action -> when (val intent = event.value) {
                is BubbleIntent.Visibility -> when {
                    intent.visible == state.visible -> Transition(state)
                    !intent.visible -> Transition(state.copy(visible = false), Effect.Stop)
                    else -> Transition(state.copy(visit = state.visit + 1, visible = true), Effect.Observe(state.visit + 1))
                }
                is BubbleIntent.Back -> if (state.visible && state.visit == intent.visit) finish() else Transition(state)
                is BubbleIntent.Open -> if (state.visible && state.visit == intent.visit && state.ready != null)
                    Transition(state, Effect.Open(intent.channel)) else Transition(state)
            }
        }
    }
}
