package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield

class BubbleStoreTest {
    @Test fun returningRechecksAccessAndIgnoresThePreviousVisitsResultsAndLinks() = runTest {
        val updates = mutableListOf<(String?) -> Unit>()
        val links = mutableListOf<String>()
        var login = "a"
        var subscriptions = 0
        var closed = 0
        val store = BubbleStore(backgroundScope, object : BubbleAccess<String> {
            override suspend fun observe(emit: (String?) -> Unit) {
                updates += emit
                subscriptions++
                try { awaitCancellation() } finally { subscriptions-- }
            }
            override fun current(session: String) = session == login
            override fun open(channel: String) { links += channel }
            override fun finish() { closed++ }
        })
        store.dispatch(BubbleIntent.Visibility(true))
        store.dispatch(BubbleIntent.Visibility(true))
        yield()
        val first = store.state.value.visit
        updates.single()("a")
        store.dispatch(BubbleIntent.Open(first, "general"))
        store.dispatch(BubbleIntent.Visibility(false))
        yield()
        assertEquals(0, subscriptions)
        store.dispatch(BubbleIntent.Open(first, "hidden"))
        store.dispatch(BubbleIntent.Visibility(true))
        yield()
        val second = store.state.value.visit
        assertEquals(1, subscriptions)
        updates.last()("a")
        updates.first()(null)
        store.dispatch(BubbleIntent.Open(first, "stale"))
        assertEquals(0, closed)
        assertEquals("a", store.state.value.ready)
        login = "b"
        store.dispatch(BubbleIntent.Open(second, "other-login"))
        updates.last()(null)
        updates.last()("a")
        assertNull(store.state.value.ready)
        assertEquals(1, closed)
        assertEquals(listOf("general"), links)
        store.close()
    }
}
