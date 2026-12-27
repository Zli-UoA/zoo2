package zoo.android.phone

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

/** A device surface is bound to a single notification/call for its entire lifetime. */
internal data class DeviceCall(
    val id: String, val label: String, val incoming: Boolean, val hasUser: Boolean,
    val channel: String = "", val channelRoom: Boolean = false,
    val small: Boolean = false, val enterOnResume: Boolean = false,
    val visible: Boolean = false, val visit: Long = 0, val avatar: String? = null,
    val unlocking: Boolean = false, val finished: Boolean = false,
)

internal sealed interface DeviceIntent {
    data class Visible(val visible: Boolean) : DeviceIntent
    data class Mode(val small: Boolean) : DeviceIntent
    data class Reopen(val small: Boolean) : DeviceIntent
    data class Resume(val small: Boolean) : DeviceIntent
    data class Avatar(val visit: Long, val url: String?) : DeviceIntent
    data class UnlockResult(val visit: Long, val granted: Boolean) : DeviceIntent
    data class Action(val visit: Long, val control: DeviceControl) : DeviceIntent
    data object Closed : DeviceIntent
}

internal enum class DeviceControl { Answer, Dismiss, Expand, End }
private sealed interface DeviceEffect {
    data class Observe(val visit: Long?) : DeviceEffect
    data class Unlock(val visit: Long) : DeviceEffect
    data class Send(val control: DeviceControl) : DeviceEffect
    data object Enter : DeviceEffect
    data object Finish : DeviceEffect
}

private fun deviceTransition(state: DeviceCall, intent: DeviceIntent): Transition<DeviceCall, DeviceEffect> {
    if (state.finished) return Transition(state)
    fun finish() = state.copy(finished = true, visible = false, unlocking = false)
    return when (intent) {
        DeviceIntent.Closed -> Transition(finish(), DeviceEffect.Finish)
        is DeviceIntent.Visible -> if (intent.visible == state.visible) Transition(state) else {
            val next = state.copy(visible = intent.visible, visit = state.visit + 1, unlocking = false)
            Transition(next, DeviceEffect.Observe(next.visit.takeIf { next.visible }))
        }
        is DeviceIntent.Avatar -> if (state.visible && intent.visit == state.visit)
            Transition(state.copy(avatar = intent.url)) else Transition(state)
        is DeviceIntent.Mode -> Transition(state.copy(small = intent.small))
        is DeviceIntent.Reopen -> Transition(state.copy(enterOnResume = !intent.small, small = intent.small))
        is DeviceIntent.Resume -> Transition(state.copy(enterOnResume = false, small = intent.small),
            DeviceEffect.Enter.takeIf { !state.incoming && !intent.small && state.enterOnResume && state.visible })
        is DeviceIntent.UnlockResult -> when {
            !state.visible || !state.unlocking || state.visit != intent.visit -> Transition(state)
            !intent.granted -> Transition(state.copy(unlocking = false))
            else -> Transition(finish(), DeviceEffect.Send(DeviceControl.Answer))
        }
        is DeviceIntent.Action -> when {
            !state.visible || state.small || state.visit != intent.visit -> Transition(state)
            state.incoming && intent.control == DeviceControl.Answer && !state.unlocking ->
                Transition(state.copy(unlocking = true), DeviceEffect.Unlock(state.visit))
            state.incoming && intent.control == DeviceControl.Dismiss ||
                !state.incoming && intent.control == DeviceControl.Expand -> Transition(finish(), DeviceEffect.Send(intent.control))
            !state.incoming && intent.control == DeviceControl.End -> Transition(state, DeviceEffect.Send(intent.control))
            else -> Transition(state)
        }
    }
}

internal class DeviceCallStore(
    owner: CoroutineScope, initial: DeviceCall, valid: () -> Boolean,
    avatars: () -> Flow<String?>, finish: () -> Unit,
    enter: () -> Boolean = { false },
    unlock: ((Boolean) -> Unit) -> Unit = { it(false) },
    send: (DeviceControl) -> Unit,
) : Store<DeviceCall, DeviceIntent> {
    private var observing: Job? = null
    private val machine = StateMachine(owner, initial, { it }, ::deviceTransition) { effect, dispatch ->
        fun invalidate() = dispatch(DeviceIntent.Closed)
        when (effect) {
            DeviceEffect.Finish -> { observing?.cancel(); finish() }
            is DeviceEffect.Observe -> {
                observing?.cancel()
                val visit = effect.visit
                if (visit != null) {
                    if (!valid()) invalidate() else observing = launch {
                        avatars().collect { url -> dispatch(DeviceIntent.Avatar(visit, url)) }
                    }
                }
            }
            DeviceEffect.Enter -> if (!valid() || !enter()) invalidate()
            is DeviceEffect.Unlock -> if (!valid()) invalidate() else unlock {
                dispatch(DeviceIntent.UnlockResult(effect.visit, it))
            }
            is DeviceEffect.Send -> {
                val current = valid()
                if (current) send(effect.control)
                if (effect.control != DeviceControl.End) {
                    observing?.cancel()
                    finish()
                } else if (!current) invalidate()
            }
        }
    }
    override val state = machine.state
    override fun dispatch(intent: DeviceIntent) = machine.dispatch(intent)
    override fun close() = machine.close()
}
