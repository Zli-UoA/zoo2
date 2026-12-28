package zoo

/**
 * 暗号化チャンネルの送信に付ける平文の `mentions`（docs/e2ee.md の「メッセージ」）。
 *
 * サーバーは暗号化した本文を読めないので、平文チャンネルでサーバーが本文から作るのと同じ規則
 * （`backend/domains/notify/src/notifications.rs` の `extract_mentions`）で、送信側が作る。React の
 * `components/chat/messages/mentions.ts` の `encryptedMentions`、`client-types` の
 * `mentions::encrypted_mentions` と同じ。
 */
data class EncryptedMentions(
    /** メンションしたユーザー ID（昇順、重複なし）。 */
    val userIds: List<String> = emptyList(),
    val channel: Boolean = false,
    val here: Boolean = false,
    /** 通知用の平文にだけ追加する userIds の部分集合。 */
    val warmUserIds: List<String> = emptyList(),
)

/** ユーザー名の末尾から外す句読点（`backend/domains/notify/src/notifications.rs` の `PUNCTUATION` と同じ）。 */
private val MENTION_PUNCTUATION = setOf('.', ',', '!', '?', ':', ';', '。', '、', '！', '？')

/** `@` の直前に来てよい文字（行頭のほか）。 */
internal fun isMentionBoundary(prev: Char): Boolean =
    prev.isWhitespace() || prev in "([{<（「『\"'。、"

private fun isMentionNameChar(c: Char): Boolean =
    (c in 'a'..'z') || (c in 'A'..'Z') || (c in '0'..'9') || c == '.' || c == '-' || c == '_'

/**
 * 本文の `@name`、`@@name`、`@channel`、`@here` から `mentions` を作る。`users` は `(ユーザー ID, ユーザー名)`。
 * ユーザー名は、語のまま、なければ末尾の句読点を外して引く。引けない名前は入れない。
 */
fun encryptedMentions(content: String, users: Iterable<Pair<String, String>>): EncryptedMentions {
    val byName = users.associate { (id, name) -> name to id }
    val userIds = mutableSetOf<String>()
    val ordinary = mutableSetOf<String>()
    var channel = false
    var here = false
    var url = if ("@@" in content) mentionUrl.find(content) else null
    var i = 0
    while (i < content.length) {
        val warm = content.getOrNull(i + 1) == '@'
        if (content[i] == '@' &&
            (i == 0 || isMentionBoundary(content[i - 1]) || (warm && followsMfmDecoration(content, i)))
        ) {
            if (warm) {
                while (url != null && url.range.last < i) url = url.next()
                if (url != null && i in url.range) {
                    i += 2
                    continue
                }
            }
            val start = i + if (warm) 2 else 1
            var end = start
            while (end < content.length && isMentionNameChar(content[end])) end++
            if (warm && invalidWarmSuffix(content.getOrNull(end))) {
                i = end
                continue
            }
            if (end > start) {
                val raw = content.substring(start, end)
                val trimmed = raw.trimEnd { it in MENTION_PUNCTUATION }
                when {
                    trimmed.equals("channel", ignoreCase = true) -> if (!warm) channel = true
                    trimmed.equals("here", ignoreCase = true) -> if (!warm) here = true
                    else -> (byName[raw] ?: byName[trimmed])?.let {
                        userIds += it
                        if (!warm) ordinary += it
                    }
                }
                i = end
                continue
            }
        }
        i++
    }
    val ids = userIds.sorted()
    return EncryptedMentions(ids, channel, here, if (channel || here) emptyList() else ids.filterNot(ordinary::contains))
}
