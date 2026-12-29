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

    @Test fun failedDeviceRefreshKeepsNamesButCannotAuthorizeDeletionAndDenialDropsThem() = runTest {
        val device = EncryptionDevice("other", "以前のブラウザ", "")
        var calls = 0
        val store = EncryptionStore(backgroundScope, object : EncryptionOperations {
            override suspend fun perform(command: EncryptionCommand): EncryptionResult {
                check(command == EncryptionCommand.Load)
                return when (++calls) {
                    1 -> EncryptionResult.Loaded(EncryptionSummary(KeyStatus.Unlocked, listOf(device)))
                    2 -> throw zoo.ApiException(503)
                    3 -> throw zoo.ApiException(403)
                    else -> EncryptionResult.Loaded(EncryptionSummary(KeyStatus.Locked, emptyList()))
                }
            }
            override fun close() {}
        })
        store.dispatch(EncryptionIntent.Active(true))
        runCurrent()
        store.dispatch(EncryptionCommand.Load)
        runCurrent()
        assertSame(device, store.state.value.summary?.devices?.single())
        assertTrue(store.state.value.failed)
        store.dispatch(EncryptionIntent.SelectDevice(device, true))
        assertNull(store.state.value.remove)
        store.dispatch(EncryptionCommand.Load)
        runCurrent()
        assertNull(store.state.value.summary)
        assertTrue(store.state.value.failed)
        store.dispatch(EncryptionCommand.Load)
        runCurrent()
        assertTrue(assertNotNull(store.state.value.summary).devices.isEmpty())
        assertEquals(KeyStatus.Locked, store.state.value.status)
        assertEquals(4, calls)
        store.close()
    }

    @Test fun anotherWindowAndANewNetworkSupersedeTheSlowDeviceList() = runTest {
        val old = EncryptionDevice("old", "removed", "")
        val added = EncryptionDevice("new", "verified", "")
        val other = EncryptionDevice("other", "remains", "")
        val changes = zoo.crypto.DeviceChange(1, setOf(old.id))
        val late = CompletableDeferred<Unit>()
        val refresh = CompletableDeferred<Unit>()
        var calls = 0
        val store = EncryptionStore(backgroundScope, object : EncryptionOperations {
            override suspend fun perform(command: EncryptionCommand): EncryptionResult {
                val rows = when (++calls) {
                    1 -> listOf(old, other)
                    2 -> withContext(NonCancellable) { late.await(); throw zoo.ApiException(403) }
                    3 -> { refresh.await(); listOf(added) }
                    else -> error("unexpected")
                }
                return EncryptionResult.Loaded(EncryptionSummary(KeyStatus.Unlocked, rows))
            }
            override fun close() {}
        })
        store.dispatch(EncryptionIntent.Active(true))
        runCurrent()
        store.dispatch(EncryptionIntent.Active(true, 0, changes))
        runCurrent()
        assertSame(other, store.state.value.summary?.devices?.single())
        assertFalse(store.state.value.enabled)
        store.dispatch(EncryptionIntent.Active(true, 1, changes))
        refresh.complete(Unit)
        runCurrent()
        late.complete(Unit)
        runCurrent()
        assertSame(added, store.state.value.summary?.devices?.single())
        assertTrue(store.state.value.enabled)
        store.dispatch(EncryptionIntent.Active(true, 1, zoo.crypto.DeviceChange(2, denied = true)))
        assertNull(store.state.value.summary)
        assertFalse(store.state.value.enabled)
        assertEquals(3, calls)
        store.close()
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
