package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class VerificationStoreTest {
    @Test fun expiredTransactionNeverStartsReauthenticationOrConsumesCameraData() = runTest {
        var current = true
        val operations = mutableListOf<VerificationIntent>()
        val store = verificationStore(backgroundScope, { current }) { operations += it; true }
        store.dispatch(VerificationIntent.Action.Confirm)
        current = false
        runCurrent()
        store.dispatch(VerificationIntent.Scan)
        val accepted = CompletableDeferred<Boolean>()
        store.dispatch(VerificationIntent.Read(byteArrayOf(1), accepted))
        runCurrent()
        assertFalse(accepted.await())
        assertTrue(operations.isEmpty())
    }

    @Test fun unrelatedScanCanBeRetriedAndLateCameraErrorsDoNotCoverTheDisplayedCode() = runTest {
        val pending = CompletableDeferred<Boolean>()
        val store = verificationStore(backgroundScope, { true }) { pending.await() }
        store.dispatch(VerificationIntent.Scan)
        store.dispatch(VerificationIntent.Camera(CameraState.RUNNING))
        val accepted = CompletableDeferred<Boolean>()
        store.dispatch(VerificationIntent.Read(byteArrayOf(1), accepted))
        runCurrent()
        assertTrue(store.state.value.running)
        val duplicate = VerificationIntent.Read(byteArrayOf(5), CompletableDeferred())
        store.dispatch(duplicate)
        assertFalse(duplicate.accepted.await())
        assertContentEquals(byteArrayOf(0), duplicate.bytes)
        assertTrue(store.state.value.running)
        pending.complete(false)
        runCurrent()
        assertFalse(accepted.await())
        assertTrue(store.state.value.otherCode)
        store.dispatch(VerificationIntent.ShowCode)
        store.dispatch(VerificationIntent.Camera(CameraState.FAILED))
        assertNull(store.state.value.camera)
        assertFalse(store.state.value.scanning)
    }
}
