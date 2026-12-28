package zoo

data class CompletionRange(
    val start: Int,
    val end: Int,
    val query: String,
    val mfm: Boolean,
    val kind: String = if (mfm) "mfm" else "mention",
    val warm: Boolean = false,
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
// URL の後に日本語の本文が続いたら、そこで URL を抜ける。入力途中の括弧も URL に含める。
private val urlPrefix = Regex("""https?://[a-zA-Z0-9._,/:%#@$&?!~=+()\[\]-]*\z""", RegexOption.IGNORE_CASE)
private val mentionSuffix = Regex("[a-zA-Z0-9._０-９Ａ-Ｚａ-ｚ＿－．-]+")

private fun insideLinkDestination(prefix: String): Boolean {
    val separator = prefix.lastIndexOf("](")
    if (separator < 1 || prefix.lastIndexOf('[', separator) <= prefix.lastIndexOf('\n')) return false
    return linkDestinationEnd(prefix, separator + 2, allowUnclosed = true) { true } == prefix.length
}

fun completionAt(value: String, caret: Int): CompletionRange? {
    if (caret !in 0..value.length) return null
    val prefix = value.take(caret)
    val inCode = insideCode(value, caret)
    Regex("^/([a-zA-Z0-9_-]*)$").find(prefix)?.let {
        return CompletionRange(0, caret, it.groupValues[1].lowercase(), false, "command")
    }
    if (inCode || insideLinkDestination(prefix)) return null
    channelQuery.find(prefix)?.let {
        if (hashtagBoundary(value.getOrNull(it.range.first - 1)) && !urlPrefix.containsMatchIn(prefix.take(it.range.first))) {
            return CompletionRange(it.range.first, caret, normalizeQuery(it.groupValues[1]), false, "channel")
        }
    }
    val mfm = Regex("\\$\\[?([a-zA-Z0-9]*)$").find(prefix)
    if (mfm != null && !urlPrefix.containsMatchIn(prefix)) {
        val escapes = prefix.take(mfm.range.first).takeLastWhile { it == '\\' }.length
        val code =
            prefix.take(mfm.range.first).count { it == '`' } % 2 == 1 ||
                (prefix.take(mfm.range.first).split("```").size - 1) % 2 == 1
        if (escapes % 2 == 0 && !code)
            return CompletionRange(mfm.range.first, caret, mfm.groupValues[1].lowercase(), true)
    }
    val mention = mentionQueryPattern.find(prefix) ?: return null
    val suffix = mentionSuffix.matchAt(value, caret)?.value.orEmpty()
    if (value.getOrNull(caret + suffix.length) in listOf('@', '＠')) return null
    val marker = mention.groupValues[1]
    val query = mention.groupValues[2]
    val start = caret - query.length - marker.length
    if (marker == "@@") {
        if (mentionUrls(value).any { start in it }) return null
    } else if (urlPrefix.containsMatchIn(prefix.take(start))) return null
    return CompletionRange(start, caret, normalizeMentionSearch(query), false, warm = marker == "@@")
}

fun completionOptions(
    range: CompletionRange?,
    users: List<Row>,
    memberIds: Set<String>,
    hashtagNames: Collection<String> = emptyList(),
    commands: List<Row> = emptyList(),
    broadcast: Boolean = true,
    channelOrder: Comparator<in String> = naturalOrder<String>(),
    avatar: (Row) -> String? = { it.text("avatar_url").ifBlank { null } },
): List<CompletionOption> {
    if (range == null) return emptyList()
    if (range.kind == "command")
        return commands
            .filter { it.text("name").startsWith(range.query, true) }
            .map { CompletionOption(it.text("name"), it.text("app_name"), it.text("app_id")) }
    if (range.kind == "channel")
        return hashtagNames.asSequence()
            .filter { name -> name.any { it !in '0'..'9' } }
            .mapNotNull { name ->
                val normalized = normalizeQuery(name)
                val rank = when {
                    normalized == range.query -> 0
                    normalized.startsWith(range.query) -> 1
                    normalized.contains(range.query) -> 2
                    else -> return@mapNotNull null
                }
                rank to name
            }
            .sortedWith(compareBy<Pair<Int, String>> { it.first }.thenBy(channelOrder) { it.second })
            .take(20)
            .map { (_, name) -> CompletionOption(name, "") }
            .toList()
    if (range.mfm)
        return mfmFunctions
            .filter { it.startsWith(range.query) }
            .map { CompletionOption(it, "mfm.functions.$it") }
    val special = if (broadcast && !range.warm) listOf(CompletionOption("channel", "@channel"), CompletionOption("here", "@here")) else emptyList()
    val search = normalizeMentionSearch(range.query)
    return buildList {
        addAll(special.filter { it.matchesMention(search) })
        for (user in users) {
            val name = user.text("user_name")
            if (user.text("id") !in memberIds || user.flag("is_deactivated") ||
                user.flag("is_bot") && (range.warm || !user.flag("bot_mentionable")) ||
                !mentionNamePattern.matches(name) || name.isBroadcastMention()
            ) continue
            val option = CompletionOption(name, author(user))
            if (option.matchesMention(search)) add(option.copy(avatarUrl = avatar(user)))
            if (size == 8) break
        }
    }
}

private fun CompletionOption.matchesMention(search: String) =
    normalizeMentionSearch(name).contains(search) || normalizeMentionSearch(label).contains(search)

fun filterMentionOptions(options: List<CompletionOption>, query: String): List<CompletionOption> {
    val search = normalizeMentionSearch(query)
    return options.filter { it.matchesMention(search) }.take(8)
}

fun insertCompletion(value: String, range: CompletionRange, name: String): Pair<String, Int> {
    if (!range.mfm) {
        val token = when (range.kind) {
            "channel" -> "#$name"
            "command" -> "/$name"
            else -> if (range.warm) "@@$name" else "@$name"
        }
        val after = value.drop(range.end)
        val tail = if (range.kind == "channel") {
            // 日本語の本文もチャンネル名の文字になり得る。選んだ名前の続きと重なる分だけを置き換える。
            val match = name.indexOf(range.query, ignoreCase = true)
            val remaining = if (match < 0) "" else name.drop(match + range.query.length)
            after.drop(after.commonPrefixWith(remaining, ignoreCase = true).length)
        } else if (range.kind == "command") {
            after.dropWhile { !it.isWhitespace() && it !in ".,!?<>()[]{}「」『』、。！？" }
        } else {
            val suffix = mentionSuffix.matchAt(after, 0)?.value.orEmpty()
            after.drop(suffix.trimEnd('.', '．').length)
        }
        return value.take(range.start) + token + (if (tail.startsWith(' ')) "" else " ") + tail to
            range.start + token.length + 1
    }
    val insert = "$[${mfmTemplates[name] ?: name} ]"
    return (value.take(range.start) + insert + value.drop(range.end)) to
        (range.start + insert.length - 1)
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
