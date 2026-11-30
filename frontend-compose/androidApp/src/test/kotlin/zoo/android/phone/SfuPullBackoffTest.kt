package zoo.android.phone

import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Test

class SfuPullBackoffTest {
    @Test fun limitsEachPullTo64Tracks() {
        val backoff = SfuPullBackoff<Int> { 0L }
        val missing = (1..65).toList()
        val first = backoff.nextBatch(missing)
        assertEquals((1..64).toList(), first)
        assertEquals(listOf(65), backoff.nextBatch(missing - first.toSet()))
    }

    @Test fun aNewTrackCanBePulledWhileAnExistingTrackIsBackingOff() {
        var time = 0L
        val backoff = SfuPullBackoff<String> { time }
        backoff.failed("first")
        time += 1_000
        backoff.failed("first")
        time += 2_000
        backoff.failed("first")
        time += 4_000
        backoff.failed("first")

        backoff.updateTracks(setOf("first", "new"), changedVersion = true)
        assertEquals(listOf("new"), backoff.nextBatch(listOf("first", "new")))
        assertEquals(8_000L, backoff.nextDelay())

        time += 8_000
        assertEquals(listOf("first"), backoff.nextBatch(listOf("first")))
        backoff.failed("first")
        assertEquals(emptyList(), backoff.nextBatch(listOf("first")))
        assertNull(backoff.nextDelay())

        backoff.updateTracks(setOf("first"), changedVersion = true)
        assertEquals(listOf("first"), backoff.nextBatch(listOf("first")))
    }
}
