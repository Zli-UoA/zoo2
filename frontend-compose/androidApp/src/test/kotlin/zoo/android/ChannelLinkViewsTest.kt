package zoo.android

import kotlinx.coroutines.flow.MutableStateFlow
import zoo.Row
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import zoo.obj
import zoo.ChannelLinkInfo
import zoo.LinkedChannel
import zoo.LinkedMessage
import zoo.LinkedMessageKind
import zoo.android.ui.ChannelLinkBody
import zoo.android.ui.ChannelLinkView
import zoo.android.ui.UiIcon

class ChannelLinkViewsTest {
    @Test
    fun aRenderedHashtagRechecksTheCurrentConnectionBeforeOpening() {
        val channels = MutableStateFlow<List<Row>?>(listOf(obj("id" to "1", "channel_name" to "dev")))
        val joined = listOf(obj("user_id" to "me", "channel_id" to "1"))
        val members = MutableStateFlow<List<Row>?>(joined)
        val opened = mutableListOf<String>()
        val tags = channelHashtags(mapOf("dev" to "1"), channels, members, "me") { opened += it }
        tags.open("dev", "1")
        members.value = listOf(obj("user_id" to "other", "channel_id" to "1"))
        tags.open("dev", "1")
        members.value = null
        tags.open("dev", "1")
        members.value = joined
        channels.value = listOf(obj("id" to "1", "channel_name" to "ops"), obj("id" to "2", "channel_name" to "dev"))
        tags.open("dev", "1")
        assertEquals(listOf("1"), opened)
    }

    @Test
    fun hashtagsResolvePublicAndJoinedPrivateChannelsOnly() {
        val channels = listOf(
            obj("id" to "1", "channel_name" to "開発", "is_private" to true),
            obj("id" to "2", "channel_name" to "未参加", "is_private" to false),
            obj("id" to "5", "channel_name" to "秘密", "is_private" to true),
            obj("id" to "6", "channel_name" to "不明"),
            obj("id" to "7", "channel_name" to "dm:other", "is_private" to false),
            obj("id" to "3", "channel_name" to "削除", "deleted_at" to "2026-12-01"),
            obj("id" to "4", "channel_name" to "個人", "is_private" to false, "is_dm" to true),
        )
        val visible = hashtagChannelNames(channels, setOf("1", "3", "4", "invisible"))
        assertEquals(mapOf("開発" to "1", "未参加" to "2"), visible)
        val options = zoo.completionOptions(zoo.completionAt("#", 1), emptyList(), emptySet(), visible.keys)
        assertEquals(visible.keys, options.map { it.name }.toSet())
    }

    @Test
    fun publicHashtagStopsOpeningAfterPrivacyChanges() {
        val public = obj("id" to "1", "channel_name" to "dev", "is_private" to false)
        val channels = MutableStateFlow<List<Row>?>(listOf(public))
        val members = MutableStateFlow<List<Row>?>(emptyList())
        val opened = mutableListOf<String>()
        val tags = channelHashtags(mapOf("dev" to "1"), channels, members, "me") { opened += it }
        tags.open("dev", "1")
        channels.value = listOf(obj("id" to "1", "channel_name" to "dev", "is_private" to true))
        tags.open("dev", "1")
        channels.value = listOf(obj("id" to "1", "channel_name" to "dev", "is_private" to false, "is_dm" to true))
        tags.open("dev", "1")
        channels.value = null
        tags.open("dev", "1")
        assertEquals(listOf("1"), opened)
    }

    private val channel = LinkedChannel("c", "開発", "雑談", isPrivate = false, isDm = false, encrypted = false)
    private val message = LinkedMessage(
        "m", null, "はる", "2026-11-23 07:30:00", LinkedMessageKind.Text, "こんにちは", 0, forwarded = false,
    )

    private fun view(info: ChannelLinkInfo, retry: () -> Unit = {}) = channelLinkView(
        info, { key, args -> (listOf(key) + args.map { "${it.first}=${it.second}" }).joinToString("|") }, { "11/23 16:30" },
        retry,
    )

    @Test
    fun onlyAnEncryptionFailureRetriesTheLocalRecords() {
        var retries = 0
        val notice = view(ChannelLinkInfo.EncryptionCheckFailed) { retries++ } as ChannelLinkView.Notice
        assertEquals("e2ee.errors.loadFailed", notice.text)
        notice.retry?.invoke()
        assertEquals(1, retries)
        assertNull((view(ChannelLinkInfo.Failed) as ChannelLinkView.Notice).retry)
    }

    private fun body(message: LinkedMessage) =
        (view(ChannelLinkInfo.Message(channel, message)) as ChannelLinkView.Message).body

    @Test
    fun statesUseTheSharedWording() {
        assertEquals(ChannelLinkView.Loading("channelLink.loading"), view(ChannelLinkInfo.Loading))
        assertEquals(
            ChannelLinkView.Notice(UiIcon.CloudOff, "channelLink.loadFailed"), view(ChannelLinkInfo.Failed),
        )
        assertEquals(
            ChannelLinkView.Notice(UiIcon.VisibilityOff, "channelLink.messageUnavailable"),
            view(ChannelLinkInfo.Unavailable(message = true)),
        )
        assertEquals(
            ChannelLinkView.Notice(UiIcon.VisibilityOff, "channelLink.channelUnavailable"),
            view(ChannelLinkInfo.Unavailable(message = false)),
        )
    }

    @Test
    fun channelsNameDirectMessagesGenerically() {
        assertEquals(ChannelLinkView.Channel("#開発", null, "雑談"), view(ChannelLinkInfo.Channel(channel)))
        val dm = view(ChannelLinkInfo.Channel(channel.copy(name = "dm:a:b", isDm = true, isPrivate = true)))
        assertEquals(ChannelLinkView.Channel("dms.title", null, "雑談"), dm)
        assertEquals(
            "channelLink.privateChannel",
            (view(ChannelLinkInfo.Channel(channel.copy(isPrivate = true))) as ChannelLinkView.Channel).note,
        )
        assertEquals(
            "channelLink.encryptedChannel",
            (view(ChannelLinkInfo.Channel(channel.copy(isPrivate = true, encrypted = true))) as ChannelLinkView.Channel).note,
        )
    }

    @Test
    fun theBodyFollowsTheKindOfMessage() {
        assertEquals(ChannelLinkBody("こんにちは"), body(message))
        assertEquals(
            ChannelLinkBody("channelLink.encrypted", UiIcon.Lock, italic = true),
            body(message.copy(kind = LinkedMessageKind.Encrypted, excerpt = "")),
        )
        assertEquals(
            ChannelLinkBody("channelLink.appMessage", UiIcon.Widgets),
            body(message.copy(kind = LinkedMessageKind.App, excerpt = "")),
        )
        assertEquals(
            ChannelLinkBody("notifications.forwardedPreview", UiIcon.Forward),
            body(message.copy(excerpt = "", forwarded = true, attachmentCount = 1)),
        )
        assertEquals(
            ChannelLinkBody("channelLink.attachments|count=2", UiIcon.Attach),
            body(message.copy(excerpt = "", attachmentCount = 2)),
        )
        assertNull(body(message.copy(excerpt = "")))
    }
}
