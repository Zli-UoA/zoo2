package zoo.android

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import zoo.crypto.*
import zoo.crypto.ffi.RevocationScope
import zoo.crypto.ffi.RevocationStage
import zoo.crypto.ffi.RevocationSummary

@OptIn(ExperimentalCoroutinesApi::class)
class RevocationStoreTest {
    private fun summary(id: String) = RevocationSummary(
        RevocationScope.FULL, RevocationStage.PREPARED, listOf("old"), emptyList(), emptyList(),
        emptyMap(), emptyList(), "", null, 0uL, id,
    )

    private class Devices : RevocationAccess {
        override val pending = MutableStateFlow<RevocationSummary?>(null)
        val response = CompletableDeferred<List<DeviceOption>>()
        var reads = 0
        val abandoned = mutableListOf<String>()
        val executed = mutableListOf<String>()
        var review = false
        override suspend fun devices(): List<DeviceOption> {
            if (++reads == 1) return withContext(NonCancellable) { response.await() }
            return listOf(device("here", current = true), device("old"))
        }

        fun device(id: String, current: Boolean = false) = DeviceOption(id, id, "", null, current, false)
        override fun names(notes: List<NotResignedUser>): Flow<Map<String, String>> = emptyFlow()
        override suspend fun unlock(
            step: RevocationStep.Unlock, method: UnlockMethod, prepared: (RevocationStep.Unlock) -> Unit,
        ): RevocationStep = if (review) RevocationStep.Review(checkNotNull(pending.value), "test", emptyList())
            else RevocationStep.Conflict(checkNotNull(step.resumeId))
        override suspend fun addPasskey() = error("unexpected passkey")
        override suspend fun execute(id: String, progress: (RevocationStage) -> Unit): RevocationResult {
            executed.add(id)
            val summary = checkNotNull(pending.value)
            progress(summary.stage)
            pending.value = null
            return RevocationResult(summary, emptyList(), 0)
        }
        override suspend fun abandon(id: String) { abandoned.add(id) }
        override suspend fun reload() = Unit
        override fun authz(services: Boolean) = Unit
        override fun finished() = Unit
        override fun dispose() = Unit
    }

    private fun RevocationStore.send(intent: RevocationIntent) = dispatch(RevocationCommand(state.value.step, intent))

    @Test fun hiddenDeviceReadCannotChangeTheResumedSelectionOrDeleteThisDevice() = runTest {
        val devices = Devices()
        val store = RevocationStore(backgroundScope, devices) { true }
        store.display(true, true, true)
        store.send(RevocationIntent.Start)
        runCurrent()
        store.display(false, true, true)
        runCurrent()
        store.display(true, true, true)
        runCurrent()
        val selection = assertIs<RevocationStep.Select>(store.state.value.step)
        store.send(RevocationIntent.Device("here", true))
        store.send(RevocationIntent.Device("old", true))
        devices.response.complete(listOf(devices.device("obsolete")))
        runCurrent()
        store.send(RevocationIntent.Next)
        assertEquals(selection, store.state.value.step)
        store.send(RevocationIntent.Acknowledge(true))
        store.send(RevocationIntent.Next)
        store.dispatch(RevocationCommand(selection, RevocationIntent.Dismiss))
        val next = assertIs<RevocationStep.Unlock>(store.state.value.step)
        assertEquals(listOf("old"), next.deleted)
        store.close()
    }

    @Test fun anotherWindowRemovingADeviceInvalidatesTheOldSelectionAndConfirmation() = runTest {
        val devices = Devices()
        val store = RevocationStore(backgroundScope, devices) { true }
        val original = listOf(devices.device("old"), devices.device("here", current = true))
        devices.response.complete(original)
        store.display(true, true, true, original)
        store.send(RevocationIntent.Start)
        runCurrent()
        store.send(RevocationIntent.Device("old", true))
        store.send(RevocationIntent.Acknowledge(true))
        val prior = store.state.value.step
        store.display(true, true, true, original.drop(1))
        store.dispatch(RevocationCommand(prior, RevocationIntent.Next))
        assertEquals(original.drop(1), assertIs<RevocationStep.Select>(store.state.value.step).devices)
        assertTrue(store.state.value.selected.isEmpty())
        assertFalse(store.state.value.authzDone)
        store.display(true, false, false)
        assertEquals(RevocationStep.Idle, store.state.value.step)
        store.close()
    }

    @Test fun executionRequiresConfirmationAndTheSamePendingRecordUntilItStarts() = runTest {
        val devices = Devices().apply { review = true }
        val store = RevocationStore(backgroundScope, devices) { true }
        store.display(true, true, true)
        fun open(id: String) {
            devices.pending.value = summary(id)
            runCurrent()
            store.send(RevocationIntent.Resume(id))
            store.send(RevocationIntent.Open(UnlockMethod.Recovery("")))
            runCurrent()
            assertIs<RevocationStep.Review>(store.state.value.step)
            store.send(RevocationIntent.Execute)
            runCurrent()
            assertTrue(devices.executed.isEmpty())
            store.send(RevocationIntent.Noted(true))
            store.send(RevocationIntent.Execute)
        }
        open("first")
        devices.pending.value = summary("second")
        runCurrent()
        assertTrue(devices.executed.isEmpty())
        assertEquals(RevocationStep.Idle, store.state.value.step)
        open("second")
        runCurrent()
        assertEquals(listOf("second"), devices.executed)
        assertIs<RevocationStep.Done>(store.state.value.step)
        assertFalse(store.state.value.working)
        store.close()
    }

    @Test fun confirmationCanOnlyAbandonTheRevocationThatWasReviewed() = runTest {
        val devices = Devices()
        val store = RevocationStore(backgroundScope, devices) { true }
        devices.pending.value = summary("first")
        store.display(true, true, false)
        runCurrent()
        store.send(RevocationIntent.Resume("first"))
        store.send(RevocationIntent.Open(UnlockMethod.Recovery("")))
        runCurrent()
        assertIs<RevocationStep.Conflict>(store.state.value.step)
        devices.pending.value = summary("replacement")
        store.send(RevocationIntent.Restart)
        runCurrent()
        assertTrue(devices.abandoned.isEmpty())
        assertEquals(RevocationStep.Idle, store.state.value.step)
        assertEquals("replacement", store.state.value.pending?.revocationId)
        store.close()
        val reopened = RevocationStore(backgroundScope, devices) { true }
        reopened.display(true, true, false)
        reopened.send(RevocationIntent.Resume("replacement"))
        reopened.send(RevocationIntent.Open(UnlockMethod.Recovery("")))
        runCurrent()
        reopened.send(RevocationIntent.Restart)
        runCurrent()
        assertEquals(listOf("replacement"), devices.abandoned)
        assertEquals(RevocationStep.Idle, reopened.state.value.step)
        reopened.close()
    }
}
