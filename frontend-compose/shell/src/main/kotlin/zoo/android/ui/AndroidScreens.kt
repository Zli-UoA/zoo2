package zoo.android.ui

import android.os.SystemClock
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.EaseInOutSine
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Transition
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.AnimatedVisibilityScope
import androidx.compose.runtime.State
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.input.key.key
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import kotlin.math.roundToInt
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first

// 退出中も画面は描く。下の画面へのタップの通り抜けと、開始済みの操作の確定を防ぐ。
internal val inactivePage = Modifier.clearAndSetSemantics {}
    .focusProperties { canFocus = false }
    .onPreviewKeyEvent { true }
    .pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }

class BackGesture {
    val progress = Animatable(0f)
    private var previewRoute: String? = null
    private var releasedRoute: String? = null
    internal var releasedProgress by mutableFloatStateOf(0f)

    fun release() {
        releasedRoute = previewRoute
        releasedProgress = progress.value
    }

    internal fun previewing(screen: AndroidScreen?, feedDepth: Int = 0, feedVisitId: Long? = null) {
        previewRoute = screen?.motionVisitKey(feedDepth, feedVisitId)
    }

    internal fun releaseFor(screen: AndroidScreen, feedDepth: Int = 0, feedVisitId: Long? = null) =
        if (releasedRoute == screen.motionVisitKey(feedDepth, feedVisitId)) releasedProgress else 0f
    val active by derivedStateOf { progress.value != 0f }
}

@Composable
fun AndroidScreens(
    screen: AndroidScreen,
    dark: Boolean,
    foreground: Boolean,
    dispatch: (AndroidUiAction) -> Unit,
    language: String? = null,
    interaction: AndroidInteractionSettings = AndroidInteractionSettings(reducedMotion = LocalReducedMotion.current),
    remoteAudioLevel: () -> Float = { 0f },
    loadNotificationAvatar: suspend (String) -> ImageBitmap? = { null },
    loadNotificationReactions: (InboxReactionContext) -> Unit = {},
    pageState: SaveableStateHolder = rememberSaveableStateHolder(),
    /** 幅の広い画面で、会話の横に並べるチャンネル一覧。 */
    sidebar: AndroidScreen.Channels? = null,
    /** 表示中のチャンネル一覧が使う共有取得を保持し、一覧が消えたときに解放する。 */
    retainChannelList: (() -> (() -> Unit))? = null,
    themeTopicFolderState: ThemeTopicFolderState? = null,
    /** チャンネル一覧のスクロール位置。会話ごとの保存状態の外（呼び出し側）で持つ。 */
    channelListState: LazyListState = rememberLazyListState(),
    searchPosition: SearchPosition = rememberSaveable(pageState, saver = SearchPosition.Saver) { SearchPosition() },
    notificationScroll: LazyListState = rememberSaveable(pageState, saver = LazyListState.Saver) { LazyListState() },
    /** チャンネル一覧のフィルター。スクロール位置と同じく、呼び出し側がアカウント単位で持つ。 */
    channelListFilter: MutableState<ChannelListFilter> = rememberSaveable { mutableStateOf(ChannelListFilter.All) },
    /** スレッド表示の開閉状態。通常の一覧と分け、戻るプレビューにも渡す。 */
    collapsedThreadChannelSections: MutableState<ArrayList<String>> = rememberSaveable(pageState) { mutableStateOf(arrayListOf()) },
    homeScroll: Pair<String, LazyListState>? = null,
    homeHeader: CollapsingHeaderState? = null,
    backGesture: BackGesture? = null,
    backPreview: () -> AndroidScreen? = { null },
    historyEntryIds: Set<String>? = null,
    feedDepth: Int = 0,
    feedVisitId: Long? = null,
    backFeedVisitId: Long? = null,
    settingsPositions: MutableMap<String, SettingsPosition> = remember(pageState) { mutableMapOf() },
    sessionActions: (@Composable (AndroidColors) -> Unit)? = null,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
) {
    val layoutDirection = androidx.compose.ui.platform.LocalLayoutDirection.current
    val systemHaptics = LocalHapticFeedback.current
    // 振動の設定変更で静的な LocalHapticFeedback の配下全体を再構成しない。
    val hapticsEnabled by rememberUpdatedState(interaction.haptics)
    val haptics = remember(systemHaptics) {
        object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                if (hapticsEnabled) systemHaptics.performHapticFeedback(hapticFeedbackType)
            }
        }
    }
    val waitingRoute = when (screen) {
        is AndroidScreen.Conversation -> screen.routeKey().takeIf { screen.loadingDetail != null }
        is AndroidScreen.OpeningConversation -> screen.routeKey().takeIf {
            screen.loadingDetail != null && screen.online && !screen.failed
        }
        else -> null
    }
    var showLoadingDetail by remember(waitingRoute) { mutableStateOf(false) }
    LaunchedEffect(waitingRoute) {
        if (waitingRoute != null) {
            delay(5_000)
            showLoadingDetail = true
        }
    }
    pageState.SaveableStateProvider("screen-history") {
        var recentRoutes by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
        val route = screen.pageStateKey(homeScroll != null, feedDepth, feedVisitId)
        LaunchedEffect(pageState, route, historyEntryIds) {
            val updated = recentRoutes.filterNot { it == route } + route
            val retained = updated.filter { key ->
                !key.startsWith(THREAD_VISIT_STATE_PREFIX) || historyEntryIds == null ||
                    key.removePrefix(THREAD_VISIT_STATE_PREFIX).substringBefore(':') in historyEntryIds
            }.takeLast(32)
            updated.filterNot { it in retained }.forEach {
                pageState.removeState(it)
                settingsPositions.remove(it)
            }
            recentRoutes = ArrayList(retained)
        }
    }
    val conversationPreview = remember(pageState) { ConversationPreview() }
    val collapsedChannelSections = rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    val railPreference = LocalNavigationRailPreference.current ?: rememberSaveable { mutableStateOf<Boolean?>(null) }
    val motionRoute = screen.motionVisitKey(feedDepth, feedVisitId)
    val windowSize = androidx.compose.ui.platform.LocalWindowInfo.current.containerSize
    val origins = remember(pageState, windowSize) { ScreenMotionOrigins(motionRoute) }
    val reportOrigin = remember(origins, motionRoute, interaction.reducedMotion) {
        { action: AndroidUiAction, bounds: Rect ->
            if (!interaction.reducedMotion) origins.capture(motionRoute, action, bounds)
        }
    }
    val anchor = origins.forScreen(screen, feedDepth, feedVisitId)
    SideEffect { origins.arrive(screen, feedDepth, feedVisitId) }
    val tabs = LocalNavigationTabs.current.visible()
    val top = screen.topPage()
    var previousTab by remember { mutableStateOf(top) }
    var tabRequest by remember(pageState) { mutableStateOf<TopPage?>(null) }
    var movingTab by remember { mutableStateOf(false) }
    val animateTab = if (top == previousTab) movingTab else tabRequest == top && top != null
    if (top != null && top != previousTab) SideEffect {
        previousTab = top
        movingTab = animateTab
        tabRequest = null
    }
    val tabTarget = tabs.indexOf(top ?: previousTab)
    val tabPosition = key(tabs) {
        animateFloatAsState(tabTarget.toFloat(), if (interaction.reducedMotion || !animateTab) snap() else ExpressiveMotion.settle(),
            label = "Top navigation position")
    }
    val tabMotion = remember(top, tabTarget, tabPosition, interaction.reducedMotion) {
        if (top == null || tabTarget < 0 || interaction.reducedMotion) null else TabMotion(top, tabTarget, tabPosition)
    }
    CompositionLocalProvider(
        LocalNavigationMotionOrigin provides reportOrigin,
        LocalTabMotion provides tabMotion,
        LocalNavigationRailPreference provides railPreference,
        LocalHapticFeedback provides haptics,
        LocalReducedMotion provides interaction.reducedMotion,
        LocalChannelListState provides channelListState,
        LocalSearchPosition provides searchPosition,
        LocalCollapsedChannelSections provides collapsedChannelSections,
        LocalCollapsedThreadChannelSections provides collapsedThreadChannelSections,
        LocalChannelListFilter provides channelListFilter,
        LocalThemeTopicFolderState provides themeTopicFolderState,
    ) {
        val currentRoute by rememberUpdatedState(screen.routeKey())
        // 退出中の画面に新しいコールバックを配り直さず、操作時に有効な経路と処理を参照する。
        val currentDispatch by rememberUpdatedState(dispatch)
        val currentMotionRoute by rememberUpdatedState(motionRoute)
        val previewFeedDepth = (feedDepth - 1).coerceAtLeast(0)
        val destination = if (!interaction.reducedMotion && backGesture?.active == true) {
            backPreview()?.takeIf { it.motionVisitKey(previewFeedDepth, backFeedVisitId) != currentMotionRoute }
        } else null
        val topArrival = if (!animateTab || destination != null || tabMotion == null ||
            (backGesture?.releasedProgress ?: 0f) != 0f) Modifier else
            Modifier.clipToBounds().graphicsLayer {
                val remaining = tabMotion.remaining()
                val distance = kotlin.math.abs(remaining)
                val direction = if (layoutDirection == LayoutDirection.Ltr) 1 else -1
                translationX = direction * remaining * ExpressiveMotionDesign.tabTravel.toPx()
                scaleX = 1f - distance * ExpressiveMotionDesign.tabBodyScale
                scaleY = scaleX
                alpha = 1f - distance * SelectionTrackDesign.arrivalDim
            }
        val previewLayer: @Composable (AndroidScreen, ChatPane?) -> Unit = { preview, detailColors ->
            if (backGesture != null) Box(Modifier.fillMaxSize().then(inactivePage)) {
                // 本画面の保存キーを消費せず、取り消しても表示位置や処理済みの移動要求を書き戻さない。
                val previewSearch = remember(searchPosition) {
                    SearchPosition(searchPosition.key, searchPosition.scroll.previewCopy(),
                        androidx.compose.foundation.ScrollState(searchPosition.scopeScroll.value))
                }
                val previewHome = remember(homeScroll) { homeScroll?.let { it.first to it.second.previewCopy() } }
                val previewHomeHeader = remember(homeHeader, preview) {
                    homeHeader?.takeIf { preview is AndroidScreen.Home }?.let { header ->
                        CollapsingHeaderState().apply { height = header.height; visible = header.visible }
                    }
                }
                CompositionLocalProvider(
                    LocalPageInteractive provides false,
                    LocalPageActive provides false,
                    LocalPreviewPosition provides conversationPreview.position?.takeIf { it.route == preview.previewPositionKey() },
                    LocalPreviewHeader provides conversationPreview.header?.takeIf { it.route == preview.routeKey() },
                    LocalSaveableStateRegistry provides null,
                    LocalSearchPosition provides previewSearch,
                    LocalChannelListState provides remember(channelListState) { channelListState.previewCopy() },
                ) {
                    RenderAndroidScreen(preview, dark, false, {}, language, interaction, { 0f }, { null }, {},
                        false, previewHome, previewHomeHeader, { _, _ -> }, detailColors, settingsPositions[preview.routeKey()],
                        remember(notificationScroll) { notificationScroll.previewCopy() })
                }
                Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures {} }.drawBehind {
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * (1f - kotlin.math.abs(backGesture.progress.value)))
                })
            }
        }
      var railNavigation by remember { mutableIntStateOf(0) }
      fun navigate(action: AndroidUiAction) {
          if (action is AndroidUiAction.Navigate) {
              if (screen.isTopLevel() && screen.topPage() != action.page) tabRequest = action.page
              if (!screen.isTopLevel()) railNavigation++
          }
          currentDispatch(action)
      }
      ChatPanes(screen, sidebar, historyEntryIds?.size ?: 0, dark, language, ::navigate, interaction.reducedMotion,
          backGesture, destination, previewLayer, retainChannelList, railNavigation, origins, anchor, feedDepth, feedVisitId, backFeedVisitId) { pageScreen, detailColors, pageFeedDepth, pageFeedVisitId ->
        val render: @Composable (AndroidScreen, Boolean, Int, Long?) -> Unit = { visibleScreen, interactive, depth, visitId ->
            val id = visibleScreen.routeKey()
            val active = visibleScreen.motionVisitKey(depth, visitId) == currentMotionRoute
            val acceptInput by rememberUpdatedState(interactive)
            pageState.SaveableStateProvider(visibleScreen.pageStateKey(homeScroll != null, depth, visitId)) {
                CompositionLocalProvider(
                    LocalPageInteractive provides (active && interactive),
                    LocalPageActive provides active,
                    LocalConversationPreview provides conversationPreview,
                ) {
                    Box(if (active && interactive) Modifier else inactivePage) {
                        RenderAndroidScreen(visibleScreen, dark, foreground && active,
                            { action ->
                                if (visibleScreen.motionVisitKey(depth, visitId) == currentMotionRoute && (acceptInput || action == AndroidUiAction.LoadOlderMessages)) {
                                    navigate(action)
                                }
                            },
                            language, interaction, remoteAudioLevel, loadNotificationAvatar, loadNotificationReactions,
                            showLoadingDetail && id == waitingRoute, homeScroll, homeHeader, photo, detailColors,
                            when (visibleScreen) {
                                is AndroidScreen.Settings, is AndroidScreen.SettingsDetail, is AndroidScreen.ChannelSettings ->
                                    settingsPositions.getOrPut(id) { SettingsPosition() }
                                else -> null
                            }, notificationScroll, sessionActions = sessionActions.takeIf { active },
                            bodyMotion = if (active && visibleScreen.isTopLevel()) topArrival else Modifier)
                    }
                }
            }
        }
        if (interaction.reducedMotion) {
            render(pageScreen, true, pageFeedDepth, pageFeedVisitId)
            return@ChatPanes
        }
        // 読み込み完了や新着で画面データが変わっても、同じ経路の移動は中断しない。
        // 遷移元は離れる直前の内容を保持する。
        val route = key(if (pageScreen is AndroidScreen.Home) pageScreen.pageStateKey(homeScroll != null, pageFeedDepth, pageFeedVisitId)
            else pageScreen.motionVisitKey(pageFeedDepth, pageFeedVisitId)) {
            val current = rememberUpdatedState(pageScreen)
            remember { PageVisit(current, pageFeedDepth, pageFeedVisitId) }
        }
        val transition = key(railNavigation) { updateTransition(route, label = "Android screen") }
        // 中断時の currentState は開きかけの画面を指すため、直近の遷移完了時の画面を覚えておく。
        var settledRoute by remember { mutableStateOf(pageScreen.motionVisitKey(pageFeedDepth, pageFeedVisitId)) }
        val settled = !transition.isRunning && transition.currentState == transition.targetState
        if (settled) {
            SideEffect { settledRoute = pageScreen.motionVisitKey(pageFeedDepth, pageFeedVisitId) }
        }
        val direction = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) 1 else -1
        val from = transition.segment.initialState.value
        val to = transition.segment.targetState.value
        val chat = from.isChatStep(to)
        val fromVisit = transition.segment.initialState
        val toVisit = transition.segment.targetState
        val forwardOrigin = remember(fromVisit.key, toVisit.key) {
            origins.between(fromVisit.key, toVisit.key, anchor, opening = true).takeUnless { fromVisit.isDetailOf(toVisit) }
        }
        val returnOrigin = remember(fromVisit.key, toVisit.key) {
            origins.between(toVisit.key, fromVisit.key, anchor).takeUnless { toVisit.isDetailOf(fromVisit) }
        }
        val anchored = forwardOrigin != null || returnOrigin != null
        val liveOrigin = destination?.let { origins.between(it.motionVisitKey(previewFeedDepth, backFeedVisitId), route.key, anchor) }
        // 右端から戻ると、退出中の画面より先に親の送信ボタンが露出する。
        val returning = chat && from.chatDepth() > to.chatDepth() &&
            (transition.isRunning || transition.currentState != transition.targetState)
        // 指を離した位置と向きは、履歴の更新後もこの遷移が終わるまで保つ。
        val released = remember(fromVisit.key, toVisit.key) {
            // ペイン全体の切替直後に作られた戻り先は、外側ですでに進捗を引き継いでいる。
            if (fromVisit.key == toVisit.key) 0f else backGesture?.releaseFor(to, toVisit.feedDepth, toVisit.feedVisitId) ?: 0f
        }
        // 会話の階層では下の一覧を描画し続ける。ほかの画面では手前の一枚だけを動かす。
        val pageRelease = if (chat) 0f else released
        val pagePreview = destination != null && !pageScreen.isChatStep(destination)
        // 子画面が退出中でも、現在の画面から次の戻り先をプレビューできる。
        val preview = destination?.takeIf {
            ((pagePreview && (pageRelease != 0f || settled || returnOrigin != null)) ||
                (settledRoute == currentMotionRoute && !transition.isRunning)) &&
                (detailColors == null || it.chatDepth() >= 0)
        }
        // 進捗だけの変化は描画レイヤーで扱う。
        val previewMotion = when {
            preview == null || backGesture == null -> Modifier
            liveOrigin != null -> Modifier.expandFrom(liveOrigin, AndroidColors(dark)) {
                1f - ExpressiveMotionDesign.backPreviewFraction * kotlin.math.abs(backGesture.progress.value)
            }
            else -> Modifier.graphicsLayer {
                translationX = size.width * BackMotion.travelFraction * backGesture.progress.value
            }
        }
        if (pageScreen.routeKey() == currentRoute) SideEffect {
            backGesture?.previewing(if (detailColors != null && destination?.chatDepth() == -1) destination else preview, previewFeedDepth, backFeedVisitId)
        }
        if (backGesture != null && backGesture.releasedProgress != 0f) SideEffect { backGesture.releasedProgress = 0f }
        // 次の戻る操作では、新しい戻り先の暗幕をその操作の確定位置から薄くする。
        val releaseScrim = if (pageRelease == 0f) null else key(route) {
            transition.animateFloat(transitionSpec = { pageExitTween() }, label = "Back scrim") {
                if (it == route) 0f else BackMotion.previewScrim * (1f - kotlin.math.abs(pageRelease))
            }
        }
        // 会話が移動中でもスレッドを開ける。階層ごとに進捗を持ち、手前の画面が変わっても
        // 背後で移動中の画面を終点に飛ばさない。
        val conversation = transition.animateChatLayer(1, released != 0f && from.chatDepth() == 1)
        val thread = transition.animateChatLayer(2, released != 0f && from.chatDepth() == 2)
        // 1ペインの一覧だけは、会話の背後で LazyColumn の構成と最終寸法を保つ。
        // アカウントの切り替え、他のタブへの移動、レール表示では破棄する。
        val keepList = detailColors != null && !detailColors.rail
        val listPreview = (preview as? AndroidScreen.Channels)?.takeIf { keepList }
        val channelList = if (keepList) {
            var last by remember(channelListState) { mutableStateOf<AndroidScreen.Channels?>(null) }
            if (pageScreen is AndroidScreen.Channels) SideEffect { last = pageScreen }
            pageScreen as? AndroidScreen.Channels ?: listPreview ?: last
        } else null
        Box {
            if (channelList != null) {
                val current = pageScreen is AndroidScreen.Channels
                val shown = current || listPreview != null || (!settled && from is AndroidScreen.Channels)
                val background = if (shown) Modifier.drawWithContent {
                    drawContent()
                    val covered = maxOf(conversation.value, thread.value).coerceIn(0f, 1f)
                    val progress = if (listPreview != null && backGesture != null) backGesture.progress.value else released
                    if (covered > 0f) drawRect(Color.Black, alpha = BackMotion.previewScrim * covered *
                        (1f - kotlin.math.abs(progress)))
                } else Modifier.layout { _, _ -> layout(0, 0) {} }
                Box(background) {
                    // 戻る操作中は一覧を二重に作らず、キャンセル時に元の位置へ書き戻さない。
                    val scroll = if (listPreview != null) remember(channelListState) { channelListState.previewCopy() }
                        else channelListState
                    CompositionLocalProvider(
                        LocalChannelListState provides scroll,
                        LocalHomeRowVisible provides if (shown) null else false,
                    ) {
                        render(channelList, current, pageFeedDepth, null)
                    }
                }
            }
            if (preview != null && listPreview == null && backGesture != null) {
                previewLayer(preview, detailColors)
            }
            transition.AnimatedContent(
                modifier = if (pagePreview) Modifier else previewMotion,
                // タブは選んだ側だけを描画する。ジェスチャーで戻るときだけ、退出するタブを残す。
                contentKey = { it.key },
                transitionSpec = {
                    val source = initialState.value
                    val target = targetState.value
                    val opening = targetState.isDetailOf(initialState)
                    val closing = initialState.isDetailOf(targetState)
                    // 下の画面は不透明なまま残し、上に重ねる画面だけを動かす。
                    // 両方を同時に薄くすると、途中でウィンドウの背景が透ける。
                    when {
                        anchored -> (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                            if (returnOrigin != null) targetContentZIndex = if (target.isTopLevel()) -2f else -1f
                        } using null
                        source.isChatStep(target) -> {
                            // 戻り先は手前の画面より下に置く。両画面の寸法は動かさない。
                            (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                                if (target.chatDepth() < source.chatDepth()) {
                                    targetContentZIndex = target.chatDepth() - 2f
                                }
                            } using null
                        }
                        pageRelease != 0f -> pageTransition(false, direction, pageRelease, target.isTopLevel())
                        // 遷移の途中で戻ると、元の画面が下に残っている。手前の画面だけを消す。
                        settledRoute == targetState.key && initialState.key != settledRoute ->
                            (EnterTransition.None togetherWith fadeOut(tween(BackMotion.cancelMillis))) using null
                        opening || closing -> pageTransition(opening, direction, toTab = target.isTopLevel())
                        else -> (EnterTransition.None togetherWith ExitTransition.None) using null
                    }
                },
            ) { state ->
                val page = state.value
                if (keepList && page is AndroidScreen.Channels) {
                    Spacer(Modifier.fillMaxSize())
                    return@AnimatedContent
                }
                // フレームごとの読み取りは描画レイヤーだけ。戻り先の一覧と下部バーは固定する。
                val layer = page.chatDepth()
                // 連続して戻ると、先に退出し始めたスレッドもまだ画面上に残っている。
                val release = remember(layer > to.chatDepth()) {
                    released.takeIf { layer == from.chatDepth() } ?: 0f
                }
                val pageOffset = remember(this.transition.targetState == EnterExitState.PostExit) {
                    pageRelease.takeIf { state.key == fromVisit.key } ?: 0f
                }
                val origin = when {
                    state == route -> forwardOrigin
                    state.key == fromVisit.key -> returnOrigin
                    else -> null
                }
                val coveredByChild = state.key == fromVisit.key &&
                    (toVisit.isDetailOf(fromVisit) || chat && to.chatDepth() > from.chatDepth())
                val surfaceMotion = anchoredPageMotion(origin, released, dark, coveredByChild)
                val motion = if (pagePreview && state == route && preview != null) previewMotion
                else if (surfaceMotion != null) surfaceMotion
                else if (anchored) Modifier else if (pageOffset != 0f) {
                    // slideOutHorizontally は、指を離した位置から残りの距離だけ動かす。
                    Modifier.graphicsLayer { translationX = size.width * BackMotion.travelFraction * pageOffset }
                } else if (!chat) Modifier else {
                    val position = when (layer) {
                        1 -> conversation
                        2 -> thread
                        else -> null
                    }
                    val slide = if (position == null) Modifier else Modifier.graphicsLayer {
                        val distance = 1f - position.value.coerceIn(0f, 1f)
                        val start = release * BackMotion.travelFraction
                        val end = if (release == 0f) direction.toFloat() else kotlin.math.sign(release)
                        translationX = size.width * lerp(start, end, distance)
                    }
                    slide.drawWithContent {
                        drawContent()
                        val covered = when (layer) {
                            0 -> maxOf(conversation.value, thread.value)
                            1 -> thread.value
                            else -> 0f
                        }.coerceIn(0f, 1f)
                        if (covered > 0f) {
                            drawRect(Color.Black, alpha = BackMotion.previewScrim * covered * (1f - kotlin.math.abs(released)))
                        }
                    }
                }
                val scrim = if (state != route || releaseScrim == null) Modifier else Modifier.drawWithContent {
                    drawContent()
                    drawRect(Color.Black, alpha = releaseScrim.value)
                }
                Box(motion.then(scrim)) { key(page.pageStateKey(homeScroll != null, state.feedDepth, state.feedVisitId)) { render(page, !(returning && page is AndroidScreen.Conversation), state.feedDepth, state.feedVisitId) } }
            }
        }
      }
    }
}

/** 先に退出し始めた面は、その後で別の画面を閉じても元の行へ向かい続ける。 */
@Composable
private fun AnimatedVisibilityScope.anchoredPageMotion(
    origin: Rect?, released: Float, dark: Boolean, coveredByChild: Boolean = false,
): Modifier? {
    val visibility = transition.targetState
    val anchor = remember(visibility) { origin }
    var openingAnchor by remember { mutableStateOf<Rect?>(null) }
    if (visibility == EnterExitState.Visible && anchor != null) SideEffect { openingAnchor = anchor }
    val start = anchor ?: openingAnchor.takeIf { coveredByChild } ?: return null
    val closing = visibility == EnterExitState.PostExit && anchor != null
    val release = remember(visibility) {
        if (closing) {
            1f - ExpressiveMotionDesign.backPreviewFraction * kotlin.math.abs(released)
        } else 1f
    }
    val progress = transition.animateFloat(transitionSpec = {
        if (closing) ExpressiveMotion.contract() else ExpressiveMotion.expand()
    }, label = "Detail surface") { if (it == EnterExitState.Visible || it == EnterExitState.PostExit && !closing) 1f else 0f }
    if (transition.currentState == EnterExitState.Visible && visibility == EnterExitState.Visible && !transition.isRunning) return null
    val colors = remember(dark) { AndroidColors(dark) }
    return Modifier.expandFrom(start, colors) { progress.value * release }
}

private fun LazyListState.previewCopy() = LazyListState(firstVisibleItemIndex, firstVisibleItemScrollOffset)

private fun AndroidScreen.topPage() = when (this) {
    is AndroidScreen.Home -> TopPage.Home
    is AndroidScreen.Channels -> TopPage.Channels
    is AndroidScreen.Search -> TopPage.Search
    is AndroidScreen.Notifications -> TopPage.Notifications
    is AndroidScreen.Bubble -> TopPage.Bubble
    is AndroidScreen.Settings -> TopPage.Settings
    else -> null
}

private fun AndroidScreen.isTopLevel() = topPage() != null

// 読み込み中も同じ階層に置き、データが届いても移動をやり直さない。
private fun AndroidScreen.chatDepth() = when (this) {
    is AndroidScreen.Channels -> 0
    is AndroidScreen.Conversation -> 1
    is AndroidScreen.Thread -> 2
    is AndroidScreen.OpeningConversation -> if (key.startsWith("thread:")) 2 else 1
    else -> -1
}

private fun AndroidScreen.isChatStep(other: AndroidScreen) =
    chatDepth() >= 0 && other.chatDepth() >= 0 && chatDepth() != other.chatDepth()

@Composable
private fun Transition<PageVisit>.animateChatLayer(depth: Int, released: Boolean): State<Float> =
    animateFloat(transitionSpec = {
        when {
            !initialState.value.isChatStep(targetState.value) -> snap()
            targetState.value.chatDepth() >= depth -> tween(BackMotion.openMillis, easing = EaseInOutSine)
            else -> tween(BackMotion.closeMillis, easing = if (released) LinearOutSlowInEasing else EaseInOutSine)
        }
    }, label = if (depth == 1) "Channel" else "Thread") {
        if (it.value.chatDepth() >= depth) 1f else 0f
    }

private fun <T> pageExitTween() = tween<T>(BackMotion.closeMillis, easing = LinearOutSlowInEasing)

// 投稿から作者にも、作者から投稿にも進める。離れた画面の深さはその時点の履歴から取る。
private class PageVisit(screen: State<AndroidScreen>, val feedDepth: Int, val feedVisitId: Long?) : State<AndroidScreen> by screen {
    val key = screen.value.motionVisitKey(feedDepth, feedVisitId)

    fun isDetailOf(parent: PageVisit) =
        if (value.isFeedDetail() && parent.value.isFeedDetail()) feedDepth > parent.feedDepth
        else value.isDetailOf(parent.value)
}

private fun AndroidScreen.isFeedDetail() =
    this is AndroidScreen.Post || this is AndroidScreen.PostLoading || this is AndroidScreen.Profile

private fun AndroidScreen.isDetailOf(parent: AndroidScreen): Boolean = when (this) {
    is AndroidScreen.ChannelSettings -> parent.chatDepth() > 0 ||
        (notificationsOnly && parent is AndroidScreen.ChannelSettings && !parent.notificationsOnly && parent.id == id)
    is AndroidScreen.EditChannel -> parent is AndroidScreen.ChannelSettings || parent.chatDepth() >= 0 ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId == "account")
    is AndroidScreen.SettingsDetail -> parent is AndroidScreen.Settings || parent is AndroidScreen.ChannelSettings || parent is AndroidScreen.Thread ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId != null && settingsParent(settingsId) == parent.settingsId)
    is AndroidScreen.Directory -> parent.chatDepth() >= 0 || parent is AndroidScreen.Home || parent is AndroidScreen.Bubble ||
        parent is AndroidScreen.ChannelSettings || parent is AndroidScreen.SettingsDetail
    is AndroidScreen.Post, is AndroidScreen.PostLoading, is AndroidScreen.Profile ->
        parent is AndroidScreen.Home || parent.chatDepth() > 0 || parent is AndroidScreen.Search ||
            parent is AndroidScreen.Notifications || parent is AndroidScreen.Directory
    is AndroidScreen.EditEntry -> parent is AndroidScreen.Home || parent.isFeedDetail() || parent.chatDepth() > 0
    is AndroidScreen.NewPost -> parent is AndroidScreen.Home || parent.isFeedDetail()
    else -> false
}

private const val THREAD_VISIT_STATE_PREFIX = "thread-visit:"

// 同じ親を開いた別の履歴項目には、リンク処理やスクロール位置を引き継がない。
private fun AndroidScreen.pageStateKey(externalHomeViewport: Boolean, feedDepth: Int, feedVisitId: Long?): String =
    if (this is AndroidScreen.Thread && visitId.isNotEmpty()) "$THREAD_VISIT_STATE_PREFIX$visitId:${root.id}"
    else if (this is AndroidScreen.Home && externalHomeViewport) "home"
    else if (isFeedDetail()) motionVisitKey(feedDepth, feedVisitId) else routeKey()

private fun AndroidScreen.motionVisitKey(feedDepth: Int, feedVisitId: Long?): String =
    if (isFeedDetail()) "${motionRouteKey()}:visit:${feedVisitId?.let { "id-$it" } ?: "depth-$feedDepth"}" else motionRouteKey()

// 通常・未読・リンク先の履歴で保存位置が変わっても、同じ会話として移動を続ける。
private fun AndroidScreen.motionRouteKey() = when (this) {
    is AndroidScreen.Conversation -> "channel:$id"
    is AndroidScreen.Profile -> "profile:$id"
    is AndroidScreen.Home -> "home"
    else -> routeKey()
}

private class ScreenMotionOrigins(initialRoute: String) {
    data class Match(val parent: String, val child: String, val bounds: Rect)
    private data class Capture(val action: AndroidUiAction, val bounds: Rect, val capturedAt: Long)

    private var route = initialRoute
    private var pending: Capture? = null
    private val origins = LinkedHashMap<Pair<String, String>, Rect>()

    fun capture(from: String, action: AndroidUiAction, bounds: Rect) {
        if (from == route) pending = Capture(action, bounds, SystemClock.uptimeMillis())
    }

    fun forScreen(screen: AndroidScreen, feedDepth: Int, feedVisitId: Long?): Match? {
        val child = screen.motionVisitKey(feedDepth, feedVisitId)
        val key = screen.motionRouteKey()
        if (child == route) return null
        val (action, bounds, capturedAt) = pending ?: return null
        if (SystemClock.uptimeMillis() - capturedAt > ExpressiveMotionDesign.originExpiryMillis) return null
        val matches = when (action) {
            is AndroidUiAction.OpenPost -> key == "post:${action.id}"
            is AndroidUiAction.ReplyToPost -> key == "post:${action.id}"
            is AndroidUiAction.OpenChannel -> key == "channel:${action.id}"
            is AndroidUiAction.OpenThread -> key == "thread:${action.id}"
            is AndroidUiAction.OpenChannelThread -> key == "thread:${action.threadId}"
            is AndroidUiAction.OpenSearchCandidate -> key == "channel:${action.id}" || key == "profile:${action.id}"
            is AndroidUiAction.OpenSearchResult, is AndroidUiAction.OpenNotification ->
                screen.isFeedDetail() || screen.chatDepth() > 0
            is AndroidUiAction.OpenSetting -> screen is AndroidScreen.SettingsDetail && screen.settingsId == action.id
            AndroidUiAction.ComposePost -> screen is AndroidScreen.NewPost
            else -> false
        }
        return if (matches) Match(route, child, bounds) else null
    }

    fun arrive(screen: AndroidScreen, feedDepth: Int, feedVisitId: Long?) {
        val next = screen.motionVisitKey(feedDepth, feedVisitId)
        if (route == next) return
        val match = forScreen(screen, feedDepth, feedVisitId)
        origins.remove(route to next)
        if (match != null) origins[match.parent to match.child] = match.bounds
        if (origins.size > 32) origins.remove(origins.keys.first())
        pending = null
        route = next
    }

    fun between(parent: String, child: String, match: Match?, opening: Boolean = false): Rect? {
        val edge = parent to child
        if (edge.first == edge.second) return null
        if (match != null && match.parent == edge.first && match.child == edge.second) return match.bounds
        if (opening && route == edge.first) return null
        return origins[edge]
    }
}

@Composable
private fun RenderAndroidScreen(
    screen: AndroidScreen,
    dark: Boolean,
    foreground: Boolean,
    dispatch: (AndroidUiAction) -> Unit,
    language: String?,
    interaction: AndroidInteractionSettings,
    remoteAudioLevel: () -> Float,
    loadNotificationAvatar: suspend (String) -> ImageBitmap?,
    loadNotificationReactions: (InboxReactionContext) -> Unit,
    showLoadingDetail: Boolean,
    homeScroll: Pair<String, LazyListState>?,
    homeHeader: CollapsingHeaderState?,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
    detailColors: ChatPane?,
    settingsPosition: SettingsPosition?,
    notificationScroll: LazyListState,
    sessionActions: (@Composable (AndroidColors) -> Unit)? = null,
    bodyMotion: Modifier = Modifier,
) {
    val top = when (screen) {
        is AndroidScreen.Home -> TopPage.Home
        is AndroidScreen.Channels -> TopPage.Channels
        is AndroidScreen.Search -> TopPage.Search
        is AndroidScreen.Notifications -> TopPage.Notifications
        is AndroidScreen.Bubble -> TopPage.Bubble
        is AndroidScreen.Settings -> TopPage.Settings
        else -> null
    }
    val back = { dispatch(AndroidUiAction.Back) }
    val latestDispatch by rememberUpdatedState(dispatch)
    val openSetting = remember { { id: String -> latestDispatch(AndroidUiAction.OpenSetting(id)) } }
    val toggle = remember { { id: String, value: Boolean -> latestDispatch(AndroidUiAction.Toggle(id, value)) } }
    val section = top ?: when (screen) {
        is AndroidScreen.Conversation, is AndroidScreen.Thread, is AndroidScreen.OpeningConversation,
        is AndroidScreen.ChannelSettings -> TopPage.Channels
        is AndroidScreen.Directory -> screen.parent
        is AndroidScreen.EditChannel -> screen.parent
        is AndroidScreen.Post -> screen.parent
        is AndroidScreen.PostLoading -> screen.parent
        is AndroidScreen.Profile -> screen.parent
        is AndroidScreen.NewPost -> TopPage.Home
        is AndroidScreen.SettingsDetail -> screen.parent
        is AndroidScreen.EditEntry -> screen.parent
        else -> null
    }
    val content: @Composable ColumnScope.(AndroidColors) -> Unit = { colors ->
        sessionActions?.invoke(colors)
        when (screen) {
            is AndroidScreen.Home -> HomePage(if (foreground) screen else screen.copy(noticeReads = null, onCachedMediaDrawn = null), colors, dispatch,
                scroll = homeScroll?.takeIf { it.first == screen.timeline }?.second ?: rememberLazyListState(),
                headerState = homeHeader, foreground = foreground, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Channels -> ChannelPage(screen, colors, dispatch, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Notifications -> NotificationPage(screen.items, foreground, colors,
                scroll = notificationScroll,
                nextCursor = screen.nextCursor, loadAvatar = loadNotificationAvatar, loadReactions = loadNotificationReactions,
                onViewed = { dispatch(AndroidUiAction.ViewedNotification(it)) },
                onOpen = { dispatch(AndroidUiAction.OpenNotification(it)) },
                loadMore = { dispatch(AndroidUiAction.LoadMoreNotifications) },
                appendFailed = screen.appendFailed, loadFailed = screen.loadFailed, retry = { dispatch(AndroidUiAction.RetryNotifications) },
                respond = { actor, activity, accept -> dispatch(AndroidUiAction.RespondFollow(actor, activity, accept)) },
            )
            is AndroidScreen.Bubble -> BubblePage(screen, colors, dispatch)
            is AndroidScreen.Settings -> SettingsPage(screen.groups, colors, openSetting, toggle, position = settingsPosition)
            is AndroidScreen.Conversation -> ConversationPage(
                screen, colors, dispatch, back, interaction, foreground, showLoadingDetail,
            )
            is AndroidScreen.Thread -> ThreadPage(screen, colors, dispatch, foreground, interaction.reducedMotion)
            is AndroidScreen.OpeningConversation ->
                OpeningConversationPage(screen, colors, back, showLoadingDetail)
            is AndroidScreen.PostLoading -> {
                PageHeader(androidLabel("android.post.title", "投稿"), colors, onBack = back)
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    LoadingStatus(screen.online, screen.failed, colors, { dispatch(AndroidUiAction.RetryPost) })
                }
            }
            is AndroidScreen.Post -> {
                LoadingHeader(screen.loading && screen.online && !screen.loadFailed, colors.accent) {
                    PageHeader(androidLabel("android.post.title", "投稿"), colors, onBack = back) {
                        UiIconButton(UiIcon.External, androidLabel("android.post.openInBrowser", "ブラウザーで投稿を開く"), colors.foreground,
                            { dispatch(AndroidUiAction.OpenPostOriginal) })
                    }
                }
                if (screen.loadFailed && screen.online) FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors) {
                    dispatch(AndroidUiAction.RetryPost)
                }
                TimelineWithInput(listOf(screen.root) + screen.replies, screen.input, colors, dispatch,
                    noticeReads = screen.noticeReads.takeIf { foreground }, posts = true, hideComposer = screen.root.readOnlyPost,
                    reducedMotion = interaction.reducedMotion,
                    composerHint = androidLabel("home.replyTo", "${screen.root.author}さんに返信", "name" to screen.root.author))
            }
            is AndroidScreen.EditEntry -> {
                PageHeader(androidLabel("messages.edit", "編集"), colors, onBack = back)
                screen.original?.takeIf { it != screen.input.text }?.let {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                        Text(androidLabel("android.message.beforeEdit", "編集前"), color = colors.secondary, fontSize = 12.sp)
                        Text(it, color = colors.secondary, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                ConversationInput(screen.input, colors, { dispatch(AndroidUiAction.TextChanged(it)) },
                    { dispatch(AndroidUiAction.UseInputTool(it)) }, Modifier.weight(1f),
                    onSelection = { dispatch(AndroidUiAction.SelectInput(it)) })
            }
            is AndroidScreen.SettingsDetail -> SettingsPage(screen.groups, colors, openSetting, toggle, screen.title, back,
                scopeNote = screen.scopeNote, position = settingsPosition) { scroll, viewport ->
                if (screen.editTabs) NavigationTabSettings(colors, scroll, viewport) { dispatch(AndroidUiAction.SaveTabs(it)) }
                screen.microphoneTest?.invoke(colors)
                screen.keywords?.let { NotificationKeywordSettings(it, colors) { action ->
                    dispatch(AndroidUiAction.EditKeywords(action))
                } }
            }
            is AndroidScreen.ChannelSettings -> SettingsPage(
                screen.groups, colors, openSetting, toggle,
                if (screen.notificationsOnly) androidLabel("notifications.title", "通知") else screen.channel,
                back, position = settingsPosition,
            )
            is AndroidScreen.EditChannel -> ChannelEditorPage(screen, colors, dispatch)
            is AndroidScreen.Directory -> DirectoryPage(
                screen.title, screen.query, screen.results, colors, back,
                { dispatch(AndroidUiAction.Search(it)) }, { dispatch(AndroidUiAction.SelectResult(it)) },
                screen.submit, screen.canSubmit, screen.encryption, screen.encryptedDmId != null,
                { dispatch(AndroidUiAction.OpenSetting("submit-dm")) },
                { dispatch(AndroidUiAction.OpenSetting("encrypted-dm")) },
            )
            is AndroidScreen.Profile -> {
                PageHeader(androidLabel("android.profile.title", "プロフィール"), colors, onBack = back, paintBackground = false) {
                    if (screen.originalAvailable) UiIconButton(UiIcon.External, androidLabel("android.profile.openOriginal", "公開プロフィールを開く"), colors.foreground,
                        { dispatch(AndroidUiAction.OpenSetting("profile-original")) })
                }
                if (screen.viewportError && screen.online) {
                    TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryProfileViewport) }
                }
                Timeline(screen.posts, colors, Modifier.weight(1f), dispatch, posts = true, showReplyContext = true,
                    loadOlder = if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderPosts) } } else null,
                    noticeReads = screen.noticeReads.takeIf { foreground },
                    onViewport = { ids, atTop -> dispatch(AndroidUiAction.ProfileViewport(ids, atTop)) },
                    footer = if (screen.loadingOlder || screen.olderError && screen.online) {
                        {
                            Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                                LoadingStatus(screen.online, screen.olderError, colors, { dispatch(AndroidUiAction.LoadOlderPosts) })
                            }
                        }
                    } else null,
                    header = {
                        Column {
                            ProfileHeader(screen, colors) { dispatch(AndroidUiAction.OpenSetting("profile-follow")) }
                            if (screen.accountLoadFailed && screen.online) {
                                FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors) {
                                    dispatch(AndroidUiAction.RetryProfileAccount)
                                }
                            }
                            if (screen.postsPending) {
                                Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                                    LoadingStatus(screen.online, screen.postsLoadFailed, colors, { dispatch(AndroidUiAction.RetryProfile) })
                                }
                            }
                        }
                    },
                )
            }
            is AndroidScreen.NewPost -> NewPostPage(screen, colors, dispatch, photo)
            is AndroidScreen.Search -> SearchPage(screen, colors, dispatch)
            is AndroidScreen.SignIn -> BrandPage(
                "Zoo", if (screen.restoring) "" else androidLabel("android.signIn.description", "ブラウザーで認証を完了すると、Zooに戻ります。"),
                colors, loading = screen.restoring,
            ) {
                if (screen.restoring) {
                    TextAction(androidLabel("android.signIn.openLoginPage", "ログイン画面を開く"), colors, icon = UiIcon.SignIn, style = TextActionStyle.Plain, click = back)
                } else TextAction(androidLabel("auth.login", "ログイン"), colors, icon = UiIcon.SignIn) { dispatch(AndroidUiAction.SignIn) }
            }
            is AndroidScreen.Call -> CallPage(screen, colors, foreground && !interaction.reducedMotion,
                remoteAudioLevel, dispatch)
        }
    }
    val body: @Composable ColumnScope.(AndroidColors) -> Unit = { colors ->
        Column(Modifier.fillMaxSize().then(bodyMotion)) { content(colors) }
    }
    if (detailColors != null) {
        val colors = detailColors.colors
        Column(Modifier.fillMaxSize().background(colors.background)) {
            if (detailColors.split && screen is AndroidScreen.Channels) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(androidLabel("welcome.description", "左のリストからチャンネルを選択すると、メッセージのやり取りを表示します。"), color = colors.secondary)
                }
            } else if (!detailColors.rail && screen is AndroidScreen.Channels) {
                // 下部タブを一覧と一緒に残し、会話の開閉中に一覧の高さを変えない。
                Column(Modifier.weight(1f).fillMaxWidth()) { body(colors) }
                AppNavigationBar(TopPage.Channels, colors) { dispatch(AndroidUiAction.Navigate(it)) }
            } else body(colors)
        }
        return
    }
    AndroidShell(top, dark, { dispatch(AndroidUiAction.Navigate(it)) }, language, section = section,
        allowRail = !LocalConversationWindow.current && screen !is AndroidScreen.Call && screen !is AndroidScreen.SignIn,
        tintedHeader = screen !is AndroidScreen.Profile && screen !is AndroidScreen.Call,
        settingsSurface = screen is AndroidScreen.Settings || screen is AndroidScreen.SettingsDetail ||
            screen is AndroidScreen.ChannelSettings || (screen is AndroidScreen.EditChannel && (screen.parent == TopPage.Settings || screen.channelDetails != null)),
        homeHeader = homeHeader.takeIf { screen is AndroidScreen.Home }, screen = body)
}

private fun AnimatedContentTransitionScope<*>.pageTransition(
    opening: Boolean, direction: Int, release: Float = 0f, toTab: Boolean = false,
): androidx.compose.animation.ContentTransform =
    if (opening) {
        (slideInHorizontally(tween(BackMotion.openMillis, easing = EaseInOutSine)) { it * direction }
            togetherWith ExitTransition.KeepUntilTransitionsFinished) using null
    } else {
        // 戻り先を固定し、手前の画面だけを指を離した位置から画面端まで送る。
        val travel = if (release == 0f) direction.toFloat() else kotlin.math.sign(release) - release * BackMotion.travelFraction
        val slide = slideOutHorizontally(pageExitTween()) {
            (it * travel).roundToInt()
        }
        (EnterTransition.None togetherWith slide).apply {
            // 詳細 → カテゴリ → タブと続けて戻る際も、先に退出した画面を一番上に保つ。
            targetContentZIndex = if (toTab) -2f else -1f
        } using null
    }

private data class ChatPane(val colors: AndroidColors, val split: Boolean, val rail: Boolean)

private data class PaneScreen(val page: AndroidScreen, val list: AndroidScreen.Channels?, val historyDepth: Int, val feedDepth: Int, val feedVisitId: Long?) {
    val key get() = page.motionVisitKey(feedDepth, feedVisitId)
    // 会話内で投稿を開くと履歴は同じ。投稿内のチャンネルリンクでは会話が一段上に来る。
    fun opensConversationFrom(parent: PaneScreen) = page.chatDepth() > 0 && (
        parent.page is AndroidScreen.Home || parent.page is AndroidScreen.Search || parent.page is AndroidScreen.Notifications ||
            historyDepth > parent.historyDepth && (parent.page.isFeedDetail() ||
                parent.page is AndroidScreen.Directory || parent.page is AndroidScreen.EditChannel))
}

// レール表示では会話内の移動と、設定など画面全体の移動を分ける。
// 一覧の有無が変わっても外側の遷移元を保持し、戻るプレビューにも本来の幅を渡す。
@Composable
private fun ChatPanes(
    screen: AndroidScreen, list: AndroidScreen.Channels?, historyDepth: Int, dark: Boolean, language: String?,
    dispatch: (AndroidUiAction) -> Unit, reduced: Boolean, gesture: BackGesture?, preview: AndroidScreen?,
    previewLayer: @Composable (AndroidScreen, ChatPane?) -> Unit,
    retainChannelList: (() -> (() -> Unit))?,
    railNavigation: Int, origins: ScreenMotionOrigins, anchor: ScreenMotionOrigins.Match?, feedDepth: Int, feedVisitId: Long?, backFeedVisitId: Long?,
    content: @Composable (AndroidScreen, ChatPane?, Int, Long?) -> Unit,
) {
    val direction = androidx.compose.ui.platform.LocalLayoutDirection.current
    val slideDirection = if (direction == LayoutDirection.Ltr) 1f else -1f
    BoxWithConstraints(Modifier.fillMaxSize()) {
        // 幅が変わっても会話は同じ場所で描き、スクロール位置と入力状態を保つ。
        val allowRail = !LocalConversationWindow.current
        val rail = allowRail && maxWidth >= AndroidLayout.railMinWidth
        val chat = screen.chatDepth() >= 0
        val fullPreview = chat && preview != null && preview.chatDepth() < 0
        if (fullPreview) previewLayer(preview, null)
        val host = key(chat) { rememberUpdatedState(PaneScreen(screen, list, historyDepth, feedDepth, feedVisitId)) }
        // ページの保存キーは保ち、レールで選んだ画面への遷移だけを即時にする。
        val transition = key(railNavigation) { updateTransition(host, label = "Channel layout") }
        // 一覧と会話をまとめて動かす場合も、指を離した位置から画面端まで移動を続ける。
        val released = remember(host) { if (reduced) 0f else gesture?.releaseFor(screen, feedDepth, feedVisitId) ?: 0f }
        val source = transition.segment.initialState.value
        val target = transition.segment.targetState.value
        val forwardOrigin = remember(reduced, source.key, target.key) {
            if (reduced) null else origins.between(source.key, target.key, anchor, opening = true)
        }
        val returnOrigin = remember(reduced, source.key, target.key) {
            if (reduced) null else origins.between(target.key, source.key, anchor)
        }
        val anchored = forwardOrigin != null || returnOrigin != null
        val liveOrigin = preview?.takeIf { fullPreview }?.let { origins.between(it.motionVisitKey((feedDepth - 1).coerceAtLeast(0), backFeedVisitId), screen.motionVisitKey(feedDepth, feedVisitId), anchor) }
        val moveChat = if (released != 0f) !chat else target.opensConversationFrom(source) || source.opensConversationFrom(target)
        val slide = !reduced && (anchored || moveChat || released != 0f ||
            target.page.isDetailOf(source.page) || source.page.isDetailOf(target.page))
        val opening = moveChat == chat
        val chatFraction = transition.animateFloat(transitionSpec = {
            when {
                released != 0f -> tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)
                !slide -> snap()
                opening -> tween(BackMotion.openMillis, easing = EaseInOutSine)
                else -> tween(BackMotion.closeMillis, easing = EaseInOutSine)
            }
        }, label = "Channel layout slide") { if (it.value.page.chatDepth() >= 0) 1f else 0f }
        val previewMotion = when {
            !fullPreview || gesture == null -> Modifier
            liveOrigin != null -> Modifier.expandFrom(liveOrigin, AndroidColors(dark)) {
                1f - ExpressiveMotionDesign.backPreviewFraction * kotlin.math.abs(gesture.progress.value)
            }
            else -> Modifier.graphicsLayer {
                translationX = size.width * BackMotion.travelFraction * gesture.progress.value
            }
        }
        transition.AnimatedContent(
            contentKey = { it.value.page.chatDepth() >= 0 },
            modifier = previewMotion,
            transitionSpec = {
                if (slide) (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                    if (!opening || returnOrigin != null) targetContentZIndex = -1f
                } using null else (EnterTransition.None togetherWith ExitTransition.None) using null
            },
        ) { state ->
            val (page, sidebar) = state.value
            val outgoing = state !== host
            val moving = (page.chatDepth() >= 0) == moveChat
            val origin = if (!outgoing) forwardOrigin else returnOrigin.takeIf { page.motionRouteKey() == source.page.motionRouteKey() }
            val surfaceMotion = anchoredPageMotion(origin, released, dark)
            val motion = when {
                surfaceMotion != null -> surfaceMotion
                anchored -> Modifier
                !slide -> Modifier
                moving -> Modifier.graphicsLayer {
                    val distance = if (moveChat) 1f - chatFraction.value else chatFraction.value
                    val start = BackMotion.travelFraction * released
                    val end = if (released == 0f) slideDirection else kotlin.math.sign(released)
                    translationX = size.width * lerp(start, end, distance)
                }
                else -> Modifier.drawWithContent {
                    drawContent()
                    val covered = if (moveChat) chatFraction.value else 1f - chatFraction.value
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * covered * (1f - kotlin.math.abs(released)))
                }
            }
            Box(if (outgoing) motion.then(inactivePage) else motion) {
                if (page.chatDepth() < 0) {
                    content(page, null, state.value.feedDepth, state.value.feedVisitId)
                    return@Box
                }
                val safe = WindowInsets.safeDrawing.asPaddingValues()
                val width = this@BoxWithConstraints.maxWidth - safe.calculateLeftPadding(direction) - safe.calculateRightPadding(direction)
                AndroidShell(null, dark, {
                    dispatch(AndroidUiAction.Navigate(it))
                }, language,
                    section = TopPage.Channels, allowRail = allowRail, headerKey = page.routeKey(),
                    hasBottomBar = page is AndroidScreen.Channels) { colors ->
                    // レールのアニメーション中の実測値でペイン構成を切り替えると、ばねの揺れで一覧が出入りする。
                    val paneWidth = width - LocalNavigationRailTargetWidth.current
                    val split = rail && sidebar != null && width >= AndroidLayout.listDetailMinWindowWidth &&
                        paneWidth >= AndroidLayout.listPaneWidth + 1.dp + AndroidLayout.detailPaneMinWidth
                    if (!outgoing && (page is AndroidScreen.Channels || split) && retainChannelList != null) {
                        DisposableEffect(retainChannelList) {
                            val release = retainChannelList()
                            onDispose { release() }
                        }
                    }
                    Row(Modifier.fillMaxSize()) {
                        if (split) {
                            BoxWithConstraints {
                                // 折りたたみ中に一覧が戻っても、一時的に会話を狭くしない。
                                val listWidth = (maxWidth - AndroidLayout.detailPaneMinWidth - 1.dp)
                                    .coerceIn(0.dp, AndroidLayout.listPaneWidth)
                                Column(Modifier.width(listWidth).fillMaxHeight().testTag("channel-list-pane")) {
                                    ChannelPage(sidebar, colors, dispatch, reducedMotion = reduced)
                                }
                            }
                            Box(Modifier.width(1.dp).fillMaxHeight().background(colors.inputBoundary))
                        }
                        Box(Modifier.weight(1f).fillMaxHeight().clipToBounds()) {
                            content(page, ChatPane(colors, split, rail), state.value.feedDepth, state.value.feedVisitId)
                        }
                    }
                }
            }
        }
    }
}
