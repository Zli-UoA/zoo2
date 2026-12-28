package zoo.android.phone

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import zoo.android.ui.CallInviteOption
import zoo.android.ui.CallPeer
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition
import zoo.phone.CallAudioProcessing
import zoo.phone.DeepFilterState
import zoo.phone.PhoneCall

internal data class CallAudio(
    val processing: CallAudioProcessing,
    val download: DeepFilterState?,
    val denoiseStatus: String,
    val failed: Boolean,
    val unconfirmed: Boolean,
)

internal data class CallVideo(
    val available: Boolean, val on: Boolean, val busy: Boolean, val switchable: Boolean,
    val error: Boolean, val sfu: Boolean, val quality: String, val visible: Boolean, val fullscreen: Boolean,
)

internal data class CallStatus(
    val connected: Boolean, val mic: String?, val age: Long?, val failures: Int, val servers: List<String>,
    val participants: Int, val inviting: Boolean, val inviteError: Boolean,
)

// The engine belongs to the session. A window owns only its presentation, menu and diagnostics subscription.
internal data class CallFrame(
    val visit: String, val channel: String?, val overlay: String?, val presentation: Int,
    val visible: Boolean, val online: Boolean, val call: PhoneCall?, val error: Boolean = false,
    val roomFull: Boolean = false, val pip: Boolean = false, val fullScreenAllowed: Boolean? = null,
    val audio: CallAudio? = null, val video: CallVideo? = null, val status: CallStatus? = null,
)

// Reference equality keeps large member lists out of StateFlow comparisons on Main.
internal class CallRoster(
    val name: String? = null, val avatar: String? = null, val hasUser: Boolean = false,
    val peers: List<CallPeer> = emptyList(), val candidates: List<CallInviteOption> = emptyList(),
    val pending: List<CallInviteOption> = emptyList(), val slots: Int = 0,
)

internal data class CallRead(val id: String, val status: String, val target: String, val kind: String,
    val peer: String?, val full: Boolean)

internal data class CallState(
    val frame: CallFrame,
    val revision: Long = 0,
    val minimized: Boolean = false,
    val diagnostics: Boolean = false,
    val roster: CallRoster? = null,
) {
    val full: Boolean get() = frame.call != null && (!minimized || frame.call.status == "incoming" || frame.error)
    val watching get() = diagnostics && frame.visible && full
    val read: CallRead? get() = frame.call?.takeIf { frame.visible && it.kind != "sip" }?.let {
        CallRead(it.id, it.status, it.target, it.kind, it.peerUserId, full)
    }

    fun display(next: CallFrame): CallState {
        if (frame == next) return this
        val changed = next.call?.id != frame.call?.id || next.presentation != frame.presentation
        val newTarget = changed || next.visit != frame.visit || next.overlay != frame.overlay ||
            next.channel != frame.channel || next.visible != frame.visible || next.call?.status != frame.call?.status
        return copy(
            frame = next, revision = if (newTarget) revision + 1 else revision,
            minimized = !changed && minimized,
            diagnostics = diagnostics && !changed,
            roster = roster.takeUnless {
                changed || next.call?.peerUserId != frame.call?.peerUserId ||
                    next.call?.kind == "channel" && next.call.status != frame.call?.status
            },
        )
    }
}

internal sealed interface CallIntent {
    data object Start : CallIntent
    data object Answer : CallIntent
    data object End : CallIntent
    data object Mute : CallIntent
    data object Speaker : CallIntent
    data object Minimize : CallIntent
    data object Restore : CallIntent
    data object Back : CallIntent
    data object Float : CallIntent
    data object ClearError : CallIntent
    data object ToggleCamera : CallIntent
    data object SwitchCamera : CallIntent
    data object ExitFullscreen : CallIntent
    data object ClearCameraError : CallIntent
    data class Quality(val mode: String) : CallIntent
    data class Diagnostics(val enabled: Boolean) : CallIntent
    data class Invite(val user: String) : CallIntent
    data class CancelInvite(val id: String) : CallIntent
    data class Setting(val id: String) : CallIntent
    data class Audio(val id: String, val value: Boolean? = null) : CallIntent
}

internal data class CallCommand(val revision: Long, val intent: CallIntent)

private sealed interface Event {
    data class Display(val frame: CallFrame) : Event
    data class Action(val command: CallCommand) : Event
    data class Prepared(val read: CallRead, val generation: Long, val roster: CallRoster) : Event
}

private data class Model(val state: CallState, val generation: Long = 0, val subscribed: CallRead? = null)
private data class Effect(
    val subscriptionsChanged: Boolean, val next: Model, val action: CallIntent? = null,
)

private fun Model.update(state: CallState, action: CallIntent? = null): Transition<Model, Effect> {
    val changed = subscribed != state.read
    val next = Model(state, if (changed) generation + 1 else generation, state.read)
    val refresh = changed || this.state.watching != state.watching
    return Transition(next, if (refresh || action != null) Effect(changed, next, action) else null)
}

private fun reduce(model: Model, event: Event): Transition<Model, Effect> {
    val state = model.state
    val frame = state.frame
    val call = frame.call
    when (event) {
        is Event.Display -> return model.update(state.display(event.frame))
        is Event.Prepared -> return if (model.generation == event.generation && model.subscribed == event.read)
            Transition(model.copy(state = state.copy(roster = event.roster))) else Transition(model)
        is Event.Action -> if (event.command.revision != state.revision || !frame.visible) return Transition(model)
    }
    val intent = event.command.intent
    val active = call?.status == "active"
    val allowed = when (intent) {
        CallIntent.Minimize -> return if (state.full && !frame.error && call?.status != "incoming")
            model.update(state.copy(minimized = true, diagnostics = false, revision = state.revision + 1)) else Transition(model)
        CallIntent.Restore -> return if (!state.full && call != null)
            model.update(state.copy(minimized = false, revision = state.revision + 1)) else Transition(model)
        is CallIntent.Diagnostics -> return if (state.full && call?.kind != "sip" && call?.status != "incoming")
            model.update(state.copy(diagnostics = intent.enabled)) else Transition(model)
        CallIntent.Start -> call == null && frame.online && frame.channel != null
        CallIntent.Back -> state.full
        CallIntent.Float -> state.full && active && frame.pip
        CallIntent.Answer -> state.full && call?.status == "incoming"
        CallIntent.End -> state.full
        CallIntent.Mute, CallIntent.Speaker -> state.full && call?.status != "incoming"
        CallIntent.ClearError -> frame.error
        CallIntent.ToggleCamera, CallIntent.SwitchCamera, CallIntent.ClearCameraError ->
            state.full && active && frame.video?.available == true
        CallIntent.ExitFullscreen -> call != null && frame.video?.fullscreen == true
        is CallIntent.Quality -> state.full && frame.video?.available == true && !frame.video.sfu
        is CallIntent.Invite, is CallIntent.CancelInvite -> state.full && active && call.kind == "channel" &&
            frame.online && frame.status?.inviting == false
        is CallIntent.Setting -> !state.full && frame.overlay == "call" &&
            (intent.id != "incoming-screen" || frame.fullScreenAllowed != null)
        is CallIntent.Audio -> if (state.full) active else frame.overlay == "call-audio"
    }
    return if (allowed) model.update(state, intent) else Transition(model)
}

internal class CallStore(
    owner: CoroutineScope,
    initial: CallFrame,
    observe: (CallRead) -> Flow<CallRoster>,
    private val watch: (Boolean) -> Unit,
    perform: CoroutineScope.(CallFrame, CallIntent, () -> Boolean) -> Unit,
) : Store<CallState, CallCommand> {
    private var reading: Job? = null
    private var watching = false
    private val machine = StateMachine(owner, Model(CallState(initial)), Model::state, ::reduce) { effect, send ->
        val next = effect.next
        if (effect.subscriptionsChanged) {
            reading?.cancel()
            reading = next.subscribed?.let { read ->
                launch { observe(read).collect { send(Event.Prepared(read, next.generation, it)) } }
            }
        }
        if (watching != next.state.watching) {
            watching = next.state.watching
            watch(watching)
        }
        effect.action?.let { action ->
            perform(next.state.frame, action) { current(next.state.revision) }
        }
    }

    override val state = machine.state
    private fun current(revision: Long): Boolean = state.value.revision == revision
    fun display(frame: CallFrame) = machine.dispatch(Event.Display(frame))
    override fun dispatch(intent: CallCommand) = machine.dispatch(Event.Action(intent))
    override fun close() {
        machine.close()
        if (watching) watch(false)
        watching = false
    }
}
