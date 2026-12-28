package zoo

import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class JoinedThreadsTest {
    private fun thread(id: String, channel: String = "c1", replies: Int = 1, archived: Boolean = false) = buildJsonObject {
        put("id", id); put("channel_id", channel); put("content", "root $id"); put("reply_count", replies)
        put("thread_archive_at", if (archived) JsonPrimitive("2026-11-01T00:00:00Z") else JsonNull)
    }

    private fun page(vararg items: JsonObject, next: String? = null) = buildJsonObject {
        put("items", JsonArray(items.toList()))
        put("next_cursor", next?.let(::JsonPrimitive) ?: JsonNull)
    }

    @Test fun keepsThreadsWithRepliesAndGroupsThemByChannel() = runTest {
        val threads = JoinedThreads {
            page(thread("t1"), thread("t2", replies = 0), thread("t3", archived = true), thread("t4", channel = "c2"))
        }
        threads.refresh()
        assertEquals(mapOf("c1" to listOf("t1"), "c2" to listOf("t4")),
            threads.byChannel().mapValues { (_, rows) -> rows.map { it.id } })
        assertFalse(threads.hasMore)
    }

    @Test fun loadMoreAppendsAndLaterRefreshesKeepTheExpandedRange() = runTest {
        val requests = mutableListOf<String>()
        val threads = JoinedThreads { path ->
            requests += path
            when (path) {
                "/api/threads" -> page(thread("t1"), next = "a")
                "/api/threads?before=a" -> page(thread("t1", replies = 2), thread("t2"), next = "b")
                "/api/threads?through=b" -> page(thread("t3"), thread("t1"), next = "a")
                "/api/threads?before=a&through=b" -> page(thread("t2"))
                else -> error(path)
            }
        }
        threads.refresh()
        assertTrue(threads.hasMore)
        threads.loadMore()
        assertEquals(listOf("t1", "t2"), threads.threads.map { it.id }, "the newer copy of t1 replaces the old one")
        assertEquals(2, threads.threads.first { it.id == "t1" }.replies)
        threads.refresh()
        assertEquals(listOf("t3", "t1", "t2"), threads.threads.map { it.id })
        assertEquals(listOf("/api/threads", "/api/threads?before=a", "/api/threads?through=b", "/api/threads?before=a&through=b"), requests)
        assertTrue(threads.hasMore)
    }

    @Test fun retryRepeatsTheFailedLoadMore() = runTest {
        val requests = mutableListOf<String>()
        var fail = false
        val threads = JoinedThreads { path ->
            requests += path
            if (fail && path.contains("before")) throw IllegalStateException("offline")
            if (path.contains("before")) page(thread("t2")) else page(thread("t1"), next = "a")
        }
        threads.refresh()
        fail = true
        threads.loadMore()
        assertTrue(threads.error)
        fail = false
        threads.retry()
        assertFalse(threads.error)
        assertEquals(listOf("t1", "t2"), threads.threads.map { it.id })
        assertEquals(listOf("/api/threads", "/api/threads?before=a", "/api/threads?before=a"), requests)
    }

    @Test fun repeatedRetriesAndLoadMoresFetchOnePageOnce() = runTest {
        val requests = mutableListOf<String>()
        var fail = true
        val slow = CompletableDeferred<Unit>()
        val threads = JoinedThreads { path ->
            requests += path
            when (path) {
                "/api/threads" -> page(thread("t1"), next = "a")
                "/api/threads?before=a" -> {
                    if (fail) throw IllegalStateException("offline")
                    slow.await()
                    page(thread("t2"), next = "b")
                }
                "/api/threads?before=b" -> page(thread("t3"))
                else -> error(path)
            }
        }
        threads.refresh()
        threads.loadMore()
        assertTrue(threads.error)
        fail = false
        // 応答の遅い回線で「再試行」を 2 回押す。2 回目は、1 回目が取った次のページまで進まない。
        val first = launch { threads.retry() }
        val second = launch { threads.retry() }
        runCurrent()
        assertTrue(threads.loading)
        slow.complete(Unit)
        first.join(); second.join()
        assertEquals(listOf("t1", "t2"), threads.threads.map { it.id })
        // 「さらに表示」も、同じ続きを 2 回は取らない。
        val more = List(2) { launch { threads.loadMore() } }
        more.forEach { it.join() }
        assertEquals(listOf("/api/threads", "/api/threads?before=a", "/api/threads?before=a"), requests.take(3))
        assertEquals(1, requests.count { it == "/api/threads?before=b" })
        assertEquals(listOf("t1", "t2", "t3"), threads.threads.map { it.id })
    }

    @Test fun cachedThreadsAreVisibleWhileSlowRefreshCannotBringBackARevokedChannel() = runTest {
        val slow = CompletableDeferred<Unit>()
        var departed = false
        var persisted = emptyList<JoinedThread>()
        val threads = JoinedThreads(
            initial = listOf(JoinedThread("left", "c1", "", 1), JoinedThread("kept", "c2", "", 2)),
            save = { rows, current -> if (current()) persisted = rows },
            excluded = { it == "c1" && departed },
        ) {
            slow.await()
            page(thread("left"), thread("kept", channel = "c2", replies = 3))
        }
        val refresh = launch { threads.refresh() }
        runCurrent()
        assertEquals(listOf("left", "kept"), threads.threads.map { it.id })
        departed = true
        threads.removeChannels(setOf("c1"))
        slow.complete(Unit)
        refresh.join()
        assertEquals(listOf(JoinedThread("kept", "c2", "", 2)), threads.threads)
        assertTrue(persisted.isEmpty())

        threads.refresh()
        assertEquals(listOf(JoinedThread("kept", "c2", "root kept", 3)), persisted)
    }

    @Test fun malformedListIsNotAnEmptyResultAndDenialDropsTheCursor() = runTest {
        var reply: JsonObject? = page(thread("t"), next = "a")
        val threads = JoinedThreads { reply ?: throw ApiException(403) }
        threads.refresh()
        for (bad in listOf(buildJsonObject {}, page(buildJsonObject {}))) {
            reply = bad
            threads.refresh()
            assertTrue(threads.error)
            assertTrue(threads.hasMore)
            assertEquals("t", threads.threads.single().id)
        }
        reply = null
        threads.refresh()
        assertFalse(threads.loaded || threads.hasMore)
        assertTrue(threads.threads.isEmpty())
        reply = page()
        threads.refresh()
        assertTrue(threads.loaded)
        assertFalse(threads.hasMore || threads.error)
    }

    @Test fun onlyASuccessfulFetchMakesTheListAvailable() = runTest {
        var fail = true
        val threads = JoinedThreads { if (fail) throw IllegalStateException("offline") else page(thread("t1")) }
        threads.refresh()
        assertFalse(threads.loaded)
        assertTrue(threads.error)

        fail = false
        threads.retry()
        assertTrue(threads.loaded)
        fail = true
        threads.refresh()
        assertTrue(threads.loaded)
        assertEquals(listOf("t1"), threads.threads.map { it.id })
        assertTrue(threads.error)
    }

    @Test fun clearingAnExpandedListStopsBothContinuationAndLateRetry() = runTest {
        for (fail in listOf(false, true)) {
            val requests = mutableListOf<String>()
            val gate = CompletableDeferred<Unit>()
            val threads = JoinedThreads { path ->
                requests += path
                when (requests.size) {
                    1 -> page(thread("one"), next = "a")
                    2 -> page(thread("two"), next = "b")
                    else -> {
                        gate.await()
                        if (fail) error("disconnected")
                        page(thread("old"), next = "a")
                    }
                }
            }
            threads.refresh()
            threads.loadMore()
            val refreshing = launch { threads.refresh() }
            runCurrent()
            threads.clear()
            gate.complete(Unit)
            refreshing.join()
            threads.retry()
            assertEquals(listOf("/api/threads", "/api/threads?before=a", "/api/threads?through=b"), requests)
            assertTrue(threads.threads.isEmpty())
            assertFalse(threads.loaded || threads.loading || threads.error || threads.hasMore)
        }
    }

    @Test fun aCachedEmptyListIsAvailableWithoutAnAppendCursor() = runTest {
        val threads = JoinedThreads(initial = emptyList()) { error("No page should be requested") }
        threads.loadMore()
        assertTrue(threads.loaded)
        assertTrue(threads.threads.isEmpty())
        assertFalse(threads.hasMore)
        assertFalse(threads.error)
    }
}
