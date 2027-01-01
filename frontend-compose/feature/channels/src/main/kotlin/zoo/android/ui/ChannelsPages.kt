package zoo.android.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.ui.draw.clip
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.LocalTextStyle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.first

// 会話の既読位置にはスレッド返信へのメンションが反映されない。
private val ChannelItem.hasUnreadActivity: Boolean get() = unread || unreadMentions > 0

/**
 * 「未読」フィルターで残す行。ピン留め・参加中・DM のどれでも未読の会話だけを残し、空になった区分は出さない。
 * 作成前のセルフ DM の行は未読にならないので消える。横に並べて開いている会話は、読んでも一覧から消えないよう残す。
 */
internal fun unreadOnlySections(sections: List<ChannelSection>, keep: Set<String?>): List<ChannelSection> =
    sections.map { section -> section.copy(channels = section.channels.filter { it.hasUnreadActivity || it.id in keep }) }
        .filter { it.channels.isNotEmpty() }

/** 今の一覧で選べる絞り込み。復元した絞り込みが使えるようになるまでは「すべて」を表示する。 */
fun availableChannelFilters(screen: AndroidScreen.Channels): List<ChannelListFilter> = ChannelListFilter.entries.filter { option ->
    when (option) {
        ChannelListFilter.All -> true
        ChannelListFilter.Unread -> screen.unreadReady
        ChannelListFilter.JoinedThreads -> screen.threadsLoaded || screen.threadsFailed
    }
}

/** 絞り込みを反映した区分（開閉はまだ反映しない）。 */
fun filteredChannelSections(filter: ChannelListFilter, sections: List<ChannelSection>, keep: Set<String?>): List<ChannelSection> =
    when (filter) {
        ChannelListFilter.All -> sections
        ChannelListFilter.Unread -> unreadOnlySections(sections, keep)
        ChannelListFilter.JoinedThreads -> sections.mapNotNull { section ->
            val channels = section.channels.filter { !it.direct && (it.threads.isNotEmpty() || it.id in keep) }
            section.copy(channels = channels).takeIf { channels.isNotEmpty() }
        }
    }

/**
 * 一覧に今出ている行の区分。[ChannelPage] と同じ絞り込みと開閉（「参加中のスレッド」では別の開閉状態）を反映する。
 * 表示中の行だけを相手にする判定（ステータスの絵文字の取得など）に使う。
 */
fun shownChannelSections(
    screen: AndroidScreen.Channels, requested: ChannelListFilter, collapsed: List<String>, threadCollapsed: List<String>,
): List<ChannelSection> {
    val filter = requested.takeIf { it in availableChannelFilters(screen) } ?: ChannelListFilter.All
    val closed = if (filter == ChannelListFilter.JoinedThreads) threadCollapsed else collapsed
    return filteredChannelSections(filter, screen.sections, setOf(screen.selected, screen.openChannelId))
        .filter { it.kind.name !in closed }
}

@Composable
fun ColumnScope.ChannelPage(
    screen: AndroidScreen.Channels,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    reducedMotion: Boolean = LocalReducedMotion.current,
    sessionActions: (@Composable () -> Unit)? = null,
    channelListFilterState: MutableState<ChannelListFilter>? = null,
    collapsedThreadSections: MutableState<ArrayList<String>>? = null,
) {
    val filterState = channelListFilterState ?: LocalChannelListFilter.current ?: rememberSaveable { mutableStateOf(ChannelListFilter.All) }
    var requestedFilter by filterState
    val availableFilters = availableChannelFilters(screen)
    // 復元したフィルターが使えるようになるまで、全件を表示する。
    val filter = requestedFilter.takeIf { it in availableFilters } ?: ChannelListFilter.All
    val collapsedState: MutableState<ArrayList<String>> = LocalCollapsedChannelSections.current
        ?: rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    val filteringThreads = filter == ChannelListFilter.JoinedThreads
    // スレッドは最初から見えるようにし、絞り込み中の開閉を通常の一覧へ持ち越さない。
    val threadCollapsedState = collapsedThreadSections ?: LocalCollapsedThreadChannelSections.current
        ?: rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var collapsedSections by if (filteringThreads) threadCollapsedState else collapsedState
    val themeTopicFolderState = LocalThemeTopicFolderState.current.takeUnless { filteringThreads }
    val scroll = LocalChannelListState.current ?: rememberLazyListState()
    // 作成用の行（セルフ DM）だけでは、実際のチャンネルが復元されたとみなさない。
    val visibleScroll = if (screen.sections.any { section -> section.channels.any { it.id != SelfDmPendingId } }) scroll else rememberLazyListState()
    fun selectFilter(option: ChannelListFilter) {
        if (option != requestedFilter) {
            requestedFilter = option
            scroll.requestScrollToItem(0)
        }
    }
    ChannelControls(filter, availableFilters, colors, ::selectFilter, dispatch)
    val filterSwipe = Modifier.swipeSelection(availableFilters, filter, ::selectFilter)
    val keepChannels = setOf(screen.selected, screen.openChannelId)
    val filteringUnread = filter == ChannelListFilter.Unread
    val sections = remember(filter, screen.sections, keepChannels) { filteredChannelSections(filter, screen.sections, keepChannels) }
    // 未読の最初の子が入れ替わっても、見出しは全件表示の順を保つ。
    val joinedEntries = remember(screen.sections, screen.themeTopics, sections) {
        val joined = screen.sections.firstOrNull { it.kind == ChannelSectionKind.Joined }
        val visible = sections.firstOrNull { it.kind == ChannelSectionKind.Joined }
        if (joined == null || visible == null || screen.themeTopics.isEmpty()) emptyList()
        else joined.folders?.visible(visible.channels)
            ?: themeTopicFolders(joined.channels, screen.themeTopics, visible.channels)
    }
    val hasJoinedThreads = filteringThreads && sections.any { section -> section.channels.any { it.threads.isNotEmpty() } }
    // スレッドだけに絞った結果が空でも、失敗した取得の再試行や次ページを開ける。
    val canShowThreads = filteringThreads || sections.any { section ->
        section.kind != ChannelSectionKind.DirectMessages && section.kind.name !in collapsedSections &&
            section.channels.any { !it.direct }
    }
    // 絞り込みの切り替えを、同じ一覧内での大量の並べ替えとして扱わない。
    fun rowKey(id: String) = if (filter == ChannelListFilter.All) id else "${filter.name}:$id"
    fun LazyListScope.channelRows(channels: List<ChannelItem>, inFolder: Boolean = false) {
        val channelIndent = if (inFolder) ChannelListDesign.hierarchyIndent else 0.dp
        channels.forEachIndexed { channelIndex, channel ->
            val lastChannel = !inFolder || channelIndex == channels.lastIndex
            item(key = rowKey(channel.id)) {
                val motion = selectionPlacement(reducedMotion)
                ChannelListRow(
                    channel, colors, selected = channel.id == screen.selected, indent = channelIndent,
                    modifier = motion.channelGroupSurface(colors, first = !inFolder,
                        last = lastChannel && channel.threads.isEmpty()),
                ) { dispatch(AndroidUiAction.OpenChannel(channel.id)) }
            }
            itemsIndexed(channel.threads, key = { _, thread -> rowKey("thread:${thread.id}") }) { index, thread ->
                val motion = selectionPlacement(reducedMotion)
                ChannelThreadRow(channel.id, thread, colors, dispatch, current = thread.id == screen.selected,
                    modifier = motion.channelGroupSurface(colors, last = lastChannel && index == channel.threads.lastIndex),
                    indent = channelIndent + ChannelListDesign.hierarchyIndent)
            }
        }
    }
    LazyColumn(Modifier.weight(1f).then(filterSwipe)
        .contentArrival(filter, enabled = !reducedMotion && LocalPageActive.current).testTag("channel-list"),
        state = visibleScroll, contentPadding = PaddingValues(
        horizontal = ChannelListDesign.inset, vertical = ChannelListDesign.gap,
    )) {
        if (filteringUnread && sections.isEmpty()) item(key = "channels:unread-empty") {
            Text(androidLabel("catchUp.empty", "未読の会話はありません"),
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 24.dp).testTag("channels-unread-empty")
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.secondary, textAlign = TextAlign.Center)
        }
        if (filteringThreads && !hasJoinedThreads && !screen.threadsFailed && !screen.moreThreads) {
            item(key = "threads:empty") {
                Text(androidLabel("android.channels.noJoinedThreads", "表示できる参加中のスレッドはありません"),
                    Modifier.fillMaxWidth().padding(vertical = ChannelListDesign.emptyPadding)
                    .semantics { liveRegion = LiveRegionMode.Polite }, color = colors.secondary, textAlign = TextAlign.Center,
                    style = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading))
            }
        }
        sections.forEach { section ->
            val sectionKey = section.kind.name
            val dm = section.kind == ChannelSectionKind.DirectMessages
            val expanded = sectionKey !in collapsedSections
            item(key = rowKey("channel-section:$sectionKey")) {
                ChannelSectionHeader(section.label, colors, expanded, reducedMotion,
                    modifier = selectionPlacement(reducedMotion),
                    unread = !expanded && section.channels.any(ChannelItem::hasUnreadActivity),
                    onCreateDm = if (dm) { { dispatch(AndroidUiAction.CreateDm) } } else null,
                ) {
                    collapsedSections = ArrayList(if (expanded) collapsedSections + sectionKey else collapsedSections - sectionKey)
                }
            }
            if (!expanded) return@forEach
            if (section.kind == ChannelSectionKind.Joined && screen.themeTopics.isNotEmpty()) {
                joinedEntries.forEach { entry ->
                    when (entry) {
                        is ChannelListEntry.Channel -> channelRows(listOf(entry.channel))
                        is ChannelListEntry.Folder -> {
                            val folderKey = "theme-topic:${entry.topic.prefix}"
                            val folderOpen = themeTopicFolderState?.isOpen(entry.topic.prefix) ?: (folderKey !in collapsedSections)
                            val visibleChannels = if (folderOpen) entry.channels else entry.channels.filter {
                                it.hasUnreadActivity || it.id == screen.openChannelId || (filteringUnread && it.id in keepChannels)
                            }
                            item(key = rowKey(folderKey)) {
                                val motion = selectionPlacement(reducedMotion)
                                ChannelSectionHeader(entry.topic.name, colors, folderOpen, reducedMotion, onCreateDm = null,
                                    modifier = motion.channelGroupSurface(colors, first = true, last = visibleChannels.isEmpty()),
                                    icon = UiIcon.Folder, unread = entry.channels.any(ChannelItem::hasUnreadActivity),
                                ) {
                                    if (themeTopicFolderState != null) {
                                        themeTopicFolderState.setOpen(entry.topic.prefix, !folderOpen)
                                    } else {
                                        collapsedSections = ArrayList(if (folderOpen) collapsedSections + folderKey else collapsedSections - folderKey)
                                    }
                                }
                            }
                            channelRows(visibleChannels, inFolder = true)
                        }
                    }
                }
            } else {
                channelRows(section.channels)
            }
        }
        if (canShowThreads && screen.threadsFailed) item(key = "threads:error") {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp).testTag("threads-error"),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(androidLabel("threads.indexError", "スレッド一覧を取得できませんでした。"), Modifier.weight(1f),
                    color = colors.secondary, fontSize = 13.sp)
                TextAction(androidLabel("threads.retry", "再試行"), colors, enabled = !screen.threadsLoading,
                    style = TextActionStyle.Plain, icon = UiIcon.Refresh) { dispatch(AndroidUiAction.RetryThreads) }
            }
        }
        if (canShowThreads && screen.moreThreads && !screen.threadsFailed) item(key = "threads:more") {
            Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp), contentAlignment = Alignment.CenterStart) {
                TextAction(androidLabel("threads.more", "さらに表示"), colors, enabled = !screen.threadsLoading,
                    style = TextActionStyle.Plain, icon = UiIcon.Refresh) { dispatch(AndroidUiAction.LoadMoreThreads) }
            }
        }
    }
    sessionActions?.invoke()
}

private fun Modifier.channelGroupSurface(colors: AndroidColors, first: Boolean = false, last: Boolean = false): Modifier {
    val top = if (first) ChannelListDesign.groupCorner else 0.dp
    val bottom = if (last) ChannelListDesign.groupCorner else 0.dp
    return padding(bottom = if (last) ChannelListDesign.groupGap else 0.dp)
        .clip(RoundedCornerShape(topStart = top, topEnd = top, bottomStart = bottom, bottomEnd = bottom))
        .background(colors.inputSurface)
}

@Composable
private fun ChannelSectionHeader(
    title: String, colors: AndroidColors, expanded: Boolean, reducedMotion: Boolean, onCreateDm: (() -> Unit)?,
    modifier: Modifier = Modifier, icon: UiIcon? = null, unread: Boolean = false, onToggle: () -> Unit,
) {
    val open = androidLabel("common.open", "開く")
    val close = androidLabel("cards.showLess", "折りたたむ")
    val unreadLabel = androidLabel("notifications.unreadStatus", "未読")
    val ltr = androidx.compose.ui.platform.LocalLayoutDirection.current == LayoutDirection.Ltr
    val rotation by animateFloatAsState(
        if (expanded) 0f else if (ltr) -90f else 90f,
        animationSpec = if (reducedMotion) snap() else tween(ChannelListDesign.folderMotionMillis),
        label = "Channel folder chevron",
    )
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f)
                .heightIn(min = AndroidControlSize.target)
                .clip(if (icon == null) ChannelListDesign.selectionShape else PopupDesign.menuShape)
                .clickable(role = Role.Button, onClickLabel = if (expanded) close else open, onClick = onToggle)
                .semantics {
                    heading()
                    if (unread) stateDescription = unreadLabel
                    val toggleSection = {
                        onToggle()
                        true
                    }
                    if (expanded) collapse(close, toggleSection) else expand(open, toggleSection)
                }.padding(start = if (icon == null) ChannelListDesign.rowInset else ChannelListDesign.rowInset + ChannelListDesign.selectionInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                ChannelRowIconSlot { UiGlyph(icon, colors.secondary, AndroidControlSize.inlineIcon) }
                Spacer(Modifier.width(ChannelListDesign.gap))
                ChannelRowTitle(title, colors, unread, Modifier.weight(1f))
            } else {
                Text(title, Modifier.weight(1f), color = if (unread) colors.unreadConversationName else colors.secondary,
                    fontSize = 13.sp, fontWeight = if (unread) AndroidWeights.unreadConversation else AndroidWeights.label)
            }
            Box(Modifier.size(AndroidControlSize.target), contentAlignment = Alignment.Center) {
                Box(Modifier.graphicsLayer { rotationZ = rotation }) {
                    UiGlyph(UiIcon.ExpandMore, colors.secondary, AndroidControlSize.inlineIcon)
                }
            }
        }
        if (onCreateDm != null) {
            MaterialIconAction(UiIcon.Add, androidLabel("android.channels.createDm", "DMを作成"), colors.secondary,
                onCreateDm, iconSize = AndroidControlSize.inlineIcon)
        }
    }
}

@Composable
private fun ChannelTreeRow(
    modifier: Modifier, colors: AndroidColors, selected: Boolean, onOpen: () -> Unit,
    indent: Dp, status: String? = null, label: String? = null,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier.fillMaxWidth().padding(horizontal = ChannelListDesign.selectionInset)
            .heightIn(min = AndroidControlSize.target)
            .clip(ChannelListDesign.selectionShape)
            .selectionBackground(selected, colors.headerLight)
            .clickable(role = Role.Button, onClick = onOpen)
            .semantics {
                this.selected = selected
                if (status != null) stateDescription = status
                if (label != null) contentDescription = label
            }
            .padding(start = ChannelListDesign.rowInset + indent, end = ChannelListDesign.rowInset),
        horizontalArrangement = Arrangement.spacedBy(ChannelListDesign.gap),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

@Composable
private fun ChannelListRow(channel: ChannelItem, colors: AndroidColors, selected: Boolean,
    modifier: Modifier, indent: Dp, onOpen: () -> Unit) {
    val mentionDescription = if (channel.unreadMentions > 0) {
        val label = androidLabel("notifications.mentionContext", "メンション")
        val unread = androidLabel("notifications.unreadStatus", "未読")
        "${channel.title}, $label, $unread ${channel.unreadMentions}"
    } else null
    val status = buildList {
        if (channel.unread && mentionDescription == null) add(androidLabel("notifications.unreadStatus", "未読"))
        if (!channel.direct && channel.isPrivate) add(androidLabel("channelLink.privateChannel", "非公開チャンネル"))
        if (channel.encrypted) add(androidLabel("e2ee.badge", "暗号化"))
    }.joinToString(", ")
    ChannelTreeRow(
        modifier, colors, selected, onOpen, indent, status = status.ifEmpty { null }, label = mentionDescription,
    ) {
        ChannelRowIconSlot {
            when {
                channel.groupDm -> UiGlyph(UiIcon.Groups, colors.secondary)
                channel.isUserName || channel.avatar != null ->
                    TimelineAvatar(channel.title, channel.avatar, colors, size = AndroidControlSize.icon,
                        presenceUserId = channel.peerId, presenceChannelId = channel.id.takeUnless { it == SelfDmPendingId })
                channel.direct -> UiGlyph(UiIcon.Person, colors.secondary)
                else -> {
                    val icon = when {
                        channel.encrypted -> UiIcon.ChannelLockKeyhole
                        channel.isPrivate -> UiIcon.ChannelLock
                        else -> UiIcon.ChannelHash
                    }
                    UiGlyph(icon, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
                }
            }
        }
        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(ChannelListDesign.gap),
            verticalAlignment = Alignment.CenterVertically) {
            ChannelRowTitle(channel.title, colors, channel.hasUnreadActivity, Modifier.weight(1f, fill = false),
                isUserName = channel.isUserName)
            channel.peerId?.let { UserStatusEmoji(it, colors) }
            // 名前が省略されても暗号化 DM の印は名前のすぐ隣に残す。
            if (channel.direct && channel.encrypted) {
                UiGlyph(UiIcon.ChannelLockKeyhole, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
            }
        }
        if (channel.unreadMentions > 0) ChannelMentionBadge(channel.unreadMentions)
    }
}

@Composable
private fun ChannelMentionBadge(count: Int) {
    val design = ChannelMentionBadgeDesign
    Box(
        Modifier.clearAndSetSemantics {}.sizeIn(minWidth = design.minimum, minHeight = design.minimum)
            .background(design.background, CircleShape).padding(horizontal = design.horizontalPadding),
        contentAlignment = Alignment.Center,
    ) {
        Text(if (count > 99) "99+" else count.toString(), color = Color.White, fontSize = design.fontSize,
            lineHeight = design.lineHeight, fontWeight = AndroidWeights.emphasis, maxLines = 1)
    }
}

@Composable
private fun ChannelRowIconSlot(content: @Composable BoxScope.() -> Unit) {
    Box(Modifier.size(AndroidControlSize.icon), contentAlignment = Alignment.Center, content = content)
}

@Composable
private fun ChannelRowTitle(
    title: String, colors: AndroidColors, unread: Boolean, modifier: Modifier, isUserName: Boolean = false,
) {
    Text(
        title,
        modifier,
        color = if (unread) colors.unreadConversationName else colors.readConversationName,
        fontWeight = when {
            unread -> AndroidWeights.unreadConversation
            isUserName -> AndroidWeights.userName
            else -> AndroidWeights.body
        },
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** チャンネルの下に字下げして並べる、参加中のスレッド（Web のサイドバーと iOS のチャンネル一覧と同じ）。 */
@Composable
private fun ChannelThreadRow(
    channelId: String, thread: ChannelThreadItem, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit, current: Boolean = false,
    modifier: Modifier, indent: Dp,
) {
    val label = androidLabel("threads.sidebarOpen", "スレッドを開く: ${thread.title}（${thread.replies} 件の返信）",
        "title" to thread.title, "count" to thread.replies.toString())
    ChannelTreeRow(
        modifier, colors, current, indent = indent, label = label,
        onOpen = { dispatch(AndroidUiAction.OpenChannelThread(channelId, thread.id)) },
    ) {
        ChannelRowIconSlot { UiGlyph(UiIcon.Bubble, colors.secondary, iconSize = AndroidControlSize.inlineIcon) }
        Text(thread.title, Modifier.weight(1f), color = colors.readConversationName, fontSize = ChannelListDesign.threadTitleSize,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(thread.replies.toString(), color = colors.secondary, fontSize = ChannelListDesign.replyCountSize)
    }
}
