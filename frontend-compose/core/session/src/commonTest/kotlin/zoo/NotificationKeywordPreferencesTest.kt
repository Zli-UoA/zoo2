package zoo

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class NotificationKeywordPreferencesTest {
    @Test fun simultaneousReadersShareOneListAndOnlyOpenVisitsReceiveChanges() = runTest {
        val first = NotificationKeyword("勉強会", true)
        val release = CompletableDeferred<Unit>()
        var calls = 0
        val preferences = NotificationKeywordPreferences(backgroundScope, { change ->
            calls++
            release.await()
            if (change == null) listOf(first) else emptyList()
        }) { 0 }
        val leaveLeft = preferences.enter()
        val leaveRight = preferences.enter()
        val left = async { preferences.read() }
        val right = async { preferences.read() }
        runCurrent()
        assertEquals(1, calls)
        release.complete(Unit)
        assertTrue(left.await() && right.await())
        leaveRight()
        assertEquals(listOf(first), preferences.entries)
        assertTrue(preferences.update(KeywordChange.Remove(first.word)))
        assertEquals(emptyList(), preferences.entries)
        leaveLeft()
        val close = preferences.enter()
        assertNull(preferences.entries)
        assertEquals(2, calls)
        close()
    }

    @Test fun denialFromAPriorConnectionAndSuccessAfterClosingCannotReplaceTheCurrentVisit() = runTest {
        val old = CompletableDeferred<Unit>()
        val closing = CompletableDeferred<Unit>()
        var connection = 1
        var calls = 0
        val preferences = NotificationKeywordPreferences(backgroundScope, {
            when (++calls) {
                1 -> { old.await(); throw ApiException(403) }
                3 -> { closing.await(); emptyList() }
                else -> listOf(NotificationKeyword("今回", true))
            }
        }) { connection }
        val close = preferences.enter()
        val stale = async { preferences.read() }
        runCurrent()
        connection++
        assertTrue(preferences.read())
        old.complete(Unit)
        assertFalse(stale.await())
        assertEquals("今回", preferences.entries?.single()?.word)
        val retired = async { preferences.read() }
        runCurrent()
        close()
        val finish = preferences.enter()
        assertNull(preferences.entries)
        closing.complete(Unit)
        assertFalse(retired.await())
        assertEquals(3, calls)
        assertNull(preferences.entries)
        finish()
    }
}
