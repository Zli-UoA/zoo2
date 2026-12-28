package zoo.android.phone

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.*
import zoo.phone.PhoneCall

@OptIn(ExperimentalCoroutinesApi::class)
class CallStoreTest {
    private val call = PhoneCall("first", "dm", "room", "Alice", "active")
    private val frame = CallFrame("visit", "room", null, 0, visible = true, online = true, call = call, pip = true)
    private fun CallStore.send(intent: CallIntent) = dispatch(CallCommand(state.value.revision, intent))

    @Test fun hidingDropsLateDirectoryAndOldActionsWhileTheSameCallCanResume() = runTest {
        val old = CompletableDeferred<Unit>()
        var reads = 0
        val watches = mutableListOf<Boolean>()
        val actions = mutableListOf<CallIntent>()
        val store = CallStore(backgroundScope, frame, {
            object : Flow<CallRoster> {
                override suspend fun collect(collector: FlowCollector<CallRoster>) {
                    if (++reads == 1) {
                        withContext(NonCancellable) { old.await() }
                        collector.emit(CallRoster("stale"))
                    } else collector.emit(CallRoster("current"))
                }
            }
        }, watches::add) { _, action, _ -> actions += action }
        store.display(frame)
        store.send(CallIntent.Diagnostics(true))
        runCurrent()
        val stale = CallCommand(store.state.value.revision, CallIntent.End)
        store.display(frame.copy(visible = false))
        assertEquals(listOf(true, false), watches)
        store.send(CallIntent.Float)
        store.display(frame)
        runCurrent()
        assertEquals("current", store.state.value.roster?.name)
        assertEquals(listOf(true, false, true), watches)
        old.complete(Unit)
        runCurrent()
        store.dispatch(stale)
        assertTrue(actions.isEmpty())
        assertEquals("current", store.state.value.roster?.name)
        store.send(CallIntent.Back)
        store.send(CallIntent.Float)
        assertEquals(listOf<CallIntent>(CallIntent.Back, CallIntent.Float), actions)
        store.close()
        assertEquals(listOf(true, false, true, false), watches)
        store.send(CallIntent.End)
        assertEquals(2, actions.size)
    }

    @Test fun minimizedCallCanReturnAndNewIncomingCallDoesNotInheritItsControls() = runTest {
        val actions = mutableListOf<Pair<String?, CallIntent>>()
        val store = CallStore(backgroundScope, frame, { emptyFlow() }, {}) { current, action, _ ->
            actions += current.call?.id to action
        }
        store.display(frame)
        store.send(CallIntent.Minimize)
        assertFalse(store.state.value.full)
        store.send(CallIntent.Back)
        store.send(CallIntent.Restore)
        assertTrue(store.state.value.full)
        store.send(CallIntent.Minimize)
        store.display(frame.copy(presentation = 1))
        assertTrue(store.state.value.full)
        val stale = CallCommand(store.state.value.revision, CallIntent.End)
        store.display(frame.copy(call = call.copy(id = "second", status = "incoming")))
        store.dispatch(stale)
        store.send(CallIntent.Minimize)
        store.send(CallIntent.Float)
        assertTrue(store.state.value.full)
        store.send(CallIntent.Answer)
        assertEquals(listOf<Pair<String?, CallIntent>>("second" to CallIntent.Answer), actions)
        store.close()
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class MicrophoneStoreTest {
    @Test fun stoppingDuringPermissionDoesNotStartRecordingOnReturnOrReplayThePrompt() = runTest {
        var prompts = 0
        var starts = 0
        var released = false
        val granted = CompletableDeferred<Unit>()
        val store = MicrophoneStore(backgroundScope, {
            prompts++
            withContext(NonCancellable) { granted.await() }
        }) {
            flow {
                starts++
                emit(.5f)
                try { awaitCancellation() } finally { released = true }
            }
        }
        store.dispatch(MicrophoneIntent.Visible(true))
        val previous = MicrophoneIntent.Toggle(store.state.value.revision)
        store.dispatch(previous)
        runCurrent()
        store.dispatch(MicrophoneIntent.Visible(false))
        store.dispatch(MicrophoneIntent.Visible(true))
        granted.complete(Unit)
        store.dispatch(previous)
        runCurrent()
        assertEquals(1, prompts)
        assertEquals(0, starts)
        assertFalse(store.state.value.testing)
        store.dispatch(MicrophoneIntent.Toggle(store.state.value.revision))
        runCurrent()
        assertEquals(.5f, store.state.value.level)
        store.dispatch(MicrophoneIntent.Visible(false))
        runCurrent()
        assertTrue(released)
        assertFalse(store.state.value.testing)
        store.close()
    }

    @Test fun denialDoesNotReadTheMicrophoneAndRetryStopsAfterThirtySeconds() = runTest {
        var granted = false
        var recordings = 0
        val store = MicrophoneStore(backgroundScope, { check(granted) }) {
            flow { recordings++; awaitCancellation() }
        }
        store.dispatch(MicrophoneIntent.Visible(true))
        store.dispatch(MicrophoneIntent.Toggle(store.state.value.revision))
        runCurrent()
        assertTrue(store.state.value.failed)
        assertEquals(0, recordings)
        granted = true
        store.dispatch(MicrophoneIntent.Toggle(store.state.value.revision))
        advanceTimeBy(30_001)
        assertEquals(1, recordings)
        assertFalse(store.state.value.testing)
        assertFalse(store.state.value.failed)
        store.close()
    }
}
