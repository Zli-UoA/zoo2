package zoo.android

import zoo.*

fun groupShortcutTitle(
    channel: String, user: String, locale: String, users: List<Row>, members: List<Row>,
): String = dmDisplay("dm:group:$channel", user, users.associateBy { it.text("id") }, locale, { "Zoo" }) {
    members.filter { it.text("channel_id") == channel }.map { it.text("user_id") }
}.title

fun Session.groupShortcutTitle(channel: String): String =
    groupShortcutTitle(channel, config.userId, env.locale, repo.users.rows.value, repo.members.displayRows.value)

fun Session.hideConversation(channelId: String, records: EncryptionRecords): Boolean =
    records != EncryptionRecords.Loaded || isEncryptedChannel(channelId)

fun interface ShareShortcut {
    fun record(account: ShareAccount, channel: Row, title: String, hidden: Boolean)
}
