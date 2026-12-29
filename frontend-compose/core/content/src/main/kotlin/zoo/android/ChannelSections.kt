package zoo.android

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.ChannelItem
import zoo.android.ui.SelfDmPendingId
import zoo.android.ui.ChannelSection
import zoo.android.ui.ChannelSectionKind
import zoo.android.ui.ChannelThreadItem

data class ShareAccount(val server: String, val userId: String)
/** 指定した表示言語の辞書で翻訳する（読めなければキーのまま）。 */
fun Context.localeText(locale: String): (String) -> String {
    val dictionary = runCatching { readAndroidDictionary(this, locale) }.getOrDefault(zoo.obj())
    return { key -> translateDictionary(dictionary, locale, key, emptyMap()) }
}

fun activeMemberChannels(
    channels: List<Row>, members: List<Row>, userId: String, encryptedIds: Set<String>,
): List<Row> {
    val joined = members.asSequence().filter { it.text("user_id") == userId && !it.present("deleted_at") }
        .map { it.text("channel_id") }.toSet()
    // 共有・転送の可否を判定する前に解決する。暗号化先が対象外でも旧 DM で代替しない。
    val encryptedPeers = encryptedDmsByPeer(channels, userId, encryptedIds)
    return channels.filter {
        it.text("id") in joined && !it.present("deleted_at") && !it.present("archive_at") &&
            !it.supersededDm(userId, encryptedPeers)
    }
}

fun channelSections(
    channels: List<Row>, users: Map<String, Row>, members: List<Row>, userId: String, locale: String,
    apiBaseUrl: String,
    pins: List<String> = emptyList(), hasUnread: (String) -> Boolean = { false },
    threads: (String) -> List<ChannelThreadItem> = { emptyList() },
    /** 見出しの翻訳（表示言語の辞書）。 */
    translate: (String) -> String,
    /** 自分自身との DM がなければ、作成用の行を DM に足す（サイドバー用。共有先の一覧では足さない）。 */
    includeSelfDmRow: Boolean = false,
    mentions: Map<String, Int> = emptyMap(),
    encryptedIds: Set<String> = emptySet(),
    eligible: (Row) -> Boolean = { true },
): List<ChannelSection> {
    fun encrypted(row: Row) = row.indicatesEncryption() || row.text("id") in encryptedIds
    val active = activeMemberChannels(channels, members, userId, encryptedIds).filter(eligible).sortedWith { left, right ->
        compareLocaleText(left.text("channel_name"), right.text("channel_name"), locale)
    }
    val peersByChannel = members.filter { it.text("user_id") != userId }.groupBy { it.text("channel_id") }
    fun item(row: Row): ChannelItem {
        val id = row.text("id")
        val channelName = row.text("channel_name")
        val direct = row.isDmChannel()
        val dm = if (direct) dmDisplay(channelName, userId, users, locale, translate) {
            peersByChannel[id].orEmpty().map { it.text("user_id") }
        } else null
        val peer = dm?.peer
        val title = dm?.title ?: channelName
        return ChannelItem(id, title, hasUnread(id), peer?.dmUserName() != null, threads = threads(id),
            direct = direct, handle = peer?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = peer?.let { timelineAvatarUrl(apiBaseUrl, it) }, groupDm = dm?.group == true,
            isPrivate = row.flag("is_private"), encrypted = encrypted(row), unreadMentions = mentions[id] ?: 0,
            peerId = peer?.text("id")?.takeIf { it.isNotEmpty() && dm?.group != true })
    }
    val activeById = active.associateBy { it.text("id") }
    val unpinned = active.filterNot { it.text("id") in pins }
    val hasSelfDm = active.any {
        it.isDmChannel() && (it.text("channel_name") == "dm:$userId:$userId" || it.text("channel_name") == "edm:$userId:$userId")
    }
    val selfDmRow = if (includeSelfDmRow && !hasSelfDm) {
        val me = users[userId]
        val name = me?.dmUserName()
        listOf(ChannelItem(SelfDmPendingId, name?.let { translate("dms.selfName").replace("{{name}}", it) } ?: translate("dms.selfNotes"),
            direct = true, isUserName = name != null, handle = me?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = me?.let { timelineAvatarUrl(apiBaseUrl, it) }, isPrivate = true, peerId = userId))
    } else emptyList()
    return listOf(
        ChannelSection(translate("channelPins.title"), pins.mapNotNull(activeById::get).map(::item), ChannelSectionKind.Pinned),
        ChannelSection(translate("members.joined"), unpinned.filterNot { it.isDmChannel() }.map(::item)),
        ChannelSection(translate("dms.title"), selfDmRow + unpinned.filter { it.isDmChannel() }.map(::item), ChannelSectionKind.DirectMessages),
    )
}

fun Row.channelPolicy(userId: String? = null, isAdmin: Boolean = false, knownEncrypted: Boolean = false) =
    zoo.domain.ChannelPolicy(
        deleted = present("deleted_at"), archived = present("archive_at"),
        encrypted = knownEncrypted || indicatesEncryption(), managersOnly = text("posting_policy") == "managers",
        manager = userId != null && canManage(this, userId, isAdmin),
    )

fun Row.allowsPosting(userId: String, isAdmin: Boolean) =
    channelPolicy(userId, isAdmin).allowsPosting

fun shareChannelAvailable(channel: Row, members: List<Row>, userId: String): Boolean =
    channel.channelPolicy(userId, false).canParticipate(
        members.any { it.text("channel_id") == channel.text("id") && it.text("user_id") == userId && !it.present("deleted_at") },
    )

/** 同期途中は参加行や encrypted より先に edm: が届く。旧 ID の履歴もある場合は edm: を優先する。 */
fun encryptedDmsByPeer(channels: List<Row>, userId: String, encryptedIds: Set<String> = emptySet()): Map<String, String> =
    buildMap {
        for (row in channels) {
            val id = row.text("id")
            if (id.isBlank() || row.present("deleted_at") || (!row.indicatesEncryption() && id !in encryptedIds)) continue
            val name = row.text("channel_name")
            val peer = name.directDmPeer(userId) ?: continue
            if (peer !in this || name.startsWith("edm:", ignoreCase = true)) put(peer, id)
        }
    }

fun Row.supersededDm(userId: String, encryptedDms: Map<String, String>): Boolean {
    val peer = text("channel_name").directDmPeer(userId) ?: return false
    val encryptedId = encryptedDms[peer] ?: return false
    return text("id") != encryptedId
}
