package zoo.android

import android.content.ClipData
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.*
import kotlinx.serialization.json.JsonArray
import zoo.android.ui.ChannelSectionKind
import zoo.android.ui.SelfDmPendingId
import zoo.dmDisplay
import zoo.obj
import zoo.shapeCacheKey
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class IncomingShareTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val readable = Uri.parse("content://photos.example/photo/1")
    private val second = Uri.parse("content://photos.example/photo/2")
    private val recipient get() = object : ContextWrapper(app) {
        override fun checkUriPermission(uri: Uri, pid: Int, uid: Int, modeFlags: Int): Int =
            if (uri == readable || uri == second) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
    }

    @Test @Config(sdk = [35])
    fun showingTheDraftClosesZapAndPreventsUnreadHistoryFromReopening() {
        val zap = ZapPresentation().apply { open() }
        val unread = UnreadVisit().apply { id = "visit"; pending = true }
        unread.showSharedDraft(zap)
        assertFalse(zap.visible)
        assertNull(unread.id)
        assertFalse(unread.pending)
    }

    @Test @Config(sdk = [35])
    fun homeAcceptsTextAndPhotosButNotAPdfInAMixedShare() {
        val share = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(readable, second))
        val incoming = assertNotNull(recipient.incomingShare(share))
        assertFalse(incoming.canShareToHome { if (it == second) "application/pdf" else "image/png" })
        assertTrue(incoming.canShareToHome { "image/jpeg" })
        assertTrue(IncomingShare("本文", emptyList()).canShareToHome { null })
    }

    @Test fun acceptsTextAndKeepsClipOrderWithoutRepeatingImages() {
        val text = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "集合は北口です")
        val incoming = assertNotNull(recipient.incomingShare(text))
        assertEquals("集合は北口です", incoming.text)
        assertTrue(incoming.files.isEmpty())
        val clip = ClipData.newRawUri("写真", second).apply {
            addItem(ClipData.Item(readable))
            addItem(ClipData.Item(second))
        }
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).apply { clipData = clip }
        assertEquals(listOf(second, readable), recipient.incomingShare(intent)?.files)
    }

    @Test @Config(sdk = [35])
    fun directShareRequiresTheCurrentLoginAndJoinedChannelButKeepsThePayloadOnFallback() {
        val account = ShareAccount("https://zoo.test", "me")
        val store = PushBinding(app)
        val binding = store.bind(account.server, account.userId)
        val target = ConversationTarget(binding, java.util.UUID.randomUUID().toString())
        store.syncConversations(binding, mapOf(target.channel to ConversationKind.Direct))
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(second, readable))
            .putExtra(Intent.EXTRA_SHORTCUT_ID, target.id)
        val share = assertNotNull(recipient.incomingShare(intent))
        assertEquals(target, share.target)
        assertEquals(listOf(second, readable), share.files)
        assertTrue(target.available(PushBinding(app), account))
        assertFalse(target.available(PushBinding(app), account.copy(server = "https://other.test")))
        val text = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "共有")
        fun receive(id: String) = assertNotNull(recipient.incomingShare(text.putExtra(Intent.EXTRA_SHORTCUT_ID, id)))
        assertEquals(target, receive(target.id).target)
        assertNull(receive(target.id + ":extra").target)
        store.syncConversations(binding, emptyMap())
        assertNull(receive(target.id).target)
        val next = store.bind(account.server, "other")
        store.syncConversations(next, mapOf(target.channel to ConversationKind.Direct))
        assertFalse(target.available(PushBinding(app), account))
        assertNull(receive(target.id).target)
        store.forgetAll()
        assertNull(receive(ConversationTarget(next, target.channel).id).target)
        assertEquals("共有", receive(target.id).text)
    }

    @Test fun refusesUnreadableAndPrivateContent() {
        for (uri in listOf(Uri.parse("file:///private.jpg"), Uri.parse("content://photos.example/unreadable"),
            Uri.parse("content://${app.packageName}.files/private"))) {
            assertNull(recipient.incomingShare(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uri)))
        }
    }

    @Test fun offlineShareRestoresTheMergedDraftOnceInTheSameAccount() {
        val account = ShareAccount("https://zoo.example", "me")
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val input = accountInputPreferences(app, directory)
        input.edit().putString("draft:room", "書きかけ").putString("recovered-send:room", "old").apply()
        val channel = obj("id" to "room", "channel_name" to "開発")
        val share = IncomingShare("共有本文", emptyList())
        val append = AndroidChannelCache(app, account).prepareOfflineShare(channel, share::appendTo)
        val draft = append(readSavedDraft(app, account, "room"))
        assertEquals("書きかけ\n共有本文", draft)
        assertEquals(draft, readSavedDraft(app, account, "room"))
        assertFalse(input.contains("recovered-send:room"))
        assertEquals("", readSavedDraft(app, account.copy(userId = "other"), "room"))
    }

    @Test fun offlineShareKeepsDmAndEncryptedDraftsOnlyInMemory() {
        val account = ShareAccount("https://zoo.example", "me")
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val history = AccountCache(app.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
        val key = zoo.encryptedChannelHistoryKey(zoo.Config(account.server, "/api/shapes", account.userId, false))
        history.write(key, """["former"]""")
        fun checkPrivate(channel: zoo.Row) {
            val share = IncomingShare("共有本文", emptyList())
            val append = AndroidChannelCache(app, account).prepareOfflineShare(channel, share::appendTo)
            assertEquals("共有本文", append(""))
            assertEquals("", readSavedDraft(app, account, channel.text("id")))
        }
        checkPrivate(obj("id" to "dm", "is_dm" to true))
        checkPrivate(obj("id" to "group", "channel_name" to "dm:group:abc"))
        checkPrivate(obj("id" to "secret", "encrypted" to true))
        checkPrivate(obj("id" to "former", "encrypted" to false))
        history.write(key, "invalid")
        checkPrivate(obj("id" to "unknown"))
    }

    @Test fun readsShareDestinationsOnlyFromTheSavedAccountCache() {
        val account = ShareAccount("https://zoo.example", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(app, account.server, account.userId))
        fun channel(id: String, name: String) = obj("id" to id, "channel_name" to name)
        fun member(channelId: String, userId: String = account.userId) =
            obj("channel_id" to channelId, "user_id" to userId)
        fun save(name: String, vararg rows: zoo.Row) =
            cache.write(shapeCacheKey(config, name), JsonArray(rows.toList()).toString())

        save("channels", channel("dev", "開発"), channel("dm", "dm:me:peer"), channel("unjoined", "未参加"),
            obj("id" to "private", "channel_name" to "運営", "is_private" to true),
            obj("id" to "encrypted", "channel_name" to "暗号化", "is_private" to true, "encrypted" to true),
            obj("id" to "archived", "channel_name" to "アーカイブ済み", "archive_at" to "2026-11-01"))
        save("channel_users", member("dev"), member("dm"), member("dm", "peer"), member("private"), member("encrypted"), member("archived"))
        save("users", obj("id" to "peer", "display_name" to "はる", "user_name" to "haru", "avatar_url" to "/avatars/haru.png"))

        val destinations = app.cachedShareDestinations(account, "ja").flatMap { it.channels }
        assertEquals(setOf("dev", "private", "encrypted", "dm"), destinations.map { it.id }.toSet())
        val byId = destinations.associateBy { it.id }
        assertFalse(byId.getValue("dev").isPrivate)
        assertFalse(byId.getValue("dev").encrypted)
        assertTrue(byId.getValue("private").isPrivate)
        assertFalse(byId.getValue("private").encrypted)
        assertTrue(byId.getValue("encrypted").isPrivate)
        assertTrue(byId.getValue("encrypted").encrypted)
        assertEquals("はる", byId.getValue("dm").title)
        assertEquals("@haru", destinations.last().handle)
        assertEquals("https://zoo.example/avatars/haru.png", destinations.last().avatar)
        assertTrue(destinations.last().direct)
        assertTrue(app.cachedShareDestinations(account.copy(userId = "other"), "ja").all { it.channels.isEmpty() })
        assertTrue(app.cachedShareDestinations(account.copy(server = "https://other.example"), "ja").all { it.channels.isEmpty() })
        cache.clear()
        assertEquals(destinations, app.cachedShareDestinations(account, "ja").flatMap { it.channels })
        AccountFolders(app, account).logout()
        assertTrue(app.cachedShareDestinations(account, "ja").all { it.channels.isEmpty() })
    }

    @Test fun groupBeforeSyncUsesSelectedRecipientsAndSkipsMissingNames() {
        val users = mapOf("a" to obj("display_name" to "Alice"), "b" to obj("user_name" to "Bob"))
        val dm = dmDisplay("dm:group:uuid", "me", users, "en", { it }) { listOf("b", "a", "missing") }
        assertEquals("Alice, Bob", dm.title)
    }

    @Test fun dmTypeAndPeerStayTheSameAfterParticipantsLeave() {
        val users = mapOf(
            "haru" to obj("display_name" to "はる", "avatar_url" to "/avatars/haru.png"),
            "yui" to obj("display_name" to "ゆい", "avatar_url" to "/avatars/yui.png"),
        )
        val channels = listOf("plain" to "dm:haru:me", "encrypted" to "edm:me:haru", "group" to "dm:group:g1")
            .map { (id, name) -> obj("id" to id, "channel_name" to name, "is_dm" to true) }
        val ownMemberships = listOf("plain", "encrypted", "group").map { obj("channel_id" to it, "user_id" to "me") }
        val remainingGroupMember = obj("channel_id" to "group", "user_id" to "yui")
        val others = channels.map { obj("channel_id" to it.text("id"), "user_id" to "haru") }

        for (memberships in listOf(ownMemberships + remainingGroupMember + others, ownMemberships + remainingGroupMember)) {
            val items = channelSections(channels, users, memberships, "me", "ja", "https://zoo.example", translate = { it })
                .flatMap { it.channels }.associateBy { it.id }
            assertFalse("plain" in items)
            assertTrue(items.getValue("encrypted").encrypted)
            val plain = channelSections(channels.filterNot { it.text("id") == "encrypted" }, users, memberships,
                "me", "ja", "https://zoo.example", translate = { it }).flatMap { it.channels }.single { it.id == "plain" }
            assertFalse(plain.encrypted)
            for (dm in listOf(plain, items.getValue("encrypted"))) {
                assertFalse(dm.groupDm)
                assertEquals("はる", dm.title)
                assertEquals("https://zoo.example/avatars/haru.png", dm.avatar)
            }
            val group = items.getValue("group")
            assertTrue(group.groupDm)
            assertNull(group.avatar)
            assertFalse(group.isUserName)
            assertTrue(group.title.contains("ゆい"))
        }
    }

    @Config(sdk = [26])
    @Test fun selfDmIsLabelledWithTheOwnNameAndOffersACreationRowUntilItExists() {
        val users = mapOf("me" to obj("display_name" to "はる", "user_name" to "haru"))
        val translate = { key: String -> if (key == "dms.selfName") "{{name}}（自分）" else key }
        fun dms(channels: List<kotlinx.serialization.json.JsonObject>, row: Boolean) =
            channelSections(channels, users, channels.map { obj("channel_id" to it.text("id"), "user_id" to "me") }, "me", "ja",
                "https://zoo.example", translate = translate, includeSelfDmRow = row)
                .first { it.kind == ChannelSectionKind.DirectMessages }.channels
        // 作る前: サイドバーだけ、作成用の行を出す。
        assertEquals(listOf(SelfDmPendingId), dms(emptyList(), true).map { it.id })
        assertEquals("はる（自分）", dms(emptyList(), true).single().title)
        assertTrue(dms(emptyList(), false).isEmpty())
        // 作った後: 通常の DM の行になり、作成用の行は消える。
        val self = obj("id" to "self", "channel_name" to "dm:me:me", "is_dm" to true)
        val items = dms(listOf(self), true)
        assertEquals(listOf("self"), items.map { it.id })
        assertEquals("はる（自分）", items.single().title)
        // 暗号化のセルフ DM があるときも、未作成用の行は出さない（平文と暗号化で分かれない）。
        val encrypted = obj("id" to "enc", "channel_name" to "edm:me:me", "is_dm" to true, "encrypted" to true)
        assertEquals(listOf("enc"), dms(listOf(encrypted), true).map { it.id })
        assertEquals(listOf("enc"), dms(listOf(self, encrypted), true).map { it.id })
        // 暗号化の印は名前に混ぜず、一覧と見出しが別のアイコンで出す。
        assertEquals("はる（自分）", dms(listOf(encrypted), true).single().title)
        assertEquals(true, dms(listOf(encrypted), true).single().encrypted)
    }

    @Test fun unavailableEncryptedDestinationDoesNotExposeOldPlainDmOrTransferItsPinAndUnread() {
        val rows = listOf(obj("id" to "old", "channel_name" to "dm:bob:me"),
            obj("id" to "new", "channel_name" to "edm:bob:me"))
        val members = rows.map { obj("channel_id" to it.text("id"), "user_id" to "me") }
        fun destinations(allow: Boolean) = channelSections(rows, emptyMap(), members, "me", "ja", "https://zoo.example",
            pins = listOf("old"), hasUnread = { it == "old" }, translate = { it },
            eligible = { allow || it.text("id") != "new" })
        assertTrue(destinations(false).all { it.channels.isEmpty() })
        val item = destinations(true).single { it.kind == ChannelSectionKind.DirectMessages }.channels.single()
        assertEquals("new", item.id)
        assertFalse(item.unread)
        assertTrue(item.encrypted)
    }

    @Test fun detectsExistingEncryptedOneToOneAndSelfDmLocally() {
        val plainBob = obj("id" to "d1", "channel_name" to "dm:bob:me", "is_dm" to true, "encrypted" to false)
        val encBob = obj("id" to "d2", "channel_name" to "edm:bob:me", "is_dm" to true, "encrypted" to true)
        val encSelf = obj("id" to "d3", "channel_name" to "edm:me:me", "is_dm" to true, "encrypted" to true)
        val deletedEnc = obj("id" to "d4", "channel_name" to "edm:carol:me", "is_dm" to true, "encrypted" to true, "deleted_at" to "2026-12-01")
        assertNull(encryptedDmsByPeer(emptyList(), "me")["bob"])
        assertNull(encryptedDmsByPeer(listOf(plainBob), "me")["bob"])
        assertEquals("d2", encryptedDmsByPeer(listOf(encBob), "me")["bob"])
        assertEquals("d2", encryptedDmsByPeer(listOf(encBob), "bob")["me"])
        assertEquals("d2", encryptedDmsByPeer(listOf(plainBob, encBob), "me")["bob"])
        assertEquals("d3", encryptedDmsByPeer(listOf(encSelf), "me")["me"])
        assertEquals("partial", encryptedDmsByPeer(listOf(obj("id" to "partial", "channel_name" to "edm:bob:me")), "me")["bob"])
        assertEquals("d1", encryptedDmsByPeer(listOf(plainBob), "me", setOf("d1"))["bob"])
        assertEquals("d2", encryptedDmsByPeer(listOf(encBob, plainBob), "me", setOf("d1"))["bob"])
        assertNull(encryptedDmsByPeer(listOf(deletedEnc), "me")["carol"])
    }

    @Config(sdk = [26])
    @Test fun shareDestinationsRecoverFromAnInterruptedCacheWrite() {
        val account = ShareAccount("https://zoo.example", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val cache = AccountCache(directory)
        cache.write(shapeCacheKey(config, "channels"), JsonArray(listOf(
            obj("id" to "dev", "channel_name" to "開発"),
        )).toString())
        val channelFile = directory.listFiles()!!.single()
        assertTrue(channelFile.renameTo(java.io.File(channelFile.path + ".bak")))
        channelFile.writeText("[")
        cache.write(shapeCacheKey(config, "channel_users"), JsonArray(listOf(
            obj("channel_id" to "dev", "user_id" to account.userId),
        )).toString())

        assertEquals(listOf("dev"), app.cachedShareDestinations(account, "ja").flatMap { it.channels }.map { it.id })
    }
}
