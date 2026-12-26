package zoo

// 通知などの部分的な行では is_dm が省かれることがある。
fun String.isDmName(): Boolean =
    startsWith("dm:", ignoreCase = true) || startsWith("edm:", ignoreCase = true)

fun Row.isDmChannel(): Boolean = flag("is_dm") || text("channel_name").isDmName()

/** author と違い、表示名とユーザー名が未取得でも内部 ID は返さない。 */
fun Row.dmUserName(): String? =
    text("display_name").ifBlank { text("user_name") }.takeIf { it.isNotBlank() }

data class DmDisplay(val title: String, val peer: Row?, val group: Boolean)

private val directDmName = Regex("e?dm:([^:]+):([^:]+)", RegexOption.IGNORE_CASE)

/** 同じ相手の旧 dm: と edm: が同期中に重なるときの一覧用。グループや他人同士の DM はまとめない。 */
fun String.directDmPeer(userId: String): String? {
    if (startsWith("dm:group:", ignoreCase = true)) return null
    val (_, first, second) = directDmName.matchEntire(this)?.groupValues ?: return null
    return when (userId) {
        first -> second
        second -> first
        else -> null
    }
}

/** 1 対 1 は参加情報が届く前でも内部名から相手を特定できる。グループは参加者か作成時の宛先を使う。 */
fun dmDisplay(
    name: String, userId: String, users: Map<String, Row>, locale: String,
    translate: (String) -> String, memberIds: () -> Iterable<String>,
): DmDisplay {
    val group = name.startsWith("dm:group:", ignoreCase = true)
    val ids = if (group) null else directDmName.matchEntire(name)?.groupValues?.drop(1)
    val peers = if (ids != null && userId in ids) ids else memberIds()
    val others = peers.filter { it != userId }.distinct()
    val self = ids != null && ids.all { it == userId }
    val peer = when {
        self -> users[userId]
        group -> null
        else -> others.singleOrNull()?.let(users::get)
    }
    val title = when {
        self -> peer?.dmUserName()?.let { translate("dms.selfName").replace("{{name}}", it) }
            ?: translate("dms.selfNotes")
        group || others.size > 1 -> others.mapNotNull { users[it]?.dmUserName() }
            .sortedWith { a, b -> compareLocaleText(a, b, locale) }.joinToString(", ")
        else -> peer?.dmUserName().orEmpty()
    }
    return DmDisplay(title.ifBlank { translate("dms.untitled") }, peer, group || others.size > 1)
}
