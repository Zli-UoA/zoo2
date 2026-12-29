package zoo.android

import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.*
import zoo.android.ui.ChannelSectionKind
import zoo.android.ui.SelfDmPendingId
import zoo.dmDisplay
import zoo.obj
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class DirectMessageSectionsTest {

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
}
