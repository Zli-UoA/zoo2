package zoo.android.ui

import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.EaseInOutSine
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Transition
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import kotlin.math.roundToInt
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first

// 退出中も画面は描く。下の画面へのタップの通り抜けと、開始済みの操作の確定を防ぐ。
private val inactivePage = Modifier.clearAndSetSemantics {}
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

    internal fun previewing(screen: AndroidScreen?) {
        previewRoute = screen?.motionRouteKey()
    }

    internal fun releaseFor(screen: AndroidScreen) =
        if (releasedRoute == screen.motionRouteKey()) releasedProgress else 0f
    val active by derivedStateOf { progress.value != 0f }
}

@Composable
fun AndroidScreens(
    screen: AndroidScreen,
    dark: Boolean,
    foreground: Boolean,
    dispatch: (AndroidUiAction) -> Unit,
    language: String? = null,
    interaction: AndroidInteractionSettings = AndroidInteractionSettings(),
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
    /** チャンネル一覧のフィルター。スクロール位置と同じく、呼び出し側がアカウント単位で持つ。 */
    channelListFilter: MutableState<ChannelListFilter> = rememberSaveable { mutableStateOf(ChannelListFilter.All) },
    /** スレッド表示の開閉状態。通常の一覧と分け、戻るプレビューにも渡す。 */
    collapsedThreadChannelSections: MutableState<ArrayList<String>> = rememberSaveable(pageState) { mutableStateOf(arrayListOf()) },
    homeScroll: Pair<String, LazyListState>? = null,
    homeHeader: CollapsingHeaderState? = null,
    backGesture: BackGesture? = null,
    backPreview: () -> AndroidScreen? = { null },
    historyEntryIds: Set<String>? = null,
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
        val route = screen.pageStateKey(homeScroll != null)
        LaunchedEffect(pageState, route, historyEntryIds) {
            val updated = recentRoutes.filterNot { it == route } + route
            val retained = updated.filter { key ->
                !key.startsWith(THREAD_VISIT_STATE_PREFIX) || historyEntryIds == null ||
                    key.removePrefix(THREAD_VISIT_STATE_PREFIX).substringBefore(':') in historyEntryIds
            }.takeLast(32)
            updated.filterNot { it in retained }.forEach(pageState::removeState)
            recentRoutes = ArrayList(retained)
        }
    }
    val conversationPreview = remember(pageState) { ConversationPreview() }
    val collapsedChannelSections = rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    val railPreference = LocalNavigationRailPreference.current ?: rememberSaveable { mutableStateOf<Boolean?>(null) }
    CompositionLocalProvider(
        LocalNavigationRailPreference provides railPreference,
        LocalHapticFeedback provides haptics,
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
        val currentMotionRoute = screen.motionRouteKey()
        val destination = if (!interaction.reducedMotion && backGesture?.active == true) {
            backPreview()?.takeIf { it.motionRouteKey() != currentMotionRoute }
        } else null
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
                    LocalPreviewPosition provides conversationPreview.position?.takeIf { it.route == preview.routeKey() },
                    LocalPreviewHeader provides conversationPreview.header?.takeIf { it.route == preview.routeKey() },
                    LocalSaveableStateRegistry provides null,
                    LocalSearchPosition provides previewSearch,
                    LocalChannelListState provides remember(channelListState) { channelListState.previewCopy() },
                ) {
                    RenderAndroidScreen(preview, dark, false, {}, language, interaction, { 0f }, { null }, {},
                        false, previewHome, previewHomeHeader, { _, _ -> }, detailColors)
                }
                Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures {} }.drawBehind {
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * (1f - kotlin.math.abs(backGesture.progress.value)))
                })
            }
        }
      ChatPanes(screen, sidebar, dark, language, dispatch, interaction.reducedMotion,
          backGesture, destination, previewLayer, retainChannelList) { pageScreen, detailColors, railNavigation ->
        val render: @Composable (AndroidScreen, Boolean) -> Unit = { visibleScreen, interactive ->
            val id = visibleScreen.routeKey()
            val active = id == currentRoute
            val acceptInput by rememberUpdatedState(interactive)
            pageState.SaveableStateProvider(visibleScreen.pageStateKey(homeScroll != null)) {
                CompositionLocalProvider(
                    LocalPageInteractive provides (active && interactive),
                    LocalPageActive provides active,
                    LocalConversationPreview provides conversationPreview,
                ) {
                    Box(if (active && interactive) Modifier else inactivePage) {
                        RenderAndroidScreen(visibleScreen, dark, foreground && active,
                            { action ->
                                if (id == currentRoute && (acceptInput || action == AndroidUiAction.LoadOlderMessages)) {
                                    currentDispatch(action)
                                }
                            },
                            language, interaction, remoteAudioLevel, loadNotificationAvatar, loadNotificationReactions,
                            showLoadingDetail && id == waitingRoute, homeScroll, homeHeader, photo, detailColors,
                            sessionActions.takeIf { active })
                    }
                }
            }
        }
        if (interaction.reducedMotion) {
            render(pageScreen, true)
            return@ChatPanes
        }
        // 読み込み完了や新着で画面データが変わっても、同じ経路の移動は中断しない。
        // 遷移元は離れる直前の内容を保持する。
        val route = key(if (pageScreen is AndroidScreen.Home) pageScreen.pageStateKey(homeScroll != null)
            else pageScreen.motionRouteKey()) { rememberUpdatedState(pageScreen) }
        val transition = key(railNavigation) { updateTransition(route, label = "Android screen") }
        // 中断時の currentState は開きかけの画面を指すため、直近の遷移完了時の画面を覚えておく。
        var settledRoute by remember { mutableStateOf(pageScreen.motionRouteKey()) }
        val settled = !transition.isRunning && transition.currentState == transition.targetState
        if (settled) {
            SideEffect { settledRoute = pageScreen.motionRouteKey() }
        }
        val direction = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) 1 else -1
        val from = transition.segment.initialState.value
        val to = transition.segment.targetState.value
        val chat = from.isChatStep(to)
        // 右端から戻ると、退出中の画面より先に親の送信ボタンが露出する。
        val returning = chat && from.chatDepth() > to.chatDepth() &&
            (transition.isRunning || transition.currentState != transition.targetState)
        // 指を離した位置と向きは、履歴の更新後もこの遷移が終わるまで保つ。
        val released = remember(from.motionRouteKey(), to.motionRouteKey()) { backGesture?.releaseFor(to) ?: 0f }
        val settingsRelease = released.takeIf { from.isSettingsDetailOf(to) } ?: 0f
        val settingsPreview = destination != null &&
            (pageScreen is AndroidScreen.Settings || pageScreen.isSettingsDetailOf(destination))
        // 設定の子画面が退出中でも、現在の設定画面から戻り先をプレビューできる。
        val preview = destination?.takeIf {
            ((settingsPreview && (settingsRelease != 0f || settled)) ||
                (settledRoute == currentMotionRoute && !transition.isRunning)) &&
                (detailColors == null || it.chatDepth() >= 0)
        }
        // 進捗だけの変化は描画レイヤーで扱う。設定では現在の画面だけを動かす。
        val previewMotion = if (preview == null || backGesture == null) Modifier else Modifier.graphicsLayer {
            translationX = size.width * BackMotion.travelFraction * backGesture.progress.value
        }
        val postRelease = released.takeIf { from.isHomeDetailOf(to) } ?: 0f
        if (pageScreen.routeKey() == currentRoute) SideEffect {
            backGesture?.previewing(if (detailColors != null && destination?.chatDepth() == -1) destination else preview)
        }
        if (backGesture != null && backGesture.releasedProgress != 0f) SideEffect { backGesture.releasedProgress = 0f }
        // 次の戻る操作では、新しい戻り先の暗幕をその操作の確定位置から薄くする。
        val settingsScrim = if (settingsRelease == 0f) null else key(route) {
            transition.animateFloat(transitionSpec = { settingsExitTween() }, label = "Settings back scrim") {
                if (it == route) 0f else BackMotion.previewScrim * (1f - kotlin.math.abs(settingsRelease))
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
                        render(channelList, current)
                    }
                }
            }
            if (preview != null && listPreview == null && backGesture != null) {
                previewLayer(preview, detailColors)
            }
            transition.AnimatedContent(
                modifier = if (settingsPreview) Modifier else previewMotion,
                // タブ同士は同じ描画枠を即座に差し替え、各画面の保存状態は routeKey で分ける。
                contentKey = { if (it.value.isTopLevel()) "tabs" else it.value.motionRouteKey() },
                transitionSpec = {
                    val source = initialState.value
                    val target = targetState.value
                    val opening = target.isDetailOf(source)
                    val closing = source.isDetailOf(target)
                    // 下の画面は不透明なまま残し、上に重ねる画面だけを動かす。
                    // 両方を同時に薄くすると、途中でウィンドウの背景が透ける。
                    when {
                        source.isChatStep(target) -> {
                            // 戻り先は手前の画面より下に置く。両画面の寸法は動かさない。
                            (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                                if (target.chatDepth() < source.chatDepth()) {
                                    targetContentZIndex = target.chatDepth() - 2f
                                }
                            } using null
                        }
                        settingsRelease != 0f -> {
                            val remaining = kotlin.math.sign(settingsRelease) - settingsRelease * BackMotion.travelFraction
                            val slide = slideOutHorizontally(settingsExitTween()) {
                                (it * remaining).roundToInt()
                            }
                            (EnterTransition.None togetherWith slide).apply {
                                // 詳細 → カテゴリ → 設定トップの順に下に重ねる。
                                targetContentZIndex = if (target is AndroidScreen.Settings) -2f else -1f
                            } using null
                        }
                        target.isHomeDetailOf(source) || source.isHomeDetailOf(target) ->
                            homeDetailTransition(opening, direction, postRelease)
                        released != 0f -> EnterTransition.None togetherWith ExitTransition.None
                        // 遷移の途中で戻ると、元の画面が下に残っている。手前の画面だけを消す。
                        settledRoute == target.motionRouteKey() && source.motionRouteKey() != settledRoute ->
                            EnterTransition.None togetherWith fadeOut(tween(90))
                        opening || closing -> detailTransition(opening, layoutDirection)
                        else -> EnterTransition.None togetherWith ExitTransition.None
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
                val settingsOffset = remember(this.transition.targetState == EnterExitState.PostExit) {
                    settingsRelease.takeIf { page.routeKey() == from.routeKey() } ?: 0f
                }
                val postOffset = remember(this.transition.targetState == EnterExitState.PostExit) {
                    postRelease.takeIf { page.routeKey() == from.routeKey() } ?: 0f
                }
                val motion = if (postOffset != 0f) Modifier.graphicsLayer {
                    translationX = size.width * BackMotion.travelFraction * postOffset
                } else if (settingsOffset != 0f) {
                    // slideOutHorizontally は、指を離した位置から残りの距離だけ動かす。
                    Modifier.graphicsLayer { translationX = size.width * BackMotion.travelFraction * settingsOffset }
                } else if (settingsPreview && state == route) previewMotion else if (!chat) Modifier else {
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
                val scrim = if (state != route || settingsScrim == null) Modifier else Modifier.drawWithContent {
                    drawContent()
                    drawRect(Color.Black, alpha = settingsScrim.value)
                }
                Box(motion.then(scrim)) { key(page.pageStateKey(homeScroll != null)) { render(page, !(returning && page is AndroidScreen.Conversation)) } }
            }
        }
      }
    }
}

private fun LazyListState.previewCopy() = LazyListState(firstVisibleItemIndex, firstVisibleItemScrollOffset)

private fun AndroidScreen.isTopLevel() = this is AndroidScreen.Home || this is AndroidScreen.Channels ||
    this is AndroidScreen.Notifications || this is AndroidScreen.Search || this is AndroidScreen.Bubble || this is AndroidScreen.Settings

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
private fun Transition<State<AndroidScreen>>.animateChatLayer(depth: Int, released: Boolean): State<Float> =
    animateFloat(transitionSpec = {
        when {
            !initialState.value.isChatStep(targetState.value) -> snap()
            targetState.value.chatDepth() >= depth -> tween(BackMotion.openMillis, easing = EaseInOutSine)
            else -> tween(BackMotion.closeMillis, easing = if (released) LinearOutSlowInEasing else EaseInOutSine)
        }
    }, label = if (depth == 1) "Channel" else "Thread") {
        if (it.value.chatDepth() >= depth) 1f else 0f
    }

private fun <T> settingsExitTween() = tween<T>(BackMotion.closeMillis, easing = LinearOutSlowInEasing)

private fun AndroidScreen.isSettingsDetailOf(parent: AndroidScreen) = when (this) {
    is AndroidScreen.SettingsDetail -> this.parent == TopPage.Settings && isDetailOf(parent)
    is AndroidScreen.EditChannel -> this.parent == TopPage.Settings && isDetailOf(parent)
    else -> false
}

private fun AndroidScreen.isDetailOf(parent: AndroidScreen): Boolean = when (this) {
    is AndroidScreen.ChannelSettings -> parent is AndroidScreen.Conversation ||
        (notificationsOnly && parent is AndroidScreen.ChannelSettings && !parent.notificationsOnly && parent.id == id)
    is AndroidScreen.EditChannel -> parent is AndroidScreen.ChannelSettings || parent is AndroidScreen.Channels ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId == "account")
    is AndroidScreen.SettingsDetail -> parent is AndroidScreen.Settings || parent is AndroidScreen.ChannelSettings ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId != null && settingsParent(settingsId) == parent.settingsId)
    is AndroidScreen.Post, is AndroidScreen.PostLoading -> parent is AndroidScreen.Home || parent is AndroidScreen.Conversation || parent is AndroidScreen.Profile
    is AndroidScreen.NewPost, is AndroidScreen.Profile -> parent is AndroidScreen.Home
    else -> false
}

private fun AndroidScreen.isHomeDetailOf(parent: AndroidScreen) =
    parent is AndroidScreen.Home && (this is AndroidScreen.NewPost || this is AndroidScreen.Post ||
        this is AndroidScreen.PostLoading || this is AndroidScreen.Profile)

private const val THREAD_VISIT_STATE_PREFIX = "thread-visit:"

// 同じ親を開いた別の履歴項目には、リンク処理やスクロール位置を引き継がない。
private fun AndroidScreen.pageStateKey(externalHomeViewport: Boolean): String =
    if (this is AndroidScreen.Thread && visitId.isNotEmpty()) "$THREAD_VISIT_STATE_PREFIX$visitId:${root.id}"
    else if (this is AndroidScreen.Home && externalHomeViewport) "home" else routeKey()

// 通常・未読・リンク先の履歴で保存位置が変わっても、同じ会話として移動を続ける。
private fun AndroidScreen.motionRouteKey() =
    if (this is AndroidScreen.Conversation) "channel:$id" else routeKey()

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
    sessionActions: (@Composable (AndroidColors) -> Unit)? = null,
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
    val body: @Composable ColumnScope.(AndroidColors) -> Unit = { colors ->
        sessionActions?.invoke(colors)
        when (screen) {
            is AndroidScreen.Home -> HomePage(if (foreground) screen else screen.copy(noticeReads = null, onCachedMediaDrawn = null), colors, dispatch,
                scroll = homeScroll?.takeIf { it.first == screen.timeline }?.second ?: rememberLazyListState(),
                headerState = homeHeader, foreground = foreground, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Channels -> ChannelPage(screen, colors, dispatch, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Notifications -> NotificationPage(screen.items, foreground, colors,
                nextCursor = screen.nextCursor, loadAvatar = loadNotificationAvatar, loadReactions = loadNotificationReactions,
                onViewed = { dispatch(AndroidUiAction.ViewedNotification(it)) },
                onOpen = { dispatch(AndroidUiAction.OpenNotification(it)) },
                loadMore = { dispatch(AndroidUiAction.LoadMoreNotifications) },
                appendFailed = screen.appendFailed, loadFailed = screen.loadFailed, retry = { dispatch(AndroidUiAction.RetryNotifications) },
                respond = { actor, activity, accept -> dispatch(AndroidUiAction.RespondFollow(actor, activity, accept)) },
            )
            is AndroidScreen.Bubble -> BubblePage(screen, colors, dispatch)
            is AndroidScreen.Settings -> SettingsPage(screen.groups, colors, openSetting, toggle)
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
                scopeNote = screen.scopeNote) { scroll, viewport ->
                if (screen.editTabs) NavigationTabSettings(colors, scroll, viewport) { dispatch(AndroidUiAction.SaveTabs(it)) }
                screen.microphoneTest?.invoke(colors)
                screen.keywords?.let { NotificationKeywordSettings(it, colors) { action ->
                    dispatch(AndroidUiAction.EditKeywords(action))
                } }
            }
            is AndroidScreen.ChannelSettings -> SettingsPage(
                screen.groups, colors, openSetting, toggle,
                if (screen.notificationsOnly) androidLabel("notifications.title", "通知") else screen.channel,
                back,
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

private fun AnimatedContentTransitionScope<*>.detailTransition(
    opening: Boolean, direction: androidx.compose.ui.unit.LayoutDirection,
): androidx.compose.animation.ContentTransform {
    val sign = if (opening == (direction == androidx.compose.ui.unit.LayoutDirection.Ltr)) 1 else -1
    val slide = slideInHorizontally(tween(if (opening) 200 else 180)) { sign * it / 7 }
    return (fadeIn(tween(160)) + slide) togetherWith ExitTransition.KeepUntilTransitionsFinished
}

private fun AnimatedContentTransitionScope<*>.homeDetailTransition(opening: Boolean, direction: Int, release: Float): androidx.compose.animation.ContentTransform =
    if (opening) {
        (slideInHorizontally(tween(BackMotion.openMillis, easing = EaseInOutSine)) { it * direction }
            togetherWith ExitTransition.KeepUntilTransitionsFinished) using null
    } else {
        // 戻り先を固定し、手前の画面だけを指を離した位置から画面端まで送る。
        val travel = if (release == 0f) direction.toFloat() else kotlin.math.sign(release) - release * BackMotion.travelFraction
        val slide = slideOutHorizontally(tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)) {
            (it * travel).roundToInt()
        }
        (EnterTransition.None togetherWith slide).apply { targetContentZIndex = -1f } using null
    }

private data class ChatPane(val colors: AndroidColors, val split: Boolean, val rail: Boolean)

private fun AndroidScreen.opensConversationFrom(parent: AndroidScreen) =
    chatDepth() > 0 && (parent is AndroidScreen.Home || parent is AndroidScreen.Search || parent is AndroidScreen.Notifications)

// レール表示では会話内の移動と、設定など画面全体の移動を分ける。
// 一覧の有無が変わっても外側の遷移元を保持し、戻るプレビューにも本来の幅を渡す。
@Composable
private fun ChatPanes(
    screen: AndroidScreen, list: AndroidScreen.Channels?, dark: Boolean, language: String?,
    dispatch: (AndroidUiAction) -> Unit, reduced: Boolean, gesture: BackGesture?, preview: AndroidScreen?,
    previewLayer: @Composable (AndroidScreen, ChatPane?) -> Unit,
    retainChannelList: (() -> (() -> Unit))?,
    content: @Composable (AndroidScreen, ChatPane?, Int) -> Unit,
) {
    val direction = androidx.compose.ui.platform.LocalLayoutDirection.current
    val slideDirection = if (direction == LayoutDirection.Ltr) 1f else -1f
    var railNavigation by remember { mutableIntStateOf(0) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        // 幅が変わっても会話は同じ場所で描き、スクロール位置と入力状態を保つ。
        val allowRail = !LocalConversationWindow.current
        val rail = allowRail && maxWidth >= AndroidLayout.railMinWidth
        val chat = screen.chatDepth() >= 0
        val fullPreview = chat && preview != null && preview.chatDepth() < 0
        if (fullPreview) previewLayer(preview, null)
        val host = key(chat) { rememberUpdatedState(screen to list) }
        // ページの保存キーは保ち、レールで選んだ画面への遷移だけを即時にする。
        val transition = key(railNavigation) { updateTransition(host, label = "Channel layout") }
        // 一覧と会話をまとめて動かす場合も、指を離した位置から画面端まで移動を続ける。
        val released = remember(host) { if (reduced) 0f else gesture?.releaseFor(screen) ?: 0f }
        val source = transition.segment.initialState.value.first
        val target = transition.segment.targetState.value.first
        val fullSlide = !reduced && (target.opensConversationFrom(source) || source.opensConversationFrom(target))
        val slide = fullSlide || released != 0f
        val chatFraction = transition.animateFloat(transitionSpec = {
            when {
                released != 0f -> tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)
                !fullSlide -> snap()
                targetState.value.first.chatDepth() > 0 -> tween(BackMotion.openMillis, easing = EaseInOutSine)
                else -> tween(BackMotion.closeMillis, easing = EaseInOutSine)
            }
        }, label = "Channel layout slide") { if (it.value.first.chatDepth() >= 0) 1f else 0f }
        transition.AnimatedContent(
            contentKey = { it.value.first.chatDepth() >= 0 },
            modifier = if (!fullPreview || gesture == null) Modifier else Modifier.graphicsLayer {
                translationX = size.width * BackMotion.travelFraction * gesture.progress.value
            },
            transitionSpec = {
                val source = initialState.value.first
                val target = targetState.value.first
                val opening = target.isDetailOf(source)
                when {
                    slide -> (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                        if (released != 0f || !chat) targetContentZIndex = -1f
                    } using null
                    !reduced && (opening || source.isDetailOf(target)) -> detailTransition(opening, direction)
                    else -> EnterTransition.None togetherWith ExitTransition.None
                }
            },
        ) { state ->
            val (page, sidebar) = state.value
            val outgoing = state !== host
            val moving = if (released != 0f) outgoing else page.chatDepth() >= 0
            val motion = when {
                !slide -> Modifier
                moving -> Modifier.graphicsLayer {
                    val distance = if (released != 0f && chat) chatFraction.value else 1f - chatFraction.value
                    val start = BackMotion.travelFraction * released
                    val end = if (released == 0f) slideDirection else kotlin.math.sign(released)
                    translationX = size.width * lerp(start, end, distance)
                }
                else -> Modifier.drawWithContent {
                    drawContent()
                    val covered = if (released != 0f && chat) 1f - chatFraction.value else chatFraction.value
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * covered * (1f - kotlin.math.abs(released)))
                }
            }
            Box(if (outgoing) motion.then(inactivePage) else motion) {
                if (page.chatDepth() < 0) {
                    content(page, null, railNavigation)
                    return@Box
                }
                val safe = WindowInsets.safeDrawing.asPaddingValues()
                val width = this@BoxWithConstraints.maxWidth - safe.calculateLeftPadding(direction) - safe.calculateRightPadding(direction)
                AndroidShell(null, dark, {
                    if (it != TopPage.Channels || page !is AndroidScreen.Channels) railNavigation++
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
                            content(page, ChatPane(colors, split, rail), railNavigation)
                        }
                    }
                }
            }
        }
    }
}
