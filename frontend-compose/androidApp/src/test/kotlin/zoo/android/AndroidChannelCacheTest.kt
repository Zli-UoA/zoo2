package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import zoo.android.ui.AndroidScreen
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.channelReadPositionsCacheKey
import zoo.shapeCacheKey
import zoo.text
import zoo.android.ui.UiIcon
import zoo.timestampMillis

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class AndroidChannelCacheTest {
    @Test
    fun startupHeaderUsesOnlyKnownVisibilityFromTheAccountCache() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://zoo.test", "viewer")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val snapshots = AccountCache(accountCacheDirectory(context, account.server, account.userId))
        snapshots.write(shapeCacheKey(config, "channels"), """[
            {"id":"public","channel_name":"public","is_private":false,"is_dm":false,"encrypted":false},
            {"id":"private","channel_name":"private","is_private":true,"is_dm":false,"encrypted":false},
            {"id":"protected","channel_name":"protected","is_private":false,"is_dm":false,"encrypted":false},
            {"id":"dm","channel_name":"dm:peer:viewer","is_dm":true,"encrypted":false},
            {"id":"unknown","channel_name":"unknown","is_dm":false,"encrypted":false}
        ]""")
        val cache = AndroidChannelCache(context, account)
        cache.rememberEncryption("protected")
        val saved = cache.channels()
        val expected = mapOf("public" to UiIcon.ChannelHash, "private" to UiIcon.ChannelLock,
            "protected" to UiIcon.ChannelLockKeyhole, "dm" to UiIcon.Groups, "unknown" to null)
        assertEquals(expected, saved.channels.associate { channel ->
            val id = channel.text("id")
            id to cachedChannelHeader(channel, id in saved.encryptedIds) { it }.visibility
        })
        assertEquals(expected, saved.channels.associate { channel ->
            val id = channel.text("id")
            id to cache.conversation(channel, id, saved.users, "ja") { it }.channelDetails.visibility
        })
        val other = AndroidChannelCache(context, account.copy(userId = "another")).channels()
        assertTrue(other.channels.isEmpty())
        assertEquals(null, cachedChannelHeader(null, null) { it }.visibility)
    }

    @Test
    fun rejectingOneConversionKeepsOtherRequestsAndConcurrentPushHistory() {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://zoo.test", "viewer")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val directory = accountCacheDirectory(context, account.server, account.userId)
        val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
        val key = zoo.pendingEncryptionKey(config)
        val cache = AndroidChannelCache(context, account)
        history.updatePendingEncryption(key, "first", "dm")
        history.updatePendingEncryption(key, "second", "dm")
        history.updatePendingEncryption(key, "first", null)
        assertTrue(cache.recordedEncryption("dm"))
        history.updatePendingEncryption(key, "second", null)
        assertEquals(false, cache.recordedEncryption("dm"))
        history.updatePendingEncryption(key, "third", "dm")
        cache.rememberEncryption("dm")
        history.updatePendingEncryption(key, "third", null)
        assertTrue(cache.recordedEncryption("dm"))
    }

    @Test
    fun legacyPlaintextDmIsNotRestored() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://zoo.test", "viewer")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val snapshots = AccountCache(accountCacheDirectory(context, account.server, account.userId))
        snapshots.write(
            shapeCacheKey(config, "messages", mapOf("channel_id" to "dm"), onDemand = true),
            """{"rows":[
                {"id":"1","channel_id":"dm","user_id":"peer","content":"a","display_data":{"author":{"display_name":"はる","user_name":"haru"}}},
                {"id":"2","channel_id":"dm","user_id":"peer","content":"b","display_data":{"author":{"user_name":"haru"}}},
                {"id":"3","channel_id":"dm","user_id":"peer","content":"c"}
            ]}""",
        )
        val channel = zoo.obj("id" to "dm", "is_dm" to true, "channel_name" to "dm:peer:viewer")
        val conversation = AndroidChannelCache(context, account).conversation(channel, "はる", emptyMap(), "ja", translate = context.localeText("ja"))
        assertTrue(conversation.entries.isEmpty())
    }

    @Test
    fun startupParentLinkUsesCachedRepliesWithoutRestoringTheirAnchor() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://parent-link.test", "me")
        val store = DisplayCache(context, account)
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val channel = zoo.obj("id" to "room", "channel_name" to "Room", "is_private" to false,
            "is_dm" to false, "encrypted" to false)
        store.write(shapeCacheKey(config, "channels"), "[$channel]")
        store.write(shapeCacheKey(config, "channel_users"), """[{"user_id":"me","channel_id":"room"}]""")
        val epoch = checkNotNull(store.db.transaction { generation("room") })
        val root = """{"id":"root","channel_id":"room","content":"親投稿"}"""
        val reply = """{"id":"reply","channel_id":"room","parent_id":"root","content":"保存した返信"}"""
        val position = zoo.ConversationViewport("reply", 23, false)
        assertTrue(store.writeConversation("room", ConversationSlot.Replies("root"), epoch,
            """{"rows":[$root,$reply]}""", position))
        assertTrue(store.writeConversation("room", ConversationSlot.Focus("root"), epoch,
            """{"rows":[$root],"history":{"anchor":["01","root"],"target":"root","keys":["root"],"unread":[]}}""", null))

        val cache = AndroidChannelCache(context, account)
        val linked = assertIs<AndroidScreen.Thread>(cache.openConversation(channel, "Room", emptyMap(), "ja",
            "root", "root", "root", this) { it })
        assertEquals("root", linked.focusMessage)
        assertNull(linked.initialViewport)
        assertNull(linked.onViewport)
        assertEquals(listOf("保存した返信"), linked.replies.map { it.body })

        val ordinary = assertIs<AndroidScreen.Thread>(cache.openConversation(channel, "Room", emptyMap(), "ja",
            "root", "root", null, this) { it })
        assertEquals(position, ordinary.initialViewport)
        assertNull(cache.openConversation(channel, "Room", emptyMap(), "ja", "root", "missing", "root", this) { it })
        val startup = StartupChannels(context, account)
        val navigation = NavigationHistory("/channels")
        navigation.openChannelThread("room", "root")
        val visit = navigation.visitId
        val target = StartupDestination(visit, zoo.android.ui.TopPage.Channels, "room", "root", "reply", "root", null)
        val reader = StartupCacheReader(startup, "ja") { key, _ -> key }
        val pages = StartupPageStore(this, StartupPageState(target, true, null), reader) {}
        pages.display(target, true, null)
        val prepared = assertIs<AndroidScreen.Thread>(withTimeout(5_000) {
            pages.state.first { it.detail != null }.detail?.screen
        })
        assertEquals("reply", prepared.focusMessage)
        assertEquals("保存した返信", prepared.replies.single().body)
        navigation.back()
        navigation.openChannelThread("room", "root")
        // 会話内で返信を開いた場合は、直前にリンクで開いた本文の位置を引き継がない。
        pages.display(target.copy(visit = navigation.visitId, linkedThread = null, focus = "older-message"), true, null)
        assertNull(pages.state.value.detail)
        val reopened = assertIs<AndroidScreen.Thread>(withTimeout(5_000) {
            pages.state.first { it.detail != null }.detail?.screen
        })
        assertNull(reopened.focusMessage)
        assertEquals(position, reopened.initialViewport)
        pages.close()
        store.revoke(setOf("room"))
        assertNull(cache.openConversation(channel, "Room", emptyMap(), "ja", "root", "root", "root", this) { it })
    }

    @Test
    fun aLinkAndAnInboxNoticeCanFocusAParentThatOnlyExistsInNormalHistory() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://ordinary-link.test", "me")
        val store = DisplayCache(context, account)
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val id = "22222222-2222-4222-8222-222222222222"
        store.write(shapeCacheKey(config, "channels"), """[
            {"id":"room","channel_name":"Room","is_dm":false,"encrypted":false},
            {"id":"other","channel_name":"Other","is_dm":false,"encrypted":false}
        ]""")
        store.write(shapeCacheKey(config, "channel_users"), """[{"user_id":"me","channel_id":"room"}]""")
        store.write(shapeCacheKey(config, "notifications"), """[
            {"id":"a","notification_type":"mention","channel_id":"room","message_id":"$id","is_read":false},
            {"id":"b","notification_type":"mention","channel_id":"other","message_id":"$id","is_read":false}
        ]""")
        val epoch = checkNotNull(store.db.transaction { generation("room") })
        val position = zoo.ConversationViewport("newer", 7, false)
        assertTrue(store.writeConversation("room", ConversationSlot.Main, epoch, """{"rows":[
            {"id":"newer","channel_id":"room","created_at":"02","content":"新着"},
            {"id":"$id","channel_id":"room","created_at":"01","content":"案内"}
        ]}""", position))
        val startup = StartupChannels(context, account)
        val reader = StartupCacheReader(startup, "ja") { name, _ -> name }
        val target = StartupDestination("link", zoo.android.ui.TopPage.Channels, "room", null, id, null, null)
        val screen = assertIs<AndroidScreen.Conversation>(reader.conversation(target, this))
        assertEquals(listOf("案内", "新着"), screen.entries.map { it.body })
        assertEquals(id, screen.focusMessage)
        assertNull(screen.initialViewport)
        assertNull(reader.conversation(target.copy(focus = "missing"), this))
        assertNull(reader.conversation(target.copy(channel = "other"), this))
        assertEquals(position, store.readConversation("room", ConversationSlot.Main)?.viewport)
        val inbox = reader.inbox().notifications
        assertEquals(listOf("/channels/room?message=$id"), inbox.items.mapNotNull { it.target })
        assertEquals(2, inbox.unreadCount)
        val snapshot = StartupSnapshot(RestoreProgress(PushBinding.Identity(account.server, account.userId, null)), startup, null)
        val path = inbox.items.mapNotNull { it.target }.single()
        val notice = LaunchRequest(account, path, StartupPhase.Waiting)
        fun link(path: String) = LaunchRequest(android.content.Intent(android.content.Intent.ACTION_VIEW,
            android.net.Uri.parse(account.server + path)), StartupPhase.Restoring)
        val page = zoo.android.ui.TopPage.Notifications
        for (request in listOf(link(path), notice)) {
            val route = assertNotNull(request.cacheTarget(snapshot, "link", page))
            assertEquals(target, route)
            assertEquals(id, route.channelLink(screen)?.messageId)
        }
        val thread = assertNotNull(link("/channels/room?thread=$id").cacheTarget(snapshot, "link", page))
        assertNull(thread.channelLink(screen))
        val savedThread = assertIs<AndroidScreen.Thread>(reader.conversation(thread, this))
        assertEquals("案内", savedThread.root.body)
        assertTrue(savedThread.replies.isEmpty())
        assertEquals(id, thread.channelLink(savedThread)?.threadId)
        assertNull(thread.copy(thread = "other").channelLink(savedThread))
        assertEquals(position, store.readConversation("room", ConversationSlot.Main)?.viewport)
        val missing = path.replace(id, "33333333-3333-4333-8333-333333333333")
        for (request in listOf(link(missing), LaunchRequest(account, missing, StartupPhase.Waiting))) {
            val route = assertNotNull(request.cacheTarget(snapshot, "link", page))
            assertNull(route.channelLink(reader.conversation(route, this)))
            assertNull(route.channelLink(screen))
        }
        assertNull(LaunchRequest(account.copy(userId = "other"), path, StartupPhase.Waiting).cacheTarget(snapshot, "link", page))
        assertNull(ActivityEntryState(request = notice).contentLink(account.copy(userId = "other")) {})
        store.revoke(setOf("room"))
        assertNull(target.channelLink(reader.conversation(target, this)))
    }

    @Test
    fun normalAccountSnapshotsSupplyChannelListAndMessages() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://zoo.test", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val snapshots = AccountCache(accountCacheDirectory(context, account.server, account.userId))
        snapshots.write(shapeCacheKey(config, "channels"), """[{"id":"one","channel_name":"一般","is_dm":false,"encrypted":false},{"id":"other"}]""")
        snapshots.write(shapeCacheKey(config, "channel_users"), """[{"channel_id":"one","user_id":"me"}]""")
        snapshots.write(shapeCacheKey(config, "users"), """[{"id":"me","display_name":"山田"}]""")
        snapshots.write(shapeCacheKey(config, "notifications"), """[
            {"id":"a","channel_id":"one","notification_type":"mention","is_read":false},
            {"id":"b","channel_id":"one","notification_type":"mention","is_read":true}
        ]""")
        snapshots.write(channelPinCacheKey(account.server, account.userId), """{"version":3,"pins":["one"]}""")
        val readAt = timestampMillis("2026-11-30T12:00:00Z")
        val positionsKey = channelReadPositionsCacheKey(config)
        snapshots.write(positionsKey, """{"one":{"timestamp":$readAt,"unread":true,"cursor":"2026-11-30T12:00:00Z"}}""")
        snapshots.write(
            shapeCacheKey(config, "messages", mapOf("channel_id" to "one"), onDemand = true),
            """{"rows":[
                {"id":"2","channel_id":"one","user_id":"peer","content":"二番目","created_at":"2026-11-30T12:01:00Z"},
                {"id":"1","channel_id":"one","user_id":"me","content":"一番目","display_data":{"reply_count":3},"created_at":"2026-11-30T12:00:00Z"},
                {"id":"3","channel_id":"one","parent_id":"1","content":"返信"},
                {"id":"4","channel_id":"one","deleted_at":"2026-11-30T12:00:00Z","content":"削除済み"}
            ],"has_older":false}""",
        )

        val cache = AndroidChannelCache(context, account)
        val list = cache.channels()
        val notifications = cache.notifications("ja") { key, _ -> key }
        val sections = list.sections(account, "ja", notifications.mentions) { it }
        val channel = sections.flatMap { it.channels }.single()
        assertEquals(1, channel.unreadMentions)
        assertTrue(channel.unread)
        assertEquals("2026-11-30T12:00:00Z", list.readPositions?.get("one")?.cursor)
        assertEquals(null, snapshots.read(positionsKey))
        // 接続前の一覧にも、保存したピンの節を出す（通常の一覧からは外れる）。
        assertEquals(listOf("one"), sections.first { it.kind == zoo.android.ui.ChannelSectionKind.Pinned }.channels.map { it.id })
        assertEquals(listOf("one"), sections.flatMap { it.channels }.map { it.id })
        val conversation = cache.conversation(list.channels.first(), "一般", list.users, "ja") { it }
        assertEquals(listOf("一番目", "二番目"), conversation.entries.map { it.body })
        assertEquals(listOf(3, 0), conversation.entries.map { it.replyCount })
        assertEquals(listOf(null, "messages.new"), conversation.entries.map { it.unreadDivider })
        assertEquals("山田", conversation.entries.first().author)
        assertTrue(AndroidChannelCache(context, account.copy(userId = "another")).channels().channels.isEmpty())
    }
}
