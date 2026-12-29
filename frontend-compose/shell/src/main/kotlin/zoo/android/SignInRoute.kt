package zoo.android

import androidx.activity.compose.BackHandler
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withContext
import zoo.DecodedImageCache
import zoo.PreviewData
import zoo.android.ui.*

internal data class StartupImageLoaders(
    val load: suspend (TimelineMedia) -> ImageBitmap?,
    val cached: (TimelineMedia) -> ImageBitmap?,
)

@Composable
internal fun rememberStartupImages(
    startupChannels: StartupDisplaySource?, startupAccount: ShareAccount?,
    restoredImages: DecodedImageCache?, visible: Boolean,
): StartupImageLoaders {
    val source = startupChannels?.takeIf { it.folders.account == startupAccount }
    val images by key(source, visible) {
        produceState<StartupImages?>(null) {
            val snapshot = source ?: return@produceState
            if (!visible) return@produceState
            var opened: StartupImages? = null
            try {
                withContext(Dispatchers.IO) { opened = snapshot.openImages() }
                value = opened
                awaitCancellation()
            } finally {
                withContext(NonCancellable + Dispatchers.IO) { opened?.close() }
            }
        }
    }
    val loadCachedImage = remember(images, startupAccount, restoredImages) {
        val load: suspend (TimelineMedia) -> ImageBitmap? = { media ->
            images?.load(media, restoredImages)
        }
        load
    }
    val cachedImage = remember(startupAccount, restoredImages) {
        { media: TimelineMedia -> startupAccount?.let { restoredTimelineImage(it.server, restoredImages, media) } }
    }
    return StartupImageLoaders(loadCachedImage, cachedImage)
}

/** 自動では再試行しないときも、保存した宛先を閉じずにログインをやり直せる。 */
fun StartupFailure.detailActions(retryLogin: (() -> Unit)?): (@Composable (AndroidColors) -> Unit)? {
    if (!retry || onReconnect || retryLogin == null) return null
    return { colors -> AutoLoginRetry(colors, error, retryLogin) }
}

@Composable
fun SignInRoute(
    dark: Boolean,
    language: String,
    restoring: Boolean,
    savedHomeDisplay: SavedHomeDisplay?,
    selectedPage: TopPage,
    selectPage: (TopPage) -> Unit,
    channelId: String?,
    dispatch: (AndroidUiAction) -> Unit,
    draft: InputState,
    startupSends: List<StartupAction.Send>,
    searchText: String,
    searchType: zoo.GlobalSearchType,
    cachedLinkPreviews: Map<String, PreviewData?>,
    restoreLinkPreview: suspend (String) -> Unit,
    error: String,
    homeScroll: HomeScrollState,
    startupChannels: StartupDisplaySource?,
    restoredImages: DecodedImageCache?,
    retry: (() -> Unit)?,
    restoreDiagnostics: String,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
    channelListFilterState: MutableState<ChannelListFilter>? = null,
    collapsedThreadSections: MutableState<ArrayList<String>>? = null,
    threadId: String? = null,
    focusedMessage: String? = null,
    linkedThreadId: String? = null,
    startupPostId: String? = null,
    startupComposer: InputState? = null,
    openStartupPost: (String?) -> Unit = {},
    visit: String = "",
    onFrame: (StartupFrame?) -> Unit = {},
    initialFrame: StartupFrame? = null,
    detailActions: (@Composable (AndroidColors) -> Unit)? = null,
) {
    val startupAccount = startupChannels?.folders?.account
    val cachedChannelPageState = key(startupAccount) { rememberSaveableStateHolder() }
    val context = LocalContext.current
    val login = rememberSignInStore(restoring, restoreDiagnostics, retry, connect)
    val form by login.state.collectAsState()
    val editing = form.editing
    val busy = form.busy
    BackHandler(editing && !busy) { login.dispatch(SignInIntent.Edit(false)) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val lifecycleState by lifecycle.currentStateFlow.collectAsState()
    val showCache = !editing && (restoring || retry != null)
    val visible = lifecycleState.isAtLeast(Lifecycle.State.STARTED) && showCache
    val (loadCachedImage, cachedImage) = rememberStartupImages(startupChannels, startupAccount, restoredImages, visible)
    val translator = remember(context, language) { AppTranslator(context) }
    val composer = startupComposer?.takeIf {
        showCache && selectedPage == TopPage.Home && startupPostId == null && startupChannels != null
    }
    val destination = StartupDestination(visit, selectedPage, channelId, threadId, focusedMessage, linkedThreadId,
        startupPostId, composing = composer != null)
    val home = remember(savedHomeDisplay) { savedHomeDisplay?.let(::StartupHomeSource) }
    val owner = rememberCoroutineScope()
    val perform by rememberUpdatedState<(AndroidUiAction) -> Unit> { action ->
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            when {
                startupPostId != null && action == AndroidUiAction.Back -> openStartupPost(null)
                action is AndroidUiAction.OpenPost && startupChannels != null && startupPostId == null &&
                    (selectedPage == TopPage.Notifications || selectedPage == TopPage.Home) ->
                    openStartupPost(action.id)
                action is AndroidUiAction.Navigate -> {
                    if (startupPostId != null) openStartupPost(null)
                    selectPage(action.page)
                }
                else -> {
                    if (startupPostId != null && (action is AndroidUiAction.OpenChannel || action is AndroidUiAction.OpenChannelThread)) {
                        openStartupPost(null)
                    }
                    dispatch(action)
                }
            }
        }
    }
    val pages = remember(startupChannels, language) {
        val reader = startupChannels?.reader(language, translator)
        StartupPageStore(owner, StartupPageState(destination, visible, home), reader) { perform(it) }
    }
    DisposableEffect(pages) { onDispose { pages.close() } }
    // A stopped Activity can pause composition before another SideEffect runs. Detach reads immediately.
    DisposableEffect(pages, lifecycle, destination, showCache, home) {
        fun display() = pages.display(destination, showCache && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED), home)
        val observer = LifecycleEventObserver { _, _ -> display() }
        lifecycle.addObserver(observer)
        display()
        onDispose { lifecycle.removeObserver(observer) }
    }
    val displayed by key(pages) { pages.state.collectAsState() }
    val page = displayed.forDisplay(destination, visible, home)
    val frame = remember(startupAccount, destination, page.detail, page.timeline, page.inbox, home, showCache) {
        if (!showCache || startupAccount == null) return@remember null
        val notices = page.inbox?.notifications
        if (selectedPage == TopPage.Notifications && startupPostId == null && notices?.items?.isNotEmpty() == true) {
            StartupFrame(startupAccount, destination, AndroidScreen.Notifications(notices.items), notices)
        } else page.displayedDetail(language)?.let { StartupFrame(startupAccount, destination, it) }
    } ?: initialFrame?.takeIf {
        visible && page.detail == null && it.account == startupAccount && it.destination == destination
    }
    SideEffect { onFrame(frame) }
    val cachedNotifications = page.inbox?.notifications ?: CachedNotifications()
    val index = page.inbox?.index ?: startupChannels?.initialIndex?.takeIf { startupChannels.initialLanguage == language }
    val send: (AndroidUiAction) -> Unit = remember(pages, destination) {
        { action -> pages.dispatch(StartupPageAction(destination, action)) }
    }
    val startupTimeline = savedHomeDisplay?.timeline
    val accountKey = startupChannels?.accountKey
    if (composer != null || startupPostId != null && startupChannels != null && !editing) {
        val screen = if (composer != null) AndroidScreen.NewPost(composer, emptyList(), showPhotos = false)
            else frame?.screen ?: AndroidScreen.PostLoading(online = restoring, failed = false, parent = selectedPage)
        BackHandler { send(AndroidUiAction.Back) }
        CompositionLocalProvider(
            LocalTimelineImage provides loadCachedImage,
            LocalCachedTimelineImage provides cachedImage,
            LocalUnreadNotificationCount provides { cachedNotifications.unreadCount },
            LocalSavedLinkPreviews provides cachedLinkPreviews,
            LocalRestoreLinkPreview provides restoreLinkPreview,
        ) {
            AndroidScreens(screen, dark, foreground = false, dispatch = send, language = language,
                sessionActions = detailActions) { _, _ -> }
        }
        return
    }

    val startupHeader = if (accountKey != null && startupTimeline != null) {
        homeScroll.header(accountKey, startupTimeline)
    } else null
    val loginRequired = !restoring && retry == null
    val startupPage = selectedPage.takeUnless { loginRequired || (editing && !busy) || channelId != null }
    StartupNavigation(
        page = startupPage,
        settingsSurface = startupPage == TopPage.Settings,
        // ログイン画面と接続先の設定ではレールを出さない。キャッシュの会話を開いている間は、レールで親のタブを選択中にする。
        section = selectedPage.takeUnless { loginRequired || (editing && !busy) },
        allowRail = !loginRequired && !(editing && !busy),
        dark = dark, language = language,
        homeHeader = startupHeader.takeIf { selectedPage == TopPage.Home && channelId == null && !loginRequired && !editing },
        onSelect = { send(AndroidUiAction.Navigate(it)) },
        unreadNotificationCount = cachedNotifications.unreadCount,
        cachedLinkPreviews = cachedLinkPreviews,
        restoreLinkPreview = restoreLinkPreview,
        label = { key, args -> translator.t(key, *args) },
    ) { colors ->
        SignInPanel(colors, login, form, error, restoreDiagnostics, restoring, retry) { sessionActions ->
            if (selectedPage == TopPage.Channels) {
                // 保存済みアカウントの判定と読み込み中は、空の一覧を挟まずナビゲーションだけを出す。
                if (restoring && startupChannels == null && channelId == null) return@SignInPanel
                key(startupAccount) {
                    if (channelId == null && startupChannels != null && index != null) {
                        val restored = remember(startupChannels, index, language) {
                            StartupChannelRows(startupChannels.folders.account, startupChannels.saved, language,
                                index.connectedSections, index.topics)
                        }
                        SideEffect { startupChannels.folders.startupList = restored }
                    }
                    if (channelId != null) detailActions?.invoke(colors)
                    CachedChannels(
                        startupChannels, index, channelId, send, draft, startupSends,
                        colors = colors, loadImage = loadCachedImage, cachedImage = cachedImage,
                        pageState = cachedChannelPageState, sessionActions = sessionActions,
                        channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections,
                        threadId = threadId, focusedMessage = focusedMessage, linkedThreadId = linkedThreadId,
                        restoring = restoring, screen = frame?.screen,
                    )
                }
            } else if (selectedPage == TopPage.Notifications) {
                cachedChannelPageState.SaveableStateProvider("notifications") {
                    NotificationPage(
                        cachedNotifications.items, foreground = false, colors, nextCursor = null,
                        loadAvatar = { url -> loadCachedImage(TimelineMedia(url, "", TimelineMediaKind.Image, url = url)) },
                        loadReactions = {}, onViewed = {}, onOpen = { path ->
                            if (path.startsWith("post:")) send(AndroidUiAction.OpenPost(path.removePrefix("post:")))
                            else send(AndroidUiAction.OpenNotification(path))
                        }, loadMore = {}, loadFailed = false, retry = {}, respond = { _, _, _ -> },
                        sessionActions = sessionActions,
                    )
                }
            } else if (selectedPage == TopPage.Search) {
                val search = SearchScreenState(searchText, "", searchType, awaitingSession = true)
                SearchPage(AndroidScreen.Search(search), colors, send, sessionActions)
            } else if (selectedPage == TopPage.Bubble) {
                BubblePage(AndroidScreen.Bubble(emptyList(), draft.copy(live = true, characterLimit = 1000)), colors, send, sessionActions)
            } else if (selectedPage == TopPage.Settings) {
                val tabs = LocalNavigationTabs.current
                val hidden = tabs.hiddenGroup { translator.t(it) }
                SettingsPage(listOf(hidden).filter { it.entries.isNotEmpty() }, colors,
                    open = { tabs.shortcut(it)?.let { tab -> send(AndroidUiAction.Navigate(tab)) } },
                    toggle = { _, _ -> },
                    sessionActions = sessionActions?.let { actions -> { _, _ -> actions() } })
            } else {
                val posts = page.homeRows(language).orEmpty()
                if (savedHomeDisplay != null && page.timeline != null) SideEffect {
                    savedHomeDisplay.present(language, posts)
                }
                val scroll = remember(homeScroll, accountKey, startupTimeline) {
                    if (accountKey == null || startupTimeline == null) null else homeScroll.open(accountKey, startupTimeline)
                }
                if (accountKey != null && startupTimeline != null && scroll != null) {
                    homeScroll.CancelRestoreOnScroll(accountKey, startupTimeline, scroll)
                    SideEffect {
                        homeScroll.restoreAnchor(accountKey, startupTimeline, posts, header = sessionActions != null)
                    }
                }
                CompositionLocalProvider(
                    LocalTimelineImage provides loadCachedImage,
                    LocalCachedTimelineImage provides cachedImage,
                ) {
                    HomePage(
                        AndroidScreen.Home(posts, startupTimeline),
                        colors,
                        dispatch = send,
                        scroll = scroll ?: rememberLazyListState(),
                        headerState = startupHeader,
                        sessionActions = sessionActions,
                    )
                }
            }
        }

    }
}

@Composable
private fun ColumnScope.CachedChannels(
    startup: StartupDisplaySource?,
    index: StartupIndex?,
    channelId: String?,
    dispatch: (AndroidUiAction) -> Unit,
    draft: InputState,
    startupSends: List<StartupAction.Send>,
    colors: AndroidColors,
    loadImage: suspend (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap?,
    cachedImage: (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap?,
    pageState: SaveableStateHolder,
    sessionActions: (@Composable () -> Unit)?,
    channelListFilterState: MutableState<ChannelListFilter>?,
    collapsedThreadSections: MutableState<ArrayList<String>>?,
    threadId: String?,
    focusedMessage: String?,
    linkedThreadId: String?,
    restoring: Boolean,
    screen: AndroidScreen?,
) {
    val translate = LocalAndroidTranslation.current
    val saved = startup?.saved
    if (channelId == null) {
        val sections = index?.sections.orEmpty()
        CompositionLocalProvider(LocalTimelineImage provides loadImage, LocalCachedTimelineImage provides cachedImage,
            LocalThemeTopicFolderState provides startup?.folders?.expansion) {
            pageState.SaveableStateProvider("cached-channel-list") {
                ChannelPage(AndroidScreen.Channels(sections, themeTopics = index?.topics.orEmpty(),
                    unreadReady = saved?.readPositions != null, threadsLoaded = saved?.joinedThreads != null),
                    colors, dispatch, sessionActions = sessionActions,
                    channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections)
            }
        }
    } else {
        val selectedChannel = index?.channels?.get(channelId)
        val row = selectedChannel?.let { startup?.rowsById?.get(it.id) }
        val initial = remember(startup, channelId, selectedChannel, translate) {
            AndroidScreen.Conversation(channelId, selectedChannel?.title.orEmpty(), "", emptyList(), InputState(),
                lockedTitle = selectedChannel?.let { it.direct && it.encrypted } == true,
                channelDetails = cachedChannelHeader(row, selectedChannel?.encrypted?.takeIf { saved?.encryptionHistoryKnown == true }) {
                    translate(it, emptyArray())
                })
        }
        CompositionLocalProvider(
            LocalTimelineImage provides loadImage,
            LocalCachedTimelineImage provides cachedImage,
        ) {
            key(channelId, threadId, focusedMessage, linkedThreadId) {
                val author = androidLabel("members.you", "自分")
                val pending = startupSends.filter { it.channelId == channelId }.map { it.timelineItem(author) }
                // A separate placeholder lets the restored timeline use its saved viewport on its first layout.
                when (val restored = screen) {
                    is AndroidScreen.Thread -> ThreadPage(restored, colors, dispatch, settingsAvailable = false)
                    is AndroidScreen.Conversation -> ConversationPage(
                        restored.copy(input = draft, entries = restored.entries + pending, allowUnreadReposition = false),
                        colors, dispatch, back = { dispatch(AndroidUiAction.Back) },
                    )
                    else -> if (threadId == null && focusedMessage == null) {
                        ConversationPage(initial.copy(input = draft, entries = pending, allowUnreadReposition = false),
                            colors, dispatch, back = { dispatch(AndroidUiAction.Back) })
                    } else OpeningConversationPage(
                        AndroidScreen.OpeningConversation(
                            threadId?.let { "thread:$it" } ?: "channel:$channelId",
                            if (threadId != null) androidLabel("threads.title", "スレッド")
                            else selectedChannel?.title ?: androidLabel("channels.title", "チャンネル"),
                            restoring, threadChannelName = selectedChannel?.title?.takeIf { threadId != null },
                            lockedTitle = initial.lockedTitle,
                        ),
                        colors, back = { dispatch(AndroidUiAction.Back) },
                    )
                }
            }
        }
    }
}
