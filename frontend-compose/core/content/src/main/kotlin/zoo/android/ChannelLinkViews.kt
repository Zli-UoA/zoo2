package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import kotlinx.coroutines.flow.flowOf
import zoo.ChannelLinkInfo
import zoo.ChannelLinkTarget
import zoo.LinkedChannel
import zoo.LinkedMessage
import zoo.LinkedMessageKind
import zoo.LinkedMessageState
import zoo.Row
import zoo.Session
import kotlinx.coroutines.flow.StateFlow
import zoo.android.ui.ChannelHashtags
import zoo.android.ui.ChannelLinkBody
import zoo.android.ui.ChannelLinkProvider
import zoo.android.ui.ChannelLinkView
import zoo.android.ui.UiIcon
import zoo.isDmChannel
import zoo.present
import zoo.linkedChannel
import zoo.messageExcerptNeedsWorkspaceEmoji
import zoo.parseChannelLink
import zoo.resolveChannelLink
import zoo.text

@Composable
fun rememberChannelHashtags(session: Session, open: (String) -> Unit): ChannelHashtags {
    // 再接続中も最後に同期できた名前を表示する。タップ時は現在の接続で確かめる。
    val directory = session.repo.conversationDirectory.collectChannelState().value
    val denied = session.repo.channelsWithoutAccess.collectChannelState().value
    val userId = session.config.userId
    val input = remember(directory, FeedRef(denied), userId) {
        FeedInput<Map<String, String>> {
            val joined = syncedJoinedChannels(directory.members, userId).orEmpty()
            hashtagChannelNames(directory.channels.filterNot { it.text("id") in denied }, joined)
        }
    }
    val names = rememberPreparedFeed(Triple(session, directory.access, FeedRef(denied)), input)?.content.orEmpty()
    return remember(session, FeedRef(names), open) {
        channelHashtags(
            names,
            session.repo.channels.connectionRows, session.repo.members.connectionRows, userId,
        ) { id -> if (id !in session.repo.channelsWithoutAccess.value) open(id) }
    }
}

fun channelHashtags(
    ids: Map<String, String>,
    channels: StateFlow<List<Row>?>,
    members: StateFlow<List<Row>?>,
    userId: String,
    open: (String) -> Unit,
) = ChannelHashtags(ids) { name, id ->
    // 再描画前のリンクでも、退出・名前変更・再接続を反映した現在の行で確認する。
    val channel = channels.value?.firstOrNull { it.text("id") == id }
    val joined = members.value?.any { it.text("user_id") == userId && it.text("channel_id") == id } == true
    if (channel != null && channel.text("channel_name") == name && channel.canOpenHashtag(joined)) open(id)
}

private val publicFlags = setOf("false", "0", "f")

// 公開状態が未取得の行は、参加が確認できる場合に限る。
fun Row.canOpenHashtag(joined: Boolean): Boolean =
    !present("deleted_at") && !isDmChannel() && (joined || text("is_private") in publicFlags)

fun hashtagChannelNames(channels: List<Row>, joined: Set<String>): Map<String, String> = buildMap {
    for (channel in channels) {
        val id = channel.text("id")
        if (channel.canOpenHashtag(id in joined)) {
            put(channel.text("channel_name"), id)
        }
    }
}

@Composable
fun rememberChannelLinkLists(
    session: Session, workspaceEmojis: () -> Map<String, String>, onEmojiDemand: (Boolean) -> Unit,
): ChannelLinkLists {
    // 一覧の購読と索引は、リンクごとに作らず、画面で 1 つだけ持つ。値を読むのは各リンクの表示だけ。
    val directory = session.repo.directory.collectChannelState()
    val synchronized = session.repo.channels.connectionRows.collectChannelState()
    val denied = session.repo.channelsWithoutAccess.collectChannelState()
    return remember(directory, synchronized, denied, workspaceEmojis, onEmojiDemand) {
        ChannelLinkLists(
            channels = derivedStateOf {
                if (denied.value.isEmpty()) directory.value.byId else directory.value.byId - denied.value
            },
            synchronized = derivedStateOf { directory.value.ready && synchronized.value != null },
            users = derivedStateOf { directory.value.usersById },
            workspaceEmojis = workspaceEmojis,
            onEmojiDemand = onEmojiDemand,
        )
    }
}

/** 本文のアプリ内リンクを、行き先の状態を購読して表示する [ChannelLinkProvider]。 */
@Composable
fun rememberChannelLinks(
    session: Session, lists: ChannelLinkLists, open: (ChannelLinkTarget, String?) -> Unit,
): ChannelLinkProvider {
    return remember(session, lists, open) {
        ChannelLinkProvider(
            target = { url -> parseChannelLink(url, session.config.apiBaseUrl) },
            view = { target -> channelLinkState(session, lists, target) },
            open = open,
        )
    }
}

class ChannelLinkLists(
    val channels: State<Map<String, Row>>,
    /** 一覧の初回同期（保存した控えではなく、サーバーから）が終わったか。終わるまで「見られない」と決めない。 */
    val synchronized: State<Boolean>,
    val users: State<Map<String, Row>>,
    val workspaceEmojis: () -> Map<String, String>,
    val onEmojiDemand: (Boolean) -> Unit,
)

@Composable
private fun channelLinkState(
    session: Session, lists: ChannelLinkLists, target: ChannelLinkTarget,
): ChannelLinkView {
    val row = lists.channels.value[target.channelId]
    val channel = remember(row, target.channelId) { linkedChannel(listOfNotNull(row), target.channelId) }
    // 見られるチャンネルのメッセージだけを取得する。
    val messageId = target.linkedMessageId?.takeIf { channel != null }
    val updates = remember(session, target.channelId, messageId) {
        if (messageId == null) flowOf(LinkedMessageState())
        else session.repo.linkedMessages.observe(target.channelId, messageId)
    }
    val initial = remember(updates) {
        if (messageId == null) LinkedMessageState() else session.repo.linkedMessages.peek(target.channelId, messageId)
    }
    val message by key(updates) { updates.collectAsState(initial) }
    return resolvedChannelLinkView(session, lists, target, channel, message)
}

/** 通常の行は display_data.emojis、一括解決した転送は行直下の emojis を使う。 */
internal fun linkEmojiCodes(base: String, row: Row, workspace: Map<String, String>): Set<String> =
    timelineBodyEmojis(base, row, row, row.text("content"), isPost = false, workspace = workspace).keys

@Composable
internal fun resolvedChannelLinkView(
    session: Session, lists: ChannelLinkLists, target: ChannelLinkTarget,
    channel: LinkedChannel?, message: LinkedMessageState,
): ChannelLinkView {
    val records by remember(session) { session.encryptionRecords() }
        .collectAsState(remember(session) { session.currentEncryptionRecords })
    var needsWorkspaceEmoji = false
    val info = resolveChannelLink(
        target, channel, directoryReady = lists.synchronized.value, message = message,
        recorded = channel != null && session.isEncryptedChannel(channel.id), records = records,
        users = lists.users.value,
        customEmojis = { linked ->
            val workspace = lists.workspaceEmojis()
            val codes = linkEmojiCodes(session.config.apiBaseUrl, linked, workspace)
            if (!session.workspaceEmojiCatalogIsFresh()) {
                val attachedCodes = if (workspace.isEmpty()) codes else
                    linkEmojiCodes(session.config.apiBaseUrl, linked, emptyMap())
                needsWorkspaceEmoji = messageExcerptNeedsWorkspaceEmoji(linked.text("content"), attachedCodes)
            }
            codes
        },
        hidesContent = ::isAppMessage,
    )
    if (info is ChannelLinkInfo.Message && needsWorkspaceEmoji) {
        DisposableEffect(lists.onEmojiDemand, target) {
            lists.onEmojiDemand(true)
            onDispose { lists.onEmojiDemand(false) }
        }
    }
    return channelLinkView(session, info)
}

fun channelLinkView(session: Session, info: ChannelLinkInfo): ChannelLinkView {
    val platform = session.platform
    val view = channelLinkView(
        info, { key, args -> session.t(key, *args) },
        { createdAt -> channelLinkTime(createdAt, platform.now(), platform::day, platform::time) },
        session::retryEncryptionRecords,
    )
    return if (view is ChannelLinkView.Message && info is ChannelLinkInfo.Message) {
        view.copy(avatar = timelineAvatarUrl(session.config.apiBaseUrl, zoo.obj("avatar_url" to info.message.avatar)))
    } else view
}

/** 埋め込みに添える日時。検索結果と同じく「月/日 時:分」で、今年でなければ年も付ける。 */
internal fun channelLinkTime(
    createdAt: String, now: String, day: (String) -> String, time: (String) -> String,
): String {
    val date = day(createdAt)
    val shown = if (date.substringBefore('/') == day(now).substringBefore('/')) date.substringAfter('/') else date
    return listOf(shown, time(createdAt)).filter { it.isNotBlank() }.joinToString(" ")
}

/** 行き先の状態を、画面の言葉にする（Web の `ChannelLinkEmbed`・`channelLinkLabel`）。 */
fun channelLinkView(
    info: ChannelLinkInfo,
    t: (String, Array<out Pair<String, String>>) -> String,
    time: (String) -> String,
    retryEncryptionRecords: () -> Unit,
): ChannelLinkView {
    fun text(key: String, vararg args: Pair<String, String>) = t(key, args)
    // DM の名前は内部の識別子なので、一覧と同じ総称を出す。
    fun label(channel: LinkedChannel) = if (channel.isDm) text("dms.title") else "#${channel.name}"
    return when (info) {
        ChannelLinkInfo.Loading -> ChannelLinkView.Loading(text("channelLink.loading"))
        ChannelLinkInfo.Failed -> ChannelLinkView.Notice(UiIcon.CloudOff, text("channelLink.loadFailed"))
        ChannelLinkInfo.EncryptionCheckFailed ->
            ChannelLinkView.Notice(UiIcon.CloudOff, text("e2ee.errors.loadFailed"), retryEncryptionRecords)
        is ChannelLinkInfo.Unavailable -> ChannelLinkView.Notice(
            UiIcon.VisibilityOff,
            text(if (info.message) "channelLink.messageUnavailable" else "channelLink.channelUnavailable"),
        )
        is ChannelLinkInfo.Channel -> ChannelLinkView.Channel(
            channel = label(info.channel),
            note = when {
                info.channel.encrypted -> text("channelLink.encryptedChannel")
                info.channel.isPrivate && !info.channel.isDm -> text("channelLink.privateChannel")
                else -> null
            },
            description = info.channel.description,
        )
        is ChannelLinkInfo.Message -> {
            val channel = label(info.channel)
            val message = info.message
            ChannelLinkView.Message(
                inlineLabel = text("channelLink.inlineMessage", "name" to message.authorName, "channel" to channel),
                author = message.authorName,
                time = time(message.createdAt),
                channel = if (message.parentId != null) text("channelLink.thread", "channel" to channel) else channel,
                body = channelLinkBody(message, ::text),
                parentId = message.parentId,
            )
        }
    }
}

private fun channelLinkBody(message: LinkedMessage, text: (String, Array<out Pair<String, String>>) -> String) = when {
    message.kind == LinkedMessageKind.Encrypted ->
        ChannelLinkBody(text("channelLink.encrypted", emptyArray()), UiIcon.Lock, italic = true)
    message.kind == LinkedMessageKind.App ->
        ChannelLinkBody(text("channelLink.appMessage", emptyArray()), UiIcon.Widgets)
    message.excerpt.isNotEmpty() -> ChannelLinkBody(message.excerpt)
    // コメントのない転送。転送元は展開せず、通知と同じ文言で、転送したことだけを伝える。
    message.forwarded -> ChannelLinkBody(text("notifications.forwardedPreview", emptyArray()), UiIcon.Forward)
    message.attachmentCount > 0 -> ChannelLinkBody(
        text("channelLink.attachments", arrayOf("count" to message.attachmentCount.toString())), UiIcon.Attach,
    )
    else -> null
}
