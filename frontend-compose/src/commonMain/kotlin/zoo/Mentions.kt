package zoo

private const val mentionBoundary = """[\s\p{Zs}\u2028\u2029\uFEFF(\[{<（「『"'。、]"""
private const val mentionName = "[a-zA-Z0-9._-]+"
internal val mentionNamePattern = Regex(mentionName)
internal val mentionUrl = Regex("""https?://[a-zA-Z0-9._,/:%#@$&?!~=+()\[\]-]*""", RegexOption.IGNORE_CASE)
private val mfmDecorations = listOf("**", "~~", "<b>", "<i>", "<s>", "<small>", "<center>")
private val mfmDecoration = mfmDecorations.joinToString("|", "(?:", ")", transform = Regex::escape)
internal val mentionQueryPattern = Regex("""(?:^|$mentionBoundary|$mfmDecoration(?=@@))(@@?)([\p{L}\p{M}\p{N}._-]*)\z""")

internal fun followsMfmDecoration(text: String, index: Int): Boolean =
    mfmDecorations.any { index >= it.length && text.startsWith(it, index - it.length) }

internal fun invalidWarmSuffix(c: Char?): Boolean =
    c != null && (c in "@＠＿－．" || c in '０'..'９' || c in 'Ａ'..'Ｚ' || c in 'ａ'..'ｚ')

internal expect fun normalizeMentionSearch(value: String): String

fun allowedMentionNames(mentions: EncryptedMentions, users: Map<String, Row>): Set<String> =
    mentions.userIds.mapNotNull { id -> users[id]?.text("user_name") }
        .filter { it.isNotEmpty() && !it.equals("channel", true) && !it.equals("here", true) }.toSet() +
        listOfNotNull("channel".takeIf { mentions.channel }, "here".takeIf { mentions.here })

internal fun String.isBroadcastMention(): Boolean {
    val name = trimEnd('.')
    return name.equals("channel", true) || name.equals("here", true)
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
