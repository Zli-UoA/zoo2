package zoo.android

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import zoo.crypto.*
import zoo.crypto.ffi.RevocationScope
import zoo.crypto.ffi.RevocationStage
import zoo.crypto.ffi.RevocationSummary
import zoo.mvi.ScreenStore
import zoo.mvi.Store

internal data class DeviceOption(
    val deviceId: String, val displayName: String?, val created: String, val lastSeen: String?,
    val current: Boolean, val signed: Boolean,
)

internal sealed interface RevocationStep {
    data object Idle : RevocationStep
    data class Select(val devices: List<DeviceOption>) : RevocationStep
    data class Unlock(
        val scope: RevocationScope, val deleted: List<String>, val resumeId: String?, val alreadyDeleted: Boolean = false,
    ) : RevocationStep
    // 新しいリカバリーキーはこの訪問の確認中だけ保持する。ログや保存用データには含めない。
    class Review(val summary: RevocationSummary, val recoveryKey: String?, val notes: List<NotResignedUser>) : RevocationStep
    data class Running(val stage: RevocationStage) : RevocationStep
    data class Done(val result: RevocationResult) : RevocationStep
    data class Conflict(val id: String?) : RevocationStep
}

internal data class RevocationView(
    val visible: Boolean = false, val enabled: Boolean = false, val unlocked: Boolean = false,
    val step: RevocationStep = RevocationStep.Idle,
    val pending: RevocationSummary? = null,
    val loadingDevices: Boolean = false,
    val working: Boolean = false,
    val failed: Boolean = false,
    val selected: Set<String> = emptySet(),
    val fullScope: Boolean = true,
    val authzDone: Boolean = false,
    val keyNoted: Boolean = false,
    val names: Map<String, String> = emptyMap(),
) {
    val can get() = visible && enabled && !loadingDevices && !working

    fun updated(summary: RevocationSummary?): RevocationView {
        val changed = when (step) {
            is RevocationStep.Select -> summary != null
            is RevocationStep.Unlock -> step.resumeId != summary?.revocationId
            is RevocationStep.Review -> step.summary.revocationId != summary?.revocationId
            is RevocationStep.Conflict -> step.id != summary?.revocationId
            else -> false
        }
        if (changed && !working) return RevocationView(visible, enabled, unlocked, pending = summary, failed = true)
        return copy(pending = summary, loadingDevices = loadingDevices && summary == null)
    }
}

internal sealed interface RevocationIntent {
    data object Start : RevocationIntent
    data class Resume(val id: String) : RevocationIntent
    data class Device(val id: String, val checked: Boolean) : RevocationIntent
    data class Scope(val full: Boolean) : RevocationIntent
    data class Acknowledge(val checked: Boolean) : RevocationIntent
    data object Next : RevocationIntent
    data class Noted(val checked: Boolean) : RevocationIntent
    class Open(val method: UnlockMethod) : RevocationIntent
    data object AddPasskey : RevocationIntent
    data object Execute : RevocationIntent
    data object Restart : RevocationIntent
    data object Dismiss : RevocationIntent
    data class Authz(val services: Boolean) : RevocationIntent
}

internal interface RevocationAccess {
    val pending: StateFlow<RevocationSummary?>
    suspend fun devices(): List<DeviceOption>
    fun names(notes: List<NotResignedUser>): Flow<Map<String, String>>
    suspend fun unlock(
        step: RevocationStep.Unlock, method: UnlockMethod, prepared: (RevocationStep.Unlock) -> Unit,
    ): RevocationStep
    suspend fun addPasskey()
    suspend fun execute(id: String, progress: (RevocationStage) -> Unit): RevocationResult
    suspend fun abandon(id: String)
    suspend fun reload()
    fun authz(services: Boolean)
    fun finished()
    fun dispose()
}

internal class RevocationCommand(val from: RevocationStep, val intent: RevocationIntent)

/** 端末選択と実行中の手順を訪問に結び付ける。再開・続行・破棄には表示した失効 ID を使う。 */
internal class RevocationStore(
    owner: CoroutineScope, private val access: RevocationAccess, private val current: () -> Boolean,
) : Store<RevocationView, RevocationCommand> {
    private sealed interface Read {
        data object Pending : Read
        data object Devices : Read
        data class Names(val review: RevocationStep.Review) : Read
    }
    private val scope = CoroutineScope(owner.coroutineContext + Job(owner.coroutineContext[Job]))
    private val screen = ScreenStore<RevocationView, RevocationCommand, Read>(
        scope, RevocationView(pending = access.pending.value), { view ->
            buildSet {
                if (!view.visible) return@buildSet
                add(Read.Pending)
                if (view.loadingDevices && view.enabled && view.unlocked) add(Read.Devices)
                val review = view.step as? RevocationStep.Review
                if (review != null && review.notes.isNotEmpty()) add(Read.Names(review))
            }
        }, ::observe, ::act,
    )
    override val state = screen.state
    override fun dispatch(intent: RevocationCommand) = screen.dispatch(intent)

    fun display(visible: Boolean, enabled: Boolean, unlocked: Boolean, devices: List<DeviceOption>? = null) {
        val view = state.value
        val step = view.step
        val selecting = step is RevocationStep.Select ||
            (step is RevocationStep.Unlock && step.resumeId == null && !step.alreadyDeleted)
        val next = when {
            view.working || !selecting -> view
            !unlocked -> RevocationView(pending = view.pending)
            devices == null -> view
            step is RevocationStep.Select && step.devices != devices ||
                step is RevocationStep.Unlock && step.deleted.any { id -> devices.none { it.deviceId == id && !it.current } } ->
                view.copy(step = RevocationStep.Select(devices), selected = emptySet(), authzDone = false)
            else -> view
        }
        screen.display(next.copy(visible = visible, enabled = enabled, unlocked = unlocked,
            loadingDevices = next.loadingDevices && unlocked))
    }

    override fun close() {
        screen.display(RevocationView())
        screen.close()
        scope.cancel()
        access.dispose()
    }

    private suspend fun observe(read: Read) {
        when (read) {
            Read.Pending -> access.pending.collect { pending ->
                screen.display(state.value.updated(pending))
            }
            Read.Devices -> try {
                val devices = access.devices()
                currentCoroutineContext().ensureActive()
                if (current() && state.value.loadingDevices && access.pending.value == null) {
                    screen.display(state.value.copy(step = RevocationStep.Select(devices), loadingDevices = false))
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                screen.display(state.value.copy(loadingDevices = false, failed = true))
            }
            is Read.Names -> access.names(read.review.notes).collect { names ->
                if (state.value.step === read.review) screen.display(state.value.copy(names = names))
            }
        }
    }

    private fun act(view: RevocationView, command: RevocationCommand) {
        if (view.step !== command.from || !view.visible || !current()) return
        val step = view.step
        val intent = command.intent
        if (intent is RevocationIntent.Authz) {
            if (step is RevocationStep.Select || step is RevocationStep.Done) access.authz(intent.services)
            return
        }
        if (view.working || view.loadingDevices) return
        when (intent) {
            is RevocationIntent.Device -> if (step is RevocationStep.Select &&
                step.devices.any { it.deviceId == intent.id && !it.current }) {
                screen.display(view.copy(selected = if (intent.checked) view.selected + intent.id else view.selected - intent.id))
            }
            is RevocationIntent.Scope -> if (step is RevocationStep.Select) screen.display(view.copy(fullScope = intent.full))
            is RevocationIntent.Acknowledge -> if (step is RevocationStep.Select) screen.display(view.copy(authzDone = intent.checked))
            is RevocationIntent.Noted -> if (step is RevocationStep.Review) screen.display(view.copy(keyNoted = intent.checked))
            else -> if (view.can) perform(view, intent)
        }
    }

    private fun perform(view: RevocationView, intent: RevocationIntent) {
        val step = view.step
        val pending = access.pending.value
        when (intent) {
            RevocationIntent.Start -> if (step == RevocationStep.Idle && pending == null && view.unlocked) {
                screen.display(view.copy(selected = emptySet(), loadingDevices = true, authzDone = false, failed = false))
            }
            is RevocationIntent.Resume -> if (step == RevocationStep.Idle && pending?.revocationId == intent.id) {
                screen.display(view.copy(step = RevocationStep.Unlock(pending.scope, pending.deletedDevices, intent.id)))
            }
            RevocationIntent.Next -> if (step is RevocationStep.Select && view.authzDone && view.unlocked && pending == null) {
                val selectedScope = if (view.fullScope) RevocationScope.FULL else RevocationScope.DEVICE_ONLY
                screen.display(view.copy(step = RevocationStep.Unlock(selectedScope, view.selected.toList(), null)))
            }
            RevocationIntent.Dismiss -> if (step is RevocationStep.Select || step is RevocationStep.Unlock || step is RevocationStep.Done) {
                screen.display(view.copy(step = RevocationStep.Idle, failed = false, names = emptyMap()))
            }
            is RevocationIntent.Open -> if (step is RevocationStep.Unlock && pending?.revocationId == step.resumeId &&
                (step.resumeId != null || step.alreadyDeleted || view.unlocked)) {
                execute(view) {
                    access.unlock(step, intent.method) { prepared -> screen.display(state.value.copy(step = prepared)) }
                }
            }
            RevocationIntent.AddPasskey -> if (step is RevocationStep.Review && step.recoveryKey != null &&
                pending?.revocationId == step.summary.revocationId) {
                execute(view) {
                    access.addPasskey()
                    step
                }
            }
            RevocationIntent.Execute -> if (step is RevocationStep.Review && (step.recoveryKey == null || view.keyNoted) &&
                pending?.revocationId == step.summary.revocationId) {
                execute(view.copy(step = RevocationStep.Running(step.summary.stage), names = emptyMap())) {
                    val result = access.execute(step.summary.revocationId) { progress ->
                        screen.display(state.value.copy(step = RevocationStep.Running(progress)))
                    }
                    RevocationStep.Done(result)
                }
            }
            RevocationIntent.Restart -> if (step is RevocationStep.Conflict && pending?.revocationId == step.id) {
                execute(view) {
                    // サーバーとの不一致で開始前に止まった場合は、破棄する記録がない。
                    if (step.id != null) access.abandon(step.id)
                    RevocationStep.Idle
                }
            }
            else -> Unit
        }
    }

    private fun execute(view: RevocationView, work: suspend () -> RevocationStep) {
        screen.display(view.copy(working = true, failed = false))
        val expected = access.pending.value?.revocationId
        scope.launch {
            // 同期完了する端末操作でも、先に working を反映して二重実行を防ぐ。
            yield()
            try {
                if (!current() || access.pending.value?.revocationId != expected) {
                    screen.display(state.value.copy(step = RevocationStep.Idle, failed = true, names = emptyMap()))
                    return@launch
                }
                val step = work()
                ensureActive()
                screen.display(state.value.copy(step = step, keyNoted = view.keyNoted && step === view.step))
                if (step is RevocationStep.Done) access.finished()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                ensureActive()
                val pending = access.pending.value
                if (failure is RevocationException.Conflict || failure is RevocationException.ServerKeyMismatch) {
                    val interrupted = state.value.step as? RevocationStep.Unlock
                    val id = if (interrupted != null) interrupted.resumeId else expected
                    screen.display(state.value.copy(step = RevocationStep.Conflict(id)))
                } else {
                    // 中断した処理の再認証や保存を勝手にやり直さず、保存済みの手順から再開する。
                    val unlock = state.value.step as? RevocationStep.Unlock
                    val interrupted = state.value.step is RevocationStep.Running || failure is RevocationException.Changed ||
                        failure is RevocationException.Pending || unlock != null && unlock.resumeId != pending?.revocationId
                    if (interrupted) access.reload()
                    screen.display(state.value.copy(failed = true, step = if (interrupted) RevocationStep.Idle else state.value.step))
                }
            } finally {
                if (isActive) {
                    val latest = state.value
                    // OS の再認証ダイアログが取り消された場合も保存済みの手順から続けられる。
                    val next = if (latest.step is RevocationStep.Running)
                        latest.copy(step = RevocationStep.Idle, failed = true) else latest
                    screen.display(next.copy(working = false).updated(access.pending.value))
                }
            }
        }
    }
}
