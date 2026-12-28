package zoo.android.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.runtime.State
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.key.key
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

@Composable
private fun rememberFeedOffset(timeline: String?, reducedMotion: Boolean): State<Float> {
    var previous by remember { mutableStateOf(timeline) }
    val direction = if (androidx.compose.ui.platform.LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
    val offset = remember(timeline, reducedMotion) {
        val from = homeTimelineIds.indexOf(previous)
        val to = homeTimelineIds.indexOf(timeline)
        // キャッシュ済みの一覧は直ちに描画し、取得や位置の復元をアニメーションに依存させない。
        Animatable(if (!reducedMotion && from >= 0 && to >= 0 && from != to)
            direction * (to - from).compareTo(0) * BackMotion.feedTravelFraction else 0f)
    }
    SideEffect { previous = timeline }
    LaunchedEffect(offset) {
        if (offset.value != 0f) offset.animateTo(0f, tween(SelectionTrackDesign.motionMillis, easing = LinearOutSlowInEasing))
    }
    return offset.asState()
}

@Composable
fun HomePage(
    screen: AndroidScreen.Home,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
    scroll: LazyListState = rememberLazyListState(),
    headerState: CollapsingHeaderState? = null,
    foreground: Boolean = true,
    reducedMotion: Boolean = false,
) {
    val selectTimeline: (String) -> Unit = { id ->
        if (id != screen.timeline) dispatch(AndroidUiAction.SelectTimeline(id))
    }
    val feedOffset = rememberFeedOffset(screen.timeline, reducedMotion)
    var newNotesAnchor by remember(scroll, screen.timeline) { mutableStateOf<Pair<Any, Int>?>(null) }
    var previousPostKeys by remember(scroll, screen.timeline) { mutableStateOf<Set<String>>(emptySet()) }
    val canScrollToNewNotes by rememberUpdatedState(screen.newNoteCount > 0 && !screen.loadingNewNotes)
    val entries by rememberUpdatedState(screen.posts)
    fun visibleAnchor(keys: Set<String>): Pair<Any, Int>? =
        scroll.layoutInfo.visibleItemsInfo.firstOrNull { it.key in keys }?.let { it.key to -it.offset }

    fun requestNewNotes() {
        previousPostKeys = entries.map(TimelineItem::entryKey).toSet()
        newNotesAnchor = visibleAnchor(previousPostKeys)
        dispatch(AndroidUiAction.ScrollToNewNotes)
    }
    val requestLatestNewNotes by rememberUpdatedState(::requestNewNotes)
    var requestedNewNotes by remember(scroll, screen.timeline) { mutableStateOf(false) }
    LaunchedEffect(scroll, screen.timeline) {
        snapshotFlow { scroll.isScrollInProgress }.collect { scrolling ->
            if (!scrolling) requestedNewNotes = false
        }
    }
    val newerScroll = remember(scroll, screen.timeline) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && consumed.y + available.y > 0f &&
                    !scroll.canScrollBackward && canScrollToNewNotes && !requestedNewNotes
                ) {
                    requestedNewNotes = true
                    requestLatestNewNotes()
                }
                return Offset.Zero
            }
        }
    }
    val showError = screen.posts.isNotEmpty() && screen.loadFailed && screen.online
    val hasListHeader = sessionActions != null || showError
    SideEffect {
        if (previousPostKeys.isNotEmpty() && screen.newNoteCount == 0) {
            val anchor = visibleAnchor(previousPostKeys) ?: newNotesAnchor
            if (anchor != null) {
                val index = screen.posts.indexOfFirst { it.entryKey == anchor.first }
                if (index >= 0) scroll.requestScrollToItem(index + if (hasListHeader) 1 else 0, anchor.second)
            }
            previousPostKeys = emptySet()
            newNotesAnchor = null
        }
    }
    val drawScope = rememberCoroutineScope()
    CollapsingHeader(forceVisible = screen.posts.isEmpty(), sharedState = headerState, header = {
        HomeControls(screen.timeline, screen.openZap, colors, selectTimeline, dispatch)
    }) { headerHeight, headerVisible ->
        val density = LocalDensity.current
        val visibleHeaderHeight = if (headerVisible) headerHeight else 0.dp
        // ボタンはフィードを切り替えても同じ位置に残る。再計測前も覆われた行を既読にしない。
        var newNotesHeight by remember { mutableStateOf(0.dp) }
        Box(Modifier.fillMaxSize().nestedScroll(newerScroll).drawWithContent {
            drawContent()
            screen.onCachedMediaDrawn?.let { onDrawn -> drawScope.launch { onDrawn() } }
        }) {
            val feedSwipe = screen.timeline?.let { Modifier.swipeSelection(homeTimelineIds, it, selectTimeline) } ?: Modifier
            Box(Modifier.fillMaxSize().clipToBounds().then(feedSwipe).testTag("home-timeline")) {
                key(screen.timeline) {
                    Timeline(
                        screen.posts, colors, Modifier.fillMaxSize().graphicsLayer { translationX = size.width * feedOffset.value }, dispatch,
                        posts = true, showReplyContext = true,
                        noticeReads = screen.noticeReads,
                        noticeTopInset = if (screen.newNoteCount > 0) newNotesHeight else 0.dp,
                        topContentPadding = headerHeight,
                        headerOverlayHeight = visibleHeaderHeight,
                        homeForeground = foreground,
                        onVisibleHomePosts = screen.onVisiblePosts,
                        loadOlder = if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderPosts) } } else null,
                        scroll = if (screen.posts.isEmpty()) rememberLazyListState() else scroll,
                        header = if (!hasListHeader) null else ({
                            Column {
                                sessionActions?.invoke()
                                if (showError) {
                                    TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryTimeline) }
                                }
                            }
                        }),
                    )
                }
            }
            if (screen.newNoteCount > 0) {
                if (screen.loadingNewNotes) {
                    LoadingBar(colors.accent, Modifier.align(Alignment.TopCenter).padding(top = visibleHeaderHeight))
                }
                Column(Modifier.align(Alignment.TopCenter).padding(top = visibleHeaderHeight)
                    .onSizeChanged { newNotesHeight = with(density) { it.height.toDp() } },
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    if (screen.newNotesError) {
                        Column(Modifier.background(colors.background)) {
                            TimelineLoadError(colors, ::requestNewNotes)
                        }
                    }
                    ConversationJumpButton(androidLabel("home.newPosts", "新しい投稿を見る（${screen.newNoteCount}件）",
                        "count" to screen.newNoteCount.toString()), colors) {
                        previousPostKeys = emptySet()
                        newNotesAnchor = null
                        dispatch(AndroidUiAction.ShowNewNotes)
                        scroll.requestScrollToItem(0)
                    }
                }
            }
            if (screen.posts.isEmpty()) {
                Column(Modifier.align(Alignment.Center).padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    when {
                        !screen.online -> Text(androidLabel("offline.bannerTitle", "オフラインです"), color = colors.secondary)
                        screen.loadFailed -> TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryTimeline) }
                    }
                }
            }
            Box(Modifier.align(Alignment.BottomEnd).padding(16.dp)) {
                UiIconButton(UiIcon.Create, androidLabel("android.post.new", "新しい投稿"), Color.Black,
                    action = { dispatch(AndroidUiAction.ComposePost) }, fill = colors.accent)
            }
        }
    }
}

@Composable
fun ColumnScope.BubblePage(
    screen: AndroidScreen.Bubble,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
) {
    TopPageHeader(androidLabel("bubbleChat.title", "Bubble"), colors) {
        if (screen.participants.isNotEmpty()) UiIconButton(UiIcon.Bubble, androidLabel("bubbleChat.participants", "参加者"), colors.foreground,
            { dispatch(AndroidUiAction.OpenSetting("bubble-participants")) })
    }
    sessionActions?.invoke()
    Text(androidLabel("android.bubble.description", "入力中の内容がリアルタイムに表示されます"), Modifier.padding(16.dp),
        color = colors.secondary, fontSize = 13.sp)
    // 入力途中の URL は展開しない。#チャンネル は同期済みの一覧だけで解決する。
    CompositionLocalProvider(LocalChannelLinks provides null) {
        TimelineWithInput(screen.entries, screen.input, colors, dispatch)
    }
}
