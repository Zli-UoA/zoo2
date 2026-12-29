package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.conversation.*
import zoo.domain.ConversationTarget

@OptIn(ExperimentalCoroutinesApi::class)
class ConversationStoreTest {
    private val target = ConversationTarget("first", "room", "root")
    private val sent = mutableListOf<ConversationTarget>()
    private val actions = object : ConversationActions {
        override fun send(target: ConversationTarget) { sent += target }
        override suspend fun loadOlder(target: ConversationTarget) = Unit
    }

    private class Body(val message: String, override val hasThreadRoot: Boolean = true) : ConversationBody {
        override val isEmpty = message.isEmpty()
        override fun confirmedTime(messageId: String): Long? = null
    }

    private class Input(
        override val revision: Long, override val writable: Boolean = true,
        override val positionReady: Boolean = true, override val knownRoot: Boolean = false,
        val prepare: suspend () -> Body,
    ) : ConversationInput<Body> {
        override val generation = 1
        override val failed = false
        override val loaded = true
        override suspend fun prepare(previous: Body?, superseded: Body?) = prepare()
    }

    @Test fun aSlowRestoreCannotReplaceNewerRepliesOrEnableSendingToADeletedRoot() = runTest {
        val store = ConversationStore<Body>(backgroundScope, target, actions, StandardTestDispatcher(testScheduler))
        val restored = CompletableDeferred<Body>()
        val shown = mutableListOf<String>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
            store.state.collect { it.body?.let { body -> shown += body.message } }
        }

        store.update(Input(0) { restored.await() })
        runCurrent()
        store.update(Input(1) { Body("reply") })
        store.update(Input(2) { Body("read only", hasThreadRoot = false) })
        restored.complete(Body("saved reply"))
        runCurrent()
        store.update(Input(1) { Body("stale reply") })
        runCurrent()

        assertEquals(listOf("read only"), shown)
        store.dispatch(ConversationIntent.Send)
        assertFalse(store.state.value.canSend)
        assertTrue(sent.isEmpty())
    }

    @Test fun aKnownThreadCanSendDuringRestoreWithoutPublishingAnEmptyListOrReplayingTheSend() = runTest {
        val store = ConversationStore<Body>(backgroundScope, target, actions, StandardTestDispatcher(testScheduler))
        store.update(Input(1, positionReady = false, knownRoot = true) { Body("") })
        runCurrent()
        assertEquals(BodyStatus.Loading, store.state.value.status)
        assertNull(store.state.value.body)
        store.dispatch(ConversationIntent.Send)
        store.update(Input(1, knownRoot = true) { Body("saved") })
        runCurrent()
        assertEquals("saved", store.state.value.body?.message)
        store.update(Input(2, writable = false, knownRoot = true) { Body("saved") })
        store.dispatch(ConversationIntent.Send)
        runCurrent()
        assertEquals(listOf(target), sent)
        assertFalse(store.state.value.canSend)
    }

    @Test fun independentVisitsDoNotReplaySendOrRestoreARevokedWindow() = runTest {
        val worker = StandardTestDispatcher(testScheduler)
        val first = ConversationStore<Body>(backgroundScope, target, actions, worker)
        val second = ConversationStore<Body>(backgroundScope, target.copy(visitId = "second"), actions, worker)
        val slow = CompletableDeferred<Body>()
        first.update(Input(1) { Body("first") })
        second.update(Input(1) { Body("second") })
        runCurrent()
        first.dispatch(ConversationIntent.Send)
        first.update(Input(2) { slow.await() })
        runCurrent()
        first.deny()
        first.dispatch(ConversationIntent.Send)
        slow.complete(Body("private"))
        runCurrent()

        assertEquals(BodyStatus.Denied, first.state.value.status)
        assertNull(first.state.value.body)
        assertEquals("second", second.state.value.body?.message)
        first.close()
        second.dispatch(ConversationIntent.Send)
        assertEquals(listOf(target, target.copy(visitId = "second")), sent)
    }

    @Test fun aFailedRefreshKeepsTheReadableBodyAndAllowsASubsequentUpdate() = runTest {
        val store = ConversationStore<Body>(backgroundScope, target, actions, StandardTestDispatcher(testScheduler))
        store.update(Input(1) { Body("reply") })
        runCurrent()
        store.update(Input(2) { error("bad data") })
        runCurrent()
        assertEquals(BodyStatus.Failed, store.state.value.status)
        assertEquals("reply", store.state.value.body?.message)
        assertFalse(store.state.value.updating)
        store.update(Input(3) { Body("updated") })
        runCurrent()
        assertEquals(BodyStatus.Content, store.state.value.status)
        assertEquals("updated", store.state.value.body?.message)
    }
}
