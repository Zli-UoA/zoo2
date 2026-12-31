package zoo.android.phone

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import zoo.android.ui.TopPage
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition
import zoo.phone.SipRegistration

internal data class SipContact(val name: String, val extension: String, val id: String? = null)
internal class SipLine(
    val id: String?, val shared: Boolean, val name: String = "", val number: String = "",
    val path: String = "/sip/ws", val domain: String = "", val username: String = "",
    val members: List<String> = emptyList(), val phones: List<SipContact> = emptyList(),
    val connect: Boolean = false, val manage: Boolean = false,
)
internal class SipDirectory(
    val lines: List<SipLine> = emptyList(),
    val members: Map<String, String> = emptyMap(),
    val enabled: Boolean? = null,
    val current: () -> Boolean = { true },
) {
    fun line(id: String?) = lines.firstOrNull { it.id == id }
}

internal fun dialNumber(value: String) = Regex("\\+?[0-9]{1,32}").matches(value)

// Text, IME composition and password stay in the local editor. A submitted value lives only for the write.
internal class SipSubmission(val line: SipLine, val password: String) {
    fun valid() = with(line) {
        name.isNotBlank() && name.length <= 100 && path.startsWith("/sip/") &&
            Regex("/[A-Za-z0-9/_.-]+").matches(path) && !path.contains("..") &&
            listOf(domain, username).all { Regex("[A-Za-z0-9._-]{1,128}").matches(it) } &&
            (id != null || password.isNotEmpty()) && password.length <= 1024 &&
            (number.isEmpty() || dialNumber(number)) && phones.size <= 100 && phones.all {
                it.name.isNotBlank() && it.name.length <= 100 && dialNumber(it.extension)
            }
    }
}

internal data class SipFrame(
    val visible: Boolean, val online: Boolean, val enabled: Boolean, val loading: Boolean, val error: Boolean,
    val writing: Boolean, val writeError: Boolean, val busy: Boolean, val inCall: Boolean,
    val registration: SipRegistration, val connectionError: String?,
    val connection: Int = 0, val denied: Boolean = false,
)

internal data class SipState(
    val shared: Boolean, val frame: SipFrame, val visit: Long = 0, val refresh: Long = 0,
    val ready: Boolean = false, val directory: SipDirectory = SipDirectory(current = { false }),
    val editor: SipLine? = null, val deleting: SipLine? = null, val operation: Long = 0,
) {
    val canManage get() = ready && frame.visible && frame.online && frame.enabled && directory.current() &&
        !frame.denied && !frame.loading && !frame.error && !frame.writing
    val canConnect get() = !shared && canManage && !frame.busy && frame.registration.status == "offline"
    val canDial get() = !shared && canManage && frame.registration.status == "ready" &&
        !frame.busy && !frame.inCall && directory.line(frame.registration.lineId)?.connect == true
    fun manages(line: SipLine?) = line != null && line.shared == shared && line.manage

    // The first rendered buttons belong to the visit that SideEffect will activate after composition.
    fun display(next: SipFrame): SipState {
        if (frame == next) return this
        val changed = frame.visible != next.visible || frame.online != next.online || frame.connection != next.connection
        val state = if (changed) copy(frame = next, visit = visit + 1, refresh = refresh + 1, ready = false)
            else copy(frame = next)
        return if (!next.denied || frame.denied) state else state.copy(
            directory = SipDirectory(current = { false }), editor = null, deleting = null, operation = operation + 1,
        )
    }
}

internal sealed interface SipIntent {
    data object Refresh : SipIntent
    data class Navigate(val page: TopPage?) : SipIntent
    data class Edit(val id: String?) : SipIntent
    data class Delete(val id: String) : SipIntent
    data class Confirm(val id: String) : SipIntent
    data class Save(val input: SipSubmission) : SipIntent
    data object CancelEdit : SipIntent
    data object CancelDelete : SipIntent
    data class Connect(val id: String) : SipIntent
    data class Disconnect(val id: String) : SipIntent
    data class Dial(val id: String, val number: String, val contact: Boolean = false) : SipIntent
}

internal data class SipCommand(val visit: Long, val operation: Long, val action: SipIntent)

private sealed interface SipEvent {
    data class Display(val frame: SipFrame) : SipEvent
    data class Directory(val visit: Long, val directory: SipDirectory) : SipEvent
    data class Loaded(val refresh: Long) : SipEvent
    data class Written(val operation: Long, val deleted: String?) : SipEvent
    data class Command(val value: SipCommand) : SipEvent
}

private sealed interface SipEffect {
    data class Read(val state: SipState, val observe: Boolean) : SipEffect
    data class Perform(val operation: Long, val action: SipIntent) : SipEffect
}

private fun reduceSip(state: SipState, event: SipEvent): Transition<SipState, SipEffect> {
    fun ignore() = Transition<SipState, SipEffect>(state)
    fun perform(action: SipIntent) = Transition(state, SipEffect.Perform(state.operation, action))
    when (event) {
        is SipEvent.Display -> {
            val next = state.display(event.frame)
            return Transition(next, if (next.visit == state.visit) null else SipEffect.Read(next, observe = true))
        }
        is SipEvent.Directory -> {
            if (state.visit != event.visit || !state.frame.visible) return ignore()
            if (state.frame.denied && !event.directory.current()) return ignore()
            fun kept(line: SipLine?) = line?.takeIf { it.id == null || state.manages(event.directory.line(it.id)) }
            val editor = kept(state.editor)
            val deleting = kept(state.deleting)
            val removed = editor !== state.editor || deleting !== state.deleting
            return Transition(state.copy(directory = event.directory, editor = editor, deleting = deleting,
                operation = if (removed) state.operation + 1 else state.operation))
        }
        is SipEvent.Loaded -> return if (state.refresh == event.refresh && state.frame.visible)
            Transition(state.copy(ready = true)) else ignore()
        is SipEvent.Written -> return if (state.operation == event.operation)
            Transition(state.copy(editor = state.editor?.takeIf { event.deleted != null && it.id != event.deleted },
                deleting = null, operation = state.operation + 1)) else ignore()
        is SipEvent.Command -> if (event.value.visit != state.visit || event.value.operation != state.operation ||
            !state.frame.visible) return ignore()
    }
    val frame = state.frame
    val action = event.value.action
    val next = state.operation + 1
    return when (action) {
        is SipIntent.Navigate -> perform(action)
        SipIntent.Refresh -> if (frame.online && !frame.loading) {
            val refreshing = state.copy(ready = false, refresh = state.refresh + 1)
            Transition(refreshing, SipEffect.Read(refreshing, observe = false))
        } else ignore()
        is SipIntent.Edit -> {
            if (!state.canManage) return ignore()
            val line = if (action.id == null) SipLine(null, state.shared)
                else state.directory.line(action.id)?.takeIf(state::manages) ?: return ignore()
            Transition(state.copy(editor = line, deleting = null, operation = next))
        }
        is SipIntent.Delete -> {
            val line = state.directory.line(action.id)?.takeIf(state::manages) ?: return ignore()
            if (state.canManage) Transition(state.copy(deleting = line, operation = next)) else ignore()
        }
        SipIntent.CancelEdit -> if (!frame.writing) Transition(state.copy(editor = null, operation = next)) else ignore()
        SipIntent.CancelDelete -> if (!frame.writing) Transition(state.copy(deleting = null, operation = next)) else ignore()
        is SipIntent.Confirm -> if (state.canManage && state.deleting?.id == action.id &&
            state.manages(state.directory.line(action.id))) perform(action) else ignore()
        is SipIntent.Save -> {
            val line = action.input.line
            if (state.canManage && state.editor != null && line.id == state.editor.id && line.shared == state.shared &&
                (line.id == null || state.manages(state.directory.line(line.id))) && action.input.valid()) perform(action) else ignore()
        }
        is SipIntent.Connect -> if (state.canConnect &&
            state.directory.line(action.id)?.connect == true) perform(action) else ignore()
        is SipIntent.Disconnect -> if (!state.shared && action.id == frame.registration.lineId) perform(action) else ignore()
        is SipIntent.Dial -> if (state.canDial && action.id == frame.registration.lineId && dialNumber(action.number) &&
            (!action.contact || state.directory.line(action.id)?.phones?.any { it.extension == action.number } == true))
            perform(action) else ignore()
    }
}

internal class SipStore(
    owner: CoroutineScope, shared: Boolean, initial: SipFrame,
    directory: () -> Flow<SipDirectory>, refresh: suspend () -> Unit,
    perform: (SipIntent, () -> Unit) -> Unit,
) : Store<SipState, SipCommand> {
    private var observer: Job? = null
    private var loading: Job? = null
    private val machine = StateMachine(owner, SipState(shared, initial.copy(visible = false)), { it }, ::reduceSip) { effect, send ->
        when (effect) {
            is SipEffect.Read -> {
                val next = effect.state
                if (effect.observe) {
                    observer?.cancel()
                    if (next.frame.visible) observer = launch {
                        directory().collect { send(SipEvent.Directory(next.visit, it)) }
                    }
                }
                loading?.cancel()
                if (next.frame.visible && next.frame.online) loading = launch {
                    refresh()
                    ensureActive()
                    send(SipEvent.Loaded(next.refresh))
                }
            }
            is SipEffect.Perform -> perform(effect.action) {
                send(SipEvent.Written(effect.operation, (effect.action as? SipIntent.Confirm)?.id))
            }
        }
    }
    override val state = machine.state
    fun display(frame: SipFrame) = machine.dispatch(SipEvent.Display(frame))
    override fun dispatch(intent: SipCommand) = machine.dispatch(SipEvent.Command(intent))
    override fun close() = machine.close()
}
