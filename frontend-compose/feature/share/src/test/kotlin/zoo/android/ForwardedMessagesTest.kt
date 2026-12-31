package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import zoo.ForwardedMessages
import zoo.forwardRow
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
    fun aSlowBatchDoesNotExtendAnotherCardsPermission() = runTest {
        val delayed = CompletableDeferred<Unit>()
        val resolver = ForwardedMessages(
            request = { ids ->
                if ("b" in ids) delayed.await()
                obj("a" to obj("status" to "ok", "id" to "a", "channel_id" to "room"))
            },
            now = { testScheduler.currentTime },
        )
        backgroundScope.launch { resolver.run() }
        resolver.observe("a")
        advanceTimeBy(59_000)
        assertIs<ForwardedMessages.Result.Found>(resolver.result("a"))
        resolver.observe("b")
        advanceTimeBy(1_050)
        assertNull(resolver.result("a"))
        delayed.complete(Unit)
    }

    @Test
    fun reconnectKeepsAnUnexpiredCardUntilTheNewRequestConfirmsRevocation() = runTest {
        var attempts = 0
        val gate = CompletableDeferred<Unit>()
        val resolver = ForwardedMessages(
            request = {
                when (++attempts) {
                    1 -> obj("a" to obj("status" to "ok", "id" to "a", "channel_id" to "room"))
                    2 -> throw zoo.ApiException(503)
                    3 -> { gate.await(); throw zoo.ApiException(403) }
                    else -> error("duplicate")
                }
            },
            now = { testScheduler.currentTime },
        )
        resolver.observe("a")
        fun run(online: Boolean = true) = backgroundScope.launch { resolver.run(online, discardOnExit = false) }
        var task = run()
        advanceTimeBy(31)
        val first = assertIs<ForwardedMessages.Result.Found>(resolver.result("a"))
        task.cancel()
        task = run(online = false)
        advanceTimeBy(500)
        assertSame(first, resolver.result("a"))
        assertEquals(1, attempts)
        task.cancel()
        task = run()
        advanceTimeBy(31)
        assertSame(first, resolver.result("a"))
        task.cancel()
        run()
        advanceTimeBy(31)
        assertSame(first, resolver.result("a"))
        gate.complete(Unit)
        runCurrent()
        assertEquals(ForwardedMessages.Result.Unavailable, resolver.result("a"))
        assertEquals(3, attempts)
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
    fun hidesPlaintextWhenOnlyThePrefetchedChannelContainsCiphertext() {
        val channel = zoo.linkedChannel(listOf(obj("id" to "room", "channel_name" to "general")), "room")!!
        val row = forwardRow(obj("id" to "source", "channel_id" to "room", "content" to "private"))
        fun message(cached: String): zoo.LinkedMessage {
            val state = forwardMessageState(row, channel.id, emptySet()) { it == cached }
            val info = zoo.resolveChannelLink(zoo.ChannelLinkTarget(channel.id, "source"), channel, true,
                state, false, zoo.EncryptionRecords.Loaded, emptyMap(), hidesContent = { false })
            return assertIs<zoo.ChannelLinkInfo.Message>(info).message
        }
        assertEquals("private", message("other").excerpt)
        val hidden = message("room")
        assertEquals(zoo.LinkedMessageKind.Encrypted, hidden.kind)
        assertEquals("", hidden.excerpt)
    }

    @Test
    fun forwardsOnlyTheLinkAndOptionalComment() {
        val url = "https://zoo.example/channels/room?thread=root&message=reply"
        val reply = obj("id" to "reply", "parent_id" to "root", "content" to "original")
        assertEquals(url, forwardContent("https://zoo.example/", "room", reply, "  "))
        assertEquals("$url\ncomment", forwardContent("https://zoo.example", "room", reply, " comment "))
        assertEquals("https://zoo.example/channels/room?message=root",
            forwardContent("https://zoo.example", "room", obj("id" to "root"), ""))
    }

    @Test
    fun excludesEncryptedAndRestrictedDestinations() {
        val channel = obj("id" to "room", "posting_policy" to "managers", "created_user_id" to "owner")
        assertFalse(forwardDestination(channel, emptySet(), "other", false))
        assertTrue(forwardDestination(channel, emptySet(), "owner", false))
        assertFalse(forwardDestination(channel, setOf("room"), "owner", true))
        assertFalse(forwardDestination(obj("channel_name" to "edm:a:b"), emptySet(), "owner", true))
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
