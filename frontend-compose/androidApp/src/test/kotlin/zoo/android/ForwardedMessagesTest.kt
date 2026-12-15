package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import zoo.json
import zoo.isMessageId
import zoo.obj
import zoo.parseChannelLink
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
    fun resolvesTheAuthorAttachmentsAndNestedFlagLikeAnOrdinaryLink() {
        val channel = zoo.linkedChannel(listOf(obj("id" to "room", "channel_name" to "general")), "room")!!
        val row = forwardRow(obj("id" to "source", "channel_id" to "room", "user_id" to "u",
            "author" to obj("display_name" to "Alice", "avatar_url" to "https://zoo.example/avatar"),
            "parent_id" to "root", "has_forwards" to true,
            "attachments" to json.parseToJsonElement("""[{"id":"a"}]""")))
        val info = zoo.resolveChannelLink(zoo.ChannelLinkTarget("room", "source"), channel, true,
            zoo.LinkedMessageState(zoo.LinkedRow.Found(row)), false, zoo.EncryptionRecords.Loaded, emptyMap(),
            hidesContent = { false })
        val message = assertIs<zoo.ChannelLinkInfo.Message>(info).message
        assertEquals("Alice", message.authorName)
        assertEquals("https://zoo.example/avatar", message.avatar)
        assertEquals("root", message.parentId)
        assertEquals(1, message.attachmentCount)
        assertTrue(message.forwarded)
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
    fun keepsRegisteredEmojiInForwardPreviewsAndResolvedCards() {
        val base = "https://zoo.example"
        val channel = zoo.linkedChannel(listOf(obj("id" to "room", "channel_name" to "general")), "room")!!
        val emojis = obj("猫" to obj("url" to "/api/emoji-images/cat"))
        val content = "\$[ruby **星**:猫:ねこ]"
        fun excerpt(row: zoo.Row, workspace: Map<String, String> = emptyMap()): String {
            val info = zoo.resolveChannelLink(zoo.ChannelLinkTarget("room", "source"), channel, true,
                zoo.LinkedMessageState(zoo.LinkedRow.Found(row)), false, zoo.EncryptionRecords.Loaded, emptyMap(),
                customEmojis = { linkEmojiCodes(base, it, workspace) }, hidesContent = { false })
            return assertIs<zoo.ChannelLinkInfo.Message>(info).message.excerpt
        }
        val source = obj("id" to "source", "content" to content, "display_data" to obj("emojis" to emojis))
        val resolved = forwardRow(obj("id" to "source", "content" to content, "emojis" to emojis))
        val withoutEmojis = forwardRow(obj("id" to "source", "content" to content))
        assertEquals("星:猫:", excerpt(source))
        assertEquals("星:猫:", excerpt(resolved))
        assertEquals("星:猫:", excerpt(withoutEmojis, mapOf(":猫:" to "$base/api/emoji-images/cat")))
        assertEquals("星", excerpt(withoutEmojis))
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
    fun forwardLinkPreservesTheStoredUuidSpelling() {
        val base = "https://zoo.example"
        val uuid = "12345678-1234-1234-1234-123456789aBc"
        for (id in listOf("{$uuid}", "URN:UUID:$uuid")) {
            val link = forwardContent(base, "room", obj("id" to id), "")
            val target = assertNotNull(parseChannelLink(link, base))
            assertEquals(id, target.messageId)
            assertTrue(isMessageId(assertNotNull(target.messageId)))
        }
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
