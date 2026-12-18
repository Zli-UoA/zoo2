package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChannelLinksTest {
    @Test
    fun localPostsStayInTheAppAndNeverBecomeExternalPreviews() {
        val base = "https://zoo.example"
        val post = "$base/home/posts/42"
        val note = "$base/api/activitypub/notes/42"
        val external = "https://elsewhere.example/home/posts/42"
        val parsed = messageLinks("$post $note $external", base)
        assertEquals(listOf(post to "42"), parsed.posts)
        assertEquals(external, parsed.external)
        assertNull(localPostLink("https://zoo.example:8000/home/posts/42", base))
        assertNull(localPostLink("$base/home/posts/%2Ffoo", base))
        val remote = "https%3A%2F%2Fremote.example%2Fnotes%2F42"
        assertEquals("https://remote.example/notes/42", localPostLink("$base/home/posts/$remote", base))
        assertNull(localPostLink("$base/api/activitypub/notes/$remote", base))
    }

    private val app = "https://zoo.test"
    private val message = ChannelLinkTarget("general", messageId = "m1")
    private val channelRow = obj("id" to "general", "channel_name" to "general", "description" to "雑談")
    private val channel = linkedChannel(listOf(channelRow), "general")!!
    private val users = mapOf("alice" to obj("id" to "alice", "display_name" to "アリス"))

    private fun row(vararg extra: Pair<String, Any?>) = obj(
        "id" to "m1", "channel_id" to "general", "user_id" to "alice", "content" to "**こんにちは**",
        "created_at" to "2026-11-23 07:30:00", *extra,
    )

    private fun resolve(
        row: LinkedRow = LinkedRow.Found(row()),
        target: ChannelLinkTarget = message,
        channel: LinkedChannel? = this.channel,
        ready: Boolean = true,
        recorded: Boolean = false,
        ciphertext: Boolean = false,
        stalled: Boolean = false,
        records: EncryptionRecords = EncryptionRecords.Loaded,
        hidesContent: Boolean = false,
        customEmojis: (Row) -> Set<String> = { emptySet() },
    ) = resolveChannelLink(
        target, channel, ready, LinkedMessageState(row, ciphertext, stalled), recorded, records, users, customEmojis,
    ) { hidesContent }

    private fun shown(info: ChannelLinkInfo) = assertIs<ChannelLinkInfo.Message>(info).message

    @Test
    fun onlyThisAppsChannelPagesAreInAppLinks() {
        assertEquals(ChannelLinkTarget("c1"), parseChannelLink("https://zoo.test/channels/c1", app))
        assertEquals(ChannelLinkTarget("c1"), parseChannelLink("https://ZOO.test:443/channels/c1/", "$app/"))
        assertEquals(
            ChannelLinkTarget("c1", messageId = "m2", threadId = "m1"),
            parseChannelLink("https://zoo.test/channels/c1?thread=m1&message=m2&x=1", app),
        )
        assertEquals("a b+c", parseChannelLink("https://zoo.test/channels/a%20b+c", app)?.channelId)
        assertNull(parseChannelLink("https://zoo.test/channels/c1?message=", app)?.messageId)
        for (other in listOf(
            "http://zoo.test/channels/c1", "https://zoo.test:8443/channels/c1", "https://zoo.test.evil/channels/c1",
            "https://evil@zoo.test/channels/c1", "https://other.test/channels/c1", "https://zoo.test/channels",
            "https://zoo.test/channels/c1/settings", "https://zoo.test/api/channels/c1", "https://zoo.test/",
            "ftp://zoo.test/channels/c1", "/channels/c1",
        )) assertNull(parseChannelLink(other, app), other)
    }

    @Test
    fun channelsOutsideTheListAreUnavailableOnlyAfterTheListSynced() {
        assertEquals(ChannelLinkInfo.Loading, resolve(channel = null, ready = false))
        assertEquals(ChannelLinkInfo.Unavailable(message = true), resolve(channel = null))
        assertEquals(
            ChannelLinkInfo.Unavailable(message = false),
            resolve(channel = null, target = ChannelLinkTarget("general")),
        )
        assertNull(linkedChannel(listOf(obj("id" to "general", "deleted_at" to "2026-01-01")), "general"))
        assertNull(linkedChannel(listOf(channelRow), "private"))
    }

    @Test
    fun channelLinksNeedNoMessage() {
        val info = resolve(LinkedRow.Loading, target = ChannelLinkTarget("general"), records = EncryptionRecords.Loading)
        assertEquals(ChannelLinkInfo.Channel(channel), info)
        val recorded = resolve(LinkedRow.Loading, target = ChannelLinkTarget("general"), recorded = true)
        assertTrue(assertIs<ChannelLinkInfo.Channel>(recorded).channel.encrypted)
    }

    @Test
    fun encryptedChannelsNeverShowTheBody() {
        fun assertHidden(info: ChannelLinkInfo) {
            val message = shown(info)
            assertEquals(LinkedMessageKind.Encrypted, message.kind)
            assertEquals("", message.excerpt)
        }
        // サーバーの encrypted、端末の記録、edm: の名前、対象の行や同じチャンネルの暗号文。
        assertHidden(resolve(channel = channel.copy(encrypted = true)))
        assertHidden(resolve(recorded = true))
        assertHidden(resolve(channel = channel.copy(name = "edm:alice:bob")))
        assertHidden(resolve(ciphertext = true))
        assertHidden(resolve(LinkedRow.Found(row("ciphertext" to "{}"))))
        // 本文を出さない種類は、記録の読み込みを待たない。
        assertHidden(resolve(channel = channel.copy(encrypted = true), records = EncryptionRecords.Loading))
    }

    @Test
    fun plaintextWaitsForTheEncryptionRecords() {
        assertEquals(ChannelLinkInfo.Loading, resolve(records = EncryptionRecords.Loading))
        assertEquals(ChannelLinkInfo.EncryptionCheckFailed, resolve(records = EncryptionRecords.Unreadable))
        assertEquals(ChannelLinkInfo.Failed, resolve(LinkedRow.Failed, records = EncryptionRecords.Unreadable))
    }

    @Test
    fun oneBodyFetchesOnlyAFewMessages() {
        fun target(n: Int) = ChannelLinkTarget("c$n", "m$n")
        assertEquals(
            setOf("c2" to "m2", "c1" to "m1", "c3" to "m3"),
            fetchedLinks(
                listOf(target(2), ChannelLinkTarget("only")),
                listOf(target(1), target(2), target(3), target(4)),
            ),
        )
    }
}
