package zoo

data class CompletionRange(
    val start: Int,
    val end: Int,
    val query: String,
    val mfm: Boolean,
    val kind: String = if (mfm) "mfm" else "mention",
)

data class CompletionOption(val name: String, val label: String, val appId: String? = null, val avatarUrl: String? = null)

val mfmFunctions =
    listOf(
        "tada",
        "jelly",
        "twitch",
        "shake",
        "spin",
        "jump",
        "bounce",
        "flip",
        "x2",
        "x3",
        "x4",
        "scale",
        "position",
        "fg",
        "bg",
        "border",
        "font",
        "blur",
        "rainbow",
        "sparkle",
        "rotate",
        "ruby",
        "unixtime",
        "clickable",
    )
private val mfmTemplates =
    mapOf(
        "font" to "font.serif",
        "scale" to "scale.x=2,y=2",
        "position" to "position.x=1,y=0",
        "fg" to "fg.color=ff0000",
        "bg" to "bg.color=ffff00",
        "border" to "border.width=1,style=solid",
        "rotate" to "rotate.deg=90",
        "clickable" to "clickable.ev=click",
    )

private val channelQuery = Regex("""#([\p{L}\p{M}\p{N}_-]*)\z""")
private val channelSuffix = Regex("""[\p{L}\p{M}\p{N}_-]+""")
private val urlPrefix = Regex("""https?://[^\s<>]*\z""", RegexOption.IGNORE_CASE)

fun completionAt(value: String, caret: Int): CompletionRange? {
    if (caret !in 0..value.length) return null
    val prefix = value.take(caret)
    val inCode = insideCode(value, caret)
    Regex("^/([a-zA-Z0-9_-]*)$").find(prefix)?.let {
        return CompletionRange(0, caret, it.groupValues[1].lowercase(), false, "command")
    }
    if (inCode || urlPrefix.containsMatchIn(prefix)) return null
    channelQuery.find(prefix)?.let {
        if (hashtagBoundary(value.getOrNull(it.range.first - 1))) {
            return CompletionRange(it.range.first, caret, normalizeQuery(it.groupValues[1]), false, "channel")
        }
    }
    val mfm = Regex("\\$\\[?([a-zA-Z0-9]*)$").find(prefix)
    if (mfm != null) {
        val escapes = prefix.take(mfm.range.first).takeLastWhile { it == '\\' }.length
        val code =
            prefix.take(mfm.range.first).count { it == '`' } % 2 == 1 ||
                (prefix.take(mfm.range.first).split("```").size - 1) % 2 == 1
        if (escapes % 2 == 0 && !code)
            return CompletionRange(mfm.range.first, caret, mfm.groupValues[1].lowercase(), true)
    }
    val mention = mentionQueryPattern.find(prefix) ?: return null
    val query = mention.groupValues[1]
    return CompletionRange(caret - query.length - 1, caret, normalizeMentionSearch(query), false)
}

fun completionOptions(
    range: CompletionRange?,
    users: List<Row>,
    memberIds: Set<String>,
    hashtagNames: Collection<String> = emptyList(),
    commands: List<Row> = emptyList(),
    broadcast: Boolean = true,
    avatar: (Row) -> String? = { it.text("avatar_url").ifBlank { null } },
): List<CompletionOption> {
    if (range == null) return emptyList()
    if (range.kind == "command")
        return commands
            .filter { it.text("name").startsWith(range.query, true) }
            .map { CompletionOption(it.text("name"), it.text("app_name"), it.text("app_id")) }
    if (range.kind == "channel")
        return hashtagNames.asSequence()
            .filter { it.isNotBlank() && normalizeQuery(it).contains(range.query) }
            .take(20)
            .map { CompletionOption(it, "") }
            .toList()
    if (range.mfm)
        return mfmFunctions
            .filter { it.startsWith(range.query) }
            .map { CompletionOption(it, "mfm.functions.$it") }
    val special = if (broadcast) listOf(CompletionOption("channel", "@channel"), CompletionOption("here", "@here")) else emptyList()
    val options = special + users
            .filter {
                it.text("id") in memberIds &&
                    // Slack から取り込んだ未連携のプレースホルダなど、無効化済みのユーザーは選ばせない
                    !it.flag("is_deactivated") &&
                    (!it.flag("is_bot") || it.flag("bot_mentionable")) &&
                    mentionNamePattern.matches(it.text("user_name")) &&
                    it.text("user_name").lowercase() !in setOf("channel", "here")
            }
            .map { CompletionOption(it.text("user_name"), author(it), avatarUrl = avatar(it)) }
    return filterMentionOptions(options, range.query)
}

fun filterMentionOptions(options: List<CompletionOption>, query: String): List<CompletionOption> {
    val search = normalizeMentionSearch(query)
    return options
        .filter { normalizeMentionSearch(it.name).contains(search) || normalizeMentionSearch(it.label).contains(search) }
        .take(8)
}

fun insertCompletion(value: String, range: CompletionRange, name: String): Pair<String, Int> {
    if (range.kind in listOf("channel", "command")) {
        val token = (if (range.kind == "channel") "#" else "/") + name
        val tail =
            if (range.kind == "channel") value.drop(channelSuffix.matchAt(value, range.end)?.range?.last?.plus(1) ?: range.end)
            else value.drop(range.end).dropWhile { !it.isWhitespace() && it !in ".,!?<>()[]{}「」『』、。！？" }
        return value.take(range.start) + token + (if (tail.startsWith(' ')) "" else " ") + tail to
            range.start + token.length + 1
    }
    val insert = if (range.mfm) "$[${mfmTemplates[name] ?: name} ]" else "@$name "
    return (value.take(range.start) + insert + value.drop(range.end)) to
        (range.start + insert.length - if (range.mfm) 1 else 0)
}

fun insideCode(value: String, position: Int): Boolean {
    var delimiter = 0
    Regex("(?<!\\\\)`+").findAll(value.take(position)).forEach {
        val length = it.value.length
        if (delimiter == 0) delimiter = length
        else if (length == delimiter || delimiter >= 3 && length >= delimiter) delimiter = 0
    }
    return delimiter != 0
}

fun normalizeQuery(value: String): String =
    value
        .map {
            when (it.code) {
                in 0xff01..0xff5e -> (it.code - 0xfee0).toChar()
                0x3000 -> ' '
                else -> it
            }
        }
        .joinToString("")
        .lowercase()
