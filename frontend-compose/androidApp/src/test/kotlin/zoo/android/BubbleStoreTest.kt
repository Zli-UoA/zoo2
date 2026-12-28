package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield

class BubbleStoreTest {
    @Test fun returningRechecksAccessAndIgnoresThePreviousVisitsResultsAndLinks() = runTest {
        val updates = mutableListOf<(String?) -> Unit>()
        val links = mutableListOf<String>()
        var login = "a"
        var connected = true
        var subscriptions = 0
        var closed = 0
        val store = BubbleStore(backgroundScope, object : BubbleAccess<String> {
            override suspend fun observe(emit: (String?) -> Unit) {
                updates += emit
                subscriptions++
                try { awaitCancellation() } finally { subscriptions-- }
            }
            override fun canRetain(session: String) = session == login
            override fun current(session: String) = connected && canRetain(session)
            override fun open(channel: String) { links += channel }
            override fun finish() { closed++ }
        })
        store.dispatch(BubbleIntent.Visibility(true))
        store.dispatch(BubbleIntent.Visibility(true))
        yield()
        val first = store.state.value.visit
        assertNull(store.sessionForDisplay(store.state.value))
        updates.single()("a")
        val original = store.sessionForDisplay(store.state.value)
        assertEquals("a", original)
        store.dispatch(BubbleIntent.Open(first, "general"))
        store.dispatch(BubbleIntent.Visibility(false))
        yield()
        assertEquals(0, subscriptions)
        store.dispatch(BubbleIntent.Open(first, "hidden"))
        connected = false
        store.dispatch(BubbleIntent.Visibility(true))
        yield()
        val second = store.state.value.visit
        assertEquals(1, subscriptions)
        // connectionRows は一時的に null。画面とメモリ上の下書きは残し、古い許可では操作しない。
        assertSame(original, store.sessionForDisplay(store.state.value))
        store.dispatch(BubbleIntent.Open(second, "checking"))
        connected = true
        updates.last()("a")
        store.dispatch(BubbleIntent.Open(second, "confirmed"))
        updates.first()(null)
        store.dispatch(BubbleIntent.Open(first, "stale"))
        assertEquals(0, closed)
        assertEquals("a", store.state.value.ready)
        login = "b"
        assertNull(store.sessionForDisplay(store.state.value))
        store.dispatch(BubbleIntent.Open(second, "other-login"))
        updates.last()(null)
        updates.last()("a")
        assertNull(store.state.value.ready)
        assertEquals(1, closed)
        assertEquals(listOf("general", "confirmed"), links)
        store.close()
    }
}
