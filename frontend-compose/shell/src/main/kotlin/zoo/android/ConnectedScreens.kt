package zoo.android

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*
import zoo.phone.PhoneController

@Composable
fun ConnectedScreens(
    session: Session,
    platform: ScreenPlatform,
    phone: PhoneController,
    registry: ThemeTopicRegistry,
    enableNotifications: () -> Unit,
    background: () -> Unit,
    settingsVersion: Int = 0,
    savedHomeDisplay: SavedHomeDisplay? = null,
    restoredHomeImages: DecodedImageCache? = null,
    cachedLinkPreviews: Map<String, PreviewData?> = emptyMap(),
    startupActions: SnapshotStateList<StartupAction>? = null,
    startupEntry: ActivityEntryState? = null,
    startupFrame: StartupFrame? = null,
    startupChannels: StartupDisplaySource? = null,
    startupPostDraft: InputState? = null,
    startupChannelDrafts: Map<String, InputState> = emptyMap(),
    startupRecoveredSends: Map<String, RecoveredSend?> = emptyMap(),
    startupBubbleDraft: String = "",
    shareStartupBubbleDraft: Boolean = false,
    startupSearchInput: String? = null,
    consumeStartupInputs: () -> Unit = {},
    homeScroll: HomeScrollState,
    shortcut: ShareShortcut? = null,
    incoming: IncomingShare? = null,
    finishShare: () -> Unit = {},
    shareList: ShareDestinationListState,
    shareReceivedWithoutSession: Boolean = false,
    cachedShareDestinations: List<ChannelSection> = emptyList(),
    pendingDestination: PendingShareDestination? = null,
    consumeDestination: () -> Unit = {},
    callPresentation: Int = 0,
    navigation: NavigationHistory,
    openBubbleChannel: ((String) -> Unit)? = null,
    openIncomingSettings: (() -> Unit)? = null,
    openPictureInPicture: ((String) -> Unit)? = null,
    /** 通話エンジンの WebView（映像タイルを描く）。映像の面に埋め込む。読むと再構成される状態にすること。 */
    callVideoView: () -> android.view.View? = { null },
    contentLink: ContentAppLink? = null,
    consumeContentLink: () -> Unit = {},
    zap: ZapPresentation = remember(session) { ZapPresentation() },
    channelListFilterState: MutableState<ChannelListFilter>? = null,
    collapsedThreadSections: MutableState<ArrayList<String>>? = null,
    reducedMotion: Boolean = platform.env.reducedMotion,
    /** 元日ならその年。本番の入口からだけ渡し、テストでは既定の null のままにする。 */
    omikujiYear: Int? = null,
) {
    val deniedChannels by session.repo.channelsWithoutAccess.collectChannelState()
    val activityContext = androidx.compose.ui.platform.LocalContext.current
    val manager = remember(activityContext) { activityContext.getSystemService(android.app.NotificationManager::class.java) }
    val fullScreenAllowed = remember(settingsVersion, manager) {
        if (android.os.Build.VERSION.SDK_INT >= 34) manager.canUseFullScreenIntent() else null
    }
    val searchScope = rememberCoroutineScope()
    val source = LocalActivityActions.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val (state, initialScreen) = remember(session, navigation, source) {
        val state = ConnectedScreenState(session, platform, phone, savedHomeDisplay?.home, savedHomeDisplay?.instanceColors.orEmpty(),
            startupChannelDrafts, startupActions.orEmpty().filterIsInstance<StartupAction.Send>(),
            startupRecoveredSends = startupRecoveredSends, navigation = navigation, searchScope = searchScope,
            attachments = platform.attachments(source), startupHomeTimeline = savedHomeDisplay?.timeline,
            startupNotifications = startupFrame?.inbox(session, navigation.visitId))
        startupPostDraft?.let {
            state.composer.postDraft = it.text
            state.composer.postSelection = it.selection
        }
        // 保存済みホームで選んだ投稿や作成画面は、接続後のホームを一度描いてから開くと点滅する。
        // 別の宛先を照合中のときや、先に別の画面操作があるときは、通常の順序で処理する。
        val initial = if (navigation.current.path.substringBefore('?') == "/home" && navigation.visible &&
            session.env.visible && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && !zap.visible &&
            startupEntry?.request?.opening == null && contentLink?.opening() == null) {
            val first = startupActions?.firstOrNull { it is StartupAction.Screen && it.revision == navigation.revision }
            (first as? StartupAction.Screen)?.takeIf { state.feed.openHomeSelection(it.action) }
        } else null
        state to initial
    }
    val account = remember(session) { ShareAccount(session.config.apiBaseUrl, session.config.userId) }
    var omikujiOpen by rememberSaveable(session.config.apiBaseUrl, session.config.userId) {
        mutableStateOf(false)
    }
    val openOmikuji: (() -> Unit)? = if (omikujiYear != null) ({ omikujiOpen = true }) else null
    var firstFrame by remember(state) {
        mutableStateOf(startupFrame?.forVisit(session, navigation.visitId))
    }
    val homeTimeline = state.feed.home.timeline
    val homeAccountKey = platform.accountKey
    val homeListScroll = remember(homeScroll, homeAccountKey, homeTimeline) {
        homeScroll.open(homeAccountKey, homeTimeline)
    }
    val pageState = key(session.config.apiBaseUrl, session.config.userId) { rememberSaveableStateHolder() }
    DisposableEffect(state) { onDispose { state.close() } }
    val notificationNavigation = navigation.notificationNavigation
    LaunchedEffect(state, notificationNavigation) {
        if (notificationNavigation != 0) state.openedFromNotification()
    }
    LaunchedEffect(state, contentLink) {
        if (contentLink != null) {
            state.openContentLink(contentLink, zap, startupEntry?.content?.takeIf { it.link === contentLink }?.origin)
            consumeContentLink()
        }
    }
    // 初回のリンクを反映する前に戻り先を描くと、そこからの画面遷移まで再生される。
    val initialLink = remember(state) { contentLink }
    if (contentLink != null && contentLink === initialLink) {
        contentLink.opening()?.let {
            OpeningContent(it, platform.env.dark, platform.env.locale, navigation, consumeContentLink,
                cached = firstFrame?.forVisit(session, navigation.visitId)?.takeIf { frame ->
                    frame.post(navigation.visitId, (contentLink as? ContentAppLink.Post)?.id) != null
                }, restoredImages = restoredHomeImages, startupChannels = startupChannels,
                cachedLinkPreviews = cachedLinkPreviews)
            return
        }
    }
    val openChannelLink = remember(state) { { target: ChannelLinkTarget, parent: String? -> state.openChannelLink(target, parent) } }
    val linkLists = rememberChannelLinkLists(session, state::workspaceEmojiIndex, state::setLinkEmojiDemand)
    val channelLinks = rememberChannelLinks(session, linkLists, openChannelLink)
    val env = navigation.environment(platform.env)
    val themeTopics = rememberThemeTopics(registry, env)
    val topicRegistry = themeTopics.current ?: themeTopics.saved
    val forwardedMessage = rememberForwardedMessages(session, state.forwardedMessages, linkLists, env.visible, env.online, openChannelLink)
    val directory by session.repo.conversationDirectory.collectChannelState()
    val catalog by session.repo.directory.collectChannelState()
    val channels = directory.channels
    val memberships = directory.members
    val notificationSettings by session.repo.notificationSettings.displayRows.collectChannelState()
    val membershipsLoading by session.repo.members.loading.collectAsState()
    val channelId = navigation.channelId
    val channelDenied = channelId != null && (channelId in deniedChannels || directory.denied)
    LaunchedEffect(state, channelId, channelDenied) {
        if (channelDenied) state.closeDeniedConversation()
    }
    val channelsLoading by session.repo.channels.loading.collectAsState()
    val listedMembers = directory.members
    val syncedChannel = directory.byId[channelId]
    val pendingDm = state.channelWindow.pendingDm(channelId)
    val channel = if (channelDenied) null else syncedChannel ?: pendingDm
    val channelMembers = directory.membersByChannel[channelId].orEmpty()
    val member = channelMembers.any { it.text("user_id") == session.config.userId }
    LaunchedEffect(channels, memberships, pendingDm) {
        state.channelWindow.clearSyncedDms(channels, memberships)
    }
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    val uncategorizedEmoji = session.t("customEmoji.uncategorized")
    val emojiCatalog = remember(context, env.locale, uncategorizedEmoji) {
        AndroidEmojiCatalog(context, env.locale, uncategorizedEmoji)
    }
    val previewService by session.previews.summalyEndpoint.collectAsState()
    val usersById = directory.usersById
    val mentionProfiles = session.mentionProfiles
    val mentionUsernames = directory.usernames
    val encrypted = channel?.let { session.isEncryptedChannel(it.text("id")) } == true
    val notificationLevel = channelId?.let { channelNotificationLevel(notificationSettings, it) }
    val memberCount = if (channel != null && (channelMembers.isNotEmpty() || !membershipsLoading && syncedChannel != null)) {
        session.tCount("android.channel.memberCount", channelMembers.size)
    } else null
    val channelDetails = channel?.let { state.channelWindow.channelHeaderDetails(it, member, encrypted, notificationLevel, memberCount) }
    val conversationTitle = remember(state, channel, pendingDm, usersById, channelMembers, env.locale) {
        when {
            channel == null -> ""
            pendingDm != null || channel.isDmChannel() -> state.channelWindow.dmTitle(channel, usersById, channelMembers)
            else -> channel.text("channel_name")
        }
    }
    val heading = channel?.let {
        ConversationHeading(conversationTitle, it.text("description"), it.text("topic"), memberCount, directory.access)
    }
    val savedDirectory = if (channel != null) session.repo.directorySources.collectChannelState().value.saved else null
    val cachedHeading = remember(state, savedDirectory, channelId, channel, directory.access, env.locale) {
        val saved = savedDirectory?.byId?.get(channelId)
        if (saved == null || channel == null || saved.present("deleted_at") ||
            saved.indicatesEncryption() != channel.indicatesEncryption() || saved.flag("is_private") != channel.flag("is_private") ||
            saved.isDmChannel() && savedDirectory.memberIds[channelId] != directory.memberIds[channelId]) null
        else {
            val joined = savedDirectory.membersByChannel[channelId].orEmpty()
            val title = if (saved.isDmChannel()) state.channelWindow.dmTitle(saved, savedDirectory.usersById, joined)
                else saved.text("channel_name")
            ConversationHeading(title, saved.text("description"), saved.text("topic"),
                session.tCount("android.channel.memberCount", joined.size), directory.access)
        }
    }
    val conversation = ConversationSelection(
        channelId, channel, channelDetails, heading, cachedHeading, encrypted, member,
        dmSyncPending = pendingDm != null && (syncedChannel == null || !member),
        channelsLoading = channelsLoading,
        membershipsLoading = membershipsLoading,
        deniedChannels = deniedChannels,
        listedMembers = listedMembers,
        usersById = usersById,
        mentionUsernames = mentionUsernames,
        threadDetails = state.channelWindow.threadDetails,
    ).bindConversationRoute(session, platform, state, env, background) { unreadVisit ->
        if (incoming != null) key(incoming, session) {
            IncomingShareRoute(session, state, incoming, env, catalog.channels, catalog.usersById, catalog.members,
                channelsLoading || membershipsLoading, cachedShareDestinations, shareList, pendingDestination,
                consumeDestination, shareReceivedWithoutSession, finishShare, zap, unreadVisit, pins = state.channelWindow.pins,
                denied = deniedChannels)
        }
    }
    val currentThread = conversation.thread
    val route = env.path.substringBefore('?')
    val calls = rememberCallBinding(session, phone, state, env, callPresentation, fullScreenAllowed,
        openIncomingSettings, openPictureInPicture, callVideoView, background)
    val call = calls.call
    val callScreen = calls.screen
    val showFullCall = calls.showFull
    // 全画面の通話中は、おみくじの表示と表示済みの記録を保留し、通話が終わってから自動で開く。
    LaunchedEffect(session, omikujiYear, showFullCall) {
        if (omikujiYear == null || showFullCall) {
            omikujiOpen = false
            return@LaunchedEffect
        }
        val seen = runCatching { platform.omikujiSeenYear() }.getOrNull()
        if (Omikuji.shouldAutoOpen(omikujiYear, seen)) omikujiOpen = true
    }
    val omikujiShownYear = omikujiYear?.takeIf { omikujiOpen && !showFullCall }
    val homeOpen = route == "/home" && state.overlay == null && !showFullCall && !zap.visible && state.previews.documentPreview == null
    val homeStartup = rememberHomeStartup(state, session, platform, savedHomeDisplay?.home, restoredHomeImages,
        homeOpen, !showFullCall && !channelDenied && !zap.visible && state.previews.documentPreview == null,
        env.visible, env.online, previewService.takeIf { env.online && state.previews.mediaPreview == null }.orEmpty())
    val searching = globalSearchRoute(env.path) != null
    val listsVisible = env.visible && !showFullCall && !zap.visible && state.previews.documentPreview == null && state.previews.mediaPreview == null
    val fullTextSearchVisible = listsVisible && searching && state.overlay == null && state.search.controls.directory == null
    val windowStore = rememberWindow(session, state, env, route, channelDenied, call?.id,
        searchVisible = fullTextSearchVisible, contentVisible = listsVisible)
    // チャンネル一覧のスクロール位置はアカウント単位で持つ（SIP 設定などで AndroidScreens が外れても保つ）。
    // Activity を作り直したとき（フォントサイズの変更など）も、保存した位置から戻す。
    // SIP・暗号化・更新設定では AndroidScreens が構成から外れるため、検索位置もここで保持する。
    val searchPosition = androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId, saver = SearchPosition.Saver,
    ) { SearchPosition() }
    val channelListState = androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId, saver = androidx.compose.foundation.lazy.LazyListState.Saver,
    ) { androidx.compose.foundation.lazy.LazyListState() }
    val notificationScroll = androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId, saver = androidx.compose.foundation.lazy.LazyListState.Saver,
    ) { androidx.compose.foundation.lazy.LazyListState() }
    val channelListFilter = channelListFilterState ?: androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId,
    ) { mutableStateOf(ChannelListFilter.All) }
    val collapsedThreadChannelSections = collapsedThreadSections ?: key(session.config.apiBaseUrl, session.config.userId) {
        androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    }
    // 通常の一覧の区分の開閉。ステータスの絵文字の取得でも、一覧に出ている行だけを数えるのに使う。
    val collapsedChannelSections = key(session.config.apiBaseUrl, session.config.userId) {
        androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    }
    // 投稿の詳細は下の画面に重ねて開くので、レールではその画面のタブを選択中にする。
    val postParent = postParentTab(route, searching, channelId != null)
    val sipRoute = route == "/settings" && env.path.substringAfter('?', "").split('&').contains("tab=sip")
    fun backInHistory(): NavigationHistory.Entry? {
        val post = navigation.current.origin?.feed?.lastOrNull() as? FeedOrigin.Post
        val entry = state.feed.backInHistory() ?: return null
        if (post != null && state.overlay == "post" && state.feed.openedPostId == post.id) {
            firstFrame = post.returnFrame(account, navigation)
        }
        return entry
    }
    fun back() {
        when {
            // 全画面の通話中は、背後のプレビューより先に通話を下げる（PDF の閲覧位置を保つ）。
            showFullCall -> calls.back()
            channelDenied -> {
                if (navigation.canGoBack) backInHistory()
                else if (navigation.conversation != null) background()
                else navigation.replace("/")
            }
            state.previews.mediaPreview != null -> state.previews.mediaPreview = null
            state.previews.documentPreview != null -> state.previews.documentPreview = null
            sipRoute && state.overlay == null -> {
                navigation.replace("/settings")
                state.overlay = "call"
            }
            state.overlay == "edit-entry" -> state.finishEditing()
            state.overlay == "post" -> state.feed.closePost()
            state.overlay == "profile" -> state.feed.closeProfile()
            state.overlay == "thread-members" -> state.overlay = "thread-settings"
            state.overlay == "thread-settings" -> state.overlay = null
            state.overlay == "members" -> state.overlay = state.channelWindow.memberReturnOverlay
            state.overlay in setOf("archive", "unarchive") -> state.overlay = "channel-settings"
            state.overlay == "add-member" -> state.overlay = "members".takeIf { state.channelWindow.memberReturnOverlay != null }
            state.overlay != null -> state.overlay = settingsParent(state.overlay)
            else -> navigation.backFromContent(conversation.backParent, ::backInHistory, background)
        }
    }
    val verification = rememberVerification(platform, env.visible)
    val backGesture = ScreenBackHandler(
        navigation, state.overlay, conversation.showingUnread,
        interceptBack = showFullCall || channelDenied || state.previews.mediaPreview != null || state.previews.documentPreview != null ||
            sipRoute,
        reducedMotion = reducedMotion,
        verifying = verification != null,
        feedRevision = state.feedScreenRevision,
        back = ::back,
    )
    val zapCovering = zap.visible
    ZapRoute(session, env, zap, catalog.usersById, catalog.channels, catalog.members)
    // 他のユーザーの検証（届いた要求と、自分から始めた検証）は、どの画面にいても前面に出す。設定の「暗号化」から
    // 始めた検証も出せるよう、画面を切り替える早期の return より前に置く。
    if (verification != null) VerificationHost(session, platform, verification)
    val settingsVisible = env.visible && !showFullCall && !channelDenied && !zapCovering &&
        state.previews.documentPreview == null && state.previews.mediaPreview == null
    ObserveAdminRole(session, state, route, env.copy(visible = settingsVisible))
    val settingsPositions = remember(pageState) { mutableMapOf<String, SettingsPosition>() }
    @Composable
    fun settingsLayer(page: String?, content: @Composable (SettingsVisit, Boolean) -> Unit) {
        if (channelDenied || showFullCall || (page == null && route != "/settings")) return
        key(state) {
            SessionTranslation(session) {
                CompositionLocalProvider(LocalOmikujiAction provides openOmikuji) {
                    val visit = page?.let { SettingsVisit(state).copy(page = it) }
                    SettingsLayer(visit, state.overlay, backGesture, reducedMotion, env.dark, env.locale, settingsPositions,
                        { id -> state.category(id, env, fullScreenAllowed) ?: AndroidScreen.Settings(state.settingsIndex()) },
                        content)
                }
            }
        }
    }
    val devicePage = state.overlay?.takeIf {
        !channelDenied && call == null && (it == "app-update" || (it == "encryption" && platform.e2ee != null))
    }
    settingsLayer(devicePage) { visit, active ->
        pageState.SaveableStateProvider(checkNotNull(visit.page)) {
            if (visit.page == "app-update") SettingsUpdateRoute(state, visit, env.copy(visible = active && settingsVisible), ::back)
            else EncryptionRoute(session, platform, ::back, state::navigateTab, visible = env.visible)
        }
    }
    if (omikujiShownYear != null) {
        val year = omikujiShownYear
        LaunchedEffect(year) { runCatching { platform.saveOmikujiSeenYear(year) } }
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
            OmikujiDialog(
                AndroidColors(env.dark),
                year,
                Omikuji.rank(session.config.userId, year),
            ) { omikujiOpen = false }
        }
    }
    if (devicePage != null) return
    // スレッドは既定で通常入力欄を出し、返信送信で自動参加・アーカイブ自動再Openを行う（親が削除済み・投稿権限なし/管理者のみ投稿の非管理者は不可）。
    // チャンネル一覧は、チャンネル・メンバー・未読・ピン・スレッドが変わったときだけ作り直す（下書きの入力では作り直さない）。
    ShareShortcutBinding(shortcut, session, channelId, channel, member, conversationTitle, encrypted, env.visible)
    val (syncedJoinedIds, candidates) = rememberComposerMembers(session, channelId)
    val feed = rememberFeedBinding(session, state, platform, env, route, usersById, postParent, candidates,
        state::feedOptions, homeStartup, active = !showFullCall && !channelDenied,
        covered = zapCovering || state.previews.documentPreview != null, openZap = { zap.open() },
        savedHomeDisplay = savedHomeDisplay)
    val lists = rememberListBinding(
        session, platform, state, state.listData, env, listsVisible, startupSearchInput, themeTopics,
        channelListFilter, feed.bubbleParticipants, usersById, channel, conversationTitle, channelMembers, member,
        memberCount, encrypted, notificationLevel, conversation.canReopen,
        startupList = platform.folders.startupList,
        backPreviewActive = backGesture.active,
    )
    SideEffect { platform.folders.startupList = null }
    val conversationPages = conversation.pages(
        conversationTitle, candidates, call != null,
        showFullCall || state.overlay != null || state.previews.mediaPreview != null ||
            state.forwardingId != null || state.channelWindow.confirmingEncryptDm != null,
    )
    // 戻り先を現在の表示データから組み立てられるときだけ、操作を伴わないプレビューを出す。
    fun backPreview(): AndroidScreen? {
        val overlay = state.overlay
        if (overlay in setOf("post", "profile") && !state.feed.returnsToBaseScreen) return state.feed.detailPreview(postParent)
        if (overlay == "edit-entry" && state.editingPost) return null
        if (currentThread != null) {
            if (channel == null) return null
            if (overlay == "thread-members") {
                return state.channelWindow.threadSettingsPage(currentThread, conversation.canReopen, member)
            }
            if (overlay != null) {
                // 閲覧中の履歴やリンクの位置はプレビュー専用に作り直さない。
                return (conversationPages.screen() as? AndroidScreen.Thread)?.takeUnless {
                    it.historicalWindow || it.awaitingViewport || it.focusRequest != null
                }
            }
        }
        if (channel != null && (currentThread != null || overlay != null)) {
            return channelBackPreview(overlay, state.channelWindow.memberReturnOverlay,
                settings = { lists.settingsPreview(channel) }, conversation = conversationPages.backPreview)
        }
        if (overlay == null && navigation.current.origin?.overlay != null) return null
        val path = if (overlay != null) env.path else navigation.previous?.path ?: return null
        return when (path.substringBefore('?')) {
            "/settings" -> state.category(settingsParent(overlay), env, fullScreenAllowed) ?: AndroidScreen.Settings(state.settingsIndex())
            "/home" -> feed.homePreview
            "/search" -> lists.search
            "/notifications" -> state.inbox.preview(state.feed.followResponses.toMap())
            "/" -> lists.channels
            else -> null
        }
    }
    val settings = rememberSettingsBinding(session, state, platform, env.copy(visible = settingsVisible),
        route, settingsVersion, fullScreenAllowed, ::back, enableNotifications)
    val feedScreen = feed.screen
    val screen = when {
        showFullCall -> checkNotNull(callScreen)
        channelDenied -> AndroidScreen.OpeningConversation("denied:$channelId",
            session.t("channelLink.channelUnavailable"), env.online, failed = true)
        lists.overlay != null -> lists.overlay
        feedScreen != null -> feedScreen
        state.overlay == "public-profile" -> checkNotNull(settings).screen
        state.overlay == "call-audio" -> calls.audioSettings()
        route == "/settings" && state.overlay == "call" -> calls.settings()
        searching -> lists.search
        route == "/settings" -> checkNotNull(settings).screen
        else -> conversationPages.screen() ?: lists.channels
    }
    val retained = firstFrame?.forVisit(session, navigation.visitId)?.let { frame ->
        val target = frame.destination
        val channel = target.channel
        when {
            screen is AndroidScreen.PostLoading && state.feed.home.accessRevision == 0 ->
                frame.post(navigation.visitId, screen.id)?.copy(loadFailed = screen.failed, online = screen.online)
            screen is AndroidScreen.Post && state.feed.home.accessRevision == 0 && feed.preparingPost ->
                frame.post(navigation.visitId, screen.root.id)?.let { screen.copy(root = it.root, replies = it.replies) }
            screen is AndroidScreen.OpeningConversation && channel != null ->
                conversationPages.restore(channel, target.focus, target.thread, frame.screen)
            else -> null
        }
    }
    if (firstFrame != null && retained == null) SideEffect { firstFrame = null }
    val visibleScreen = conversationPages.visible(retained ?: screen)
    if (visibleScreen is AndroidScreen.Home && visibleScreen.timeline == homeTimeline) {
        homeScroll.CancelRestoreOnScroll(homeAccountKey, homeTimeline, homeListScroll)
        SideEffect {
            homeScroll.restoreAnchor(homeAccountKey, homeTimeline, visibleScreen.posts,
                header = visibleScreen.loadFailed && visibleScreen.online)
        }
    }
    val openHashtag = remember(state, openBubbleChannel) {
        { id: String ->
            if (openBubbleChannel != null && id != state.navigation.conversation) openBubbleChannel(id)
            else state.feed.openHashtag(id)
        }
    }
    val hashtags = rememberChannelHashtags(session, openHashtag)
    SyncChannelDrafts(session, state, channels, syncedJoinedIds, env.online, channelId)
    // 幅の広い画面では、会話・スレッドの横にもチャンネル一覧を出す（AndroidScreens の ChatPanes が幅で決める）。
    val wideWindow = navigation.conversation == null &&
        androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp.dp >= AndroidLayout.listDetailMinWindowWidth
    val conversationScreen = screen is AndroidScreen.Conversation || screen is AndroidScreen.Thread ||
        screen is AndroidScreen.OpeningConversation
    val sidebar = if (wideWindow && (conversationScreen || screen is AndroidScreen.Channels)) {
        (screen as? AndroidScreen.Channels ?: lists.channels).copy(
            selected = currentThread ?: channelId,
            openChannelId = channelId.takeIf { conversationScreen },
        )
    } else null
    // 全画面の PDF・HTML が会話や一覧を覆っている間は、裏の画面のための取得（参加中のスレッド・入力中）を止め、閉じたら再開する。
    val documentCovering = state.previews.documentPreview != null
    // AndroidScreens は一覧を実際に表示する間だけ、セッションの共有取得を保持する。
    val retainChannelList = lists.retain
    conversation.observe(screen, documentCovering, zapCovering)
    val reaction = state.confirmingEntry?.takeIf { it.operation == EntryOperation.React }
    val insertingEmoji = state.inputMenu == InputTool.Emoji
    // 本人のステータスの編集は設定のアカウントでだけ描く。通知などで離れても状態は残し、戻ったら下書きから続ける。
    // 全画面の通話の間は、編集・詳細・ステータス用の絵文字シートを描かない（応答・拒否の操作を覆わない）。状態は残す。
    val statusEditorShown = route == "/settings" && state.overlay == "account" && !showFullCall
    val pickingStatusEmoji = state.pickingStatusEmoji && state.statusEditor != null && statusEditorShown
    val pickerOpen = insertingEmoji || reaction != null || pickingStatusEmoji
    val allowAccountEmoji = reaction == null || pickingStatusEmoji || screen !is AndroidScreen.Home &&
        screen !is AndroidScreen.Post && screen !is AndroidScreen.Profile
    val statusDisplay = rememberUserStatusDisplay(session, state.workspaceEmojiIndex)
    val presenceDisplay = rememberPresenceDisplay(session, usersById)
    val emojiIndex = state.workspaceEmojiIndex
    // 競合時のカードは、カードと同じ期限の判定で表示している間だけ数える。
    val shownEditor = state.statusEditor?.takeIf { statusEditorShown }
    val conflictShown = rememberActiveStatus(shownEditor?.savedNow, env.visible)
    val editorEmoji = shownEditor?.let { listOfNotNull(it.emoji, conflictShown?.emoji) }.orEmpty()
    // メンバーの詳細のステータス（名簿か、名簿にいない相手を個別に読んだ値）。シートと絵文字の取得条件で同じ値を使う。
    val memberStatus = rememberMemberStatus(session, state.channelWindow.userDetail, usersById, statusDisplay, env.visible)
    val detailEmoji = memberStatus.status?.emoji?.takeIf { state.channelWindow.userDetail != null && !showFullCall }
    // DM 一覧は、一覧と同じ絞り込みと開閉を反映し、今出ている相手だけを数える。
    val listFilter by lists.filter
    val collapsedSections by collapsedChannelSections
    val collapsedThreads by collapsedThreadChannelSections
    // 会話の横の一覧は、実際に描いている間だけ数える。
    val statusScreens = statusEmojiScreens(screen, sidebar, lists.pane)
    val shownStatusEmoji = remember(statusScreens, detailEmoji, editorEmoji, statusDisplay.statuses, listFilter, collapsedSections, collapsedThreads) {
        shownStatusEmoji(statusScreens, detailEmoji, editorEmoji, statusDisplay.statuses) {
            shownChannelSections(it, listFilter, collapsedSections, collapsedThreads)
        }
    }
    val statusEmoji = remember(shownStatusEmoji, emojiIndex) { needsStatusEmojiCatalog(shownStatusEmoji, emojiIndex) }
    val resourcesActive = env.visible && !documentCovering && !zapCovering && state.previews.mediaPreview == null && !showFullCall
    // 一覧が新しくても、表示中のステータスの未知の名前は再検証する（サーバーで追加された絵文字）。
    RevalidateStatusEmoji(session, shownStatusEmoji, emojiIndex, resourcesActive)
    val retryEmoji = rememberScreenResources(session, state, screen,
        resourcesActive, env.online,
        pickerOpen, allowAccountEmoji, feed.resources, statusEmoji, needsStatusAccountProfiles(shownStatusEmoji))
    val loadImage = rememberScreenImageLoader(session, platform, screen is AndroidScreen.Home, restoredHomeImages)
    val previewRequest = rememberPagePreviewRequest(session, screen, previewService.takeIf {
        env.online && env.visible && !documentCovering && !zapCovering && state.previews.mediaPreview == null && !showFullCall
    }.orEmpty())
    // ホームタブを非表示にしても、チャンネルの投稿リンクはプレビューできる。
    val linkedPosts = rememberPostPreviews(session, shown = true,
        active = env.visible && env.online, limit = platform.navigationCacheLimit)
    val compactCall = callScreen?.takeIf { !showFullCall }
    val windowDispatch = windowStore.dispatcher { action ->
        when {
            settings?.dispatch(action, visibleScreen) == true -> Unit
            action == AndroidUiAction.Back -> back()
            calls.dispatch(action) -> Unit
            lists.dispatch(action, visibleScreen) -> Unit
            conversation.dispatch(action, visibleScreen) -> Unit
            // 復元中の選択範囲と添付も、画面に出ている会話またはスレッドに合わせる。
            else -> state.dispatch(action, visibleScreen, channel, conversation.displayedRows, null, null, enableNotifications)
        }
    }
    val feedDispatch = feed.dispatcher(windowDispatch)
    // 保存した添付は最新の投稿で確認するまで開かない。操作を保留すると別の画面で開く恐れがある。
    val dispatch: (AndroidUiAction) -> Unit = if (retained !is AndroidScreen.Post) feedDispatch else { action ->
        when ((action as? AndroidUiAction.ActOnEntry)?.operation) {
            EntryOperation.Attachment, EntryOperation.AttachmentPreview, EntryOperation.Media -> {
                val label = when {
                    !env.online -> "android.message.retryAfterReconnect"
                    retained.loadFailed -> "common.errors.network"
                    else -> "common.loading"
                }
                session.showToast(session.t(label))
            }
            else -> feedDispatch(action)
        }
    }
    val currentDispatch by rememberUpdatedState(dispatch)
    // 通知の照合から会話の読み込みに続けて移るときも、元の画面の操作は待たせずに取り除く。
    val waitingRevision by rememberUpdatedState(navigation.revision.takeIf {
        startupEntry?.request?.isStartupNotification == true || screen is AndroidScreen.OpeningConversation
    })
    LaunchedEffect(state) {
        consumeStartupInputs()
        if (startupBubbleDraft.isNotEmpty()) {
            if (shareStartupBubbleDraft) state.bubble.edit(startupBubbleDraft)
            else state.bubble.restoreDraft(startupBubbleDraft)
        }
    }
    if (startupActions != null) {
        LaunchedEffect(state) {
            val queued = startupActions.toList()
            // Screen navigation can wait for a conversation without holding up writes.
            launch {
                for (next in queued.filterIsInstance<StartupAction.Screen>()) {
                    snapshotFlow { waitingRevision }.first { it != next.revision }
                    startupActions.remove(next)
                    if (navigation.revision == next.revision) {
                        if (next !== initialScreen) currentDispatch(next.action)
                        withFrameNanos { }
                    }
                }
            }
            for (next in queued) {
                when (next) {
                    is StartupAction.Screen -> continue
                    is StartupAction.Send -> state.outbox.replaySend(next)
                    is StartupAction.Reaction -> state.replayReaction(next)
                }
                startupActions.remove(next)
            }
        }
    }
    Column(Modifier.fillMaxSize().then(if (compactCall != null) Modifier.statusBarsPadding() else Modifier)) {
        if (compactCall != null) {
            SessionTranslation(session) {
                MinimizedCallBar(compactCall, AndroidColors(env.dark)) { calls.restore() }
            }
        }
        Box(Modifier.weight(1f).contentArrival(compactCall != null, enabled = !reducedMotion)) {
            val admin = AdminPage.find(state.overlay)?.takeIf {
                route == "/settings" && session.canAdminister
            }
            val servicePage = when {
                channelDenied || showFullCall -> null
                admin != null -> admin.id
                state.overlay == "sip" || (state.overlay == null && sipRoute) -> "sip"
                else -> null
            }
            settingsLayer(servicePage) { visit, active ->
                val id = checkNotNull(visit.page)
                val page = AdminPage.find(id)
                if (page != null && !session.canAdminister) return@settingsLayer
                if (page != null && page != AdminPage.SharedSip) {
                    key(session, page) {
                        ConnectedAdminRoute(page, session, active && settingsVisible, platform, registry, topicRegistry,
                            channels, state, visit, ::back)
                    }
                } else pageState.SaveableStateProvider(id) {
                    val members = if (page == AdminPage.SharedSip) session.repo.users.displaySources.collectChannelState().value else null
                    SipRoute(session, phone, members, ::back, page == AdminPage.SharedSip, state::navigateTab)
                }
            }
            if (channelDenied && !showFullCall) {
                // 拒否前の本文を画面遷移のアニメーションにも残さない。
                SessionTranslation(session) {
                    CompositionLocalProvider(LocalOmikujiAction provides openOmikuji) {
                        AndroidScreens(screen, env.dark, env.visible, dispatch = dispatch,
                            language = env.locale) { _, _ -> }
                    }
                }
            } else if (servicePage == null) {
                CompositionLocalProvider(
                    LocalTimelineImage provides remember(loadImage) { { media -> loadImage(media, null) } },
                    LocalTimelineImageWithPreview provides loadImage,
                    LocalTimelineImageRetry provides remember(session) { { media -> timelineImage(session, media, retry = true) } },
                    LocalTimelineImageOnline provides env.online,
                    LocalAttachmentImageDenied provides remember(session) { session.attachmentLinks::isDenied },
                    LocalCachedTimelineImage provides remember(session, homeStartup.onCachedMediaDrawn != null) { { media -> cachedTimelineImage(session, media) } },
                    LocalKitchenReactionImage provides emojiCatalog::kitchenReaction,
                    LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
                    LocalOmikujiAction provides openOmikuji,
                    LocalChannelLinks provides channelLinks,
                    LocalChannelHashtags provides hashtags,
                    LocalForwardedMessage provides forwardedMessage,
                    LocalPostPreviews provides linkedPosts,
                    LocalSavedLinkPreviews provides emptyMap(),
                    LocalCachedLinkPreview provides rememberCachedLinkPreview(session, previewService, cachedLinkPreviews),
                    LocalRestoreLinkPreview provides remember(session, previewService) {
                        { url: String -> session.previews.saved(previewService, url); Unit }
                    },
                    LocalLinkPreviewRequest provides previewRequest,
                    LocalMentionProfiles provides mentionProfiles,
                    LocalMentionUsernames provides mentionUsernames,
                    LocalUserStatusDisplay provides statusDisplay,
                    LocalPresenceDisplay provides presenceDisplay,
                    // 会話の発言者・メンバー一覧のランプは、表示しているチャンネルをゲストの照会の候補にする。
                    LocalPresenceChannel provides channelId,
                ) {
                    ForwardRoute(session, state, env, channel, catalog.channels, linkLists, catalog.members,
                        conversation.rowsById, conversation::canForward)
                    // PDF やおみくじが覆っている間は前面として扱わない（既読位置の報告・通知の閲覧済みを止める）。
                    AndroidScreens(visibleScreen, env.dark, env.visible && env.focused && !documentCovering && !zapCovering && omikujiShownYear == null, channelListState = channelListState,
                        backGesture = backGesture, backPreview = ::backPreview, searchPosition = searchPosition,
                        notificationScroll = notificationScroll,
                        historyEntryIds = navigation.entryIds,
                        feedDepth = state.feed.detailDepth,
                        settingsPositions = settingsPositions,
                        channelListFilter = lists.filter, collapsedThreadChannelSections = collapsedThreadChannelSections,
                        collapsedChannelSections = collapsedChannelSections,
                        dispatch = dispatch,
                        language = env.locale, interaction = state.interaction.snapshot(reducedMotion), pageState = pageState, sidebar = sidebar,
                        retainChannelList = retainChannelList.takeIf { navigation.visible && !documentCovering },
                        themeTopicFolderState = platform.folders.expansion,
                        homeScroll = homeTimeline to homeListScroll,
                        homeHeader = homeScroll.header(homeAccountKey, homeTimeline),
                        remoteAudioLevel = calls::audioLevel,
                        loadNotificationReactions = feed::loadReactions,
                        loadNotificationAvatar = { url ->
                            try { timelineImageUrl(session.config.apiBaseUrl, url)?.let { session.imageBitmap(it) } }
                            catch (cancelled: CancellationException) { throw cancelled }
                            catch (_: Exception) { null }
                        }) { item, modifier ->
                        val bytes = state.photoBytes[item.id]
                        val recentImage by key(item.id, bytes) {
                            produceState<ImageBitmap?>(null) {
                                value = bytes?.let { platform.imageFrames(it).firstOrNull() }
                            }
                        }
                        val image = state.composer.postFiles.items.find { it.file.text("id") == item.id }?.bitmap ?: recentImage
                        image?.let { Image(it, item.label, modifier, contentScale = ContentScale.Crop) }
                            ?: Box(modifier.background(androidx.compose.material3.MaterialTheme.colorScheme.surfaceVariant),
                                contentAlignment = Alignment.Center) { Text(item.label, maxLines = 1) }
                    }
                }
            }
        }
    }
    MediaPreviewRoute(session, state.previews, env, channelDenied, showFullCall, catalog.channels, catalog.members, catalog.users)
    calls.ErrorDialog()
    if (channelDenied) return
    // 最近使った絵文字（標準とカスタム）。アカウント単位で端末に残す（iOS と同じ）。
    val recentEmojis = platform.recentEmojis
    UserStatusSheets(session, state, env, usersById, statusDisplay, presenceDisplay, statusEditorShown,
        remember(loadImage) { { media -> loadImage(media, null) } }, emojiCatalog::kitchenReaction, covered = showFullCall,
        memberStatus = memberStatus)
    NotificationPauseRoute(session, state, env, statusEditorShown && !showFullCall)
    TimeZonePickerRoute(session, state, env, statusEditorShown && !showFullCall)
    if (pickerOpen) {
        LaunchedEffect(recentEmojis) { recentEmojis.restore() }
        val unicode by produceState(emptyList<EmojiChoice>(), emojiCatalog) { value = emojiCatalog.unicode() }
        val workspace = session.workspaceEmojis
        val profiles = if (allowAccountEmoji) session.accountProfiles else emptyList()
        val accountCategory = session.t("reactions.accountEmojiCategory")
        val custom by key(session, allowAccountEmoji) {
            produceState(emptyList<EmojiChoice>(), ListRef(workspace), ListRef(profiles), env.locale) {
                value = session.prepareDisplay {
                    workspaceEmojiChoices(workspace, uncategorizedEmoji) + accountEmojiChoices(profiles, accountCategory)
                }
            }
        }
        val dismiss = {
            if (insertingEmoji && state.inputMenu == InputTool.Emoji) state.inputMenu = null
            if (reaction != null && state.confirmingEntry === reaction) state.confirmingEntry = null
            state.pickingStatusEmoji = false
        }
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
        EmojiPicker(
            title = if (reaction == null || pickingStatusEmoji) session.t("reactions.tabEmoji") else session.t("reactions.picker"),
            colors = AndroidColors(env.dark),
            unicode = unicode,
            custom = custom,
            recent = recentEmojis.values,
            recentCategory = session.t("reactions.recent"),
            customLoading = session.workspaceEmojiLoading,
            customError = session.workspaceEmojiError,
            retryCustom = retryEmoji,
            loadKitchen = emojiCatalog::kitchen,
            prefetchCustomImages = { images ->
                val urls = images.mapNotNull { normalizedImageSource(session.config.apiBaseUrl, it)?.toString() }.distinct()
                prefetchEmojiImages(urls) { session.image(it) }
            },
            loadImage = { url ->
                try { normalizedImageSource(session.config.apiBaseUrl, url)?.toString()?.let { session.imageBitmap(it) } }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { null }
            },
            dismiss = dismiss,
        ) { choice ->
            // Emoji Kitchen の組み合わせは、部品の一覧から選び直すので残さない。
            if (!choice.value.startsWith("kitchen:") && (choice.image != null || choice.glyph.isNotBlank())) {
                session.scope.launch { recentEmojis.select(choice.value) }
            }
            val statusEditor = state.statusEditor
            if (pickingStatusEmoji && statusEditor != null) {
                state.pickingStatusEmoji = false
                // Emoji Kitchen もリアクションと同じ `kitchen:…` で保存する（Web・TUI と同じ）。
                statusEditor.emoji = choice.value
                statusEditor.failed = false
            } else if (reaction != null) {
                dispatch(reaction.copy(value = choice.value))
            } else {
                val value = if (choice.value.startsWith("kitchen:")) ":kitchen_${choice.value.removePrefix("kitchen:")}:" else choice.value
                state.insertText(screen, channelId.orEmpty(), value)
            }
        }
        }
    }
    state.confirmingEntry?.takeIf { it.operation == EntryOperation.Delete }?.let { action ->
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
            DeleteEntryDialog(AndroidColors(env.dark), action.item.body, state.operationStatus(action),
                cancel = { state.confirmingEntry = null },
                delete = { if (action.item.postHeader != null) feed.confirmDelete(action) else state.confirmDelete(false) })
        }
    }
    state.previews.attachmentAction?.let { action ->
        val file = action.item.attachments.firstOrNull { it.first == action.value }
        val size = action.item.attachmentSizes[action.value]?.takeIf { it.toLongOrNull() != null }?.let(::attachmentSize)
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
            AttachmentDownloadDialog(file?.second ?: session.t("attachments.selected"), size, AndroidColors(env.dark),
                { state.previews.attachmentAction = null }, state.previews::downloadAttachment)
        }
    }
    state.channelWindow.memberToRemove?.let { user ->
        ZooDialog(
            AndroidColors(env.dark),
            destructive = true,
            onDismissRequest = { state.channelWindow.memberToRemove = null },
            title = { Text(session.t("android.members.removeTitle")) },
            text = { Text(user.title) },
            confirmButton = { DialogAction(session.t("messages.delete"), UiIcon.Delete) { lists.confirm(ListConfirmation.Remove(user.id)) } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.channelWindow.memberToRemove = null } },
        )
    }
    state.channelWindow.leaveTarget?.let { target ->
        ZooDialog(
            AndroidColors(env.dark),
            destructive = true,
            onDismissRequest = { state.channelWindow.leaveTarget = null },
            title = { Text(if (target.second == null) session.t("android.leave.channelTitle") else session.t("android.leave.threadTitle")) },
            text = { Text(if (target.second == null) session.t("android.leave.channelDescription", "name" to conversationTitle)
                else session.t("android.leave.threadDescription")) },
            confirmButton = { DialogAction(session.t("android.leave.confirm"), UiIcon.Back) { lists.confirm(ListConfirmation.Leave(target)) } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.channelWindow.leaveTarget = null } },
        )
    }
    EncryptionConfirmation(session, state.channelWindow, env, channelId, channel, member, channelMembers, usersById) { confirmation ->
        lists.confirm(ListConfirmation.Encrypt(confirmation))
    }
    val archive = state.overlay?.takeIf { it == "archive" || it == "unarchive" }
    if (archive != null && channel != null) {
        val label = if (archive == "archive") session.t("moderation.archive") else session.t("android.channel.unarchive")
        ZooDialog(
            AndroidColors(env.dark),
            destructive = archive == "archive",
            onDismissRequest = { state.overlay = "channel-settings" },
            title = { Text(label) },
            text = { Text(conversationTitle) },
            confirmButton = { DialogAction(label, if (archive == "archive") UiIcon.Archive else UiIcon.Refresh) { lists.confirm(ListConfirmation.Archive(channel.text("id"), archive)) } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.overlay = "channel-settings" } },
        )
    }
}


private data class ComposerMembers(
    val joined: Set<String>?,
    val conversation: MentionCandidates?,
)

@Composable
private fun rememberComposerMembers(session: Session, channelId: String?): ComposerMembers {
    val syncedMemberships by session.repo.members.connectionRows.collectChannelState()
    val syncedJoinedIds = remember(syncedMemberships, session.config.userId) {
        syncedJoinedChannels(syncedMemberships, session.config.userId)
    }
    val syncedUsers by session.repo.users.connectionRows.collectChannelState()
    val candidates = remember(session, syncedUsers, syncedMemberships, channelId) {
        if (channelId == null || channelId !in syncedJoinedIds.orEmpty()) null
        else {
            val ids = syncedMemberships.orEmpty().asSequence().filter { it.text("channel_id") == channelId }
                .map { it.text("user_id") }.toSet()
            MentionCandidates(syncedUsers.orEmpty(), ids) { timelineAvatarUrl(session.config.apiBaseUrl, it) }
        }
    }
    return ComposerMembers(syncedJoinedIds, candidates)
}

@Composable
private fun SyncChannelDrafts(
    session: Session,
    state: ConnectedScreenState,
    channels: List<Row>,
    syncedJoinedIds: Set<String>?,
    online: Boolean,
    channelId: String?,
) {
    LaunchedEffect(state, channels) { state.outbox.purgeEncryptedDrafts(channels) }
    // 表示用の一覧（キャッシュ）と同期した一覧が同じでも、同期が済んだ時点で保存を待っている下書きを確定する。
    LaunchedEffect(state) { session.repo.channels.synchronizedRows.collect(state.outbox::confirmDraftChannels) }
    // 前回の送信待ちは、一覧が届いてから戻し、サーバーに届いたかを確かめる
    // （通信が戻ったとき・参加しているチャンネルが変わったとき・会話を開いたときも確かめ直す）。
    // 参加情報は、端末に保存した前回の分や切断前の分ではなく、今の接続で同期し終えたものだけで「届いていない」を決める
    // （再接続すると null に戻り、その接続で追いついたら届く。届いたら保留中の元の ID を確かめ直す）。
    LaunchedEffect(state, channels.isNotEmpty(), online, syncedJoinedIds, channelId) {
        // 通信が戻ったときは、画面に届く前の古い値を使わないよう、今の値を読み直す（再接続を始めた時点で null になっている）。
        val joined = syncedJoinedChannels(session.repo.members.connectionRows.value, session.config.userId)
        if (channels.isNotEmpty()) state.outbox.restorePendingSends(joined.orEmpty(), joined != null)
    }
}

@Composable
private fun rememberScreenImageLoader(
    session: Session, platform: ScreenPlatform, home: Boolean, restoredImages: DecodedImageCache?,
): suspend (TimelineMedia, ((ImageBitmap) -> Unit)?) -> ImageBitmap? {
    val onHome by rememberUpdatedState(home)
    val decoded by rememberUpdatedState(restoredImages)
    return remember(session, platform) {
        { media, onCached ->
            val images = decoded
            val restored = if (onHome && images != null && media.attachmentId == null) {
                cachedTimelineImage(session, media) ?: platform.restoreHomeImage(media, images)
            } else null
            restored ?: timelineImage(session, media, onCached = onCached)
        }
    }
}

@Composable
private fun rememberCachedLinkPreview(
    session: Session, service: String, startup: Map<String, PreviewData?>,
): (String) -> PreviewData? = remember(session, service, startup) {
    { url -> session.previews.cached(url, service, startup[url]) }
}

@Composable
private fun rememberPagePreviewRequest(
    session: Session, screen: AndroidScreen, service: String,
): LinkPreviewRequest? {
    val previewLinks = when (screen) {
        is AndroidScreen.Post -> listOf(screen.root) + screen.replies
        is AndroidScreen.Profile -> screen.posts
        else -> emptyList()
    }.mapNotNull { it.link }.distinct().take(20)
    val previewOwner = LocalLifecycleOwner.current
    LaunchedEffect(previewOwner, session, session.networkRevision, service, previewLinks) {
        if (service.isBlank() || previewLinks.isEmpty()) return@LaunchedEffect
        previewOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            for (url in previewLinks) session.previews.load(service, url)
        }
    }
    return rememberScreenPreviewRequest(session, previewOwner, screen is AndroidScreen.Home, service)
}

@Composable
private fun rememberScreenPreviewRequest(
    session: Session, owner: LifecycleOwner, home: Boolean, service: String,
): LinkPreviewRequest? =
    remember(session, owner, session.networkRevision, service, home) {
        if (home || service.isBlank()) null else LinkPreviewRequest { url, onlyIfSaved ->
            owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                if (onlyIfSaved) session.previews.restore(service, url)
                else session.previews.load(service, url)
            }
        }
    }
