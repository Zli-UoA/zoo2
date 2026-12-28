package zoo.android.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

data class InboxActor(val id: String, val name: String, val avatar: String? = null)

data class InboxReactionEmoji(val emoji: String, val image: String? = null)
typealias InboxReactionContext = zoo.NotificationReactionContext

data class InboxItem(
    val id: String,
    val actors: List<InboxActor>,
    val summary: String,
    val detail: String?,
    val time: String,
    val unread: Boolean,
    val target: String? = null,
    val followActor: String? = null, val followActivity: String? = null,
    val kind: String = "", val unreadIds: List<String> = emptyList(), val destination: String? = null,
    val reactions: List<InboxReactionEmoji> = emptyList(),
    val reactionContext: InboxReactionContext? = null,
    val followResponse: FollowResponse? = null,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotificationPage(
    items: List<InboxItem>,
    foreground: Boolean,
    colors: AndroidColors,
    nextCursor: String?,
    loadAvatar: suspend (String) -> ImageBitmap?,
    loadReactions: (InboxReactionContext) -> Unit,
    onViewed: (String) -> Unit,
    onOpen: (String) -> Unit,
    loadMore: () -> Unit,
    loadFailed: Boolean,
    appendFailed: Boolean = false,
    retry: () -> Unit,
    respond: (String, String, Boolean) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
) {
    TopPageHeader(androidLabel("notifications.title", "通知"), colors, paintBackground = false)
    sessionActions?.invoke()
    if (loadFailed) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(androidLabel("notifications.loadError", "通知を取得できませんでした"), Modifier.weight(1f), color = colors.secondary)
            TextAction(androidLabel("offline.retry", "再試行"), colors, icon = UiIcon.Refresh, style = TextActionStyle.Plain, click = retry)
        }
    }
    val scroll = rememberLazyListState()
    if (items.isEmpty()) return
    val visible by remember {
        derivedStateOf {
            val layout = scroll.layoutInfo
            layout.visibleItemsInfo.mapNotNull { row ->
                val overlap = minOf(row.offset + row.size, layout.viewportEndOffset) -
                    maxOf(row.offset, layout.viewportStartOffset)
                (row.key as? String)?.takeIf { overlap > 0 && overlap >= row.size * .1f }
            }.toSet()
        }
    }
    val nextPage by rememberUpdatedState(loadMore)
    val lastVisible = items.lastOrNull()?.id?.takeIf { it in visible }
    LaunchedEffect(lastVisible, foreground, nextCursor) {
        if (foreground && !appendFailed && lastVisible != null && nextCursor != null) nextPage()
    }
    val viewed by rememberUpdatedState(onViewed)
    LazyColumn(state = scroll, modifier = Modifier.fillMaxSize()) {
        items(items, key = { it.id }) { item ->
            val shouldRead = foreground && item.unread && item.id in visible
            LaunchedEffect(item.id, shouldRead, item.unreadIds) {
                if (shouldRead) {
                    delay(500)
                    viewed(item.id)
                }
            }
            if (foreground && item.id in visible) {
                item.reactionContext?.let { context ->
                    LaunchedEffect(context) { loadReactions(context) }
                }
            }
            val target = item.target
            Row(
                Modifier.fillMaxWidth().clip(InboxDesign.rowShape)
                    .background(if (item.unread) colors.suggestionSelected.copy(alpha = .5f) else Color.Transparent)
                    .then(if (target != null) Modifier.clickable(role = Role.Button) { viewed(item.id); onOpen(target) } else Modifier)
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.size(42.dp)) {
                    val actor = item.actors.firstOrNull()
                    if (actor != null) InboxAvatar(actor, 40.dp, colors, loadAvatar)
                    Box(
                        Modifier.align(Alignment.BottomEnd).size(20.dp)
                            .background(colors.background, CircleShape).padding(2.dp)
                            .background(colors.quietSurface, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        val reaction = item.reactions.firstOrNull()
                        if (reaction != null) InboxReaction(reaction, colors, loadAvatar)
                        else UiGlyph(item.kind.activityIcon(), colors.foreground, iconSize = 12.dp)
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Column {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            val author = item.actors.firstOrNull()?.name.orEmpty()
                            Text(if (item.actors.size > 1) androidLabel("notifications.actors_other", "$author ほか${item.actors.size - 1}人", "actor" to author, "count" to (item.actors.size - 1).toString()) else author, Modifier.weight(1f),
                                color = colors.foreground, fontWeight = AndroidWeights.entryAuthor, fontSize = entryTextSize, maxLines = 1,
                                overflow = TextOverflow.Ellipsis)
                            Text(item.time, color = colors.secondary, fontSize = metadataTextSize)
                            val unreadLabel = androidLabel("notifications.unreadStatus", "未読")
                            if (item.unread) Box(
                                Modifier.size(8.dp).background(colors.accent, CircleShape).border(1.dp, colors.secondary, CircleShape)
                                    .semantics { contentDescription = unreadLabel },
                            )
                        }
                        if (item.detail.isNullOrBlank()) Text(item.summary, color = colors.secondary, fontSize = 13.sp)
                    }
                    item.detail?.let {
                        // 本文と同じく、このアプリのリンクは短くし、アプリ内で移動する。
                        val actor = item.actors.firstOrNull()?.id
                        val remoteHost = if (item.kind == "reply" && actor?.startsWith("https://") == true) {
                            android.net.Uri.parse(actor).host
                        } else null
                        EntryBody(it, colors.foreground, entryTextSize, emptyMap(), maxLines = 3,
                            mentionColors = colors, remoteHost = remoteHost)
                    }
                    item.destination?.let {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            UiGlyph(if (it.startsWith("#") && item.kind == "mention") UiIcon.AlternateEmail
                                else if (it.startsWith("#")) item.kind.activityIcon() else UiIcon.Public, colors.secondary, iconSize = AndroidControlSize.metadataIcon)
                            Text(it, color = colors.secondary, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    item.followResponse?.let { Text(androidLabel(it.key, it.fallback), color = colors.secondary, fontSize = 13.sp) }
                    if (item.followActor != null && item.followActivity != null && item.followResponse.canRespond) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextAction(androidLabel("home.approve", "承認"), colors, icon = UiIcon.Check) { respond(item.followActor, item.followActivity, true) }
                            TextAction(androidLabel("home.reject", "拒否"), colors, icon = UiIcon.Close, style = TextActionStyle.Neutral) { respond(item.followActor, item.followActivity, false) }
                        }
                    }
                }
            }
        }
        if (appendFailed) item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(androidLabel("android.notifications.olderLoadError", "過去の通知を取得できませんでした"), Modifier.weight(1f), color = colors.secondary)
                TextAction(androidLabel("offline.retry", "再試行"), colors, icon = UiIcon.Refresh, click = loadMore)
            }
        }
    }
}

@Composable
private fun InboxReaction(
    reaction: InboxReactionEmoji,
    colors: AndroidColors,
    loadImage: suspend (String) -> ImageBitmap?,
) {
    val bitmap = key(reaction.image, LocalCachedTimelineImage.current) {
        val initial = cachedTimelineIcon(reaction.image)
        produceState(initial) {
            if (initial == null) value = reaction.image?.let { loadImage(it) }
        }.value
    }
    val image = bitmap
    if (image != null) Image(image, reaction.emoji, Modifier.size(18.dp), contentScale = ContentScale.Fit)
    else Text(reaction.emoji, color = colors.foreground, fontSize = 14.sp)
}

@Composable
private fun InboxAvatar(
    actor: InboxActor,
    size: Dp,
    colors: AndroidColors,
    loadAvatar: suspend (String) -> ImageBitmap?,
) {
    val bitmap by key(actor.avatar, LocalCachedTimelineImage.current) {
        val initial = cachedTimelineIcon(actor.avatar)
        produceState(initial) {
            if (initial == null) value = actor.avatar?.let { loadAvatar(it) }
        }
    }
    UserAvatar(actor.name, bitmap, Modifier.size(size).semantics { contentDescription = actor.name },
        colors.inputSurface, colors.foreground, 13.sp, AndroidWeights.userName)
}

private fun String?.activityIcon(): UiIcon = when (this) {
    "like" -> UiIcon.AddReaction
    "missed_call" -> UiIcon.PhoneOff
    "channel_message" -> UiIcon.Bubble
    "keyword" -> UiIcon.Search
    "reply", "dm" -> UiIcon.Bubble
    "mention" -> UiIcon.AlternateEmail
    "repost" -> UiIcon.Repost
    "follow_request", "follow_accepted" -> UiIcon.UserAdd
    else -> UiIcon.Bell
}

/** フォローリクエストへの応答の状態。表示は翻訳し、判定は値で行う。 */
enum class FollowResponse(val key: String, val fallback: String) {
    Sending("android.profile.followBusy", "処理中"),
    Accepted("android.notifications.followAccepted", "承認済み"),
    Rejected("android.notifications.followRejected", "拒否済み"),
    Retry("android.notifications.followRetry", "再試行できます"),
}

/** 承認・拒否のボタンを出せるか（まだ応答していないか、前回の応答に失敗した）。 */
val FollowResponse?.canRespond: Boolean get() = this == null || this == FollowResponse.Retry
