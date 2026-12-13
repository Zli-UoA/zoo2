package zoo

import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class PrefetchTest {
    private fun unread(at: Long) = ChannelReadPosition(at, hasUnread = true)
    private fun read(at: Long) = ChannelReadPosition(at, hasUnread = false)

    @Test
    fun unreadChannelsComeBeforeRecentlyVisitedReadChannels() {
        val positions = linkedMapOf(
            "u1" to unread(10),
            "u2" to unread(20),
            "r1" to read(30),
            "u3" to unread(40),
        )
        val targets = prefetchTargets(recent = listOf("r1", "u3", "r2"), positions) { _, _ -> true }
        assertEquals(
            listOf(
                PrefetchTarget("u3", 40), // 最近開いた未読が先
                PrefetchTarget("u1", 10),
                PrefetchTarget("u2", 20),
                PrefetchTarget("r1", null),
                PrefetchTarget("r2", null),
            ),
            targets,
        )
    }

    @Test
    fun limitsUnreadAndRecentSeparatelyAfterFilteringIneligibleChannels() {
        val positions = (1..40).associate { "u$it" to unread(it.toLong()) }
        val recent = (1..5).map { "r$it" }
        val targets = prefetchTargets(recent, positions) { id, _ -> id != "u1" && id != "r1" }
        val unreadTargets = targets.filter { it.unreadSince != null }
        assertEquals(PREFETCH_UNREAD_LIMIT, unreadTargets.size)
        assertEquals("u2", unreadTargets.first().channelId)
        assertEquals(listOf("r2", "r3", "r4"), targets.filter { it.unreadSince == null }.map { it.channelId })
    }

    @Test
    fun eligibilityReceivesTheReadPositionOnlyForUnreadChannels() {
        val seen = mutableMapOf<String, Long?>()
        prefetchTargets(listOf("r1"), mapOf("u1" to unread(5), "r1" to read(7))) { id, since ->
            seen[id] = since
            true
        }
        assertEquals(mapOf("u1" to 5L, "r1" to null), seen)
    }

    @Test
    fun runsTwoAtATimeInOrderAndKeepsOnlyTheFirstInMemory() = runTest {
        val targets = (1..5).map { PrefetchTarget("c$it", null) }
        val plans = MutableStateFlow(PrefetchPlan(targets, targets.map { it.channelId }.toSet(), null, 2))
        val gates = targets.associate { it.channelId to CompletableDeferred<Unit>() }
        val started = mutableListOf<Pair<String, Boolean>>()
        var running = 0
        var maxRunning = 0
        val job = launch {
            runPrefetches(plans) { id, _, keepInMemory ->
                started += id to keepInMemory
                running++
                maxRunning = maxOf(maxRunning, running)
                gates.getValue(id).await()
                running--
            }
        }
        runCurrent()
        assertEquals(listOf("c1", "c2"), started.map { it.first })
        gates.getValue("c2").complete(Unit)
        runCurrent()
        assertEquals(listOf("c1", "c2", "c3"), started.map { it.first })
        gates.values.forEach { it.complete(Unit) }
        runCurrent()
        job.cancelAndJoin()
        assertEquals(PREFETCH_CONCURRENCY, maxRunning)
        assertEquals(
            listOf("c1" to true, "c2" to true, "c3" to false, "c4" to false, "c5" to false),
            started,
        )
    }

    @Test
    fun unreadUpdateReordersWaitingChannelsWithoutRestartingInFlightRequests() = runTest {
        val targets = (1..4).map { PrefetchTarget("c$it", it.toLong()) }
        val members = targets.map { it.channelId }.toSet()
        val plans = MutableStateFlow(PrefetchPlan(targets.take(3), members, null, 2))
        val gates = targets.associate { it.channelId to CompletableDeferred<Unit>() }
        val started = mutableListOf<String>()
        val cancelled = mutableListOf<String>()
        val job = launch {
            runPrefetches(plans) { id, _, _ ->
                started += id
                try {
                    gates.getValue(id).await()
                } finally {
                    if (!gates.getValue(id).isCompleted) cancelled += id
                }
            }
        }
        runCurrent()
        assertEquals(listOf("c1", "c2"), started)
        plans.value = PrefetchPlan(listOf(targets[3], targets[2]), members, null, 2)
        runCurrent()
        assertTrue(cancelled.isEmpty())
        gates.getValue("c2").complete(Unit)
        runCurrent()
        assertEquals(listOf("c1", "c2", "c4"), started)

        plans.value = PrefetchPlan(emptyList(), members, activeChannelId = "c4", inMemory = 2)
        runCurrent()
        assertEquals(listOf("c4"), cancelled)
        job.cancelAndJoin()
        assertEquals(listOf("c4", "c1"), cancelled)
    }
}
