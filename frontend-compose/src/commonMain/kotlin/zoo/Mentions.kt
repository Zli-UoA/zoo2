package zoo

private const val mentionBoundary = """[\s\p{Zs}\u2028\u2029\uFEFF(\[{<（「『"'。、]"""
private const val mentionName = "[a-zA-Z0-9._-]+"
internal const val WARM_MENTION_MARK = "🔕"
internal val mentionNamePattern = Regex(mentionName)
internal val mentionQueryPattern = Regex("""(?:^|$mentionBoundary)@([\p{L}\p{M}\p{N}._-]*)\z""")

internal expect fun normalizeMentionSearch(value: String): String

fun allowedMentionNames(mentions: EncryptedMentions, users: Map<String, Row>): Set<String> =
    mentions.userIds.mapNotNull { id -> users[id]?.text("user_name") }
        .filter { it.isNotEmpty() && !it.equals("channel", true) && !it.equals("here", true) }.toSet() +
        listOfNotNull("channel".takeIf { mentions.channel }, "here".takeIf { mentions.here })

internal fun String.isBroadcastMention(): Boolean {
    val name = trimEnd('.')
    return name.equals("channel", true) || name.equals("here", true)
}

/** 候補のない転送コメントでは、末尾のユーザー名にだけ印を付ける。 */
fun warmMentionAtEnd(text: String): String? {
    val end = text.trimEnd()
    val name = mentionQueryPattern.find(end)?.groupValues?.get(1) ?: return null
    if (!mentionNamePattern.matches(name) || name.trimEnd('.').isEmpty() || name.isBroadcastMention()) return null
    return end + WARM_MENTION_MARK + text.drop(end.length)
}

fun resolvedMentionName(rawName: String, exactMatch: Boolean): String {
    val trimmed = rawName.trimEnd('.')
    return when {
        rawName.isBroadcastMention() -> trimmed
        exactMatch || '@' in rawName -> rawName
        else -> trimmed
    }
}

fun isAllowedMention(username: String, names: Set<String>): Boolean =
    if (username.equals("channel", true) || username.equals("here", true)) username.lowercase() in names
    else username in names
