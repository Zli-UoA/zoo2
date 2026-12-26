package zoo.android

import java.net.URI
import zoo.ChannelLinkTarget
import zoo.isMessageId
import zoo.localPostLink
import zoo.parseChannelLink

internal sealed interface ContentAppLink {
    data class Channel(val target: ChannelLinkTarget) : ContentAppLink
    data class Notes(val url: String) : ContentAppLink
    data class Post(val id: String) : ContentAppLink
}

private val localId = Regex("[A-Za-z0-9_-]+")

/** 本文リンクと同じ origin・経路の規則を使い、外部 Intent からは遷移に必要な ID だけを渡す。 */
internal fun parseContentAppLink(url: String, server: String): ContentAppLink? {
    if (url.length > 4096) return null
    val uri = runCatching { URI(url) }.getOrNull() ?: return null
    if (uri.scheme != "https" || uri.host == null || uri.rawUserInfo != null ||
        uri.rawAuthority.endsWith(':') || uri.rawFragment != null
    ) return null
    if (uri.rawPath.startsWith("/home/posts/")) {
        val id = localPostLink(url, server) ?: return null
        // 連合先の投稿は URL 全体を 1 セグメントにエンコードして共有する。
        if (!localId.matches(id)) {
            val remote = runCatching { URI(id) }.getOrNull() ?: return null
            if (remote.scheme != "https" || remote.host == null || remote.userInfo != null ||
                remote.path.split('/').any { it == "." || it == ".." }
            ) return null
        }
        return ContentAppLink.Post(id)
    }
    if (!uri.rawPath.startsWith("/channels/")) return null
    val target = parseChannelLink(url, server) ?: return null
    if (!localId.matches(target.channelId)) return null
    val seen = mutableSetOf<String>()
    for (parameter in uri.rawQuery?.split('&').orEmpty()) {
        val name = parameter.substringBefore('=')
        if (!seen.add(name)) return null
        when (name) {
            "thread" -> if (!isMessageId(target.threadId.orEmpty())) return null
            "message" -> if (!isMessageId(target.messageId.orEmpty())) return null
            "notes" -> if (parameter != "notes=active" && parameter != "notes=deleted") return null
            "note" -> if (!localId.matches(parameter.substringAfter('=', ""))) return null
            else -> return null
        }
    }
    // Web は旧 notes=deleted もノート一覧として扱う。
    if ("notes" in seen) return ContentAppLink.Notes(url)
    if ("note" in seen) return null
    return ContentAppLink.Channel(target)
}
