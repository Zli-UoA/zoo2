package zoo.android.update

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class UpdateStoreTest {
    private class Device : UpdateDevice {
        override val automatic = true
        val opened = mutableListOf<String>()
        val result = CompletableDeferred<String>()
        var observer: ((UpdateSignal) -> Unit)? = null
        var preferences = UpdateSignal.Preferences(false, "not checked")
        var requests = 0
        var configured = false
        override fun initial() = UpdateView(status = preferences.status)
        override suspend fun observe(report: (UpdateSignal) -> Unit) {
            observer = report
            try {
                report(preferences)
                report(UpdateSignal.Service(true, false))
                awaitCancellation()
            } finally {
                observer = null
            }
        }
        override fun grant() = ""
        override fun configure(enabled: Boolean) { configured = enabled }
        override fun check() = Unit
        override fun guide() = ""
        override suspend fun releaseUrl(): String {
            requests++
            return withContext(NonCancellable) { result.await() }
        }
        override fun open(url: String): String {
            opened += url
            return ""
        }
        override fun error(failure: Exception) = "failed"
    }

    @Test fun leavingAVisitDropsItsLateDownloadAndPermissionResponse() = runTest {
        val device = Device()
        val store = UpdateStore(backgroundScope, device) { true }
        store.display(true, "en")
        runCurrent()
        val prior = assertNotNull(device.observer)
        store.dispatch(UpdateIntent.Grant)
        store.dispatch(UpdateIntent.Download)
        store.dispatch(UpdateIntent.Download)
        runCurrent()
        assertEquals(1, device.requests)
        store.display(false, "en")
        runCurrent()
        assertNull(device.observer)
        device.preferences = UpdateSignal.Preferences(false, "updated in background")
        store.display(true, "en")
        runCurrent()
        prior(UpdateSignal.Permission(true, ""))
        device.result.complete("https://example.test/old.apk")
        runCurrent()
        assertFalse(store.state.value.ready)
        assertFalse(store.state.value.fetching)
        assertEquals("updated in background", store.state.value.status)
        assertTrue(device.opened.isEmpty())
        store.dispatch(UpdateIntent.Download)
        runCurrent()
        assertEquals(listOf("https://example.test/old.apk"), device.opened)
        store.close()
    }

    @Test fun permissionAndWindowAreRecheckedBeforeScheduling() = runTest {
        var current = true
        val device = Device()
        val store = UpdateStore(backgroundScope, device) { current }
        store.display(true, "ja")
        runCurrent()
        store.dispatch(UpdateIntent.Auto(true))
        assertFalse(device.configured)
        store.dispatch(UpdateIntent.Grant)
        device.observer!!(UpdateSignal.Permission(true, ""))
        assertTrue(store.state.value.ready)
        current = false
        store.dispatch(UpdateIntent.Auto(true))
        assertFalse(device.configured)
        current = true
        store.dispatch(UpdateIntent.Auto(true))
        assertTrue(device.configured)
        store.close()
    }
}
