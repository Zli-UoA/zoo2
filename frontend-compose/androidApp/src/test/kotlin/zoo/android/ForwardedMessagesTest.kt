package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import zoo.json
import zoo.obj
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class ForwardedMessagesTest {
    @Test
    fun parsesForwardIdsFromReplicatedJsonb() {
        val id = "12345678-1234-1234-1234-123456789abc"
        val encoded = """["$id","malformed","$id",null]"""
        assertEquals(listOf(id), forwardedMessageIds(obj("forwarded_message_ids" to encoded)))
        assertEquals(emptyList(), forwardedMessageIds(obj("forwarded_message_ids" to null)))
    }

    @Test
    fun mapsCommentlessForwardsAndSkipsEncryptedOrDeletedRows() {
        val source = "12345678-1234-1234-1234-123456789abc"
        val ids = json.parseToJsonElement("""["$source"]""")
        val row = obj("id" to "forward", "content" to "", "forwarded_message_ids" to ids)
        val mapper = TimelineEntryMapper("https://zoo.example", "viewer", { it }, { it })

        assertEquals(listOf(source), mapper.entry(row, emptyMap()).forwardedIds)
        assertEquals(emptyList(), mapper.entry(row, emptyMap(), allowPreview = false).forwardedIds)
        assertEquals(emptyList(), mapper.entry(
            obj("id" to "forward", "forwarded_message_ids" to ids, "deleted_at" to "2026-12-04T00:00:00Z"),
            emptyMap(),
        ).forwardedIds)
    }

    @Test
    fun batchesVisibleCardsAndSharesAnInFlightResult() = runTest {
        val requests = mutableListOf<List<String>>()
        val reply = CompletableDeferred<Unit>()
        val resolver = ForwardedMessages(
            request = { ids ->
                requests += ids
                reply.await()
                obj(
                    "a" to obj("status" to "ok", "id" to "a", "channel_id" to "room"),
                    "b" to obj("status" to "unavailable"),
                )
            },
            now = { testScheduler.currentTime },
        )
        backgroundScope.launch { resolver.run() }
        val stopA = resolver.observe("a")
        resolver.observe("b")
        advanceTimeBy(21)
        resolver.observe("a")
        stopA()
        assertEquals(listOf(listOf("a", "b")), requests)
        assertNull(resolver.result("a"))
        reply.complete(Unit)
        runCurrent()
        assertIs<ForwardedMessages.Result.Found>(resolver.result("a"))
        assertEquals(ForwardedMessages.Result.Unavailable, resolver.result("b"))
        advanceTimeBy(29_000)
        assertEquals(1, requests.size)
    }

    @Test
    fun retriesFailedRequestsAndRevalidatesWithoutExposingOldContent() = runTest {
        var attempt = 0
        val resolver = ForwardedMessages(
            request = {
                when (++attempt) {
                    1 -> error("disconnected")
                    2 -> obj("a" to obj("status" to "ok", "id" to "a", "channel_id" to "room"))
                    else -> obj("a" to obj("status" to "deleted"))
                }
            },
            now = { testScheduler.currentTime },
        )
        val worker = backgroundScope.launch { resolver.run() }
        resolver.observe("a")
        advanceTimeBy(100)
        assertEquals(ForwardedMessages.Result.Failed, resolver.result("a"))
        assertEquals(1, attempt)
        resolver.retry("a")
        advanceTimeBy(30)
        assertIs<ForwardedMessages.Result.Found>(resolver.result("a"))
        advanceTimeBy(60_000)
        assertNull(resolver.result("a"))
        advanceTimeBy(30)
        assertEquals(ForwardedMessages.Result.Deleted, resolver.result("a"))
        worker.cancel()
        runCurrent()
        assertNull(resolver.result("a"))
    }
}
