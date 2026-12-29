package zoo.android.ui

import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.gestures.BringIntoViewSpec
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.structuralEqualityPolicy
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import zoo.attachmentSize
import zoo.ConversationViewport
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.withSaveLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

@Composable
fun LoadingStatus(online: Boolean, failed: Boolean, colors: AndroidColors, retry: (() -> Unit)?, detail: String? = null) {
    when {
        !online -> Text(androidLabel("offline.bannerTitle", "オフラインです"), color = colors.secondary)
        failed -> retry?.let { TextAction(androidLabel("offline.retry", "再試行"), colors, click = it) }
        else -> ChannelLoadingIndicator(colors, detail)
    }
}

@Composable
fun ChannelLoadingIndicator(colors: AndroidColors, detail: String?) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        CircularProgressIndicator(color = colors.accent)
        if (detail != null) {
            Text(
                detail,
                Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.secondary,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
fun TimelineLoadError(colors: AndroidColors, retry: () -> Unit) {
    FeedLoadError(androidLabel("home.loadError", "タイムラインを取得できませんでした。"), colors, retry)
}

@Composable
fun FeedLoadError(message: String, colors: AndroidColors, retry: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(message, color = colors.secondary)
        TextAction(androidLabel("offline.retry", "再試行"), colors, click = retry)
    }
}

private const val ConversationEndKey = "conversation:end"

/** The first layout already has a scroll request from composition. Confirm it without measuring twice. */
private class TimelinePlacement(private val scroll: LazyListState) {
    private data class Request(val index: Int, val offset: Int, val previousLayout: LazyListLayoutInfo)

    private var pending: Request? = null

    fun clear() {
        pending = null
    }

    fun request(index: Int, offset: Int = 0) {
        if (pending?.let { it.index == index && it.offset == offset } == true) return
        pending = Request(index, offset, scroll.layoutInfo)
        scroll.requestScrollToItem(index, offset)
    }

    suspend fun complete(index: Int, offset: Int = 0, requireVisible: Boolean = false) {
        val request = pending
        if (request != null && request.index == index && request.offset == offset) {
            snapshotFlow {
                val layout = scroll.layoutInfo
                layout !== request.previousLayout && layout.totalItemsCount > 0 &&
                    (!requireVisible || layout.visibleItemsInfo.any { it.index == index })
            }.first { it }
            if (pending === request) clear()
        } else {
            clear()
            scroll.scrollToItem(index, offset)
        }
    }
}

/**
 * 末尾の目印 (高さ 0) だけが表示範囲の下に残っているか。目印の直前の行が下端に揃うと、目印は表示範囲に
 * 入らず `canScrollForward` が真のまま残る。そこで末尾へのスクロールを要求すると同じ位置に戻り、
 * 再描画が止まらなくなるため、この状態は末尾にいるとみなす。
 */
private fun onlyEndAnchorBelow(layout: LazyListLayoutInfo, hasEndAnchor: Boolean): Boolean {
    if (!hasEndAnchor) return false
    val last = layout.visibleItemsInfo.lastOrNull() ?: return false
    return last.index == layout.totalItemsCount - 2 &&
        last.offset + last.size <= layout.viewportEndOffset - layout.afterContentPadding
}

/** 末尾まで表示しているか。末尾の目印だけが下に残っている状態も末尾とみなす。 */
private fun LazyListState.reachedEnd(hasEndAnchor: Boolean): Boolean =
    !canScrollForward || onlyEndAnchorBelow(layoutInfo, hasEndAnchor)

/** 「最新のメッセージへ」を出す、画面の下に隠れたメッセージの件数。Web・TUI と同じ値。 */
internal const val ReturnToLatestThreshold = 100

/** 画面の下端にある行の位置から、最新までに隠れている件数がしきい値以上かを返す。 */
internal fun isFarFromLatest(lastVisibleIndex: Int, count: Int, threshold: Int = ReturnToLatestThreshold): Boolean =
    lastVisibleIndex >= 0 && count > 0 && count - 1 - lastVisibleIndex >= threshold

@Composable
fun ConversationJumpButton(
    label: String,
    colors: AndroidColors,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val interactions = remember { MutableInteractionSource() }
    Box(
        Modifier.heightIn(min = AndroidControlSize.target)
            .clickable(interactions, indication = null, enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            Modifier.clip(CircleShape).background(if (enabled) colors.accent else colors.inputBoundary)
                .indication(interactions, ripple(bounded = false, color = Color.Black))
                .padding(horizontal = 12.dp, vertical = 6.dp),
            color = if (enabled) Color.Black else colors.secondary,
            fontSize = 12.sp,
            fontWeight = AndroidWeights.emphasis,
        )
    }
}

/** Reaching an edge requests its next page; unchanged edges can be retried by scrolling again. */
@Composable
private fun TimelinePageTrigger(
    atEdge: Boolean,
    positioned: Boolean,
    gestures: Int,
    edgeKey: String?,
    load: (() -> Unit)?,
    requireGesture: Boolean = false,
) {
    val request by rememberUpdatedState(load)
    var servedGesture by remember { mutableIntStateOf(0) }
    var servedEdge by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(atEdge, positioned, gestures, edgeKey, load != null) {
        if (!atEdge || edgeKey == null || request == null) return@LaunchedEffect
        if (requireGesture) {
            if (gestures <= servedGesture) return@LaunchedEffect
        } else if (!positioned || (gestures <= servedGesture && edgeKey == servedEdge)) {
            return@LaunchedEffect
        }
        servedGesture = gestures
        servedEdge = edgeKey
        request?.invoke()
    }
}

@Composable
fun ColumnScope.TimelineWithInput(
    entries: List<TimelineItem>,
    input: TimelineInput,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    swipeReply: Boolean = false,
    allowThreads: Boolean = false,
    focusMessage: String? = null,
    focusRequest: String? = focusMessage,
    posts: Boolean = false,
    historyReady: Boolean = true,
    loadEarlier: (() -> Unit)? = null,
    loadLater: (() -> Unit)? = null,
    headerMeasured: Boolean = true,
    topContentPadding: Dp = 0.dp,
    headerOverlayHeight: Dp = 0.dp,
    visitId: String = "",
    unreadPositionPending: Boolean = false,
    showPendingHistory: Boolean = false,
    allowUnreadReposition: Boolean = true,
    loadingDetail: String? = null,
    returnToLatest: (() -> Unit)? = null,
    jumpToUnread: (() -> Unit)? = null,
    unreadJumpOffline: Boolean = false,
    cancelUnreadJump: (() -> Unit)? = null,
    historicalWindow: Boolean = false,
    hideComposer: Boolean = false,
    onUnreadPositioned: (() -> Unit)? = null,
    noticeReads: MessageNoticeReads? = null,
    onReadThrough: ((String?) -> Unit)? = null,
    reducedMotion: Boolean = LocalReducedMotion.current,
    imeInsets: WindowInsets = WindowInsets.ime.exclude(WindowInsets.systemBars),
    conversationRoute: String? = null,
    conversationPreviews: Boolean = false,
    channelComposer: Boolean = false,
    initialViewport: ConversationViewport? = null,
    onViewport: ((ConversationViewport) -> Unit)? = null,
    threadParentId: String? = null,
    composerHint: String? = null,
    awaitingViewport: Boolean = false,
    animateRowPlacement: Boolean = false,
) {
    val previewPosition = LocalPreviewPosition.current
    val scroll = rememberLazyListState()
    val placement = remember(scroll) { TimelinePlacement(scroll) }
    val scrollScope = rememberCoroutineScope()
    val endIndex = if (allowThreads) entries.size else entries.lastIndex
    var latestButtonHeight by remember {
        mutableStateOf(AndroidControlSize.target + AndroidControlSize.postActionInset)
    }
    val density = LocalDensity.current
    var positioned by rememberSaveable { mutableStateOf(previewPosition != null) }
    // スレッドは、親が先頭にあるので、最初から先頭に見える。利用者がスクロールするまでは、古い返信を読まない。
    var drags by remember { mutableIntStateOf(0) }
    // ドラッグだけでなく、フリングやアクセシビリティ操作のスクロールも、1 回の操作として数える。
    LaunchedEffect(scroll) {
        snapshotFlow { scroll.isScrollInProgress }.collect { if (it) drags++ }
    }
    var openedTarget by rememberSaveable { mutableStateOf<String?>(null) }
    var automaticLinkPosition by rememberSaveable { mutableStateOf(false) }
    val emptyUnreadHistory = historicalWindow && focusRequest != null && focusMessage == null && entries.isEmpty()
    val readyToPage = positioned && (focusRequest == null || openedTarget == focusRequest)
    val atTop by remember(historicalWindow) {
        derivedStateOf { if (historicalWindow) !scroll.canScrollBackward else scroll.firstVisibleItemIndex == 0 }
    }
    val atEnd by remember(allowThreads) { derivedStateOf { scroll.reachedEnd(allowThreads) } }
    TimelinePageTrigger(atTop, readyToPage, drags, entries.firstOrNull()?.entryKey, loadEarlier,
        requireGesture = !allowThreads && !historicalWindow)
    TimelinePageTrigger(atEnd, readyToPage, drags, entries.lastOrNull()?.entryKey, loadLater)
    // 全行が消えると端の行を使ったページ取得ができない。空になったときだけ隣のページを要求する。
    val adjacentPage = loadLater ?: loadEarlier
    LaunchedEffect(emptyUnreadHistory, focusRequest, adjacentPage != null) {
        if (emptyUnreadHistory && openedTarget != focusRequest) {
            openedTarget = focusRequest
            positioned = true
            adjacentPage?.invoke()
        }
    }
    var jumpRequest by remember(visitId) { mutableStateOf<String?>(null) }
    var jumpIntensity by remember { mutableFloatStateOf(0f) }
    LaunchedEffect(jumpRequest, focusRequest, reducedMotion) {
        jumpIntensity = 0f
        if (focusRequest != null && jumpRequest == focusRequest) {
            jumpIntensity = 0.5f
            kotlinx.coroutines.delay(if (reducedMotion) 1500L else 650L)
            if (!reducedMotion) {
                val fadeStart = withFrameNanos { it }
                while (jumpIntensity > 0f) {
                    jumpIntensity = withFrameNanos { frame ->
                        0.5f * (1f - (frame - fadeStart) / 250_000_000f).coerceAtLeast(0f)
                    }
                }
            }
            jumpIntensity = 0f
        }
    }
    var seenFocusRequest by rememberSaveable { mutableStateOf<String?>(null) }
    var followedSend by rememberSaveable { mutableStateOf<String?>(null) }
    var anchor by rememberSaveable { mutableStateOf<String?>(null) }
    val savedViewport = remember(awaitingViewport) {
        initialViewport.takeIf { focusRequest == null && previewPosition == null && anchor == null && !positioned }
    }
    val restoredAnchor = remember(awaitingViewport) { previewPosition?.anchor ?: anchor ?: savedViewport?.messageId }
    val restoredOffset = remember(awaitingViewport) {
        previewPosition?.offset ?: savedViewport?.offset ?: scroll.firstVisibleItemScrollOffset
    }
    // 保存した末尾を表示中は、既読位置の確定前でもカードや画像の高さの変化に追従する。
    // 未読への移動は確定時に行うため、ここでは positioned や consumedVisit を進めない。
    // ヘッダーだけが表示された段階では、復元対象の末尾追従を消費しない。
    var followEnd by if (awaitingViewport) remember { mutableStateOf(false) } else rememberSaveable {
        mutableStateOf(savedViewport?.followTail == true && !historicalWindow && unreadPositionPending && showPendingHistory)
    }
    val preview = LocalConversationPreview.current
    if (!awaitingViewport && preview != null && conversationRoute != null) {
        DisposableEffect(preview, conversationRoute, scroll) {
            onDispose {
                preview.position = anchor?.takeUnless { followEnd && threadParentId == null }?.let {
                    ConversationPosition(conversationRoute, it, scroll.firstVisibleItemScrollOffset)
                }
            }
        }
    }
    var restorePending by remember(awaitingViewport) { mutableStateOf(restoredAnchor != null && !followEnd) }
    // 最新への復帰や未読の先頭が消えたときは、末尾で要求を完了する。次のページの投稿には再移動しない。
    val focusEnd = allowThreads && focusRequest != null && focusMessage == null
    val restoringThreadParent = historicalWindow && threadParentId != null && initialViewport?.messageId == threadParentId
    val historyViewportIndex = if (
        focusRequest != null && !focusEnd && initialViewport?.messageId != null &&
        (focusRequest.startsWith("unread:") || restoringThreadParent)
    ) {
        entries.indexOfFirst { it.id == initialViewport.messageId }
    } else -1
    val focusedIndex = when {
        focusEnd -> endIndex
        historyViewportIndex >= 0 -> historyViewportIndex
        else -> entries.indexOfFirst { it.id == focusMessage }
    }
    val focusPending = focusRequest != null && openedTarget != focusRequest
    // Generic disk restoration yields to a new focus request. A saved position for
    // that request is handled above and completes the request just like a jump.
    val restoredIndex = if (restorePending && !followEnd && (!focusPending || savedViewport == null)) {
        entries.indexOfFirst { it.entryKey == restoredAnchor || it.id == restoredAnchor }
    } else -1
    val unreadIndex = remember(entries) { entries.indexOfFirst { it.unreadDivider != null } }
    val unreadKey = entries.getOrNull(unreadIndex)?.entryKey
    // 下端の行から最新までの件数は、描画中の行の位置と項目数だけで求める（一覧を走査しない）。
    // 項目は [見出し] + メッセージ + [末尾の目印 (allowThreads)] の順で、見出しは下の件数に関係しない。
    val farFromLatest by remember(scroll, allowThreads) {
        derivedStateOf {
            val layout = scroll.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull { it.key != ConversationEndKey }
            val latestItemIndex = layout.totalItemsCount - 1 - (if (allowThreads) 1 else 0)
            isFarFromLatest(lastVisible?.index ?: -1, latestItemIndex + 1)
        }
    }
    var viewport by remember { mutableStateOf<Pair<Float, Float>?>(null) }
    var unreadBounds by remember(unreadKey) { mutableStateOf<Pair<Float, Float>?>(null) }
    val headerHeightPx = with(density) { headerOverlayHeight.toPx() }
    val focusOffset = if (historicalWindow && !focusEnd) {
        initialViewport?.takeIf { it.messageId == focusMessage }?.offset ?: -headerHeightPx.roundToInt()
    } else 0
    val unreadDividerVisible by remember(scroll, unreadKey, headerHeightPx) {
        derivedStateOf {
            unreadKey != null && viewport?.let { (top, bottom) ->
                unreadBounds?.let { (dividerTop, dividerBottom) ->
                    dividerTop >= top + headerHeightPx && dividerBottom <= bottom
                }
            } == true && scroll.layoutInfo.visibleItemsInfo.any { it.key == unreadKey }
        }
    }
    var seenUnreadKey by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(unreadKey, unreadDividerVisible, unreadPositionPending) {
        if (unreadDividerVisible && !unreadPositionPending) seenUnreadKey = unreadKey
    }
    // 既読位置の確定は、キャッシュで未読を表示した後や、利用者が読み始めた後にも届く。
    // その場合も確定は通知するが、表示位置は変えない。
    var consumedVisit by rememberSaveable { mutableStateOf<String?>(null) }
    val seekUnread = onUnreadPositioned != null
    val shouldPositionUnread = savedViewport?.followTail != false && focusRequest == null && focusMessage == null && !unreadPositionPending && unreadIndex >= 0 &&
        consumedVisit != visitId && (seekUnread || (!positioned && !restorePending))
    var firstLayoutRequested by remember { mutableStateOf(false) }
    val waitingForPosition = when {
        awaitingViewport || !headerMeasured -> true
        focusRequest != null -> focusPending && focusedIndex < 0 && restoredIndex < 0
        else -> (unreadPositionPending && !showPendingHistory && !firstLayoutRequested) ||
            (restorePending && restoredIndex < 0 && !historyReady && !shouldPositionUnread)
    }

    val requestedFocusOffset = if (historyViewportIndex >= 0) initialViewport?.offset ?: focusOffset else focusOffset

    SideEffect {
        if (waitingForPosition) {
            firstLayoutRequested = false
            placement.clear()
        } else if (entries.isNotEmpty()) {
            // Prime the list before it is measured or exposed at a different position.
            // The effect below completes the request before enabling read reporting.
            when {
                !firstLayoutRequested && savedViewport != null && restoredIndex >= 0 ->
                    placement.request(restoredIndex, restoredOffset)
                !firstLayoutRequested && focusPending && focusedIndex >= 0 ->
                    placement.request(focusedIndex, requestedFocusOffset)
                !firstLayoutRequested && shouldPositionUnread ->
                    placement.request(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                !firstLayoutRequested && restoredIndex >= 0 ->
                    scroll.requestScrollToItem(restoredIndex, restoredOffset)
                !firstLayoutRequested && (savedViewport?.followTail == true ||
                    allowThreads && (!positioned || followEnd || restorePending)) ->
                    placement.request(endIndex)
            }
            firstLayoutRequested = true
        }
    }
    val active = LocalPageActive.current
    LaunchedEffect(active, visitId, input.lastSend, awaitingViewport, focusRequest, focusedIndex, entries.isNotEmpty(),
        restoredIndex, historyReady, headerMeasured, unreadPositionPending, unreadIndex, seekUnread) {
        if (seenFocusRequest != focusRequest) {
            seenFocusRequest = focusRequest
            if (focusRequest != null && openedTarget != focusRequest) {
                followedSend = input.lastSend
                followEnd = false
            } else if (focusRequest == null && threadParentId == null) {
                openedTarget = null
            }
        }
        if (awaitingViewport || !headerMeasured || entries.isEmpty()) return@LaunchedEffect
        when {
            active && input.lastSend != null && input.lastSend != followedSend -> {
                placement.clear()
                followedSend = input.lastSend
                if (focusRequest != null || threadParentId == null) openedTarget = focusRequest
                restorePending = false
                consumedVisit = visitId
                followEnd = true
                positioned = true
                scroll.requestScrollToItem(endIndex)
                automaticLinkPosition = false
                onUnreadPositioned?.invoke()
                return@LaunchedEffect
            }
            savedViewport != null && restoredIndex >= 0 -> {
                placement.complete(restoredIndex, restoredOffset)
                restorePending = false
                openedTarget = focusRequest
                consumedVisit = visitId
                positioned = true
            }
            focusedIndex >= 0 && openedTarget != focusRequest -> {
                restorePending = false
                followEnd = false
                // Complete the layout before the read observer can see this request as handled.
                automaticLinkPosition = threadParentId != null && focusRequest != null
                placement.request(focusedIndex, requestedFocusOffset)
                placement.complete(focusedIndex, requestedFocusOffset, requireVisible = !focusEnd)
                if (focusEnd) {
                    followEnd = !historicalWindow
                    consumedVisit = visitId
                } else jumpRequest = focusRequest
                openedTarget = focusRequest
                positioned = true
                onUnreadPositioned?.invoke()
                return@LaunchedEffect
            }
            shouldPositionUnread -> {
                restorePending = false
                followEnd = false
                placement.complete(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                consumedVisit = visitId
                followEnd = !historicalWindow && scroll.reachedEnd(allowThreads)
                positioned = true
            }
            seekUnread && unreadPositionPending && savedViewport?.followTail != false -> Unit
            restoredIndex >= 0 -> {
                scroll.requestScrollToItem(restoredIndex, restoredOffset)
                restorePending = false
                if (!allowUnreadReposition) {
                    consumedVisit = visitId
                    positioned = true
                }
            }
            restorePending && !followEnd && historyReady -> {
                restorePending = false
                if (!allowUnreadReposition) consumedVisit = visitId
                followEnd = allowThreads && !historicalWindow
                positioned = true
                scroll.requestScrollToItem(if (allowThreads) endIndex else 0)
            }
            focusMessage == null && (allowThreads || savedViewport?.followTail == true) &&
                !positioned && (!unreadPositionPending || savedViewport?.followTail == false) -> {
                placement.complete(endIndex)
                if (!allowUnreadReposition || savedViewport?.followTail == false) consumedVisit = visitId
                followEnd = !historicalWindow
                positioned = true
            }
        }
        if (!unreadPositionPending && !focusPending) onUnreadPositioned?.invoke()
    }
    val latestEntry by rememberUpdatedState(entries.lastOrNull())
    val reportReadThrough by rememberUpdatedState(onReadThrough)
    val currentUnreadDividerVisible by rememberUpdatedState(unreadDividerVisible)
    val currentHeaderHeight by rememberUpdatedState(headerHeightPx)
    val reachedUnreadDivider = unreadKey == null || seenUnreadKey == unreadKey
    val canReportRead = onReadThrough != null && historyReady && !unreadPositionPending && !seekUnread &&
        reachedUnreadDivider
    LaunchedEffect(scroll, canReportRead, focusRequest) {
        if (!canReportRead) return@LaunchedEffect
        val report = reportReadThrough ?: return@LaunchedEffect
        try {
            snapshotFlow {
                val entry = latestEntry
                val layout = scroll.layoutInfo
                val latestItem = layout.visibleItemsInfo.lastOrNull { it.key != ConversationEndKey }
                    ?.takeIf { it.key == entry?.entryKey }
                val unreadFitsInViewport = currentUnreadDividerVisible && latestItem != null &&
                    latestItem.offset >= layout.viewportStartOffset + currentHeaderHeight &&
                    latestItem.offset + latestItem.size <= layout.viewportEndOffset
                entry?.id?.takeIf { positioned && !restorePending && latestItem != null &&
                    (scroll.reachedEnd(allowThreads) || unreadFitsInViewport) && !scroll.isScrollInProgress &&
                    (focusRequest == null || openedTarget == focusRequest) }
            }.collect { report(it) }
        } finally {
            report(null)
        }
    }
    val liveWindow by rememberUpdatedState(!historicalWindow)
    val viewportEntries by rememberUpdatedState(remember(entries) { entries.associateBy(TimelineItem::entryKey) })
    val reportViewport by rememberUpdatedState(onViewport)
    val viewportScroll = remember(visitId) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && consumed.y != 0f) automaticLinkPosition = false
                return Offset.Zero
            }
        }
    }
    LaunchedEffect(scroll, active, onViewport != null, focusRequest, visitId) {
        if (!active || onViewport == null) return@LaunchedEffect
        snapshotFlow {
            // The automatic link jump can leave the parent as the first visible row in a short thread.
            if (automaticLinkPosition && !(liveWindow && followEnd)) {
                return@snapshotFlow null
            }
            if (scroll.isScrollInProgress || restorePending ||
                (allowThreads && !positioned) || (focusRequest != null && openedTarget != focusRequest)
            ) return@snapshotFlow null
            val layout = scroll.layoutInfo
            if (layout.viewportSize.height <= 0 || layout.totalItemsCount == 0) return@snapshotFlow null
            val item = layout.visibleItemsInfo.firstNotNullOfOrNull { visible ->
                val entry = viewportEntries[visible.key] ?: return@firstNotNullOfOrNull null
                if (entry.delivery == null) entry.id to -visible.offset else null
            } ?: return@snapshotFlow null
            val following = liveWindow && followEnd && scroll.reachedEnd(allowThreads)
            ConversationViewport(if (following) null else item.first, if (following) 0 else item.second, following)
        }.collect { if (it != null) reportViewport?.invoke(it) }
    }
    val currentVisit by rememberUpdatedState(visitId)
    val cancelPendingJump by rememberUpdatedState(cancelUnreadJump)
    val waitingWithCachedHistory by rememberUpdatedState(unreadPositionPending && showPendingHistory)
    val requestedFocus by rememberUpdatedState(focusRequest)
    FollowHistoryDuringIme(scroll, entries, imeInsets, followEnd && liveWindow, focusRequest,
        focusRequest != null && openedTarget != focusRequest)

    // Viewport, row height and item count can all change without user scrolling.
    // Only follow those changes while the reader is at the end or has just sent a message.
    LaunchedEffect(scroll, awaitingViewport) {
        if (awaitingViewport) return@LaunchedEffect
        var wasScrolling = false
        snapshotFlow { Triple(scroll.isScrollInProgress, scroll.layoutInfo, followEnd && liveWindow) }
            .collect { (scrolling, layout, _) ->
                if (requestedFocus?.let { it != openedTarget } == true) return@collect
                if (scrolling) {
                    wasScrolling = true
                    consumedVisit = currentVisit
                    cancelPendingJump?.invoke()
                    restorePending = false
                    if (waitingWithCachedHistory) positioned = true
                } else {
                    if (wasScrolling) {
                        followEnd = liveWindow && scroll.reachedEnd(allowThreads)
                        wasScrolling = false
                    }
                    if (layout.viewportSize.height > 0 && layout.totalItemsCount > 0) {
                        if (followEnd && liveWindow && !scroll.reachedEnd(allowThreads)) {
                            val lastIndex = layout.totalItemsCount - 1
                            val offset = layout.visibleItemsInfo.lastOrNull()?.takeIf { it.index == lastIndex }?.size ?: 0
                            scroll.requestScrollToItem(lastIndex, offset)
                        } else if (!restorePending || followEnd) {
                            anchor = layout.visibleItemsInfo.firstOrNull { it.index == scroll.firstVisibleItemIndex }?.key as? String
                        }
                    }
                }
            }
    }

    Layout(modifier = Modifier.weight(1f).fillMaxWidth(), content = {
        BoxWithConstraints {
            if (maxHeight > 0.dp && waitingForPosition) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    ChannelLoadingIndicator(colors, loadingDetail)
                }
            } else if (maxHeight > 0.dp && entries.isNotEmpty()) {
                // 既読位置を待つ間も、保存済みの末尾を追っていればカードの伸縮に合わせる。
                // 未読への移動が決まったときは、その配置を優先する。
                val follow = active && allowThreads && followEnd && liveWindow && !focusPending &&
                    !restorePending && !seekUnread && !shouldPositionUnread
                CompositionLocalProvider(LocalFollowingEnd provides endIndex.takeIf { follow }) {
                    Timeline(entries, colors, Modifier.fillMaxSize().testTag("conversation-timeline")
                        .then(if (threadParentId != null) Modifier.nestedScroll(viewportScroll) else Modifier)
                        .onGloballyPositioned {
                            val top = it.positionInRoot().y
                            viewport = top to (top + it.size.height)
                        }, dispatch, posts = posts,
                        swipeReply = swipeReply, allowThreads = allowThreads, scroll = scroll, topContentPadding = topContentPadding,
                        conversationPreviews = conversationPreviews, animateRowPlacement = animateRowPlacement,
                        // A thread without a jump starts at its parent without a positioning request.
                        noticeReads = noticeReads.takeIf { historyReady && !focusPending && (positioned || !allowThreads) && !restorePending &&
                            !unreadPositionPending && !seekUnread },
                        bottomContentPadding = if (returnToLatest != null) latestButtonHeight else 0.dp,
                        headerOverlayHeight = headerOverlayHeight, endAnchor = allowThreads,
                        focusMessage = focusMessage.takeIf { jumpRequest == focusRequest },
                        focusIntensity = { jumpIntensity },
                        unreadDividerModifier = Modifier.onGloballyPositioned {
                            val top = it.positionInRoot().y
                            unreadBounds = top to (top + it.size.height)
                        })
                }
                val canJumpToLoadedUnread = !unreadPositionPending && unreadIndex >= 0 && !unreadDividerVisible
                val showUnreadAction = jumpToUnread != null || canJumpToLoadedUnread || unreadJumpOffline
                if (allowThreads && showUnreadAction) {
                    Box(Modifier.align(Alignment.TopCenter).padding(top = headerOverlayHeight)) {
                        val label = if (cancelUnreadJump != null) androidLabel("common.loading", "読み込み中")
                            else androidLabel("threads.jumpToUnread", "未読へ移動")
                        ConversationJumpButton(label, colors, enabled = !unreadJumpOffline && cancelUnreadJump == null) {
                            if (jumpToUnread != null) jumpToUnread()
                            else scrollScope.launch {
                                consumedVisit = visitId
                                followEnd = false
                                scroll.scrollToItem(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                            }
                        }
                    }
                }
            }
            // 未読履歴では、末尾や空の状態からも入力欄のある通常の会話へ戻れる。
            val showLatest = !historicalWindow && !waitingForPosition && entries.isNotEmpty() && farFromLatest
            if (returnToLatest != null || showLatest) {
                Box(Modifier.align(Alignment.BottomCenter)
                    .onSizeChanged { latestButtonHeight = with(density) { it.height.toDp() } }
                    .padding(bottom = AndroidControlSize.postActionInset)) {
                    ConversationJumpButton(androidLabel("messages.returnToLatest", "最新のメッセージへ"), colors) {
                        if (returnToLatest != null) {
                            followEnd = true
                            returnToLatest()
                        } else scrollScope.launch {
                            followEnd = true
                            scroll.scrollToItem(endIndex)
                            automaticLinkPosition = false
                        }
                    }
                }
            }
        }
        if (hideComposer) Spacer(Modifier.height(0.dp))
        else ConversationInput(input, colors, { dispatch(AndroidUiAction.TextChanged(it)) },
                { tool ->
                    if (posts && tool == InputTool.Photos) dispatch(AndroidUiAction.SystemPhotos)
                    else dispatch(AndroidUiAction.UseInputTool(tool))
                },
                onSelection = { dispatch(AndroidUiAction.SelectInput(it)) },
                onRetryFile = { dispatch(AndroidUiAction.RetryFile(it)) },
                onRemoveFile = { dispatch(AndroidUiAction.RemoveFile(it)) },
                onToggleFileSensitive = { dispatch(AndroidUiAction.ToggleFileSensitive(it)) },
                channelComposer = channelComposer, composerHint = composerHint, postReply = posts, reducedMotion = reducedMotion)
    }) { children, constraints ->
        val editor = children[1].measure(
            constraints.copy(minHeight = 0, maxHeight = (constraints.maxHeight - headerOverlayHeight.roundToPx()).coerceAtLeast(0)),
        )
        val list = children[0].measure(Constraints.fixed(constraints.maxWidth, (constraints.maxHeight - editor.height).coerceAtLeast(0)))
        layout(constraints.maxWidth, constraints.maxHeight) {
            list.placeRelative(0, 0)
            editor.placeRelative(0, constraints.maxHeight - editor.height)
        }
    }
}

private data class ImeHistoryAnchor(val itemKey: String, val index: Int, val offset: Int, val inset: Int)

private val ImeHistoryAnchorSaver = listSaver<ImeHistoryAnchor?, Any>(
    save = { anchor -> anchor?.let { listOf(it.itemKey, it.index, it.offset, it.inset) }.orEmpty() },
    restore = { fields -> ImeHistoryAnchor(fields[0] as String, fields[1] as Int, fields[2] as Int, fields[3] as Int) },
)

@Composable
private fun FollowHistoryDuringIme(
    scroll: LazyListState,
    entries: List<TimelineItem>,
    imeInsets: WindowInsets,
    followEnd: Boolean,
    focusRequest: String?,
    focusPending: Boolean,
) {
    val density = LocalDensity.current
    val insets by rememberUpdatedState(imeInsets)
    val currentEntries by rememberUpdatedState(entries)
    val followingEnd by rememberUpdatedState(followEnd)
    var anchor by rememberSaveable(focusRequest, stateSaver = ImeHistoryAnchorSaver) {
        mutableStateOf<ImeHistoryAnchor?>(null)
    }
    LaunchedEffect(scroll, density, focusRequest, focusPending) {
        if (focusPending) {
            anchor = null
            return@LaunchedEffect
        }
        var previousInset = insets.getBottom(density)
        snapshotFlow {
            Triple(insets.getBottom(density), scroll.isScrollInProgress, scroll.layoutInfo.viewportSize.height)
        }.collect { (inset, scrolling, viewportHeight) ->
            val opening = inset > previousInset
            val originalInset = previousInset
            previousInset = inset
            if (scrolling || followingEnd) {
                anchor = null
                return@collect
            }
            if (anchor == null && opening && viewportHeight > 0) {
                val index = scroll.firstVisibleItemIndex
                val key = scroll.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index }?.key as? String
                if (key != null) {
                    anchor = ImeHistoryAnchor(key, index, scroll.firstVisibleItemScrollOffset, originalInset)
                }
            }
            if (viewportHeight <= 0) return@collect
            val current = anchor ?: return@collect
            val index = if (currentEntries.getOrNull(current.index)?.entryKey == current.itemKey) current.index
                else currentEntries.indexOfFirst { it.entryKey == current.itemKey }
            if (index >= 0) {
                // Use an absolute position so LazyColumn's own end clamp cannot be counted twice.
                scroll.requestScrollToItem(index, current.offset + (inset - current.inset).coerceAtLeast(0))
            }
            if (index < 0 || inset <= current.inset) anchor = null
        }
    }
}

private fun Modifier.replyConnector(colors: AndroidColors) = drawBehind {
    val avatar = AndroidControlSize.timelineAvatar.toPx()
    val x = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) avatar / 2 else size.width - avatar / 2
    drawLine(colors.inputBoundary, Offset(x, avatar), Offset(x, size.height), ReplyDesign.connectorWidth.toPx())
}.padding(bottom = ReplyDesign.postBottom + ReplyDesign.postTop)

// リンクのタップ先は保持したまま、埋め込みの親本文と引用からの購読だけを止める。
internal val LocalResolveChannelLinks = staticCompositionLocalOf { true }

private enum class TimelinePosition { Single, Parent, Reply }

private data class TimelineMenuTarget(val itemKey: String, val parentId: String? = null, val originX: Float? = null)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TimelineGroup(
    item: TimelineItem, colors: AndroidColors, showReplyContext: Boolean,
    inheritedBringIntoView: BringIntoViewSpec,
    post: @Composable (TimelineItem, Boolean, @Composable () -> Unit) -> Unit,
    row: @Composable (TimelineItem, TimelinePosition) -> Unit,
) = CompositionLocalProvider(
    LocalBringIntoViewSpec provides inheritedBringIntoView,
) {
    val reply = item.replyTo.takeIf { showReplyContext }
    if (reply != null) {
        item.repostedBy?.let {
            Box(Modifier.padding(horizontal = ReplyDesign.postInset, vertical = ReplyDesign.postBottom)) {
                post(item, true) { RepostAttribution(it, item.reposterAvatar, colors) }
            }
        }
        if (reply.post != null) {
            key(reply.post.id) {
                CompositionLocalProvider(LocalResolveChannelLinks provides false) {
                    post(reply.post, false) { row(reply.post, TimelinePosition.Parent) }
                }
            }
        } else {
            Row(Modifier.fillMaxWidth().padding(horizontal = ReplyDesign.postInset).padding(top = ReplyDesign.postTop)
                .replyConnector(colors), horizontalArrangement = Arrangement.spacedBy(ReplyDesign.postTop)) {
                Box(Modifier.size(AndroidControlSize.timelineAvatar).background(colors.inputSurface, CircleShape),
                    contentAlignment = Alignment.Center) {
                    UiGlyph(UiIcon.Reply, colors.secondary, AndroidControlSize.inlineIcon)
                }
                Box(Modifier.heightIn(min = AndroidControlSize.timelineAvatar), contentAlignment = Alignment.CenterStart) {
                    Text(androidLabel("home.postUnavailable", "投稿を表示できません"),
                        color = colors.secondary, fontSize = metadataTextSize)
                }
            }
        }
    }
    post(item, false) { row(item, if (reply == null) TimelinePosition.Single else TimelinePosition.Reply) }
}

@Composable
private fun NoticeTimer(entry: TimelineItem, reads: MessageNoticeReads, parent: Boolean = false) {
    for (id in reads.byMessage[entry.id].orEmpty()) {
        if (parent) when (reads.postKinds[id]) {
            "like" -> if (entry.reactionCount == null && entry.reactions.isEmpty()) continue
            "repost" -> if (entry.repostCount == null) continue
            "reply" -> Unit
            else -> continue
        }
        key(entry.id, id) {
            LaunchedEffect(reads.viewed, id) {
                delay(400)
                reads.viewed(listOf(id))
            }
        }
    }
}

// 親と返信は同じ LazyColumn 項目。項目全体の高さではなく、各行が見えた時間を測る。
@Composable
private fun postNoticeModifier(
    entry: TimelineItem, reads: MessageNoticeReads?, scroll: LazyListState, inset: Dp, menuOpen: Boolean, parent: Boolean,
    viewport: Rect?,
): Modifier {
    if (reads == null || reads.byMessage[entry.id].isNullOrEmpty() || entry.notice != null || entry.delivery != null) return Modifier
    var bounds by remember(entry.id) { mutableStateOf<Rect?>(null) }
    val layout = scroll.layoutInfo
    val origin = viewport?.top ?: 0f
    val top = origin + with(LocalDensity.current) { inset.toPx() }
    val bottom = origin + layout.viewportSize.height - layout.afterContentPadding
    val row = bounds
    if (!menuOpen && !scroll.isScrollInProgress && row != null && row.height > 0 && bottom > top &&
        minOf(bottom, row.bottom) - maxOf(top, row.top) >= minOf(row.height, bottom - top) - 0.5f) {
        NoticeTimer(entry, reads, parent)
    }
    return Modifier.onGloballyPositioned {
        val position = if (viewport == null) it.positionInParent() else it.positionInRoot()
        bounds = Rect(position, Size(it.size.width.toFloat(), it.size.height.toFloat()))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Timeline(
    entries: List<TimelineItem>, colors: AndroidColors, modifier: Modifier,
    dispatch: (AndroidUiAction) -> Unit, posts: Boolean = false, showReplyContext: Boolean = false,
    swipeReply: Boolean = false,
    allowThreads: Boolean = false,
    loadOlder: (() -> Unit)? = null,
    header: (@Composable () -> Unit)? = null,
    scroll: LazyListState = rememberLazyListState(),
    topContentPadding: Dp = 0.dp,
    bottomContentPadding: Dp = 0.dp,
    noticeTopInset: Dp = 0.dp,
    headerOverlayHeight: Dp = 0.dp,
    focusMessage: String? = null,
    focusIntensity: () -> Float = { 0f },
    endAnchor: Boolean = false,
    noticeReads: MessageNoticeReads? = null,
    unreadDividerModifier: Modifier = Modifier,
    footer: (@Composable () -> Unit)? = null,
    onViewport: ((List<String>, Boolean) -> Unit)? = null,
    conversationPreviews: Boolean = false,
    homeForeground: Boolean? = null,
    onVisibleHomePosts: ((List<TimelineItem>) -> Unit)? = null,
    animateRowPlacement: Boolean = false,
) {
    if (entries.isEmpty() && header == null) return
    var menuTarget by remember { mutableStateOf<TimelineMenuTarget?>(null) }
    // 行の破棄と独立して、利用者が翻訳した行だけを保持する。
    val translations = remember { androidx.compose.runtime.mutableStateMapOf<String, TranslationDisplay>() }
    fun translateAction(entry: TimelineItem): (() -> Unit)? {
        if (posts || entry.delivery != null || entry.translation == null) return null
        return { translations.getOrPut(entry.entryKey) { TranslationDisplay() }.show() }
    }
    if (translations.isNotEmpty()) {
        val byKey = remember(entries) { entries.associateBy(TimelineItem::entryKey) }
        for ((entryKey, display) in translations) key(entryKey) {
            val entry = byKey[entryKey]
            if (entry?.translation == null || entry.delivery != null || posts) {
                LaunchedEffect(Unit) { translations.remove(entryKey) }
            } else {
                display.Load(entry.translation, entry.body)
            }
        }
    }
    menuTarget?.let { selected ->
        val item = entries.firstOrNull { it.entryKey == selected.itemKey }
        val entry = if (selected.parentId == null) item else item?.replyTo?.post?.takeIf { it.id == selected.parentId }
        if (entry == null) {
            LaunchedEffect(selected) { menuTarget = null }
            return@let
        }
        val translate = translateAction(entry)
        EntryActionSheet(
            entry = entry,
            colors = colors,
            translate = translate,
            originX = selected.originX,
            dismiss = { if (menuTarget == selected) menuTarget = null },
            action = { operation, value ->
                dispatch(AndroidUiAction.ActOnEntry(entry, operation, value))
            },
            openThread = if (allowThreads) ({
                dispatch(AndroidUiAction.OpenThread(entry.id))
            }) else null,
        )
    }
    val coveredTop = with(LocalDensity.current) { (headerOverlayHeight + noticeTopInset).roundToPx() }
    var homeViewport by remember(scroll) { mutableStateOf<Rect?>(null) }
    val visibleHomePosts = remember(scroll) { androidx.compose.runtime.mutableStateMapOf<Any, TimelineItem>() }
    val visibleHomeCallback by rememberUpdatedState(onVisibleHomePosts)
    LaunchedEffect(visibleHomePosts, onVisibleHomePosts != null, homeForeground) {
        if (homeForeground == true && onVisibleHomePosts != null) {
            snapshotFlow { visibleHomePosts.values.distinct() }.collect { visibleHomeCallback?.invoke(it) }
        }
    }
    if (!showReplyContext && noticeReads != null && menuTarget == null && !scroll.isScrollInProgress) {
        val layout = scroll.layoutInfo
        val top = layout.viewportStartOffset + with(LocalDensity.current) { (headerOverlayHeight + noticeTopInset).roundToPx() }
        // The return-to-latest button overlays the bottom of unread history.
        val bottom = layout.viewportEndOffset - layout.afterContentPadding
        for (item in layout.visibleItemsInfo) {
            val entry = entries.getOrNull(item.index - (if (header == null) 0 else 1)) ?: continue
            if (entry.entryKey != item.key || entry.notice != null || entry.delivery != null || item.size <= 0 ||
                bottom <= top || minOf(bottom, item.offset + item.size) - maxOf(top, item.offset) < minOf(item.size, bottom - top)) continue
            NoticeTimer(entry, noticeReads)
        }
    }
    val lastEntry = entries.lastOrNull()?.entryKey
    val tailVisible by remember(scroll, lastEntry) {
        derivedStateOf { lastEntry != null && scroll.layoutInfo.visibleItemsInfo.lastOrNull()?.key == lastEntry }
    }
    val requestOlder by rememberUpdatedState(loadOlder)
    LaunchedEffect(tailVisible, lastEntry, loadOlder != null) {
        if (tailVisible) requestOlder?.invoke()
    }
    if (onViewport != null) {
        val entryKeys = remember(entries) { entries.mapTo(HashSet(), TimelineItem::entryKey) }
        val visibleIds by remember(scroll, entryKeys) {
            derivedStateOf(structuralEqualityPolicy()) {
                scroll.layoutInfo.visibleItemsInfo.mapNotNull { (it.key as? String)?.takeIf(entryKeys::contains) }
            }
        }
        val atTop = !scroll.canScrollBackward
        val callback by rememberUpdatedState(onViewport)
        LaunchedEffect(visibleIds, atTop) {
            if (visibleIds.isNotEmpty()) {
                delay(250)
                callback(visibleIds, atTop)
            }
        }
    }
    // 会話の既読判定は上の NoticeTimer が担当する。前面に出入りするたびに行を作り直さない。
    val postNoticeReads = noticeReads.takeIf { showReplyContext }
    val moveRows = (animateRowPlacement || homeForeground == true) && !LocalReducedMotion.current && LocalPageActive.current
    WithHeaderBringIntoView(headerOverlayHeight) { inheritedBringIntoView ->
        val viewportModifier = if (homeForeground == null) modifier else modifier.onGloballyPositioned { coordinates ->
            val origin = coordinates.positionInRoot()
            homeViewport = Rect(origin, Size(coordinates.size.width.toFloat(), coordinates.size.height.toFloat()))
        }
        LazyColumn(viewportModifier, state = scroll, contentPadding = PaddingValues(top = topContentPadding, bottom = bottomContentPadding)) {
            if (header != null) item(key = "timeline-header") { header() }
            itemsIndexed(entries, key = { _, item -> item.entryKey }) { index, item ->
                if (showReplyContext && index > 0) {
                    HorizontalDivider(Modifier.padding(horizontal = ReplyDesign.postInset), color = colors.inputBoundary)
                }
                TimelineGroup(item, colors, showReplyContext, inheritedBringIntoView,
                    post = { entry, repost, content ->
                        if (homeForeground == null) {
                            content()
                        } else {
                            val key = Triple(item.entryKey, entry.id, repost)
                            var bounds by remember(key) { mutableStateOf<Rect?>(null) }
                            val visible by remember(scroll, key, coveredTop, homeForeground) {
                                derivedStateOf {
                                    val viewport = homeViewport
                                    homeForeground && viewport != null && bounds?.let { row ->
                                        row.bottom > viewport.top + coveredTop &&
                                            row.top < viewport.bottom - scroll.layoutInfo.afterContentPadding
                                    } == true
                                }
                            }
                            if (visible && onVisibleHomePosts != null) {
                                DisposableEffect(key, entry) {
                                    visibleHomePosts[key] = entry
                                    onDispose { visibleHomePosts.remove(key) }
                                }
                            }
                            Box(Modifier.fillMaxWidth().onGloballyPositioned { coordinates ->
                                bounds = Rect(coordinates.positionInRoot(),
                                    Size(coordinates.size.width.toFloat(), coordinates.size.height.toFloat()))
                            }) {
                                CompositionLocalProvider(LocalHomeRowVisible provides visible) { content() }
                            }
                        }
                    }) { entry, position ->
                    val parent = position == TimelinePosition.Parent
                    val connected = position == TimelinePosition.Reply
                    val replyLabel = if (connected) {
                        val author = item.replyTo?.post?.author
                        if (author == null) androidLabel("home.reply", "返信")
                        else androidLabel("home.replyTo", "${author}さんに返信", "name" to author)
                    } else null
                    val motionOrigin = rememberNavigationMotionOrigin()
                    fun showMenu(x: Float?) {
                        menuTarget = TimelineMenuTarget(item.entryKey, entry.id.takeIf { parent }, x ?: motionOrigin.screenBounds()?.center?.x)
                    }
                    val openMenu = { showMenu(null) }
                    val continuesGroup = allowThreads && entry.continuesGroup
                    val edited = allowThreads && entry.edited
                    val confirmed = entry.delivery == null
                    val translation = entry.translation.takeIf { confirmed && !posts }
                    val translate = translateAction(entry)
                    val sending = entry.delivery == EntryDelivery.Sending
                    val awaitingSync = entry.delivery == EntryDelivery.AwaitingSync
                    val sentLabel = if (awaitingSync) androidLabel("android.message.sent", "送信済み") else null
                    val deliveryLabel = if (sending) androidLabel("android.message.sending", "送信中") else sentLabel
                    val showAddReaction = confirmed && !posts && entry.canReact && entry.reactions.isNotEmpty()
                    entry.dateDivider?.let { ConversationDivider(it, colors) }
                    entry.unreadDivider?.let { ConversationDivider(it, colors, unread = true, labelModifier = unreadDividerModifier) }
                    Column(
                        (if (moveRows) selectionPlacement(false) else Modifier)
                            .fillMaxWidth().then(motionOrigin.modifier).testTag("timeline-entry-${entry.id}")
                            .then(if (showReplyContext) postNoticeModifier(entry, postNoticeReads, scroll,
                                headerOverlayHeight + noticeTopInset, menuTarget != null, parent, homeViewport) else Modifier)
                            .then(if (replyLabel != null) Modifier.semantics { stateDescription = replyLabel } else Modifier)
                            .then(if (deliveryLabel != null) Modifier.semantics { stateDescription = deliveryLabel } else Modifier)
                            .then(if (entry.mentionsCurrentUser || entry.id == focusMessage) Modifier.drawBehind {
                                val accentWidth = 3.dp.toPx()
                                val start = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) 0f
                                    else size.width - accentWidth
                                val focus = if (entry.id == focusMessage) focusIntensity() else 0f
                                if (entry.mentionsCurrentUser) drawRoundRect(colors.messageMentionBackground,
                                    cornerRadius = CornerRadius(8.dp.toPx()))
                                if (focus > 0f) drawRoundRect(colors.messageTarget.copy(alpha = .16f * focus),
                                    cornerRadius = CornerRadius(8.dp.toPx()))
                                val stripe = if (entry.mentionsCurrentUser) colors.messageMention else colors.messageTarget.copy(alpha = focus)
                                drawRect(stripe, topLeft = Offset(start, 0f), size = Size(accentWidth, size.height))
                            } else Modifier)
                            .then(if (!confirmed) Modifier else if (posts) Modifier.combinedClickable(
                                onClick = { motionOrigin.dispatch(AndroidUiAction.OpenPost(entry.id), dispatch) },
                                onLongClick = openMenu,
                            ) else conversationGestures(
                                open = if (allowThreads) ({ motionOrigin.dispatch(AndroidUiAction.OpenThread(entry.id), dispatch) }) else null,
                                menu = openMenu,
                                swipeReply = swipeReply, translate = translate,
                                keyboardFocusColor = colors.foreground,
                            ))
                            .padding(horizontal = ReplyDesign.postInset)
                            .padding(top = if (connected) 0.dp else if (continuesGroup) ReplyDesign.postBottom else ReplyDesign.postTop,
                                bottom = if (parent) 0.dp else if (posts || continuesGroup) ReplyDesign.postBottom else ReplyDesign.postTop),
                    ) {
                        entry.divider?.let { EncryptionDivider(it, colors) }
                        if (!connected) entry.repostedBy?.let { RepostAttribution(it, entry.reposterAvatar, colors) }
                        val openProfile = entry.postAuthor.takeIf { posts }?.let { author ->
                            { dispatch(AndroidUiAction.OpenProfile(author)) }
                        }
                        Row(
                            modifier = if (parent) Modifier.replyConnector(colors) else if (confirmed || awaitingSync) Modifier else Modifier.drawWithCache {
                                val paint = Paint().apply {
                                    alpha = .62f
                                    colorFilter = ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0f) })
                                }
                                val bounds = Rect(Offset.Zero, size)
                                onDrawWithContent {
                                    drawIntoCanvas { canvas -> canvas.withSaveLayer(bounds, paint) { drawContent() } }
                                }
                            },
                            horizontalArrangement = Arrangement.spacedBy(if (entry.postAuthor != null && posts) 0.dp else 12.dp),
                        ) {
                            if (continuesGroup) Spacer(Modifier.width(AndroidControlSize.timelineAvatar))
                            else TimelineAvatar(entry.author, entry.avatar, colors, openProfile = openProfile)
                            MessageContent(Modifier.weight(1f), allowThreads) {
                                if (posts && entry.postHeader != null) {
                                    PostHeader(entry.author, entry.postHeader, colors, openProfile)
                                } else if (!continuesGroup || edited) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (!continuesGroup) {
                                        Text(entry.author, color = colors.foreground, fontWeight = AndroidWeights.entryAuthor, fontSize = entryTextSize)
                                    }
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(entry.time, color = colors.secondary, fontSize = metadataTextSize)
                                        if (edited) {
                                            val label = androidLabel("messages.edited", "編集済み")
                                            Box(Modifier.semantics { contentDescription = label }) {
                                                UiGlyph(UiIcon.Create, colors.secondary, AndroidControlSize.metadataIcon)
                                            }
                                        }
                                    }
                                }
                                if (entry.marks.isNotEmpty()) {
                                    EntryMarks(entry.marks, colors)
                                }
                                entry.notice?.let {
                                    Text(it, Modifier.testTag("entry-notice-${entry.id}"), color = colors.secondary,
                                        fontSize = entryTextSize, fontStyle = androidx.compose.ui.text.font.FontStyle.Italic)
                                }
                                if (!entry.richContent.hidesBody && entry.body.isNotBlank()) {
                                    EntryBody(entry.body, colors.foreground, entryTextSize, entry.emoji,
                                        mentionColors = colors, allowedMentions = entry.allowedMentions,
                                        remoteHost = entry.remoteHost)
                                }
                                if (translation != null && translate != null) {
                                    TranslationBelowBody(entry, translation, translations[entry.entryKey], translate, colors)
                                }
                                entry.mcpAppName?.let { app ->
                                    Text(
                                        androidLabel("messages.mcpPostedBy", "${app}から投稿されました", "app" to app),
                                        color = colors.secondary,
                                        fontSize = metadataTextSize,
                                    )
                                }
                                if (entry.hasEmbeddedContent()) {
                                    TimelineEmbeddedContent(entry, colors, posts, confirmed,
                                        scroll.takeIf { conversationPreviews }, openMenu, dispatch)
                                }
                                if (entry.reactions.isNotEmpty()) {
                                    TimelineReactions(entry, colors, showAdd = showAddReaction, dispatch = dispatch)
                                }
                                if (allowThreads && confirmed && entry.replyCount > 0) {
                                    ReplyCountButton(entry, colors, menu = openMenu) {
                                        motionOrigin.dispatch(AndroidUiAction.OpenThread(entry.id), dispatch)
                                    }
                                }
                                if (posts) PostActions(entry, colors, dispatch, onReply = {
                                    motionOrigin.dispatch(AndroidUiAction.ReplyToPost(entry.id), dispatch)
                                }, onMore = ::showMenu)
                                entry.operationStatus.forEach { (operation, status) ->
                                    val name = when (operation) {
                                        EntryOperation.React -> androidLabel("home.react", "リアクション")
                                        EntryOperation.Delete -> androidLabel("messages.delete", "削除")
                                        else -> androidLabel("home.repost", "リノート")
                                    }
                                    val label = when (status) {
                                        EntryOperationStatus.Sending -> androidLabel("android.entry.operationSending", "${name}を反映中…", "name" to name)
                                        EntryOperationStatus.Offline -> androidLabel("android.entry.operationOffline", "${name}を変更するには接続してください", "name" to name)
                                        EntryOperationStatus.Denied -> androidLabel("android.entry.operationDenied", "${name}の権限がありません", "name" to name)
                                        EntryOperationStatus.Failed -> androidLabel("android.entry.operationFailed", "${name}に失敗しました", "name" to name)
                                    }
                                    Text(label, color = colors.secondary, fontSize = 13.sp,
                                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                                }
                            }
                        }
                        if (sentLabel != null) {
                            Text(sentLabel, color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { hideFromAccessibility() })
                        } else if (sending && entry.retryDelivery != null) {
                            Text(androidLabel("android.message.deliveryUnknown", "届いたかを確認できませんでした"), color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                            TextAction(androidLabel("android.message.recheckDelivery", "確認し直す"), colors, icon = UiIcon.Refresh, click = entry.retryDelivery)
                        } else if (entry.delivery == EntryDelivery.Failed) {
                            Text(androidLabel("android.message.unconfirmed", "送信を確認できませんでした"), color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                            entry.recoverDraft?.let { restore ->
                                TextAction(androidLabel("android.message.restoreDraft", "下書きに戻す"), colors, icon = UiIcon.Create, click = restore)
                            }
                        }
                    }
                }
            }
            if (footer != null) item { footer() }
            // Anchor below the last row so even a row taller than the viewport starts at the end.
            if (endAnchor) item(ConversationEndKey) {}
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun WithHeaderBringIntoView(headerOverlayHeight: Dp, content: @Composable (BringIntoViewSpec) -> Unit) {
    val inheritedBringIntoView = LocalBringIntoViewSpec.current
    val overlayPixels = with(LocalDensity.current) { headerOverlayHeight.toPx() }
    val bringIntoView = remember(inheritedBringIntoView, overlayPixels) {
        object : BringIntoViewSpec by inheritedBringIntoView {
            override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float {
                val covered = overlayPixels.coerceAtMost(containerSize)
                if (offset >= 0 && offset < covered && size >= containerSize - covered) {
                    return offset - covered
                }
                return inheritedBringIntoView.calculateScrollDistance(offset - covered, size, containerSize - covered)
            }
        }
    }
    CompositionLocalProvider(LocalBringIntoViewSpec provides bringIntoView) { content(inheritedBringIntoView) }
}

// 本文だけの行では、添付や転送の操作、リンクの監視に使う構成を作らない。
private fun TimelineItem.hasEmbeddedContent() = richContent.blocks.isNotEmpty() || attachments.isNotEmpty() ||
    media.isNotEmpty() || quote != null || forwardedIds.isNotEmpty() || channelLinks.isNotEmpty() ||
    postLinks.isNotEmpty() || link != null || linkCard != null

@Composable
private fun TimelineEmbeddedContent(
    entry: TimelineItem, colors: AndroidColors, posts: Boolean, confirmed: Boolean,
    conversationScroll: LazyListState?, openMenu: () -> Unit, dispatch: (AndroidUiAction) -> Unit,
) {
    EntryBlocks(entry.richContent.blocks, colors, entryTextSize, entry.emoji)
    entry.attachments.forEach { (id, name) ->
        TimelineAttachmentRow(
            name, colors, confirmed,
            size = entry.attachmentSizes[id]?.takeIf { it.toLongOrNull() != null }?.let(::attachmentSize),
            sensitive = id in entry.sensitiveAttachments,
            preview = { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.AttachmentPreview, id)) },
            download = { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Attachment, id)) },
        )
    }
    TimelineMediaGroup(entry.media, colors, apub = posts) { media ->
        if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Media, media.key))
    }
    entry.quote?.let { quote ->
        TimelineQuoteCard(quote, colors,
            open = { if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote)) },
            openMedia = {
                if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Media, it.key, quotedMedia = true))
            })
    }
    val forwardedMessage = if (entry.forwardedIds.isEmpty()) null else LocalForwardedMessage.current
    entry.forwardedIds.forEach { id ->
        key(id) {
            if (forwardedMessage == null) {
                ForwardNotice(androidLabel("channelLink.loadFailed", "リンク先を読み込めませんでした"), colors)
            } else {
                forwardedMessage(id, colors, if (confirmed) { openMenu } else null)
            }
        }
    }
    entry.channelLinks.forEach { url ->
        ChannelLinkCard(url, colors, menu = { if (confirmed) openMenu() })
    }
    entry.postLinks.forEach { (url, id) ->
        val origin = rememberNavigationMotionOrigin()
        Box(origin.modifier) {
            PostLinkCard(url, id, colors) { origin.dispatch(AndroidUiAction.OpenPost(id), dispatch) }
        }
    }
    EntryLinkPreview(entry, colors, conversationScroll) { url ->
        dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Link, url))
    }
}

private enum class MessagePart { Card, Replies }

internal fun Modifier.entryCardSpacing() =
    layoutId(MessagePart.Card).padding(vertical = AndroidControlSize.entryCardVerticalInset)

// カードが実際に表示されたときだけ、末尾の余白を返信ボタンのタップ領域に含める。
// 読み込み中や非表示のリンクをデータだけで判定しない。
@Composable
private fun MessageContent(modifier: Modifier, allowThreads: Boolean, content: @Composable () -> Unit) {
    if (!allowThreads) {
        Column(modifier) { content() }
        return
    }
    Layout(content = content, modifier = modifier) { children, constraints ->
        val inset = AndroidControlSize.entryCardVerticalInset.roundToPx()
        val childConstraints = constraints.copy(minWidth = 0, minHeight = 0)
        var height = 0
        var previousCard = false
        val tops = IntArray(children.size)
        val items = children.mapIndexed { index, child ->
            val item = child.measure(childConstraints)
            if (previousCard && child.layoutId == MessagePart.Replies) height -= inset
            tops[index] = height
            height += item.height
            if (item.height > 0) previousCard = child.layoutId == MessagePart.Card
            item
        }
        layout(constraints.maxWidth, height) {
            items.forEachIndexed { index, item -> item.placeRelative(0, tops[index]) }
        }
    }
}

@Composable
internal fun TimelineAttachmentRow(
    name: String,
    colors: AndroidColors,
    enabled: Boolean,
    preview: () -> Unit,
    download: () -> Unit,
    /** 「1.5 MB」のような大きさ。分からないときは出さない。 */
    size: String? = null,
    /** センシティブ指定の添付。名前を隠し、最初のタップで覆いを外すまで開かない。 */
    sensitive: Boolean = false,
) {
    var revealed by remember(name, sensitive) { mutableStateOf(false) }
    val hidden = sensitive && !revealed
    val showLabel = androidLabel("attachments.showSensitiveFile", "センシティブな添付を表示")
    Row(
        Modifier.fillMaxWidth().entryCardSpacing().entryCardSurface(colors),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f).heightIn(min = AndroidControlSize.target)
                .clickable(enabled = enabled, role = Role.Button,
                    onClickLabel = if (hidden) showLabel else androidLabel("attachments.preview", "$name をプレビュー", "name" to name),
                    onClick = { if (hidden) revealed = true else preview() })
                .padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            UiGlyph(UiIcon.Attach, colors.secondary, AndroidControlSize.inlineIcon)
            Column(Modifier.weight(1f)) {
                Text(if (hidden) showLabel else name, color = colors.foreground, fontSize = entryTextSize,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                size?.takeUnless { hidden }?.let {
                    Text(it, Modifier.testTag("timeline-attachment-size"), color = colors.secondary, fontSize = metadataTextSize,
                        maxLines = 1)
                }
            }
        }
        UiIconButton(UiIcon.Download,
            if (hidden) androidLabel("attachments.downloadShort", "ダウンロード")
            else androidLabel("attachments.download", "$name をダウンロード", "name" to name),
            colors.secondary, download, enabled = enabled && !hidden)
    }
}

@Composable
private fun ReplyCountButton(entry: TimelineItem, colors: AndroidColors, menu: () -> Unit, open: () -> Unit) {
    val count = entry.replyCount.toString()
    val label = androidLabel("threads.openWithCount", "$count 件の返信（スレッドを開く）", "count" to count)
    val interactions = remember { MutableInteractionSource() }
    Row(
        Modifier.fillMaxWidth().layoutId(MessagePart.Replies)
            .semantics { contentDescription = label }
            // 余白もタップできるようにし、波紋だけを内側の角丸に収める。
            .combinedClickable(
                interactionSource = interactions, indication = null, role = Role.Button,
                onLongClickLabel = androidLabel("android.message.actions", "メッセージの操作"),
                onLongClick = menu, onClick = open,
            )
            .padding(vertical = ReplyDesign.gap)
            .heightIn(min = ReplyDesign.countMinHeight)
            .clip(ReplyDesign.countShape)
            .indication(interactions, LocalIndication.current)
            .padding(horizontal = AndroidControlSize.compactTextInset, vertical = AndroidControlSize.compactTextVerticalInset),
        horizontalArrangement = Arrangement.spacedBy(ReplyDesign.gap),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (entry.replyParticipants.isNotEmpty()) {
            val cached = LocalCachedTimelineImage.current
            val initialSize = with(LocalDensity.current) { ReplyDesign.participantInitial.toSp() }
            Row(horizontalArrangement = Arrangement.spacedBy(ReplyDesign.participantGap)) {
                entry.replyParticipants.take(minOf(entry.replyCount, ReplyDesign.maxParticipants)).forEach { person ->
                    // 返信件数のために画像を取得しない。キャッシュにないときは頭文字を使う。
                    val image = person.avatar?.let { cached(TimelineMedia(it, "", TimelineMediaKind.Image, url = it)) }
                    UserAvatar(person.name, image, Modifier.size(ReplyDesign.participantSize),
                        colors.quietSurface, colors.foreground, initialSize, AndroidWeights.emphasis)
                }
            }
        }
        Text(
            androidLabel("threads.replyCount", "$count 件の返信", "count" to count),
            modifier = Modifier.weight(1f),
            color = colors.link, fontSize = ReplyDesign.countTextSize, fontWeight = AndroidWeights.emphasis,
        )
        UiGlyph(UiIcon.Next, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
    }
}

@Composable
private fun PostActions(
    entry: TimelineItem,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    onReply: () -> Unit,
    onMore: (Float?) -> Unit,
) {
    var choosingRenote by remember(entry.id, entry.canQuoteRenote) { mutableStateOf(false) }
    val renoteOrigin = rememberMotionOrigin()
    val menuOrigin = rememberMotionOrigin()
    if (choosingRenote) {
        RenoteSheet(entry, colors, dismiss = { choosingRenote = false }, originX = renoteOrigin.screenBounds()?.center?.x) { operation ->
            dispatch(AndroidUiAction.ActOnEntry(entry, operation))
        }
    }
    Layout(
        modifier = Modifier.fillMaxWidth().height(AndroidControlSize.postToolbarHeight),
        content = {
            val canReply = !entry.readOnlyPost && entry.delivery == null && entry.postHeader?.audience != null
            UiIconButton(UiIcon.Reply, androidLabel("home.reply", "返信"), colors.secondary.copy(alpha = if (canReply) 1f else .38f),
                onReply, enabled = canReply,
                iconSize = AndroidControlSize.postToolbarIcon)
            UiIconButton(UiIcon.Repost, if (entry.reposted == true) androidLabel("home.undoRepost", "リノートを取り消す") else androidLabel("home.repost", "リノート"),
                if (entry.reposted == true) colors.renote else colors.secondary.copy(alpha = if (entry.canRepost) 1f else .38f),
                { if (entry.canQuoteRenote) choosingRenote = true else dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Repost)) },
                enabled = entry.canRepost && entry.operationStatus[EntryOperation.Repost] != EntryOperationStatus.Sending,
                modifier = renoteOrigin.modifier, iconSize = AndroidControlSize.postToolbarIcon,
                count = entry.repostCount)
            UiIconButton(UiIcon.AddReaction, androidLabel("reactions.add", "リアクションを追加"),
                colors.secondary.copy(alpha = if (entry.canReact) 1f else .38f),
                { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.React)) },
                enabled = entry.canReact && entry.operationStatus[EntryOperation.React] != EntryOperationStatus.Sending,
                iconSize = AndroidControlSize.postToolbarIcon,
                count = entry.reactionCount)
            UiIconButton(UiIcon.More, androidLabel("android.post.moreActions", "その他の投稿操作"), colors.secondary,
                { onMore(menuOrigin.screenBounds()?.center?.x) }, enabled = entry.delivery == null,
                modifier = menuOrigin.modifier, iconSize = AndroidControlSize.postToolbarIcon)
        },
    ) { buttons, constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val edgeWidth = AndroidControlSize.postToolbarHeight.roundToPx().coerceAtMost(width / 4)
        val spacing = (width - edgeWidth).toFloat() / buttons.lastIndex
        val placeables = buttons.mapIndexed { index, button ->
            val hasCount = when (index) {
                1 -> entry.repostCount != null
                2 -> entry.reactionCount != null
                else -> false
            }
            val buttonWidth = if (hasCount) spacing.toInt() else edgeWidth
            button.measure(Constraints.fixed(buttonWidth, height))
        }
        layout(width, height) {
            placeables.forEachIndexed { index, button ->
                val center = edgeWidth / 2f + spacing * index
                button.placeRelative((center - button.width / 2f).roundToInt(), 0)
            }
        }
    }
}

@Composable
internal fun swipeReplyGesture(open: (() -> Unit)?): Modifier {
    if (open == null) return Modifier
    val currentOpen by rememberUpdatedState(open)
    val haptics = LocalHapticFeedback.current
    val reduced = LocalReducedMotion.current
    val insets = WindowInsets.systemGestures
    val density = LocalDensity.current
    val direction = androidx.compose.ui.platform.LocalLayoutDirection.current
    var drag by remember { mutableFloatStateOf(0f) }
    return Modifier.pointerInput(haptics, reduced, direction, insets) {
        val threshold = ReplyDesign.swipeThreshold.toPx()
        val limit = ReplyDesign.maxSwipe.toPx()
        val reserve = SelectionTrackDesign.backEdge.toPx()
        coroutineScope {
            var returning: Job? = null
            try {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    if (down.position.x < maxOf(reserve, insets.getLeft(density, direction).toFloat()) ||
                        size.width - down.position.x < maxOf(reserve, insets.getRight(density, direction).toFloat())) {
                        return@awaitEachGesture
                    }
                    // 途中でつかみ直した場合も、確定には今回の指の移動量だけを使う。
                    var distance = 0f
                    fun move(delta: Float) {
                        distance = (distance + delta).coerceIn(-limit, 0f)
                        drag = (drag + delta).coerceIn(-limit, 0f)
                    }
                    val start = awaitHorizontalTouchSlopOrCancellation(down.id) { change, overSlop ->
                        returning?.cancel()
                        change.consume()
                        move(overSlop)
                    } ?: return@awaitEachGesture
                    val released = horizontalDrag(start.id) { change ->
                        move(change.positionChange().x)
                        change.consume()
                    }
                    if (reduced) drag = 0f
                    else if (drag != 0f) returning = launch {
                        animate(drag, 0f, animationSpec = tween(BackMotion.cancelMillis, easing = LinearOutSlowInEasing)) { x, _ ->
                            drag = x
                        }
                    }
                    if (released && distance <= -threshold) {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        currentOpen()
                    }
                }
            } finally {
                drag = 0f
            }
        }
    }.graphicsLayer { translationX = drag }
}

/** スクロール開始時は押下を出さず、短いタップは実際に開ける行だけ解放時に表示する。 */
internal suspend fun MutableInteractionSource.conversationPress(
    position: Offset, tapEnabled: Boolean, delayMillis: Long, awaitRelease: suspend () -> Boolean,
) = coroutineScope {
    val press = PressInteraction.Press(position)
    var shown = false
    val pending = launch {
        delay(delayMillis)
        shown = tryEmit(press)
    }
    var released = false
    try {
        released = awaitRelease()
    } finally {
        pending.cancel()
        if (!shown && released && tapEnabled) shown = tryEmit(press)
        if (shown) tryEmit(if (released) PressInteraction.Release(press) else PressInteraction.Cancel(press))
    }
}

@Composable
private fun conversationGestures(
    open: (() -> Unit)?, menu: () -> Unit, swipeReply: Boolean, keyboardFocusColor: Color?, translate: (() -> Unit)? = null,
): Modifier {
    val interactions = remember { MutableInteractionSource() }
    val currentOpen by rememberUpdatedState(open)
    val currentMenu by rememberUpdatedState(menu)
    val haptics = LocalHapticFeedback.current
    val openThreadLabel = if (open != null) androidLabel("threads.open", "スレッドを開く") else null
    val translateLabel = if (translate != null) androidLabel("translation.translateMessage", "翻訳") else null
    val messageActionsLabel = androidLabel("android.message.actions", "メッセージの操作")
    var keyboardFocused by remember { mutableStateOf(false) }
    return swipeReplyGesture(if (swipeReply) open else null)
        .then(if (keyboardFocusColor == null) Modifier else Modifier
            .then(if (keyboardFocused) Modifier.border(2.dp, keyboardFocusColor, RoundedCornerShape(8.dp)) else Modifier)
            .onFocusChanged { keyboardFocused = it.isFocused }
            .onKeyEvent { event ->
                val activatesMenu = when (event.key) {
                    Key.Enter, Key.NumPadEnter, Key.Spacebar, Key.DirectionCenter -> true
                    else -> false
                }
                if (!keyboardFocused || !activatesMenu) return@onKeyEvent false
                if (event.type == KeyEventType.KeyUp) currentMenu()
                true
            }
            .focusable())
        // 本文リンクの読み上げと既存のキー操作を保ち、子が消費しなかったタッチだけを扱う。
        .indication(interactions, LocalIndication.current)
        .pointerInput(Unit) {
            // スクロールやスワイプ返信の判定後も残った移動で、内側のタップと波紋を取り消す。
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                while (true) {
                    val change = awaitPointerEvent(PointerEventPass.Final).changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) break
                    if ((change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                        change.consume()
                        break
                    }
                }
            }
        }
        .pointerInput(haptics) {
            detectTapGestures(
                onPress = { position ->
                    val tapEnabled = currentOpen != null
                    val timeout = if (tapEnabled) android.view.ViewConfiguration.getTapTimeout().toLong()
                        else viewConfiguration.longPressTimeoutMillis
                    interactions.conversationPress(position, tapEnabled, timeout) { tryAwaitRelease() }
                },
                onTap = { currentOpen?.invoke() },
                onLongPress = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    currentMenu()
                },
            )
        }
        .semantics {
            customActions = buildList {
                if (openThreadLabel != null) add(CustomAccessibilityAction(openThreadLabel) {
                    currentOpen?.invoke()
                    true
                })
                if (translateLabel != null && translate != null) add(CustomAccessibilityAction(translateLabel) { translate(); true })
                add(CustomAccessibilityAction(messageActionsLabel) {
                    currentMenu()
                    true
                })
            }
        }
}

@Composable
private fun ConversationDivider(
    label: String,
    colors: AndroidColors,
    unread: Boolean = false,
    labelModifier: Modifier = Modifier,
) {
    val line = if (unread) colors.unread else colors.inputBoundary
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(Modifier.weight(1f), color = line)
        Text(label, labelModifier, color = if (unread) colors.unread else colors.secondary,
            fontSize = 12.sp, fontWeight = AndroidWeights.emphasis)
        HorizontalDivider(if (unread) Modifier.width(24.dp) else Modifier.weight(1f), color = line)
    }
}

/** 暗号化に切り替えた境目（Web の `MessageList` の区切り）。上は平文、下は暗号化したメッセージ。 */
@Composable
private fun EncryptionDivider(label: String, colors: AndroidColors) {
    Row(
        Modifier.fillMaxWidth().padding(bottom = 8.dp).semantics(mergeDescendants = true) { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(colors.inputBoundary))
        UiGlyph(UiIcon.Lock, colors.secondary, iconSize = 12.dp)
        Text(label, color = colors.secondary, fontSize = 12.sp, fontWeight = AndroidWeights.label)
        Box(Modifier.width(24.dp).height(1.dp).background(colors.inputBoundary))
    }
}

/** 送信者の確かさや版の警告、暗号化されていない行の印（Web の `MessageRow` のバッジ）。 */
@Composable
private fun EntryMarks(marks: List<String>, colors: AndroidColors) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        marks.forEach { mark ->
            Row(
                Modifier.background(colors.quietSurface, CircleShape).padding(horizontal = 8.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UiGlyph(UiIcon.Lock, colors.secondary, iconSize = 12.dp)
                Text(mark, color = colors.secondary, fontSize = 12.sp)
            }
        }
    }
}

/** バーをヘッダーの計測から外し、読み込み中も直下の表示位置を保つ。 */
@Composable
fun LoadingHeader(
    loading: Boolean,
    color: Color,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(modifier) {
        Column(content = content)
        if (loading) {
            Box(Modifier.matchParentSize(), contentAlignment = Alignment.BottomCenter) {
                LoadingBar(color)
            }
        }
    }
}

@Composable
fun LoadingBar(color: Color, modifier: Modifier = Modifier) {
    val label = androidLabel("common.loading", "読み込み中")
    LinearProgressIndicator(modifier.fillMaxWidth().semantics { contentDescription = label }, color = color)
}
