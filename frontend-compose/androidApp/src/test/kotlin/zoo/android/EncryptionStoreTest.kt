package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class EncryptionStoreTest {
    @Test fun oldDeviceResultsCannotReplaceTheCurrentLoginOrAuthorizeDeletion() = runTest {
        val stale = CompletableDeferred<Unit>()
        val first = EncryptionDevice("device", "old", "")
        val current = EncryptionDevice("device", "new", "")
        val removed = mutableListOf<EncryptionDevice>()
        var loads = 0
        val store = EncryptionStore(backgroundScope, object : EncryptionOperations {
            override suspend fun perform(command: EncryptionCommand): EncryptionResult {
                if (command is EncryptionCommand.Delete) {
                    removed += command.device
                    return EncryptionResult.Done
                }
                val row = if (++loads == 1) withContext(NonCancellable) { stale.await(); first } else current
                return EncryptionResult.Loaded(EncryptionSummary(KeyStatus.Unlocked, listOf(row)))
            }
            override fun close() {}
        })
        store.dispatch(EncryptionIntent.Active(true))
        runCurrent()
        store.dispatch(EncryptionIntent.Active(false))
        store.dispatch(EncryptionIntent.Active(true))
        runCurrent()
        stale.complete(Unit)
        runCurrent()
        assertSame(current, store.state.value.summary?.devices?.single())
        store.dispatch(EncryptionIntent.SelectDevice(first, true))
        store.dispatch(EncryptionCommand.Delete(first))
        runCurrent()
        assertTrue(removed.isEmpty())
        store.dispatch(EncryptionIntent.SelectDevice(current, true))
        store.dispatch(EncryptionCommand.Delete(current))
        store.dispatch(EncryptionCommand.Delete(current))
        runCurrent()
        assertSame(current, removed.single())
    }

    @Test fun pendingRecoveryKeyIsNotSavedBeforeConfirmationOrShownAfterConflict() = runTest {
        var saves = 0
        val store = EncryptionStore(backgroundScope, object : EncryptionOperations {
            override suspend fun perform(command: EncryptionCommand): EncryptionResult = when (command) {
                EncryptionCommand.Load -> EncryptionResult.Loaded(EncryptionSummary(KeyStatus.NotSetUp, emptyList()))
                EncryptionCommand.Begin -> EncryptionResult.Started("sample")
                EncryptionCommand.Complete -> { saves++; EncryptionResult.Conflict }
                else -> error("unexpected")
            }
            override fun close() {}
        })
        store.dispatch(EncryptionIntent.Active(true))
        runCurrent()
        store.dispatch(EncryptionCommand.Begin)
        runCurrent()
        assertTrue(store.state.value.sensitive)
        store.dispatch(EncryptionCommand.Complete)
        runCurrent()
        assertEquals(0, saves)
        store.dispatch(EncryptionIntent.ConfirmKey)
        store.dispatch(EncryptionCommand.Complete)
        runCurrent()
        assertEquals(1, saves)
        assertNull(store.state.value.recoveryKey)
        assertFalse(store.state.value.confirmed)
        assertTrue(store.state.value.failed)
    }

    @Test fun cancellationBetweenNativeCreationAndMainDeliveryClosesTheHandleOnce() = runTest {
        val keys = EncryptionKeys<AutoCloseable>()
        val opened = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var closed = 0
        val job = launch {
            keys.acquire(Dispatchers.IO) {
                val handle = AutoCloseable { closed++ }
                opened.complete(Unit)
                withContext(NonCancellable) { release.await() }
                handle to Unit
            }
        }
        opened.await()
        job.cancel()
        release.complete(Unit)
        job.join()
        keys.close()
        assertEquals(1, closed)
    }
}
