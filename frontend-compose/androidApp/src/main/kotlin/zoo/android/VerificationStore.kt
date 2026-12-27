package zoo.android

import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import zoo.crypto.QrScanResult
import zoo.crypto.SasController
import zoo.crypto.SasEntry
import zoo.crypto.ffi.SasPhase
import zoo.mvi.StateMachine
import zoo.mvi.Transition

/** 再認証を表示している間も同じ検証を保つ。非表示の間は新しい要求を開かない。 */
@Composable
internal fun rememberVerification(platform: AndroidPlatform, visible: Boolean): SasEntry? {
    val controller = platform.e2ee?.sas ?: return null
    var entry by remember(controller) { mutableStateOf(controller.entries.value.firstOrNull().takeIf { visible }) }
    rememberScreenStore<Boolean, Nothing, Unit>(controller, visible,
        { if (it) setOf(Unit) else emptySet() }, {
            controller.entries.collect { entry = it.firstOrNull() }
        }) { _, _ -> }
    return if (visible) entry?.takeIf { it === controller.entries.value.firstOrNull() } else entry
}

internal data class VerificationState(
    val scanning: Boolean = false, val camera: CameraState? = null, val otherCode: Boolean = false,
    val running: Boolean = false,
)

internal sealed interface VerificationIntent {
    data object Scan : VerificationIntent
    data object ShowCode : VerificationIntent
    class Camera(val value: CameraState) : VerificationIntent
    class Result(val retry: Boolean) : VerificationIntent
    class Read(val bytes: ByteArray, val accepted: CompletableDeferred<Boolean>) : VerificationIntent {
        fun finish(success: Boolean) {
            bytes.fill(0)
            accepted.complete(success)
        }
    }
    class Ignore(val read: Read) : VerificationIntent
    enum class Action : VerificationIntent { Accept, Cancel, Emoji, ConfirmQr, Confirm, Mismatch, RetrySave, Dismiss }
}

internal fun verificationStore(
    owner: CoroutineScope,
    current: () -> Boolean,
    perform: suspend (VerificationIntent) -> Boolean,
) = StateMachine<VerificationState, VerificationState, VerificationIntent, VerificationIntent>(
    owner, VerificationState(), { it }, { state, intent ->
        when {
            intent is VerificationIntent.Result -> Transition(state.copy(running = false, otherCode = intent.retry))
            intent is VerificationIntent.Camera -> Transition(if (state.scanning) state.copy(camera = intent.value) else state)
            intent is VerificationIntent.Read && (state.running || !state.scanning) ->
                Transition(state, VerificationIntent.Ignore(intent))
            state.running -> Transition(state)
            intent == VerificationIntent.Scan -> Transition(VerificationState(scanning = true))
            intent == VerificationIntent.ShowCode -> Transition(VerificationState())
            else -> Transition(state.copy(running = true), intent)
        }
    },
) { intent, send ->
    if (intent is VerificationIntent.Ignore) {
        intent.read.finish(false)
        return@StateMachine
    }
    // 段階が進んだ後も、受理した検証メッセージの送信と再認証は続ける。
    owner.launch {
        var accepted = false
        try {
            if (current()) accepted = perform(intent)
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { /* SasController が失敗を発行する。 */ }
        finally {
            if (intent is VerificationIntent.Read) intent.finish(accepted)
            send(VerificationIntent.Result(intent is VerificationIntent.Read && !accepted))
        }
    }.invokeOnCompletion {
        if (intent is VerificationIntent.Read && !intent.accepted.isCompleted) intent.finish(false)
    }
}

@Composable
internal fun rememberVerificationStore(entry: SasEntry, controller: SasController?, owner: CoroutineScope) =
    key(controller, entry.view.transactionId, entry.view.phase) {
        val txn = entry.view.transactionId
        val phase = entry.view.phase
        val authenticator = LocalActivityActions.current?.reauth
        val currentAuth by rememberUpdatedState(authenticator)
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        val store = remember {
            verificationStore(owner, current = {
                val current = controller?.entries?.value?.firstOrNull()
                lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && current != null &&
                    current.view.transactionId == txn && current.view.phase == phase &&
                    (!current.busy || phase == SasPhase.CANCELLED)
            }) { intent ->
                val target = controller ?: return@verificationStore false
                fun reauth() = owner.async {
                    try { currentAuth?.reauthenticate() }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { null }
                }
                when (intent) {
                    VerificationIntent.Action.Accept -> target.accept(txn)
                    VerificationIntent.Action.Cancel -> target.cancel(txn)
                    VerificationIntent.Action.Emoji -> target.startSas(txn)
                    VerificationIntent.Action.ConfirmQr -> target.confirmQr(txn, reauth())
                    VerificationIntent.Action.Confirm -> target.confirm(txn, reauth())
                    VerificationIntent.Action.Mismatch -> target.mismatch(txn)
                    VerificationIntent.Action.RetrySave -> target.retrySave(txn, reauth())
                    VerificationIntent.Action.Dismiss -> target.dismiss(txn)
                    is VerificationIntent.Read -> return@verificationStore target.scanQr(txn, intent.bytes) == QrScanResult.ACCEPTED
                    else -> return@verificationStore false
                }
                true
            }
        }
        DisposableEffect(store) { onDispose { store.close() } }
        store
    }
