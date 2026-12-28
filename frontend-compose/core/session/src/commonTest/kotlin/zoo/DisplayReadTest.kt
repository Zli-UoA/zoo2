package zoo

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class DisplayReadTest {
    @Test fun aStreamReplacesACompleteFrameAndNeverFallsBackToItsFirstSnapshotOnReconnect() {
        val left = DisplaySources(saved = "old", current = "new")
        val right = DisplaySources<List<Int>>(saved = listOf(1))
        val original = left.and(right, ::Pair).select(null)
        assertEquals("old" to listOf(1), original?.value)
        val updated = left.and(DisplaySources(current = emptyList<Int>()), ::Pair).select(original)
        assertEquals("new" to emptyList(), updated?.value)
        assertEquals(updated, left.and(right, ::Pair).select(updated))
        assertEquals(null, left.and(DisplaySources<List<Int>>(denied = true), ::Pair).select(updated))
    }

    @Test fun aLateStreamCannotReplaceOrRevokeTheCurrentPage() {
        var active = true
        val roster = DisplaySources(current = "new") { active }
        val shown = roster.and(DisplaySources(current = 1), ::Pair).select(null)
        val old = roster.and(DisplaySources(current = 2), ::Pair)
        val lost = roster.and(DisplaySources<Int>(denied = true), ::Pair)
        active = false
        assertEquals(shown, old.select(shown))
        assertEquals(shown, lost.select(shown))
        assertEquals(null, old.select(null))
    }

    @Test fun independentSourcesStartTogetherAndReplaceTheSavedPageOnlyAsAWhole() = runTest {
        for (postsFirst in listOf(true, false)) {
            val name = CompletableDeferred<String>()
            val posts = CompletableDeferred<List<Int>>()
            val started = mutableSetOf<String>()
            val shown = mutableListOf<Pair<String, List<Int>>>()
            val read = DisplayRead(saved = { "old" }) { started += "name"; name.await() }
                .and(DisplayRead(saved = { listOf(1) }) { started += "posts"; posts.await() })
            val job = launch {
                read.collect(current = { true }) { value, _ -> shown += value }
            }
            runCurrent()
            assertEquals(setOf("name", "posts"), started)
            if (postsFirst) posts.complete(emptyList()) else name.complete("new")
            runCurrent()
            assertEquals(listOf("old" to listOf(1)), shown)
            if (postsFirst) name.complete("new") else posts.complete(emptyList())
            job.join()
            assertEquals(listOf("old" to listOf(1), "new" to emptyList()), shown)
        }
    }

    @Test fun failureRetainsOnlyTheCompleteLocalPageEvenWhenDiskFinishesLast() = runTest {
        val disk = CompletableDeferred<String>()
        val shown = mutableListOf<Pair<String, Int>>()
        val job = launch {
            assertFailsWith<ApiException> {
                DisplayRead(saved = { disk.await() }, latest = { "new" })
                    .and(DisplayRead<Int>(saved = { 1 }) { throw ApiException(503) })
                    .collect({ true }) { page, _ -> shown += page }
            }
        }
        runCurrent()
        disk.complete("old")
        job.join()
        assertEquals(listOf("old" to 1), shown)
    }

    @Test fun lateCacheCannotReplaceFreshOrRevokedContent() = runTest {
        for (revoked in listOf(false, true)) {
            val disk = CompletableDeferred<Unit>()
            val shown = mutableListOf("visible")
            var denied = false
            val job = launch {
                val read = DisplayRead(saved = { withContext(NonCancellable) { disk.await() }; "old" }) {
                    if (revoked) throw ApiException(403)
                    "new"
                }
                if (revoked) {
                    assertFailsWith<ApiException> {
                        read.collect({ true }, onDenied = { shown.clear() }) { page, _ -> shown += page }
                    }
                    denied = true
                }
                else read.collect({ true }) { page, _ -> shown += page }
            }
            runCurrent()
            val expected = if (revoked) emptyList() else listOf("visible", "new")
            val beforeDisk = denied to shown.toList()
            disk.complete(Unit)
            job.join()
            assertEquals(revoked to expected, beforeDisk)
            assertEquals(expected, shown)
        }
    }

    @Test fun aRequiredSourceCanRevokeThePageBeforeAnotherRequestStops() = runTest {
        for (leftDenies in listOf(true, false)) {
            val late = CompletableDeferred<Unit>()
            val denied = CompletableDeferred<Unit>()
            val shown = mutableListOf("previous")
            val slow = DisplayRead { withContext(NonCancellable) { late.await() }; "old" }
            val refuses = DisplayRead<String> { denied.await(); throw ApiException(403) }
            val read = if (leftDenies) refuses.and(slow) else slow.and(refuses)
            val job = launch {
                assertFailsWith<ApiException> {
                    read.collect({ true }, onDenied = { shown.clear() }) { page, _ -> shown += page.first }
                }
            }
            runCurrent()
            denied.complete(Unit)
            runCurrent()
            try {
                assertTrue(shown.isEmpty(), "a revoked page must disappear before its other source releases")
            } finally {
                late.complete(Unit)
            }
            job.join()
            assertTrue(shown.isEmpty())
        }
    }

    @Test fun revocationCancelsASuspendedConversionOfTheSavedValue() = runTest {
        val converting = CompletableDeferred<Unit>()
        val prepared = CompletableDeferred<Unit>()
        val shown = mutableListOf("visible")
        val job = launch {
            assertFailsWith<ApiException> {
                DisplayRead(saved = { "old" }) { converting.await(); throw ApiException(403) }
                    .collect({ true }, onDenied = { shown.clear() }) { page, _ ->
                        converting.complete(Unit)
                        prepared.await()
                        shown += page
                    }
            }
        }
        runCurrent()
        val whileConverting = shown.toList()
        prepared.complete(Unit)
        job.join()
        assertEquals(emptyList(), whileConverting)
        assertTrue(shown.isEmpty())
    }

    @Test fun transientFailureDoesNotMaskRevocationByTheOtherSource() = runTest {
        val denial = CompletableDeferred<Unit>()
        val shown = mutableListOf("visible")
        val job = launch {
            assertFailsWith<ApiException> {
                DisplayRead<String> { throw ApiException(503) }.and(DisplayRead<String> {
                    denial.await()
                    throw ApiException(403)
                }).collect({ true }, onDenied = { shown.clear() }) { page, _ -> shown += page.first }
            }
        }
        runCurrent()
        denial.complete(Unit)
        job.join()
        assertTrue(shown.isEmpty())
    }

    @Test fun aNewVisitOrClosingTheScreenRejectsCompletionsEvenIfTransportIgnoresCancellation() = runTest {
        for (close in listOf(false, true)) {
            val result = CompletableDeferred<String>()
            val shown = mutableListOf<String>()
            var current = true
            val job = launch {
                DisplayRead(saved = { awaitCancellation() }) { withContext(NonCancellable) { result.await() } }
                    .collect({ current }) { page, _ -> shown += page }
            }
            runCurrent()
            if (close) job.cancel() else current = false
            result.complete("other")
            job.join()
            assertTrue(shown.isEmpty())
        }
    }
}
