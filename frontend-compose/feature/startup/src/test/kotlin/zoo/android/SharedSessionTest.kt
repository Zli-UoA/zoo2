package zoo.android

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first

class SharedSessionTest {
    private val identity = PushIdentity("https://one.example", "alice", "first")

    @Test
    fun anotherWindowCanFinishRestoreAfterFirstWindowCloses() = runTest {
        val closed = mutableListOf<Any>()
        val sessions = SharedSession<Any>(backgroundScope, { identity }) { closed.add(it) }
        val windows = SessionScreens<String>(sessions::clear)
        val rotating = CompletableDeferred<Unit>()
        val rotated = CompletableDeferred<Unit>()
        val running = Any()
        windows.attach("main", calls = true)
        val first = sessions.acquire {
            rotating.complete(Unit)
            rotated.await()
            running
        }
        val waiter = launch { first.second.await() }
        rotating.await()
        windows.attach("conversation", calls = false)
        val second = sessions.acquire { error("Tried to read the consumed refresh token again") }
        windows.detach("main")
        waiter.cancelAndJoin()
        rotated.complete(Unit)
        assertSame(running, second.second.await())
        assertSame(running, sessions.acquire { error("Reopened an active session") }.second.await())
        assertTrue(closed.isEmpty())
        windows.detach("conversation")
        windows.detach("conversation")
        assertEquals(listOf(running), closed)
        assertNull(sessions.current)
    }

    @Test
    fun signedOutWindowSeesTheOtherLoginAndItsOldFormCannotClearCredentials() = runTest {
        val sessions = SharedSession<String>(backgroundScope, { identity }) { error("Closed active session") }
        val form = sessions.generation
        val otherWindow = async(start = CoroutineStart.UNDISPATCHED) { sessions.active.filterNotNull().first() }
        var saved = "old"
        val result = sessions.login(form, { saved = "" }) {
            saved = "new"
            "connected"
        }
        fun staleLogin() = sessions.login(form, { saved = "" }) { error("Unexpected browser launch") }
        val busy = assertFailsWith<LoginFailure> { staleLogin() }
        assertEquals("android.login.store.inProgress", loginErrorText(busy, LoginText { key, _ -> key }))
        assertEquals("connected", result.await())
        assertEquals("connected", otherWindow.await())
        assertFailsWith<CancellationException> { staleLogin() }
        assertEquals("new", saved)
        assertEquals("connected", sessions.current)
    }

    @Test
    fun aSecondWindowJoinsTheLoginWhileItIsReplacingItsOwnBinding() = runTest {
        var key = identity
        val sessions = SharedSession<String>(backgroundScope, { key }) { error("Unexpected replacement") }
        val entered = CompletableDeferred<Unit>()
        val commit = CompletableDeferred<Unit>()
        val next = identity.copy(binding = "next")
        val first = sessions.login(sessions.generation, {
            key = PushIdentity(null, null, null)
            entered.complete(Unit)
            commit.await()
        }) { progress ->
            assertEquals(key, progress.identity)
            progress.changeBinding {
                key = next
                assertSame(progress, sessions.acquire { error("Another login") }.first)
                key
            }
            "ready"
        }
        entered.await()
        val second = sessions.acquire { error("Another restore") }
        assertSame(first, second.second)
        commit.complete(Unit)
        assertEquals("ready", second.second.await())
        assertEquals(next, second.first.identity)
        assertEquals("ready", sessions.current)
    }

    @Test
    fun sameAccountWithNewBindingMustNotReuseTheOldLogin() = runTest {
        var key = identity
        val closed = mutableListOf<String>()
        val sessions = SharedSession<String>(backgroundScope, { key }) { closed.add(it) }
        assertEquals("old", sessions.acquire { "old" }.second.await())
        key = identity.copy(binding = "second")
        assertEquals("new", sessions.acquire { "new" }.second.await())
        assertEquals(listOf("old"), closed)
        assertEquals("new", sessions.current)
    }

    @Test
    fun staleRestoreCannotPublishAfterSwitchWhileRotating() = runTest {
        var key = identity
        val closed = mutableListOf<String>()
        val sessions = SharedSession<String>(backgroundScope, { key }) { closed.add(it) }
        val rotating = CompletableDeferred<Unit>()
        val rotated = CompletableDeferred<Unit>()
        val old = sessions.acquire {
            withContext(NonCancellable) {
                rotating.complete(Unit)
                rotated.await()
                "old"
            }
        }
        rotating.await()
        key = PushIdentity("https://two.example", "bob", "next")
        val next = sessions.acquire { "new" }
        rotated.complete(Unit)
        assertFailsWith<CancellationException> { old.second.await() }
        assertEquals("new", next.second.await())
        assertEquals(listOf("old"), closed)
        assertEquals("new", sessions.current)
    }

    @Test
    fun conversationKeepsTheAppVisibleButCannotKeepTheCameraRunning() {
        val windows = SessionScreens<String>()
        windows.attach("main", calls = true)
        windows.update("main", visible = true, resumed = true)
        windows.attach("conversation", calls = false)
        windows.update("conversation", visible = true, resumed = true)
        assertEquals("main", windows.callScreen)
        assertEquals("conversation", windows.current)
        windows.update("main", visible = false, resumed = false)
        assertTrue(windows.visible)
        assertNull(windows.callScreen)
        windows.detach("conversation")
        assertFalse(windows.visible)
        windows.update("main", visible = true, resumed = true)
        assertEquals("main", windows.callScreen)
    }
}
