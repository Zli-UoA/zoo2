package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext

@OptIn(ExperimentalCoroutinesApi::class)
class SharedReadRequestsTest {
    @Test
    fun sharesAnActiveReadUntilItsLastReaderLeaves() = runTest {
        val reads = SharedReadRequests<String, List<String>>(backgroundScope)
        val started = CompletableDeferred<Unit>()
        val completed = CompletableDeferred<Unit>()
        val first = async {
            reads.read("feed") {
                started.complete(Unit)
                try {
                    awaitCancellation()
                } finally {
                    completed.complete(Unit)
                }
            }
        }
        started.await()
        val second = async { reads.read("feed") { error("Read is already active") } }
        runCurrent()
        first.cancelAndJoin()
        assertFalse(completed.isCompleted)
        second.cancelAndJoin()
        runCurrent()
        assertTrue(completed.isCompleted)
        assertEquals(emptyList(), reads.read("feed") { emptyList() })
        assertEquals(listOf("new"), reads.read("feed") { listOf("new") })
    }

    @Test
    fun reopeningWaitsForTheCancelledTransportWithoutBlockingAnotherKey() = runTest {
        val reads = SharedReadRequests<String, String>(backgroundScope)
        val release = CompletableDeferred<Unit>()
        val calls = mutableListOf<String>()
        val departing = async {
            reads.read("feed") {
                calls += "old"
                withContext(NonCancellable) { release.await() }
                "stale"
            }
        }
        runCurrent()
        departing.cancel()
        val returning = async { reads.read("feed") { calls += "next"; "fresh" } }
        runCurrent()
        val other = reads.read("settings") { "other" }
        val beforeRelease = calls.toList()
        release.complete(Unit)
        assertEquals("other", other)
        assertEquals(listOf("old"), beforeRelease)
        assertEquals("fresh", returning.await())
        assertEquals(listOf("old", "next"), calls)
    }

    @Test
    fun aJoinedImageCheckFinishesEvenWhenTheDocumentAndImageBothClose() = runTest {
        val reads = SharedReadRequests<String, String>(backgroundScope)
        val release = CompletableDeferred<Unit>()
        val document = async { reads.read("file") { release.await(); "denied" } }
        runCurrent()
        val image = async { reads.read("file", finishWithoutReaders = true) { error("already checking") } }
        runCurrent()
        document.cancelAndJoin()
        image.cancelAndJoin()
        val next = async { reads.read("file") { "unverified" } }
        runCurrent()
        release.complete(Unit)
        assertEquals("denied", next.await())
        assertEquals("new", reads.read("file") { "new" })
    }

    @Test
    fun anOlderRevisionCannotSupplyTheNewRead() = runTest {
        val reads = SharedReadRequests<Pair<String, Long>, String>(backgroundScope)
        val release = CompletableDeferred<Unit>()
        val old = async { reads.read("post" to 1L) { release.await(); "old" } }
        runCurrent()
        assertEquals("current", reads.read("post" to 2L) { "current" })
        release.complete(Unit)
        assertEquals("old", old.await())
    }
}
