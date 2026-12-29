package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.crypto.DeviceChange
import zoo.deniesDisplayAccess
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal typealias KeyStatus = zoo.crypto.DeviceSetup
internal class EncryptionDevice(val id: String, val name: String, val details: String)
internal class EncryptionSummary(val status: KeyStatus?, val devices: List<EncryptionDevice>, val options: List<DeviceOption> = emptyList())

internal data class EncryptionState(
    val active: Boolean = false, val revision: Long = 0, val command: EncryptionCommand? = null,
    val summary: EncryptionSummary? = null, val failed: Boolean = false, val verified: Boolean = false,
    val connection: Int = 0, val devicesRevision: Long = 0,
    val recoveryKey: String? = null, val confirmed: Boolean = false, val passkeyAdded: Boolean = false,
    val needsReauth: Boolean = false, val recovery: String = "",
    val rename: EncryptionDevice? = null, val remove: EncryptionDevice? = null, val deviceName: String = "",
) {
    override fun toString() = "EncryptionState(status=$status, revision=$revision)"
    val canLoad get() = active && command == null
    val enabled get() = canLoad && (verified || recoveryKey != null || needsReauth)
    val status get() = summary?.status
    val sensitive get() = recoveryKey != null || status == KeyStatus.Locked || needsReauth || recovery.isNotEmpty()
}

internal sealed interface EncryptionIntent {
    class Active(val active: Boolean, val connection: Int = 0, val change: DeviceChange = DeviceChange()) : EncryptionIntent
    class Recovery(val text: String) : EncryptionIntent
    data object ConfirmKey : EncryptionIntent
    class SelectDevice(val device: EncryptionDevice, val delete: Boolean) : EncryptionIntent
    class DeviceName(val text: String) : EncryptionIntent
    data object Dismiss : EncryptionIntent
    data object Cancel : EncryptionIntent
    data object Dispose : EncryptionIntent
    class Completed(val revision: Long, val result: EncryptionResult) : EncryptionIntent
}

internal sealed interface EncryptionCommand : EncryptionIntent {
    data object Load : EncryptionCommand
    data object Begin : EncryptionCommand
    data object AddPasskey : EncryptionCommand
    data object Complete : EncryptionCommand
    data object Continue : EncryptionCommand
    data object UnlockPasskey : EncryptionCommand
    class Unlock(val text: String) : EncryptionCommand
    data object Backup : EncryptionCommand
    data object Restore : EncryptionCommand
    class Verify(val user: String) : EncryptionCommand
    class Rename(val device: EncryptionDevice, val name: String) : EncryptionCommand
    class Delete(val device: EncryptionDevice) : EncryptionCommand
}

internal sealed interface EncryptionResult {
    class Loaded(val summary: EncryptionSummary) : EncryptionResult
    class Started(val recoveryKey: String) : EncryptionResult
    data object PasskeyAdded : EncryptionResult
    data object Reauthenticate : EncryptionResult
    data object Refresh : EncryptionResult
    data object Done : EncryptionResult
    data object Denied : EncryptionResult
    data object Failed : EncryptionResult
    data object Conflict : EncryptionResult
    data object Cancelled : EncryptionResult
}

internal interface EncryptionOperations : AutoCloseable {
    suspend fun perform(command: EncryptionCommand): EncryptionResult
}

private sealed interface EncryptionEffect {
    class Run(val revision: Long, val command: EncryptionCommand, val supersedes: Boolean) : EncryptionEffect
    data object Cancel : EncryptionEffect
}

/** 画面には鍵を使うためのハンドルを出さない。操作が終わるまで所有者が保持する。 */
internal class EncryptionStore(owner: CoroutineScope, private val operations: EncryptionOperations) :
    Store<EncryptionState, EncryptionIntent> {
    private var job: Job? = null
    private val machine = StateMachine<EncryptionState, EncryptionState, EncryptionIntent, EncryptionEffect>(
        owner, EncryptionState(), { it }, ::reduce,
    ) { effect, send ->
        when (effect) {
            EncryptionEffect.Cancel -> job?.cancel()
            is EncryptionEffect.Run -> {
                if (effect.supersedes) job?.cancel()
                job = launch(start = CoroutineStart.UNDISPATCHED) {
                    val result = try { operations.perform(effect.command).also { ensureActive() } }
                    catch (cancelled: CancellationException) {
                        send(EncryptionIntent.Completed(effect.revision, EncryptionResult.Cancelled))
                        throw cancelled
                    }
                    catch (failure: Exception) {
                        if (effect.command == EncryptionCommand.Load && failure.deniesDisplayAccess) EncryptionResult.Denied
                        else EncryptionResult.Failed
                    }
                    send(EncryptionIntent.Completed(effect.revision, result))
                }
            }
        }
    }
    override val state = machine.state
    override fun dispatch(intent: EncryptionIntent) = machine.dispatch(intent)
    override fun close() {
        dispatch(EncryptionIntent.Dispose)
        machine.close()
        // 外部認証や FFI が遅れて完了しても、使用中の鍵を先に閉じない。
        val current = job
        if (current == null) operations.close() else current.invokeOnCompletion { operations.close() }
    }

    private fun reduce(
        old: EncryptionState, intent: EncryptionIntent,
    ): Transition<EncryptionState, EncryptionEffect> {
        fun keep(state: EncryptionState = old) = Transition<EncryptionState, EncryptionEffect>(state)
        fun start(command: EncryptionCommand, state: EncryptionState = old): Transition<EncryptionState, EncryptionEffect> {
            val next = state.copy(revision = old.revision + 1, command = command, failed = false, rename = null, remove = null,
                verified = state.verified && command != EncryptionCommand.Load)
            return Transition(next, EncryptionEffect.Run(next.revision, command, old.command == EncryptionCommand.Load))
        }
        when (intent) {
            EncryptionIntent.Dispose -> return Transition(EncryptionState(), EncryptionEffect.Cancel)
            is EncryptionIntent.Active -> {
                val changed = intent.change.revision != old.devicesRevision
                if (intent.active == old.active && intent.connection == old.connection && !changed) return keep()
                val denied = changed && intent.change.denied
                val summary = old.summary?.takeUnless { denied }?.let { summary ->
                    if (!changed || intent.change.removed.isEmpty()) summary
                    else EncryptionSummary(summary.status, summary.devices.filterNot { it.id in intent.change.removed },
                        summary.options.filterNot { it.deviceId in intent.change.removed })
                }
                val loading = old.command == EncryptionCommand.Load
                val state = old.copy(active = intent.active, connection = intent.connection, verified = false,
                    devicesRevision = intent.change.revision, summary = summary, failed = denied || old.failed,
                    rename = null, remove = null, command = old.command.takeUnless { loading },
                    revision = if (loading) old.revision + 1 else old.revision)
                if (intent.active && !(denied && old.active) && state.command == null &&
                    state.recoveryKey == null && !state.needsReauth) return start(EncryptionCommand.Load, state)
                return if (loading) Transition(state, EncryptionEffect.Cancel) else keep(state)
            }
            is EncryptionIntent.Completed -> {
                if (old.revision != intent.revision || old.command == null) return keep()
                val state = old.copy(command = null)
                return when (val result = intent.result) {
                    is EncryptionResult.Loaded -> keep(state.copy(summary = result.summary, verified = true,
                        recovery = state.recovery.takeIf { result.summary.status == KeyStatus.Locked }.orEmpty()))
                    is EncryptionResult.Started -> keep(state.copy(recoveryKey = result.recoveryKey,
                        confirmed = false, passkeyAdded = false))
                    EncryptionResult.PasskeyAdded -> keep(state.copy(passkeyAdded = true))
                    EncryptionResult.Reauthenticate -> keep(state.copy(needsReauth = true, recovery = ""))
                    EncryptionResult.Refresh, EncryptionResult.Conflict -> {
                        val reset = state.copy(recovery = "", recoveryKey = null, needsReauth = false,
                            confirmed = false, passkeyAdded = false, failed = result == EncryptionResult.Conflict)
                        if (!state.active || reset.failed) keep(reset) else start(EncryptionCommand.Load, reset)
                    }
                    EncryptionResult.Done, EncryptionResult.Cancelled -> keep(state)
                    EncryptionResult.Denied -> keep(state.copy(failed = true, verified = false, summary = null, recovery = ""))
                    EncryptionResult.Failed -> keep(state.copy(failed = true))
                }
            }
            EncryptionIntent.Cancel -> return if (old.command == null) keep() else Transition(old, EncryptionEffect.Cancel)
            EncryptionIntent.Dismiss -> return keep(old.copy(rename = null, remove = null, deviceName = ""))
            else -> Unit
        }
        if (!old.canLoad || (!old.enabled && intent !is EncryptionCommand.Load)) return keep()
        return when (intent) {
            is EncryptionIntent.Recovery -> if (old.status == KeyStatus.Locked) keep(old.copy(recovery = intent.text)) else keep()
            EncryptionIntent.ConfirmKey -> if (old.recoveryKey != null) keep(old.copy(confirmed = !old.confirmed)) else keep()
            is EncryptionIntent.SelectDevice -> if (old.summary?.devices?.contains(intent.device) != true) keep()
                else if (intent.delete) keep(old.copy(remove = intent.device))
                else keep(old.copy(rename = intent.device, deviceName = intent.device.name))
            is EncryptionIntent.DeviceName -> if (old.rename != null) keep(old.copy(deviceName = intent.text)) else keep()
            is EncryptionCommand -> {
                val allowed = when (intent) {
                    EncryptionCommand.Load -> true
                    EncryptionCommand.Begin -> old.status == KeyStatus.NotSetUp && old.recoveryKey == null
                    EncryptionCommand.AddPasskey -> old.recoveryKey != null && !old.passkeyAdded
                    EncryptionCommand.Complete -> old.recoveryKey != null && old.confirmed
                    EncryptionCommand.Continue -> old.needsReauth
                    EncryptionCommand.UnlockPasskey -> old.status == KeyStatus.Locked && !old.needsReauth
                    is EncryptionCommand.Unlock -> old.status == KeyStatus.Locked && !old.needsReauth &&
                        intent.text.isNotBlank() && old.recovery == intent.text
                    EncryptionCommand.Backup, EncryptionCommand.Restore, is EncryptionCommand.Verify -> old.status == KeyStatus.Unlocked
                    is EncryptionCommand.Delete -> intent.device === old.remove
                    is EncryptionCommand.Rename -> intent.device === old.rename && intent.name == old.deviceName.trim() &&
                        intent.name.isNotBlank() && intent.name.codePointCount(0, intent.name.length) <= 100
                }
                if (allowed) start(intent) else keep()
            }
        }
    }
}
