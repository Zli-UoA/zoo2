package zoo.android

import java.net.URI
import zoo.ChannelLinkTarget
import zoo.endpoint
import zoo.isMessageId
import zoo.localPostLink
import zoo.parseChannelLink
import zoo.publicUrl
import zoo.text

internal sealed interface ContentAppLink {
    data class Channel(val target: ChannelLinkTarget) : ContentAppLink
    data class Browser(val url: String) : ContentAppLink
    data class Post(val id: String, val url: String) : ContentAppLink
}

private val localId = Regex("[A-Za-z0-9_-]+")

internal fun StartupChannels.canOpenNotification(path: String): Boolean {
    if (!path.startsWith("/channels/")) return false
    val server = folders.account.server
    val target = (parseContentAppLink(endpoint(server, path), server) as? ContentAppLink.Channel)?.target ?: return false
    return target.channelId in initialIndex.channels
}

/** 起動中は、保存済みアカウント自身が参加していた部屋だけをローカルで開ける。 */
internal fun cachedChannelLink(url: String, account: ShareAccount, saved: CachedChannelList): ChannelLinkTarget? {
    val target = (parseContentAppLink(url, account.server) as? ContentAppLink.Channel)?.target ?: return null
    val channel = saved.channels.firstOrNull { it.text("id") == target.channelId } ?: return null
    if (!shareChannelAvailable(channel, saved.memberships, account.userId)) return null
    val encryptedPeers = encryptedDmsByPeer(saved.channels, account.userId, saved.encryptedIds)
    return target.takeUnless { channel.supersededDm(account.userId, encryptedPeers) }
}

/** 本文リンクと同じ origin・経路の規則を使い、外部 Intent からは遷移に必要な ID だけを渡す。 */
internal fun parseContentAppLink(url: String, server: String): ContentAppLink? {
    if (url.length > 4096) return null
    val uri = runCatching { URI(url) }.getOrNull() ?: return null
    if (uri.scheme != "https" || uri.host == null || uri.rawUserInfo != null ||
        uri.rawAuthority.endsWith(':') || uri.rawFragment != null
    ) return null
    if (uri.rawPath.startsWith("/home/posts/")) {
        val local = localPostLink(url, server)
        // 別の接続先でも、ブラウザーへ渡す前に同じ経路・ID の検証を通す。
        val id = local ?: localPostLink(url, url) ?: return null
        // 連合先の投稿は URL 全体を 1 セグメントにエンコードして共有する。
        if (!localId.matches(id)) {
            val remote = runCatching { URI(id) }.getOrNull() ?: return null
            if (remote.scheme != "https" || remote.host == null || remote.userInfo != null ||
                remote.path.split('/').any { it == "." || it == ".." }
            ) return null
        }
        return if (local != null) ContentAppLink.Post(id, url) else ContentAppLink.Browser(url)
    }
    if (!uri.rawPath.startsWith("/channels/")) return null
    val local = parseChannelLink(url, server)
    val target = local ?: parseChannelLink(url, url) ?: return null
    if (!localId.matches(target.channelId)) return null
    // Web と同様に遷移に関係するキーだけを読む。エンコードしたキーも同じ名前として扱う。
    val query = publicUrl(url)?.parameters ?: return null
    for (name in listOf("thread", "message", "notes", "note")) {
        val values = query.getAll(name) ?: continue
        val value = values.singleOrNull() ?: return null
        when (name) {
            "thread" -> if (!isMessageId(target.threadId.orEmpty())) return null
            "message" -> if (!isMessageId(target.messageId.orEmpty())) return null
            "notes" -> if (value != "active" && value != "deleted") return null
            "note" -> if (!localId.matches(value)) return null
        }
    }
    if ("note" in query && "notes" !in query) return null
    if (local == null || "notes" in query) return ContentAppLink.Browser(url)
    return ContentAppLink.Channel(target)
}
