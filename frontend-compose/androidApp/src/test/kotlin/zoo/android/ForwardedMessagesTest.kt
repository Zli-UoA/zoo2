package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import zoo.json
import zoo.obj
import zoo.text
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class ForwardedMessagesTest {
    @Test
    fun parsesForwardIdsFromReplicatedJsonb() {
        val id = "12345678-1234-1234-1234-123456789abc"
        val compact = id.replace("-", "").uppercase()
        val encoded = """["$id","malformed","$id",null,"$compact","{$id}","URN:UUID:$id"]"""
        assertEquals(listOf(id, compact, "{$id}", "URN:UUID:$id"), forwardedMessageIds(obj("forwarded_message_ids" to encoded)))
        assertEquals(emptyList(), forwardedMessageIds(obj("forwarded_message_ids" to null)))
    }

    @Test
    fun mapsCommentlessForwardsAndSkipsEncryptedOrDeletedRows() {
        val source = "12345678-1234-1234-1234-123456789abc"
        val ids = json.parseToJsonElement("""["$source"]""")
        val row = obj("id" to "forward", "content" to "", "forwarded_message_ids" to ids)
        val mapper = TimelineEntryMapper("https://zoo.example", "viewer", { it }, { it }, mediaName = testMediaName)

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
    fun invalidationDropsCachedAndInFlightResultsForEquivalentIds() = runTest {
        val id = "12345678-1234-1234-1234-123456789abc"
        val alias = "URN:UUID:$id"
        val refresh = CompletableDeferred<Unit>()
        var attempt = 0
        val resolver = ForwardedMessages(
            request = {
                val status = when (++attempt) {
                    1 -> {
                        refresh.await()
                        "ok"
                    }
                    2 -> "ok"
                    else -> "deleted"
                }
                obj(alias to obj("status" to status, "id" to id, "channel_id" to "room", "content" to "revision $attempt"))
            },
            now = { testScheduler.currentTime },
        )
        backgroundScope.launch { resolver.run() }
        resolver.observe(alias)
        advanceTimeBy(21)
        assertEquals(1, attempt)
        resolver.invalidate(id)
        refresh.complete(Unit)
        runCurrent()
        assertNull(resolver.result(alias))
        advanceTimeBy(21)
        assertEquals("revision 2", assertIs<ForwardedMessages.Result.Found>(resolver.result(alias)).row.text("content"))
        resolver.invalidate(id)
        assertNull(resolver.result(alias))
        advanceTimeBy(21)
        assertEquals(ForwardedMessages.Result.Deleted, resolver.result(alias))
    }

    @Test
    fun dmNameUsesOtherParticipantsWithUserNameFallback() {
        val dm = obj("dm_participants" to json.parseToJsonElement("""
            [{"id":"me","display_name":"Me"},{"id":"a","display_name":"Alice"},{"id":"b","user_name":"bob"}]
        """))
        assertEquals("Alice, bob", forwardDmName(dm, "me"))
        assertEquals("", forwardDmName(obj(), "me"))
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
