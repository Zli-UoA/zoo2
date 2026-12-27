package zoo.android.phone

import kotlin.test.*
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.runTest

class DeviceCallStoreTest {
    @Test fun unlockingAfterLeavingOrLosingTheInviteCannotAnswerAnotherCall() = runTest {
        val callbacks = mutableListOf<(Boolean) -> Unit>()
        val sent = mutableListOf<DeviceControl>()
        var valid = true
        var finished = false
        val store = DeviceCallStore(backgroundScope, DeviceCall("ring", "Alice", true, true),
            { valid }, { emptyFlow() }, { finished = true }, unlock = { callbacks += it }) { sent += it }
        store.dispatch(DeviceIntent.Visible(true))
        val answer = DeviceIntent.Action(store.state.value.visit, DeviceControl.Answer)
        store.dispatch(answer)
        store.dispatch(answer)
        store.dispatch(DeviceIntent.Visible(false))
        store.dispatch(DeviceIntent.Visible(true))
        callbacks.single()(true)
        store.dispatch(answer)
        assertEquals(1, callbacks.size)
        assertTrue(sent.isEmpty())
        assertFalse(finished)
        store.dispatch(DeviceIntent.Action(store.state.value.visit, DeviceControl.Answer))
        valid = false
        callbacks.last()(true)
        assertTrue(sent.isEmpty())
        assertTrue(finished)
        store.close()
    }

    @Test fun staleFullScreenControlsCannotEndTheCallAfterMovingToPipOrReturning() = runTest {
        val sent = mutableListOf<DeviceControl>()
        val store = DeviceCallStore(backgroundScope, DeviceCall("active", "Alice", false, true),
            { true }, { emptyFlow() }, {}) { sent += it }
        store.dispatch(DeviceIntent.Visible(true))
        val oldButton = DeviceIntent.Action(store.state.value.visit, DeviceControl.End)
        store.dispatch(DeviceIntent.Mode(true))
        store.dispatch(oldButton)
        store.dispatch(DeviceIntent.Visible(false))
        store.dispatch(DeviceIntent.Mode(false))
        store.dispatch(DeviceIntent.Visible(true))
        store.dispatch(oldButton)
        assertTrue(sent.isEmpty())
        store.dispatch(DeviceIntent.Action(store.state.value.visit, DeviceControl.End))
        assertEquals(listOf(DeviceControl.End), sent)
        store.close()
    }

    @Test fun pipRequiresAnExplicitReopenAndDoesNotHangUpOnDenial() = runTest {
        var entries = 0
        val sent = mutableListOf<DeviceControl>()
        val store = DeviceCallStore(backgroundScope, DeviceCall("active", "Alice", false, true, enterOnResume = true),
            { true }, { emptyFlow() }, {}, enter = { ++entries == 1 }) { sent += it }
        store.dispatch(DeviceIntent.Visible(true))
        store.dispatch(DeviceIntent.Resume(false))
        store.dispatch(DeviceIntent.Mode(true))
        store.dispatch(DeviceIntent.Mode(false))
        store.dispatch(DeviceIntent.Resume(false))
        assertEquals(1, entries)
        store.dispatch(DeviceIntent.Reopen(false))
        store.dispatch(DeviceIntent.Resume(false))
        assertTrue(store.state.value.finished)
        assertEquals(2, entries)
        assertTrue(sent.isEmpty())
        store.close()
    }
}
