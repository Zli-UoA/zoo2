package zoo.android

import kotlinx.coroutines.Dispatchers
import zoo.*
import zoo.android.ui.*

val startupDisplayDispatcher = Dispatchers.Default.limitedParallelism(2)

data class CachedNotifications(
    val items: List<InboxItem> = emptyList(),
    val mentions: Map<String, Int> = emptyMap(),
    val unreadCount: Int = 0,
    val page: InboxPage? = null,
)

/** 起動時と接続後に同じ変換結果と操作先の索引を使う。 */
class InboxPage(val inbox: PreparedInbox, val items: List<InboxItem>) {
    val ids = items.associateBy { it.id }
    val follows = items.mapNotNull { item -> item.followActivity?.let { it to item } }.toMap()
    val targets = items.filter { it.target != null }.groupBy { it.target }
    val contexts = items.mapNotNull { it.reactionContext }.toSet()
}

data class CachedChannelList(
    val channels: List<Row>,
    val users: Map<String, Row>,
    val memberships: List<Row>,
    /** 前回サーバーで確定したピン留め（`ConnectedScreenState` が保存した控え）。 */
    val pins: ChannelPinState? = null,
    val encryptedIds: Set<String> = emptySet(),
    val encryptionHistoryKnown: Boolean = true,
    val readPositions: Map<String, ChannelReadPosition>? = null,
    val joinedThreads: List<JoinedThread>? = null,
) {
    fun sections(
        account: ShareAccount, locale: String, mentions: Map<String, Int> = emptyMap(),
        onlyChannel: String? = null, includeSelfDmRow: Boolean = false, translate: (String) -> String,
    ): List<ChannelSection> {
        val threads = joinedThreads.orEmpty().groupBy { it.channelId }
        return channelSections(
            channels, users, memberships, account.userId, locale, account.server,
            pins = pins?.ids.orEmpty(), mentions = mentions, encryptedIds = encryptedIds,
            hasUnread = { readPositions?.get(it)?.hasUnread == true },
            threads = { id -> threads[id].orEmpty().map { it.channelItem(translate) } },
            eligible = { onlyChannel == null || it.text("id") == onlyChannel },
            includeSelfDmRow = includeSelfDmRow, translate = translate,
        )
    }

    fun selectedChannel(account: ShareAccount, id: String, locale: String, translate: (String) -> String): ChannelItem? =
        sections(account, locale, onlyChannel = id, translate = translate)
            .firstNotNullOfOrNull { it.channels.firstOrNull() }
}

fun JoinedThread.channelItem(translate: (String) -> String) =
    ChannelThreadItem(id, content.lineSequence().firstOrNull { it.isNotBlank() }?.trim()
        ?: translate("threads.untitled"), replies)

fun Row.readableAfterLeave(): Boolean =
    !present("deleted_at") && !isDmChannel() && text("is_private") in setOf("false", "0", "f")

fun channelHeaderVisibility(channel: Row, encrypted: Boolean?): Pair<UiIcon, String>? = when {
    channel.present("deleted_at") -> null
    encrypted == true || channel.indicatesEncryption() -> UiIcon.ChannelLockKeyhole to "channelLink.encryptedChannel"
    channel.isDmChannel() -> UiIcon.Groups to "dms.title"
    channel.flag("is_private") -> UiIcon.ChannelLock to "channelLink.privateChannel"
    encrypted == false && listOf("is_dm", "is_private", "encrypted").all { channel.text(it) in setOf("false", "0", "f") } ->
        UiIcon.ChannelHash to "android.channel.publicChannel"
    else -> null
}

fun cachedChannelHeader(channel: Row?, encrypted: Boolean?, translate: (String) -> String): ChannelHeaderDetails {
    val visibility = channel?.let { channelHeaderVisibility(it, encrypted) }
    return ChannelHeaderDetails(visibility = visibility?.first, visibilityLabel = visibility?.second?.let(translate).orEmpty())
}
