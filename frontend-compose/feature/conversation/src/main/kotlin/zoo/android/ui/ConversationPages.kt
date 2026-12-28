package zoo.android.ui

import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.runtime.State
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun ColumnScope.OpeningConversationPage(
    screen: AndroidScreen.OpeningConversation,
    colors: AndroidColors,
    back: () -> Unit,
    showLoadingDetail: Boolean = false,
) {
    // 復元中は設定を開けないが、見出しの大きさは接続後の会話とそろえる。
    PageHeader(screen.title, colors, onBack = back, compactTitle = true)
    screen.threadChannelName?.let { ThreadChannelName(it, screen.lockedTitle, colors) }
    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
        LoadingStatus(screen.online, screen.failed, colors, screen.retry, screen.loadingDetail.takeIf { showLoadingDetail })
        screen.showSaved?.let { SavedScreenAction(colors, it) }
    }
}

@Composable
private fun ThreadChannelName(name: String, locked: Boolean, colors: AndroidColors) {
    val encryptedLabel = androidLabel("e2ee.badge", "暗号化")
    Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
        .semantics { if (locked) stateDescription = encryptedLabel },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (locked) UiGlyph(UiIcon.ChannelLockKeyhole, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
        Text("# $name", Modifier.weight(1f, fill = false),
            color = colors.secondary, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun ColumnScope.ThreadPage(
    screen: AndroidScreen.Thread, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
    foreground: Boolean = true, reducedMotion: Boolean = LocalReducedMotion.current, settingsAvailable: Boolean = true,
) {
    val back = { dispatch(AndroidUiAction.Back) }
    PageHeader(
        androidLabel("threads.title", "スレッド"), colors, onBack = back, compactTitle = true,
        onOpen = if (settingsAvailable) ({ dispatch(AndroidUiAction.OpenSetting("thread-settings")) }) else null,
    ) {
        val headerAction = screen.headerAction
        when {
            headerAction != null -> TextAction(
                headerAction.label, colors, enabled = headerAction.enabled,
                style = TextActionStyle.Neutral,
                modifier = Modifier.testTag("thread-header-action"),
            ) { dispatch(AndroidUiAction.OpenSetting(headerAction.id)) }
            screen.archivedBadge -> Text(
                androidLabel("moderation.archived", "アーカイブ済み"),
                Modifier.testTag("thread-archived-badge"),
                color = colors.secondary, fontSize = 13.sp, maxLines = 1,
            )
        }
    }
    ThreadChannelName(screen.channelName, screen.lockedTitle, colors)
    val entries = remember(screen.root, screen.replies) { listOf(screen.root) + screen.replies }
    TimelineWithInput(entries, screen.input, colors, dispatch,
        conversationRoute = screen.previewPositionKey(),
        awaitingViewport = screen.awaitingViewport,
        focusMessage = screen.focusMessage,
        focusRequest = screen.focusRequest,
        threadParentId = screen.root.id,
        visitId = screen.visitId,
        historyReady = screen.historyReady, reducedMotion = reducedMotion,
        noticeReads = screen.noticeReads.takeIf { foreground },
        historicalWindow = screen.historicalWindow,
        hideComposer = !settingsAvailable,
        returnToLatest = screen.returnToLatest,
        initialViewport = screen.initialViewport,
        onViewport = screen.onViewport.takeIf { foreground },
        conversationPreviews = true,
        channelComposer = true,
        loadEarlier = screen.loadEarlierHistory ?: if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderMessages) } } else null,
        loadLater = screen.loadLaterHistory)
}

@Composable
fun ColumnScope.ConversationPage(
    screen: AndroidScreen.Conversation,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    back: () -> Unit,
    interaction: AndroidInteractionSettings = AndroidInteractionSettings(reducedMotion = LocalReducedMotion.current),
    foreground: Boolean = true,
    showLoadingDetail: Boolean = false,
) {
    val preview = LocalConversationPreview.current
    val previewHeader = LocalPreviewHeader.current
    val headerState = remember(previewHeader) {
        previewHeader?.let {
            CollapsingHeaderState().apply {
                height = it.height
                visible = it.visible
            }
        }
    }
    val route = screen.routeKey()
    val density = LocalDensity.current
    val active = LocalPageActive.current
    val interactive = LocalPageInteractive.current
    val menu = remember(screen.id, screen.visitId, interactive) { MutableTransitionState(false) }
    // 開閉中も既読の報告を止める。メニューの状態は報告先がある本文だけで読む。
    val menuVisible by remember(menu) {
        derivedStateOf { menu.targetState || menu.currentState || !menu.isIdle }
    }
    CollapsingHeader(
        header = {
            ConversationChannelHeader(screen, colors, dispatch, back, menu,
                onDismiss = { menu.targetState = false },
                onToggle = { if (interactive) menu.targetState = !menu.targetState },
                reducedMotion = interaction.reducedMotion)
        },
        sharedState = headerState,
        reducedMotion = interaction.reducedMotion,
        bodyModifier = { height, headerProgress -> Modifier.conversationSurface(colors, height, headerProgress) },
    ) { headerHeight, headerVisible ->
        if (preview != null && active) SideEffect {
            preview.header = ConversationHeaderPosition(route, with(density) { headerHeight.roundToPx() }, headerVisible)
        }
        val visibleHeaderHeight = if (headerVisible) headerHeight else 0.dp
        val hasStatusAboveHistory = screen.retrySync != null
        if (hasStatusAboveHistory) Spacer(Modifier.height(visibleHeaderHeight))
        screen.retrySync?.let { retry ->
            FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors, retry)
        }
        // ページ取得の前後で引数内のラムダの有無が変わると、Compose が一覧のスクロール状態を作り直す。
        val loadOlder = { dispatch(AndroidUiAction.LoadOlderMessages) }
        val loadEarlier = screen.loadEarlierHistory ?: loadOlder.takeIf { screen.loadOlder }
        TimelineWithInput(screen.entries, screen.input, colors, dispatch, swipeReply = interaction.swipeReply, allowThreads = true, focusMessage = screen.focusMessage, focusRequest = screen.focusRequest, historyReady = screen.historyReady, reducedMotion = interaction.reducedMotion,
            conversationRoute = route,
            awaitingViewport = screen.awaitingViewport,
            initialViewport = screen.initialViewport,
            onViewport = screen.onViewport.takeIf { foreground },
            conversationPreviews = true,
            channelComposer = true,
            visitId = screen.visitId,
            unreadPositionPending = screen.unreadPositionPending,
            showPendingHistory = screen.showPendingHistory,
            allowUnreadReposition = screen.allowUnreadReposition,
            loadingDetail = screen.loadingDetail.takeIf { showLoadingDetail },
            returnToLatest = screen.returnToLatest,
            jumpToUnread = screen.jumpToUnread,
            unreadJumpOffline = screen.unreadJumpOffline,
            cancelUnreadJump = screen.cancelUnreadJump,
            historicalWindow = screen.historicalWindow,
            hideComposer = screen.hideComposer,
            onUnreadPositioned = screen.onUnreadPositioned,
            noticeReads = screen.noticeReads?.takeIf { foreground && !menuVisible },
            onReadThrough = screen.onReadThrough?.takeIf { foreground && !screen.unreadHistoryIncomplete && !menuVisible },
            headerMeasured = headerHeight > 0.dp,
            topContentPadding = if (hasStatusAboveHistory) 0.dp else headerHeight,
            headerOverlayHeight = if (hasStatusAboveHistory) 0.dp else visibleHeaderHeight,
            loadEarlier = loadEarlier,
            loadLater = screen.loadLaterHistory)
    }
}

private fun Modifier.conversationSurface(
    colors: AndroidColors,
    headerHeight: Dp,
    headerProgress: State<Float>,
) = drawWithCache {
    val reveal = headerProgress.value
    val design = ChannelConversationDesign
    val top = (headerHeight.toPx() * reveal).coerceAtMost(size.height)
    val corner = CornerRadius(design.topCorner.toPx() * reveal)
    val outline = Path().apply {
        addRoundRect(RoundRect(Rect(0f, top, size.width, size.height), topLeft = corner, topRight = corner))
    }
    onDrawWithContent {
        drawRect(colors.headerLight)
        clipPath(outline) {
            drawRect(colors.background)
            this@onDrawWithContent.drawContent()
        }
    }
}
