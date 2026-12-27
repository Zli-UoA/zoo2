package zoo.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.core.content.ContextCompat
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
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import io.ktor.http.Url
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.phone.PhoneController
import zoo.android.phone.CallVideoSurface
import zoo.android.phone.rememberCallImage

/** channelLinkDestination がエンコードした ID を、行と照合する前に一度だけ戻す。 */
internal fun focusMessageId(path: String): String? {
    val encoded = path.substringAfter("?message=", "").substringBefore('&')
    return runCatching { encoded.decodeURLPart() }.getOrNull()?.takeIf { it.isNotBlank() }
}

// 購読先が替わると collectAsState は次の通知まで以前の値を返す。
// 新しいチャンネルの初回描画から、そのチャンネルの現在値を使う。
@Composable
internal fun <T> StateFlow<T>.collectChannelState(): State<T> = key(this) { collectAsState() }

private class ConversationEntryDisplay(
    val displayed: List<Row>,
    val synchronized: List<Row>,
    val entries: List<TimelineItem>,
) {
    private val index by lazy(LazyThreadSafetyMode.NONE) {
        displayed.indices.associateBy { displayed[it].text("id") }
    }

    fun unchanged(row: Row): TimelineItem? {
        val i = index[row.text("id")] ?: return null
        if (row != displayed[i]) return null
        return entries[i]
    }
}

private class ParentConversationDisplay {
    var last: ConversationEntryDisplay? = null
}

@Composable
private fun conversationTable(
    session: Session, navigation: NavigationHistory, channelId: String?, closeBubble: () -> Unit,
): SyncedTable? {
    val denied by session.repo.channelsWithoutAccess.collectChannelState()
    LaunchedEffect(navigation, denied, channelId) {
        navigation.removeDeniedChannels(denied, closeBubble)
    }
    if (channelId == null || channelId in denied) return null
    DisposableEffect(session, channelId) {
        val release = session.repo.retainChannel(channelId)
        onDispose { release() }
    }
    // A new permission can replace the subscription under the same channel ID.
    return session.repo.messages(channelId)
}


@Composable
private fun RecordConversationShortcut(
    context: Context, session: Session, channelId: String?, channel: Row?, member: Boolean,
    conversationTitle: String, encrypted: Boolean,
) {
    LaunchedEffect(session, channelId, member, conversationTitle, channel?.flag("is_nsfw"), encrypted) {
        if (channelId == null || !member || android.os.Build.VERSION.SDK_INT < 30) return@LaunchedEffect
        val (rooms, members) = combine(session.repo.channels.connectionRows, session.repo.members.connectionRows, ::Pair)
            .first { (rooms, members) -> rooms != null && members != null }
        val room = rooms.orEmpty().find { it.text("id") == channelId } ?: return@LaunchedEffect
        if (room == channel && shareChannelAvailable(room, members.orEmpty(), session.config.userId)) {
            session.encryptionRecords().collect { records ->
                context.recordConversation(ShareAccount(session.config.apiBaseUrl, session.config.userId), room,
                    if (room.text("channel_name").startsWith("dm:group:", ignoreCase = true)) session.groupShortcutTitle(channelId)
                    else conversationTitle, hidden = session.hideConversation(channelId, records))
            }
        }
    }
}

@Composable
private fun rememberPostNoticeReads(
    session: Session, state: ConnectedScreenState, env: Environment, route: String, covered: Boolean,
    notifications: State<List<Row>>,
): MessageNoticeReads? {
    return if (env.online && env.visible && env.focused && !covered &&
        androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused &&
        state.mediaPreview == null && state.forwardingId == null && state.confirmingEntry == null && state.inputMenu == null &&
        when (state.overlay) {
            "post" -> !state.postPending && !state.postLoadFailed
            "profile" -> state.profileTimeline?.let { !it.loading && !it.error } == true
            null -> route == "/home" && !state.home.loading && !state.home.error
            else -> false
        }) {
        val rows = notifications.value
        val federated = session.activityPubNotifications.items
        remember(session, rows, federated) {
            val kinds = mutableMapOf<String, String>()
            val ids = postNoticeIds(rows, federated, session.config.userId) { id, kind -> kinds[id] = kind }
            MessageNoticeReads(ids, session.notificationInbox::viewedIds, kinds)
        }
    } else null
}

@Composable
internal fun ProfileEffects(state: ConnectedScreenState, env: Environment) {
    if (state.overlay != "profile") return
    LaunchedEffect(state, state.feedScreenRevision) { state.restoreFeedDisplay() }
    if (!state.feedDisplayReady || !env.online || !env.visible) return
    // 停止中に再構成されず、visible の変化を観測できない場合も取得を止めて再開する。
    val owner = LocalLifecycleOwner.current
    val id = state.profile.text("id")
    LaunchedEffect(owner, state, id, state.feedScreenRevision, state.profileAccountRetry) {
        owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.observeProfileAccount() }
    }
    LaunchedEffect(owner, state, id, state.postRevision, state.feedScreenRevision, state.profileReloadRequest) {
        owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.refreshActiveProfile() }
    }
}

@Composable
internal fun profileScreen(
    session: Session, state: ConnectedScreenState, usersById: Map<String, Row>, env: Environment,
    postParent: TopPage, postReads: MessageNoticeReads?,
): AndroidScreen.Profile {
    val profile = state.profile
    val remoteProfile = profile.flag("remote")
    val profileUrl = profile.text("url").takeIf { publicUrl(it) != null }
    val profileHost = profileUrl?.let { Url(it).host }.orEmpty()
    val profileAvatarUrl = timelineAvatarUrl(session.config.apiBaseUrl, profile)
    val profileAvatar = if (state.overlay == "profile" && profileAvatarUrl != null) {
        key(session, profileAvatarUrl) {
            val initial = session.cachedImageBitmap(profileAvatarUrl)
            produceState(initial) {
                if (initial == null) {
                    value = try { session.imageBitmap(profileAvatarUrl) }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { null }
                }
            }.value
        }
    } else null
    return AndroidScreen.Profile(
        author(profile), profile.text("summary"),
        state.profileTimeline?.posts.orEmpty().map { state.entry(it, usersById) }, state.followState,
        remoteHost = profileHost.takeIf { remoteProfile && it.isNotBlank() },
        nameEmojis = timelineActorEmojis(session.config.apiBaseUrl, profile.array("emojis").rows()),
        handle = profile.text("user_name").takeIf { it.isNotBlank() }?.let { name ->
            if (remoteProfile && profileHost.isNotBlank()) "@$name@$profileHost" else "@$name"
        },
        avatar = profileAvatar, originalAvailable = profileUrl != null, id = profile.text("id"),
        postsPending = state.profileTimeline?.let { it.loading || it.error } == true, online = env.online,
        postsLoadFailed = state.profileTimeline?.error == true,
        viewportError = state.profileTimeline?.viewportError == true,
        loadOlder = env.online && env.visible && state.profileTimeline?.canLoadOlder == true,
        loadingOlder = state.profileTimeline?.loadingOlder == true,
        olderError = state.profileTimeline?.olderError == true,
        noticeReads = postReads, accountLoadFailed = state.profileAccountLoadFailed, followBusy = state.followBusy,
        parent = postParent,
    )
}

private fun postScreen(
    state: ConnectedScreenState, usersById: Map<String, Row>, env: Environment, postParent: TopPage,
    postReads: MessageNoticeReads?, candidates: MentionCandidates?,
): AndroidScreen.Post {
    val entries = state.postDetailEntries(usersById)
    val root = entries.firstOrNull { it.id == state.openedPostId } ?: entries.first()
    return AndroidScreen.Post(root, entries.filter { it.id != root.id }, InputState(state.replyDraft, mentionCandidates = candidates, canSend = env.online && !state.saving && state.replyOptions(root.id) != null,
        characterLimit = 1000, selection = state.replySelection, focusRequest = state.replyFocusRequest, lastSend = state.replyLastSend),
        noticeReads = postReads, loadFailed = state.postLoadFailed, online = env.online, loading = state.postPending, parent = postParent)
}

@Composable
private fun rememberMessageNoticeReads(
    session: Session, state: ConnectedScreenState, env: Environment, channelId: String?,
    ready: Boolean, showFullCall: Boolean,
): MessageNoticeReads? {
    // Activity とバブルが同じ Session を使うため、描画しているウィンドウのフォーカスも確認する。
    val windowFocused = androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused
    return if (windowFocused && channelId != null && ready &&
        env.online && env.visible && env.focused && !showFullCall && state.overlay == null &&
        state.mediaPreview == null && state.forwardingId == null && state.confirmingEncryptDm == null) {
        val rows by session.repo.notifications.connectionRows.collectChannelState()
        val federated = session.activityPubNotifications.items
        remember(session, channelId, rows, federated) {
            rows?.let {
                MessageNoticeReads(messageNoticeIds(it, federated, session.config.userId, channelId),
                    session.notificationInbox::viewedIds)
            }
        }
    } else null
}

@Composable
private fun rememberTranslationDetector(
    session: Session, locale: String, enabled: Boolean, deniedChannels: Set<String>, encrypted: Boolean,
): TranslationDetector = key(session, locale, enabled, deniedChannels, encrypted) {
    val scope = rememberCoroutineScope()
    remember { TranslationDetector(scope) }
}

@Composable
private fun translationAvailable(session: Session, channelId: String): Boolean {
    val records by remember(session) { session.encryptionRecords() }.collectAsState(session.currentEncryptionRecords)
    val synced by session.repo.channels.connectionRows.collectAsState()
    val ciphertext by session.repo.linkedMessages.channelsWithCiphertext.collectAsState()
    return records == EncryptionRecords.Loaded && synced != null && channelId !in ciphertext &&
        session.translations.available(channelId)
}

@Composable
private fun rememberNotificationOptions(
    session: Session,
    platform: AndroidPlatform,
    manager: android.app.NotificationManager,
    settingsVersion: Int,
): List<SettingsEntry.Destination> {
    // 行は表示言語で訳して持つので、アプリ内で言語を変えたら作り直す。
    return remember(settingsVersion, manager, platform.env.locale) {
        listOf(SettingsEntry.Destination("os-notifications", session.t("android.settings.appNotifications"), if (manager.areNotificationsEnabled()) session.t("android.settings.allowed") else session.t("android.settings.stopped"))) +
            manager.notificationChannels.filterNot { it.id == "sample" }.map { channel ->
                // Android に登録した名前は端末の言語なので、既知の通知チャンネルはアプリの辞書で引く。
                SettingsEntry.Destination("os-channel/" + channel.id,
                    notificationChannelLabelKey(channel.id)?.let { session.t(it) } ?: channel.name.toString(),
                    if (channel.importance == android.app.NotificationManager.IMPORTANCE_NONE) session.t("android.settings.stopped") else session.t("android.settings.enabled"))
            }
    }
}

@Composable
internal fun ConnectedScreens(
    session: Session,
    platform: AndroidPlatform,
    phone: PhoneController,
    registry: ThemeTopicRegistry,
    enableNotifications: () -> Unit,
    background: () -> Unit,
    settingsVersion: Int = 0,
    savedHomeDisplay: SavedHomeDisplay? = null,
    restoredHomeImages: DecodedImageCache? = null,
    cachedLinkPreviews: Map<String, PreviewData?> = emptyMap(),
    startupActions: SnapshotStateList<StartupAction>? = null,
    startupChannelDrafts: Map<String, InputState> = emptyMap(),
    startupRecoveredSends: Map<String, RecoveredSend?> = emptyMap(),
    startupBubbleDraft: String = "",
    shareStartupBubbleDraft: Boolean = false,
    startupSearchInput: String? = null,
    consumeStartupInputs: () -> Unit = {},
    homeScroll: HomeScrollState,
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
) {
    val deniedChannels by session.repo.channelsWithoutAccess.collectChannelState()
    val activityContext = androidx.compose.ui.platform.LocalContext.current
    val manager = remember(activityContext) { activityContext.getSystemService(android.app.NotificationManager::class.java) }
    val notificationOptions = rememberNotificationOptions(session, platform, manager, settingsVersion)
    val fullScreenAllowed = remember(settingsVersion, manager) {
        if (android.os.Build.VERSION.SDK_INT >= 34) manager.canUseFullScreenIntent() else null
    }
    val searchScope = rememberCoroutineScope()
    val source = LocalActivityActions.current
    val state = remember(session, navigation, source) {
        ConnectedScreenState(session, platform, phone, savedHomeDisplay?.home, savedHomeDisplay?.instanceColors.orEmpty(),
            startupChannelDrafts, startupActions.orEmpty().filterIsInstance<StartupAction.Send>(),
            startupRecoveredSends = startupRecoveredSends, navigation = navigation, searchScope = searchScope,
            attachments = platform.attachments(source), startupHomeTimeline = savedHomeDisplay?.timeline)
    }
    val homeTimeline = state.home.timeline
    val homeAccountKey = accountCacheDirectory(activityContext, session.config.apiBaseUrl, session.config.userId).name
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
            state.openContentLink(contentLink, zap)
            consumeContentLink()
        }
    }
    LaunchedEffect(state) { state.restorePostSettings() }
    val openChannelLink = remember(state) { { target: ChannelLinkTarget, parent: String? -> state.openChannelLink(target, parent) } }
    val linkLists = rememberChannelLinkLists(session, state::workspaceEmojiIndex, state::setLinkEmojiDemand)
    val channelLinks = rememberChannelLinks(session, linkLists, openChannelLink)
    val env = navigation.environment(platform.env)
    val transientTopics = remember(registry) { mutableStateOf<TopicRegistry?>(null) }
    val themeTopics = platform.folders.registry.value?.topics ?: transientTopics.value?.topics.orEmpty()
    LaunchedEffect(registry, env.online, env.visible) {
        if (env.online && env.visible) registry.observe(transientTopics)
    }
    val forwardedMessage = rememberForwardedMessages(session, state.forwardedMessages, linkLists, env.visible && env.online, openChannelLink)
    val channels by session.repo.channels.rows.collectAsState()
    val users by session.repo.users.displayRows.collectChannelState()
    val memberships by session.repo.members.rows.collectAsState()
    val notificationSettings by session.repo.notificationSettings.rows.collectAsState()
    val membershipsLoading by session.repo.members.loading.collectAsState()
    val channelId = navigation.channelId
    val channelDenied = channelId != null && channelId in deniedChannels
    LaunchedEffect(state, channelId, channelDenied) {
        if (channelDenied) state.closeDeniedConversation()
    }
    val channelsLoading by session.repo.channels.loading.collectAsState()
    val directory by session.repo.channels.displayRows.collectChannelState()
    val listedChannels = remember(directory, deniedChannels) { directory.filterNot { it.text("id") in deniedChannels } }
    val listedMembers by session.repo.members.displayRows.collectChannelState()
    val syncedChannel = channels.find { it.text("id") == channelId }
    val pendingDm = state.pendingDm(channelId)
    val channel = if (channelDenied) null else listedChannels.find { it.text("id") == channelId } ?: pendingDm
    val channelMembers = memberships.filter { it.text("channel_id") == channelId }
    val member = channelMembers.any { it.text("user_id") == session.config.userId }
    LaunchedEffect(channels, memberships, pendingDm) {
        state.clearSyncedDms(channels, memberships)
    }
    val dmSyncPending = pendingDm != null && (syncedChannel == null || !member)
    var dmSyncDelayed by remember(channelId) { mutableStateOf(false) }
    var dmSyncRetry by remember(channelId) { mutableIntStateOf(0) }
    LaunchedEffect(channelId, dmSyncPending, dmSyncRetry) {
        dmSyncDelayed = false
        if (dmSyncPending) {
            delay(15_000)
            dmSyncDelayed = true
        }
    }
    val messageTable = conversationTable(session, navigation, channelId, background)
    val initialMessageSyncReady = messageTable?.initialSyncReady?.collectChannelState()?.value == true
    val messageSyncFailed = messageTable?.error?.collectChannelState()?.value != null
    val initialMessagePageFailed = messageTable?.initialPageFailed?.collectChannelState()?.value == true
    LaunchedEffect(messageTable) {
        messageTable?.replicatedRows?.collect(state::reconcileOutgoing)
    }
    val rows = if (messageTable == null) emptyList() else {
        val messages by messageTable.rows.collectChannelState()
        messages
    }
    val pageStates = if (messageTable == null) emptyMap() else {
        val states by messageTable.pageStates.collectChannelState()
        states
    }
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    val uncategorizedEmoji = session.t("customEmoji.uncategorized")
    val emojiCatalog = remember(context, env.locale, uncategorizedEmoji) {
        AndroidEmojiCatalog(context, env.locale, uncategorizedEmoji)
    }
    val previewService by session.previews.summalyEndpoint.collectAsState()
    val usersById = remember(users) { users.associateBy { it.text("id") } }
    val mentionProfiles = remember(session.accountProfiles) {
        session.accountProfiles.associateBy { it.text("username") }
    }
    val mentionUsernames = remember(users) { users.map { it.text("user_name") }.toSet() }
    val encrypted = channel?.let { session.isEncryptedChannel(it.text("id")) } == true
    val notificationLevel = channelId?.let { channelNotificationLevel(notificationSettings, it) }
    val memberCount = if (channel != null && (channelMembers.isNotEmpty() || !membershipsLoading && syncedChannel != null)) {
        session.tCount("android.channel.memberCount", channelMembers.size)
    } else null
    val channelDetails = channel?.let { state.channelHeaderDetails(it, member, encrypted, notificationLevel, memberCount) }
    val historyEntry = navigation.current
    var focusFailed by remember(messageTable, historyEntry.id, env.path) { mutableStateOf(false) }
    val unreadVisit = historyEntry.rememberUnreadVisit(messageTable)
    val linkedMessage = remember(env.path) { focusMessageId(env.path) }
    val (focusMessage, routeFocus) = unreadVisit.liveFocus(env.path, linkedMessage.takeUnless { focusFailed })
    val focusRequest = routeFocus?.let { "${historyEntry.id}:$it" }
    val currentReadPosition = session.channelReadPositions[channelId]
    var visitReadPosition by remember(session, channelId) { mutableStateOf<ChannelReadPosition?>(null) }
    var unreadPositioned by remember(session, channelId) { mutableStateOf(false) }
    val currentThread = navigation.thread.takeUnless { channelDenied }
    val baseSlot = currentThread?.let(ConversationSlot::Replies) ?: ConversationSlot.Main
    val localDay by rememberConversationDay(context)
    val viewingUnreadWindow = unreadVisit.id != null && navigation.thread == null
    val canPost = env.online && channel != null && member && !viewingUnreadWindow && !channel.present("archive_at")
    val canForward = channel != null && forwardChannelAvailable(channel, encrypted)
    val restoreMapper = remember(state, messageTable, usersById, encrypted, canPost, canForward, mentionUsernames,
        state.workspaceEmojiIndex, env.locale, localDay.first) {
        if (encrypted || messageTable == null) null else {
            val names = TimelineMediaKind.entries.associateWith { kind ->
                translatedTimelineMediaName(kind) { session.t(it) }
            }
            val base = session.config.apiBaseUrl
            val user = session.config.userId
            val locale = env.locale
            val emoji = state.workspaceEmojiIndex
            val day = androidTimestampFormatter("yyyy/MM/dd", locale)
            ConversationRowMapper(usersById, canPost, session.t("sync.user"), canForward, mentionUsernames) { parse ->
                TimelineEntryMapper(base, user,
                    androidTimestampFormatter("HH:mm", locale, parse), day, emoji, mediaName = names::getValue)
            }
        }
    }
    val mainRestore = conversationRestore(platform, messageTable, channelId, ConversationSlot.Main, env.visible,
        mapper = restoreMapper, previews = session.previews)
    val repliesRestore = conversationRestore(platform, messageTable, channelId,
        baseSlot.takeIf { it is ConversationSlot.Replies }, env.visible, mapper = restoreMapper, previews = session.previews)
    val baseRestore = if (currentThread == null) mainRestore else repliesRestore
    val cachedBaseRows = baseRestore?.rows.orEmpty()
    val mainPage = pageStates[PageScope.Main]
    val cachedMainPage = if (messageTable == null) null else {
        val cached by messageTable.cachedMainPage.collectChannelState()
        cached
    }
    val visiblePage = mainPage?.takeIf { it.loaded } ?: cachedMainPage
    val cachedFocusCovered = mainPage?.loaded != true && focusMessage != null &&
        rows.any { it.text("id") == focusMessage && it.text("parent_id").isEmpty() &&
            (cachedMainPage == null || pageCovers(cachedMainPage.oldest, it.text("created_at"), focusMessage)) }
    val liveFocusCovered = focusMessage != null && rows.any { row ->
        if (row.text("id") != focusMessage) return@any false
        val parent = row.text("parent_id")
        val scope = if (parent.isEmpty()) PageScope.Main else PageScope.Replies(parent)
        pageCovers(pageStates[scope]?.oldest, row.text("created_at"), focusMessage)
    }
    val reader = remember(messageTable) { SyncedTable.HistoryReader() }
    DisposableEffect(messageTable) {
        val detach = messageTable?.attachHistory(reader)
        onDispose { detach?.invoke() }
    }
    val liveHistory = reader.window.collectChannelState().value
    val savedReadCursor = (if (unreadPositioned) currentReadPosition else visitReadPosition ?: currentReadPosition)?.cursor
    val unreadSlot = ConversationSlot.Unread(savedReadCursor)
    val focusSlot = focusMessage?.let(ConversationSlot::Focus)
    val focusRestore = conversationRestore(platform, messageTable, channelId, focusSlot, env.visible)
    val unreadRestore = conversationRestore(platform, messageTable, channelId,
        unreadSlot.takeIf {
            currentReadPosition != null && (currentThread == null || unreadVisit.id != null) && focusSlot == null
        }, env.visible,
        protect = unreadVisit.id != null)
    val savedFocus = focusRestore?.history
    val awaitingViewport = messageTable != null && env.visible && (baseRestore == null ||
        (focusSlot != null && focusRestore == null) ||
        (savedFocus?.scope as? PageScope.Replies)?.rootId?.let { it != currentThread } == true)
    val savedUnread = unreadRestore?.history
    var verifiedLiveFocus by remember(messageTable, focusRequest) { mutableStateOf(false) }
    var unreadCacheRejected by remember(messageTable, unreadSlot) { mutableStateOf(false) }
    val unreadWindow = liveHistory?.takeIf { it.isUnread } ?: savedUnread.takeUnless { unreadCacheRejected }
    if (incoming != null) key(incoming, session) {
        val showingCachedDestinations = (channelsLoading || membershipsLoading) && cachedShareDestinations.any { it.channels.isNotEmpty() }
        val destinations = if (showingCachedDestinations) cachedShareDestinations
            else state.channelSections(channels, usersById, memberships) { it.allowsPosting(session.config.userId, session.canAdminister) }
        HandleIncomingShare(session, state, incoming, destinations, env.locale, env.dark, shareList,
            pendingDestination, consumeDestination, shareReceivedWithoutSession, finishShare, zap, unreadVisit)
    }

    fun openUnreadWindow() {
        unreadVisit.id = platform.uuid()
    }
    // A search/link and the unread button both select the same kind of paged history.
    val verifiedFocus = liveHistory?.takeIf { !it.isUnread && it.targetId == focusMessage }
    val focusWindow = verifiedFocus ?: savedFocus.takeUnless { verifiedLiveFocus || focusFailed }
    LaunchedEffect(focusWindow?.scope) {
        (focusWindow?.scope as? PageScope.Replies)?.rootId?.let { navigation.thread = it }
    }
    val basePage = pageStates[currentThread?.let(PageScope::Replies) ?: PageScope.Main]
    val canResume = focusMessage == null && focusRequest == null && unreadVisit.id == null
    val focusIsInMain = focusWindow?.scope == PageScope.Main || (focusMessage != null && rows.any {
        it.text("id") == focusMessage && it.text("parent_id").isEmpty()
    })
    val linkedThreadId = remember(env.path) { linkedThread(env.path) }
    val showThreadLinkReplies = showCachedRepliesForThreadLink(currentThread, linkedThreadId, linkedMessage, focusMessage, rows)
    val canResumeReplies = canResume ||
        (unreadVisit.id == null && focusIsInMain && linkedThreadId != currentThread)
    val discardResumeMessage: suspend (SavedConversation, String) -> Unit = { saved, id ->
        if (channelId != null) platform.discardSavedMessage(channelId, id, saved.generation)
    }
    val discardResume: suspend (Long) -> Unit = { epoch ->
        if (channelId != null) platform.discardConversation(channelId,
            ConversationSlot.Resume((baseSlot as? ConversationSlot.Replies)?.root), epoch)
    }
    val mainResume = resumeConversation(messageTable, ConversationSlot.Main, navigation.visitId, mainRestore,
        mainRestore?.rows.orEmpty(), rows, mainPage, env.online, env.visible && currentThread == null, canResume, discardResumeMessage, discardResume = discardResume)
    val resume = if (currentThread == null) mainResume else
        resumeConversation(messageTable, baseSlot, navigation.visitId, repliesRestore,
            cachedBaseRows, rows, basePage, env.online, env.visible, canResumeReplies, discardResumeMessage,
            showCachedBodyBeforeSync = showThreadLinkReplies, discardResume = discardResume)
    val resumedHistory = resume.window
    val showSavedBase = resume.showCachedRows
    val viewingHistory = focusWindow?.takeIf { window ->
        when (val scope = window.scope) {
            PageScope.Main -> navigation.thread == null
            is PageScope.Replies -> navigation.thread == scope.rootId
        }
    } ?: unreadWindow.takeIf { viewingUnreadWindow } ?: resumedHistory
    val historyFromDisk = viewingHistory != null && (viewingHistory === savedFocus || viewingHistory === savedUnread)
    val activeHistoryReader = if (viewingHistory === resumedHistory && resumedHistory != null) resume.reader else reader

    // 暗号ストアが変わったら（解錠、鍵の受信、鍵バックアップの取り込み）、表示中の行を復号し直す。
    val encryption = platform.messageEncryption
    val cryptoChanges by (encryption?.changes ?: remember { kotlinx.coroutines.flow.MutableStateFlow(0L) }).collectAsState()
    val canTranslate = channelId != null && platform.messageTranslationEnabled && env.visible && env.online &&
        !encrypted && translationAvailable(session, channelId)
    val detector = rememberTranslationDetector(session, env.locale, platform.messageTranslationEnabled, deniedChannels, encrypted)
    fun entry(row: Row, decrypted: DecryptedBody?): TimelineItem {
        val data = if (decrypted != null) JsonObject(row + ("content" to JsonPrimitive(decrypted.body.orEmpty()))) else row
        val prepared = repliesRestore?.prepared?.find(restoreMapper, row) ?: mainRestore?.prepared?.find(restoreMapper, row)
        val item = prepared?.also { state.rememberEntry(row, it) } ?: state.entry(data, usersById,
            if (decrypted != null) emptyList() else displayAttachments(row),
            displayReactions(row), writable = canPost, allowPreview = !encrypted)
        // 復元時に作った平文の行には転送可否とメンションも入っている。
        // 翻訳の操作を結び付ける必要がなければ、描画中に同じ行をコピーしない。
        if (prepared != null && !canTranslate) return prepared
        val allowlist = decrypted?.mentions?.let { zoo.allowedMentionNames(it, usersById) }
        val entry = encryptedEntry(item, row, decrypted, encrypted, session::t)
        return entry.copy(
            translation = if (canTranslate && decrypted == null && row.text("channel_id") == channelId &&
                !row.present("epoch") && !row.present("ciphertext") && !entry.richContent.hidesBody && entry.body.isNotBlank()) {
                val target = translationTarget(env.locale)
                val source = TranslationDetector.Source(entry.id, row.text("updated_at"), entry.body, target)
                val own = row.text("user_id") == session.config.userId
                MessageTranslation(source.version, target, suggest = {
                    !own && !translationTooLong(entry.body) && detector.suggest(source)
                }, load = { session.translations.message(row, target) },
                    cachedSuggestion = { if (own) false else detector.cached(source) })
            } else null,
            canForward = canForward &&
                !row.present("ciphertext") && !row.present("epoch") && !row.present("deleted_at"),
            allowedMentions = allowlist,
            mentionsCurrentUser = prepared?.mentionsCurrentUser ?: ((decrypted != null || zoo.isPlaintextBeforeEncryption(row)) &&
                bodyMentionsUser(entry.body, usersById[session.config.userId]?.text("user_name").orEmpty(),
                    mentionUsernames, allowlist, entry.emoji.keys)),
        )
    }
    val parentHistory = focusWindow?.takeIf { it.scope == PageScope.Main } ?: mainResume.window
    val conversationRows = remember(rows, cachedBaseRows, currentThread, unreadVisit.id, viewingHistory, parentHistory,
        unreadWindow, showSavedBase, historyFromDisk, focusMessage, env.online, liveFocusCovered, cachedFocusCovered) {
        conversationRows(rows, cachedBaseRows, currentThread, unreadVisit.id != null, viewingHistory,
            parentHistory, unreadWindow, showSavedBase, historyFromDisk, focusMessage, env.online, liveFocusCovered, cachedFocusCovered)
    }
    val (displayedRows, displayedOrder, ordered, historicalThreadParent, threadFromUnreadWindow) = conversationRows
    LaunchedEffect(unreadWindow, viewingUnreadWindow) {
        if (viewingUnreadWindow && unreadWindow == null) unreadVisit.id = null
    }
    val decryptedEntries by key(session, channelId) {
        produceState(emptyMap<Row, DecryptedBody>(), displayedOrder, encryption, cryptoChanges) {
            value = displayedOrder.filter { it.present("ciphertext") }.associateWith { row ->
                try { encryption?.decrypt(row) ?: DecryptedBody(notice = "e2ee.sendUnavailable") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { DecryptedBody(notice = "e2ee.undecryptable.failed") }
            }
        }
    }
    LaunchedEffect(state, rows) { state.forgetSearchPreviews(rows) }
    // スレッドを表示している間、同じ購読の親会話の表示用モデルを一つだけ保持する。
    // 表示権限、復号結果、時刻表示に関係する入力が変わったら作り直す。
    val parentDisplay = remember(state, messageTable, usersById, encrypted, channel, canPost, canTranslate,
        decryptedEntries, cryptoChanges, session.workspaceEmojis, env.locale, localDay.first, detector) {
        ParentConversationDisplay()
    }
    val showingParent = currentThread == null
    // 購読側が保存行を先に返しても、位置の復元待ちに同じ本文をメインスレッドで変換しない。
    val display = remember(parentDisplay, showingParent, displayedOrder, ordered, awaitingViewport) {
        val previous = parentDisplay.last
        previous?.takeIf { it.displayed == displayedOrder && it.synchronized == ordered }
            ?.let { return@remember it }
        if (awaitingViewport) return@remember null
        ConversationEntryDisplay(displayedOrder, ordered,
            conversationEntries(displayedOrder, ordered, usersById, session.config.apiBaseUrl) { row ->
                previous?.unchanged(row)?.let { return@conversationEntries it }
                val decrypted = if (row.present("ciphertext"))
                    decryptedEntries[row] ?: DecryptedBody(notice = "common.loading")
                else null
                entry(row, decrypted)
            })
    }
    // 返信が合流した時は親と返信を含む同じ同期範囲を戻り先でも使える。
    if (display != null && (showingParent || displayedOrder === ordered)) {
        // ActivityPub 投稿の見た目や返信元の操作状態は、別画面からも更新される。
        SideEffect { parentDisplay.last = display.takeUnless { it.entries.any { entry -> entry.postHeader != null } } }
    }
    val messageEntries = display?.entries.orEmpty()
    val messages by remember(state, messageEntries) {
        derivedStateOf(structuralEqualityPolicy()) { messageEntries.map(state::withOperationStatus) }
    }
    val rowsById = remember(displayedRows) { displayedRows.associateBy { it.text("id") } }
    val recipientNotices by (encryption?.recipients ?: remember { kotlinx.coroutines.flow.MutableStateFlow(emptyMap()) }).collectAsState()
    // ユーザー一覧にない参加者を表示するときだけ、表示中の投稿から名前を補う。
    val embeddedNames by remember(displayedOrder) {
        lazy {
            buildMap {
                for (row in displayedOrder) {
                    row.nested("display_data").nested("author").dmUserName()?.let { put(row.text("user_id"), it) }
                }
            }
        }
    }
    fun participantName(id: String): String = usersById[id]?.dmUserName() ?: embeddedNames[id] ?: session.t("sync.user")
    val encryptionLines = if (!encrypted || channelId == null) emptyList() else recipientNoticeLines(recipientNotices[channelId],
        ::participantName) { key, args -> session.t(key, *args) }
    val typingUsers by state.typing.users.collectAsState()
    var typingRoute by remember(state) { mutableStateOf<Pair<String, String?>?>(null) }
    val visibleTypists = if (typingRoute == (channelId to currentThread)) typingUsers else emptyList()
    val typingLine = TypingPresence.names(visibleTypists, ::participantName)
        .takeIf { it.isNotEmpty() }
        ?.let { session.t("messages.typing", "names" to it.joinToString(session.t("messages.typingSeparator"))) }
    var threadLoadFailed by remember(channelId, currentThread) { mutableStateOf(false) }
    var threadRetry by remember(channelId, currentThread) { mutableIntStateOf(0) }
    val threadDetail = state.threadDetails.takeIf { it.text("id") == currentThread } ?: obj()
    val threadArchived = currentThread != null &&
        if (threadDetail.text("id") == currentThread) threadDetail.present("thread_archive_at")
        else rowsById[currentThread]?.present("thread_archive_at") == true
    val mainOldest = pageStates[PageScope.Main]?.oldest
    val useStoredWindow = viewingHistory != null || showSavedBase
    val conversationEntries = remember(displayedRows, useStoredWindow, mainOldest) {
        displayedRows.asSequence().filter { row ->
            row.text("parent_id").isEmpty() && (useStoredWindow || mainOldest == null ||
                pageCovers(mainOldest, row.text("created_at"), row.text("id")))
        }.map { it.text("id") }.toSet()
    }
    val readPositionsVerified = session.hasVerifiedReadPositions
    val awaitingInitialRead = env.online && (member || membershipsLoading) &&
        !readPositionsVerified && !session.channelReadPositionsChecked
    val visitRead = visitReadPosition ?: currentReadPosition
    val freezeVisitRead: (ChannelReadPosition) -> Unit = { position ->
        if (visitReadPosition == null) visitReadPosition = position
    }
    val onUnreadPositioned = {
        currentReadPosition?.let(freezeVisitRead)
        unreadPositioned = true
    }
    var visibleReadThrough by remember(session, channelId) { mutableStateOf<String?>(null) }
    val onReadThrough = remember(session, channelId) { { id: String? -> visibleReadThrough = id } }
    val threadRoot = currentThread?.let { id ->
        remember(messages, id) { messages.find { it.id == id } }
    }
    // 参加済み・未参加・未取得を区別する（未取得の間は再Openだけを出さず、送信で参加する可能性も案内する）。
    val threadMembership = threadDetail.text("membership")
    val threadNotJoined = threadMembership in setOf("none", "left")
    val threadMembershipKnown = threadMembership.isNotEmpty()
    // 再Open・再Openを伴う送信には投稿権限が要る（管理者のみ投稿のチャンネルは、作成者と管理者だけ）。
    val canPostByPolicy = canPost && channel != null &&
        channel.allowsPosting(session.config.userId, session.canAdminister)
    val threadCanReopen = canPostByPolicy && threadRoot != null
    val channelArchived = channel?.present("archive_at") == true
    val conversationNotices = if (channelArchived) encryptionLines + session.t("android.channel.archivedNotice") else encryptionLines
    val threadNotice = when {
        channelArchived || !threadArchived -> null
        threadCanReopen && member ->
            session.t(if (threadMembershipKnown && !threadNotJoined) "threads.reopenOnSend" else "threads.reopenAndJoinOnSend")
        else -> session.t("android.thread.archivedNotice")
    }
    val repliesOldest = currentThread?.let { pageStates[PageScope.Replies(it)]?.oldest }
    val threadReplies = currentThread?.let { id ->
        remember(displayedRows, id, useStoredWindow, repliesOldest) {
            displayedRows.asSequence().filter { row ->
                row.text("parent_id") == id && (useStoredWindow || repliesOldest == null ||
                    pageCovers(repliesOldest, row.text("created_at"), row.text("id")))
            }.map { it.text("id") }.toSet()
        }
    }.orEmpty()
    val route = env.path.substringBefore('?')
    ObserveAdminRole(session, state, route, env)
    val emptyGeneration = remember { MutableStateFlow(0) }
    val generation by (messageTable?.pageGeneration ?: emptyGeneration).collectChannelState()
    val restoredTimes = mainRestore?.prepared?.timestamps.orEmpty()
    val firstUnreadInWindow = remember(ordered, mainOldest, visitRead, session.config.userId) {
        firstUnreadRow(
            ordered.asSequence().filter {
                it.text("parent_id").isEmpty() &&
                    (mainOldest == null || pageCovers(mainOldest, it.text("created_at"), it.text("id")))
            },
            visitRead, session.config.userId, restoredTimes,
        )
    }
    val latestOtherTimestamp = remember(ordered, session.config.userId) {
        ordered.asSequence()
            .filter { it.text("parent_id").isEmpty() && it.text("user_id") != session.config.userId }
            .mapNotNull { restoredTimes.millis(it.text("created_at")) }
            .maxOrNull()
    }
    val visitHistoryPosition = visitRead?.let { it.copy(hasUnread = it.hasUnread || firstUnreadInWindow != null) }
    val positionForHistory = if (unreadPositioned) currentReadPosition?.let { saved ->
        saved.copy(hasUnread = saved.hasUnread || latestOtherTimestamp?.let { it > saved.timestamp } == true)
    } else visitHistoryPosition
    val unreadHistoryOutsideWindow = unreadHistoryOutsideWindow(visiblePage, positionForHistory)
    var unreadWindowRequest by remember(messageTable, env.path) { mutableIntStateOf(0) }
    var unreadWindowLoading by remember(messageTable, env.path) { mutableStateOf(false) }
    val unreadCursor = positionForHistory?.cursor
    var unreadLookupUnavailable by remember(messageTable, unreadCursor) { mutableStateOf(false) }
    val cachedUnreadTarget = unreadWindow?.takeIf { it.cursor == unreadCursor }?.targetId
    val historyReadContinuous = viewingHistory?.let { window ->
        if (historyFromDisk || window.isUnread || window.scope != PageScope.Main || window.hasNewer || mainPage?.loaded != true) {
            false
        } else {
            val newest = window.rows.lastOrNull()
            val oldest = window.rows.firstOrNull()?.text("created_at")?.let(::timestampMillis)
            val readAt = currentReadPosition?.timestamp
            newest != null && readAt != null && (!window.hasOlder || oldest != null && readAt >= oldest) &&
                pageCovers(mainPage.oldest, newest.text("created_at"), newest.text("id"))
        }
    } == true
    val unreadHistoryIncomplete = unreadHistoryOutsideWindow
    val mainPageReady = mainPage?.loaded == true
    val historyAvailable = visiblePage?.loaded == true || ordered.isNotEmpty()
    val unreadPositionPending = unreadPositionPending(env.online, unreadPositioned, mainPageReady, awaitingInitialRead)
    val canLoadUnreadHistory = channel != null && currentThread == null && env.online && env.visible &&
        focusMessage == null && unreadHistoryOutsideWindow && !unreadLookupUnavailable
    var historyRetry by remember(messageTable) { mutableIntStateOf(0) }
    var slowInitialHistory by remember(messageTable, generation, env.online, env.visible, historyRetry, mainPageReady) { mutableStateOf(false) }
    LaunchedEffect(messageTable, mainPageReady, env.online, env.visible, generation, historyRetry) {
        if (messageTable != null && !mainPageReady && env.online && env.visible) {
            delay(15_000)
            slowInitialHistory = true
        }
    }
    LaunchedEffect(session, channelId) { channelId?.let(session::noteConversationVisit) }
    if (navigation.conversation == null && navigation.visible) {
        // 一覧の復元には保存済みの参加情報を使えるが、先読みは今の接続で確認できた範囲に限る。
        val confirmed by session.repo.members.connectionRows.collectChannelState()
        val prefetchMembers by rememberUpdatedState(remember(confirmed, session) {
            syncedJoinedChannels(confirmed, session.config.userId).orEmpty()
        })
        val prefetchReady by rememberUpdatedState(channelId to (channelId == null || mainPageReady))
        LaunchedEffect(session, navigation) {
            session.prefetchConversations({ prefetchMembers }, { navigation.channelId }) {
                prefetchReady == (navigation.channelId to true)
            }
        }
    }
    val historyFetchFailed = messageSyncFailed || initialMessagePageFailed
    val shouldRetryHistory = historyFetchFailed || (!mainPageReady && slowInitialHistory)
    val shouldSettleUnread = env.online && readPositionsVerified && currentReadPosition != null && mainPageReady &&
        !unreadPositioned && !unreadPositionPending
    val waitingForTarget = focusMessage != null && displayedRows.none { it.text("id") == focusMessage }
    val loadingDetail = when {
        !env.online || ((historyAvailable || mainPageReady) && !waitingForTarget) -> null
        messageSyncFailed -> session.t("threads.loadingDetails.syncError")
        !initialMessageSyncReady -> session.t("threads.loadingDetails.sync")
        initialMessagePageFailed -> session.t("threads.loadingDetails.pageRetry")
        !mainPageReady -> session.t("threads.loadingDetails.messages")
        waitingForTarget -> session.t("threads.loadingDetails.position")
        awaitingInitialRead -> session.t("threads.loadingDetails.readPosition")
        else -> session.t("threads.loadingDetails.position")
    }
    val unreadId = if (viewingUnreadWindow) unreadWindow?.targetId else firstUnreadInWindow.takeUnless {
        unreadHistoryOutsideWindow(visiblePage, visitHistoryPosition)
    }
    val conversationWindow = remember(messages, conversationEntries, rowsById, encrypted, session) {
        withEncryptionBoundary(messages.filter { it.id in conversationEntries }, rowsById, encrypted, session::t)
    }
    val conversationWithOutgoing = if (channelId != null && currentThread == null && !viewingUnreadWindow)
        state.withOutgoing(channelId, conversationWindow) else conversationWindow
    val dividers = remember(state, messageTable, channelId, env.locale, localDay) {
        ConversationDividers(localDay.first, session::dayLabel, session.t("messages.new"))
    }
    // 返信の読み込み中は親が1件だけの範囲が届く。戻る先が必要になるまで親の全範囲を
    // その1件で置き換えず、直前に表示した区切りを戻る操作のプレビューにも使う。
    val conversationMessages by remember(conversationWithOutgoing, unreadId, dividers) {
        lazy(LazyThreadSafetyMode.NONE) { dividers.applyTo(conversationWithOutgoing, unreadId, restoredTimes) }
    }
    val focusRow = focusMessage?.let { id -> rows.firstOrNull { it.text("id") == id } ?: rowsById[id] }
    val focusParent = focusRow?.text("parent_id")
    // Keep a deleted parent's thread readable and prevent replies to it.
    val deletedRoot = currentThread?.let { rowsById[it]?.present("deleted_at") } == true ||
        (threadFromUnreadWindow && historicalThreadParent == null)
    LaunchedEffect(focusMessage, focusParent) {
        if (!focusParent.isNullOrBlank()) navigation.thread = focusParent
    }
    LaunchedEffect(messageTable, focusSlot, mainPageReady, generation) {
        if (!mainPageReady || messageTable == null || channelId == null || focusSlot == null) return@LaunchedEffect
        messageTable.replicatedRows.first { rows ->
            rows.any { it.text("id") == focusSlot.target && it.present("deleted_at") }
        }
        messageTable.displayCacheGeneration(generation)?.let { epoch ->
            platform.discardConversation(channelId, focusSlot, epoch)
        }
        focusFailed = true
    }
    VerifyFocusedConversation(session, platform, messageTable, channelId, reader, focusMessage, focusRequest,
        generation, env.online, env.visible, cachedFocusCovered, savedFocus,
        focusSlot == null || focusRestore != null, verifiedFocus != null, verified = { verifiedLiveFocus = true }, failed = { focusFailed = true })

    var historyPageRequest by remember(messageTable, env.path, navigation.thread, unreadVisit.id) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(messageTable, env.path, navigation.thread, unreadVisit.id, env.online, env.visible, historyPageRequest) {
        val newer = historyPageRequest ?: return@LaunchedEffect
        try {
            val window = viewingHistory ?: return@LaunchedEffect
            if (env.online && env.visible && messageTable != null) {
                kotlinx.coroutines.withTimeoutOrNull(30_000) { messageTable.loadMessageHistoryPage(window, newer, activeHistoryReader) }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            session.toast = session.t("common.errors.network")
        } finally {
            historyPageRequest = null
        }
    }
    val canPageHistory = viewingHistory != null && !historyFromDisk && env.online && env.visible && historyPageRequest == null
    val loadEarlierHistory: (() -> Unit)? = if (canPageHistory && viewingHistory?.hasOlder == true) {
        { if (historyPageRequest == null) historyPageRequest = false }
    } else null
    val loadLaterHistory: (() -> Unit)? = if (canPageHistory && viewingHistory?.hasNewer == true) {
        { if (historyPageRequest == null) historyPageRequest = true }
    } else null

    LoadConversationThread(messageTable, currentThread, env.online, env.visible, threadRetry, threadFromUnreadWindow,
        cachedRoot = cachedBaseRows.any { it.text("id") == currentThread },
        loadingFailed = { threadLoadFailed = it })
    val positionSlot = displayedConversationSlot(baseSlot, focusSlot, focusWindow, viewingHistory, viewingUnreadWindow)
    val threadFocus = threadFocusMessage(focusMessage, currentThread, linkedThreadId, focusParent,
        positionSlot is ConversationSlot.Focus)
    var lastCachedViewport by remember(messageTable, navigation.visitId, channelId, positionSlot, generation) {
        mutableStateOf<ConversationViewport?>(null)
    }
    val initialViewport = when (positionSlot) {
        is ConversationSlot.Focus -> focusRestore?.saved?.viewport.takeIf { historyFromDisk }
        is ConversationSlot.Unread -> unreadRestore?.saved?.viewport
        else -> {
            val saved = baseRestore?.saved?.viewport.takeIf {
                if (currentThread == null) focusRequest == null else threadFocus == null && !showThreadLinkReplies
            }
            val synchronizedRows = displayedRows.takeIf { resumedHistory != null && viewingHistory === resumedHistory }
            restoreCachedViewport(saved, lastCachedViewport, synchronizedRows)
        }
    }
    val saveViewport = persistConversationViewport(platform, messageTable, channelId, positionSlot,
        resumedHistory, basePage, generation, baseRestore,
        if (!historyFromDisk) null else if (viewingUnreadWindow) unreadRestore else focusRestore,
        showSavedBase, env.visible,
        viewingHistory?.takeIf { !historyFromDisk && (it.isUnread || it === resumedHistory) }, activeHistoryReader)
    val rememberViewport: (ConversationViewport) -> Unit = { position ->
        if (!showSavedBase || !showThreadLinkReplies) {
            if (showSavedBase) lastCachedViewport = position
            saveViewport(position)
        }
    }
    val call = phone.call.takeIf { navigation.conversation == null }
    val callChannelId = call?.target ?: channelId
    val dmPeer = memberships.filter { it.text("channel_id") == callChannelId && it.text("user_id") != session.config.userId }
        .map { it.text("user_id") }.distinct().singleOrNull()
    val callUserId = when {
        call?.kind == "dm" -> call.peerUserId ?: dmPeer
        call?.status == "incoming" -> call.peerUserId
        else -> null
    }
    val caller = usersById[callUserId]
    val callAvatar = rememberCallImage(session, caller?.text("avatar_url"))
    var minimized by remember(call?.id, callPresentation) { mutableStateOf(false) }
    val callScreen = call?.let {
        // SFU は相手ごとではなく、Cloudflare との接続 1 本（Web と同じく別の行に出す）。実測値が見えるよう先頭に置く。
        val sfuStats = phone.peerStats.filterKeys { it.startsWith("sfu-") }.toSortedMap().values
        val status = if (call.kind == "sip" || call.status == "incoming") null else CallConnection(
            phone.roomConnected, sfuStats.map { CallPeer("SFU", it.connectionState, stats = it) } +
                phone.remoteParticipants.map { participant ->
                    val id = participant.text("session_id")
                    val stats = phone.peerStats[id]
                    CallPeer(
                        participant.text("display_name").ifBlank { participant.text("user_name") },
                        phone.peerStates[id],
                        muted = participant.flag("is_muted"),
                        stats = stats,
                        // SFU に移ってメッシュの接続がなくなった相手は、測れないので数値の行を出さない。
                        measured = stats != null || sfuStats.isEmpty(),
                    )
                },
            callConnected = call.status == "active",
            micTrackState = phone.micTrackState,
            heartbeatAgeSeconds = phone.heartbeatAgeSeconds,
            heartbeatFailures = phone.heartbeatFailures,
            iceServerKinds = phone.iceServerKinds,
            videoQuality = phone.videoQuality.takeIf { phone.videoAvailable && phone.cameraSupported && !phone.sfuRoom },
        )
        val invites = if (call.kind == "channel" && call.status == "active") {
            val present = phone.participants.map { it.text("user_id") }.toSet() + session.config.userId
            val invited = phone.outgoingInvites.map { it.text("invitee_id") }.toSet()
            val candidates = memberships.asSequence().filter { it.text("channel_id") == call.target }
                .map { it.text("user_id") }.distinct().filter { it !in present && it !in invited }
                .mapNotNull { usersById[it] }.filterNot { it.flag("is_bot") || it.flag("is_deactivated") }
                .map { CallInviteOption(it.text("id"), author(it)) }.toList()
            CallInvites(candidates, phone.outgoingInvites.map {
                val user = it.text("invitee_id")
                CallInviteOption(it.text("id"), usersById[user]?.let(::author).orEmpty().ifBlank { user })
            }, phone.inviteSlots, phone.inviteBusy, phone.inviteError)
        } else null
        AndroidScreen.Call(
            caller?.dmUserName() ?: call.label,
            call.status == "incoming", call.status == "active", call.muted, call.speaker,
            avatar = callAvatar, hasUser = callUserId != null, minimize = !phone.error,
            pictureInPicture = call.status == "active" && openPictureInPicture != null,
            status = session.t("sip.status.${call.status}"),
            connection = status,
            invites = invites,
            participantCount = phone.participants.size.takeIf { call.kind == "channel" && call.status == "active" },
            channelRoom = call.kind == "channel",
            incomingChannel = call.channelLabel.takeIf { call.status == "incoming" }.orEmpty(),
            audioProcessing = state.callAudioGroups().takeIf { call.status == "active" },
            camera = if (call.kind != "sip" && call.status == "active" && phone.videoAvailable && phone.cameraSupported) CallCamera(
                on = phone.cameraOn, busy = phone.cameraBusy, enabled = !phone.sfuRoom, error = phone.cameraError,
                disabledReason = session.t("call.videoUnavailableSfu").takeIf { phone.sfuRoom },
                switchable = phone.cameraSwitchable,
            ) else null,
            video = callVideoView().takeIf { phone.videoVisible && call.kind != "sip" && call.status == "active" }?.let { view ->
                { CallVideoSurface(view) }
            },
            videoFullscreen = phone.videoFullscreen,
            connectedAt = call.connectedAt,
            mutePending = call.muteRequested != null, muteUnconfirmed = call.muteUnconfirmed, muteFailed = call.muteFailed,
            speakerPending = call.speakerRequested != null, speakerFailed = call.speakerFailed,
        )
    }
    val showFullCall = callScreen != null && (!minimized || callScreen.incoming || phone.error)
    val bubbleDraft by state.bubble.input.collectAsState()
    val bubbles by state.bubble.entries.collectAsState()
    val bubbleParticipants = remember(bubbles, usersById, session.config.userId, env.locale) {
        val self = usersById[session.config.userId]?.let(::author).orEmpty().ifBlank { session.t("android.bubble.self") }
        listOf(SelectionItem(session.config.userId, self, session.t("android.bubble.self"), isUserName = true)) +
            bubbles.filter { it.text("user_id") != session.config.userId }.map {
                SelectionItem(it.text("user_id"), author(it), isUserName = true)
            }
    }
    LaunchedEffect(state.overlay, state.feedScreenRevision) {
        if (state.overlay == "post") state.restoreFeedDisplay()
    }
    LaunchedEffect(state.overlay, state.openedPostId, state.postRevision,
        state.feedScreenRevision, state.postReloadRequest, state.feedDisplayReady, env.online, env.visible) {
        if (state.overlay == "post" && state.feedDisplayReady && env.online && env.visible) state.observeActivePost()
    }
    ProfileEffects(state, env)
    // 前回のピン留めを端末の控えから先に出す。オフラインでも、同期を待たずにピンの節が出る。
    LaunchedEffect(state) { state.loadCachedPins() }
    LaunchedEffect(route, env.online, env.visible) {
        if (env.online && env.visible) try { state.refreshPins() }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { }
    }
    LaunchedEffect(currentThread, env.online, env.visible) {
        if (currentThread != null && env.online && env.visible) try { state.loadThread(currentThread) }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { session.toast = session.t("common.errors.network") }
    }
    LaunchedEffect(state.query, state.overlay, env.online) {
        if (state.overlay == "people" && env.online) {
            delay(300)
            try { state.searchPeople(state.query) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { session.toast = session.t("common.errors.network") }
        }
    }
    // 再試行も同じ効果の中で読む。編集画面を離れたら取得を取り消し、結果を編集欄に書かない。
    LaunchedEffect(state.overlay, state.feedScreenRevision, env.online, env.visible, state.publicProfileAttempt) {
        if (state.overlay == "public-profile" && env.online && env.visible && state.publicProfile == null) state.loadPublicProfile()
    }
    LaunchedEffect(state.overlay, env.online) {
        if (state.overlay == "search-engine" && env.online) session.searchPreferences.ensureLoaded()
    }
    LaunchedEffect(route, env.online, env.visible) {
        if (route == "/bubble" && env.online && env.visible) state.bubble.run()
    }
    LaunchedEffect(route, env.visible, env.online) {
        if (route == "/notifications" && env.visible) session.activityPubNotifications.ensureLoaded()
    }
    val homeOpen = route == "/home" && state.overlay == null && !showFullCall && !zap.visible && state.documentPreview == null
    val homeStartup = homeStartupEffects(state, session, platform, savedHomeDisplay?.home, restoredHomeImages,
        route == "/home", homeOpen, env.visible, env.online, LocalLifecycleOwner.current,
        previewService.takeIf { env.online && state.mediaPreview == null }.orEmpty())
    val search = state.globalSearch
    val searchRoute = globalSearchRoute(env.path)
    val searching = searchRoute != null
    var initialSearchInput by remember(state) { mutableStateOf(startupSearchInput) }
    LaunchedEffect(searchRoute) {
        searchRoute?.let { state.followSearchRoute(it, initialSearchInput) }
    }
    LaunchedEffect(searching) {
        val route = searchRoute ?: return@LaunchedEffect
        state.restoreSearchInput(route.query, initialSearchInput)
        initialSearchInput = null
        if (state.searchDirectory == null && state.searchText.trim() == search.query) search.refreshIfStale()
    }
    val fullTextSearchVisible = searching && state.overlay == null && state.searchDirectory == null
    LaunchedEffect(fullTextSearchVisible, state.searchText) {
        // Wait for typing to pause: each request may scan 12 months.
        if (!fullTextSearchVisible || state.searchText.trim() == search.query) return@LaunchedEffect
        delay(350)
        search.search(state.searchText)
    }
    LaunchedEffect(searching, search.query, search.type, search.filters) {
        // Keep the route restorable (back from an opened result) without adding history steps.
        val path = globalSearchPath(search.query, search.type, search.filters)
        if (searching && env.path != path) navigation.replace(path)
    }
    // チャンネル一覧のスクロール位置はアカウント単位で持つ（SIP 設定などで AndroidScreens が外れても保つ）。
    // Activity を作り直したとき（フォントサイズの変更など）も、保存した位置から戻す。
    // SIP・暗号化・更新設定では AndroidScreens が構成から外れるため、検索位置もここで保持する。
    val searchPosition = androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId, saver = SearchPosition.Saver,
    ) { SearchPosition() }
    val channelListState = androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId, saver = androidx.compose.foundation.lazy.LazyListState.Saver,
    ) { androidx.compose.foundation.lazy.LazyListState() }
    val unreadReady = session.channelReadPositionsAvailable
    val channelListFilter = channelListFilterState ?: androidx.compose.runtime.saveable.rememberSaveable(
        session.config.apiBaseUrl, session.config.userId,
    ) { mutableStateOf(ChannelListFilter.All) }
    val collapsedThreadChannelSections = collapsedThreadSections ?: key(session.config.apiBaseUrl, session.config.userId) {
        androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    }
    // 投稿の詳細は下の画面に重ねて開くので、レールではその画面のタブを選択中にする。
    val postParent = postParentTab(route, searching, channelId != null)
    val sipRoute = route == "/settings" && env.path.substringAfter('?', "").split('&').contains("tab=sip")
    fun back() {
        when {
            // 全画面の通話中は、背後のプレビューより先に通話を下げる（PDF の閲覧位置を保つ）。
            showFullCall -> background()
            channelDenied -> {
                if (navigation.canGoBack) state.backInHistory()
                else if (navigation.conversation != null) background()
                else navigation.replace("/")
            }
            state.mediaPreview != null -> state.mediaPreview = null
            state.documentPreview != null -> state.documentPreview = null
            sipRoute && state.overlay == null -> {
                navigation.replace("/settings")
                state.overlay = "call"
            }
            state.overlay == "edit-entry" -> state.finishEditing()
            state.overlay == "post" -> state.closePost()
            state.overlay == "profile" -> state.closeProfile()
            state.overlay == "thread-members" -> state.overlay = "thread-settings"
            state.overlay == "thread-settings" -> state.overlay = null
            state.overlay == "members" -> state.overlay = state.memberReturnOverlay
            state.overlay in setOf("archive", "unarchive") -> state.overlay = "channel-settings"
            state.overlay == "add-member" -> state.overlay = "members".takeIf { state.memberReturnOverlay != null }
            state.overlay != null -> state.overlay = settingsParent(state.overlay)
            else -> navigation.backFromContent(focusParent, state::backInHistory, background)
        }
    }
    val verification = platform.e2ee?.sas?.entries?.collectAsState()?.value?.firstOrNull()
    val backGesture = ScreenBackHandler(
        navigation, state.overlay, viewingUnreadWindow,
        interceptBack = showFullCall || channelDenied || state.mediaPreview != null || state.documentPreview != null ||
            sipRoute,
        reducedMotion = env.reducedMotion,
        verifying = verification != null,
        back = ::back,
    )
    val zapCovering = zap.visible
    ConnectedZap(session, env, zap, usersById, channels, memberships)
    // 他のユーザーの検証（届いた要求と、自分から始めた検証）は、どの画面にいても前面に出す。設定の「暗号化」から
    // 始めた検証も出せるよう、画面を切り替える早期の return より前に置く。
    if (verification != null) VerificationHost(session, platform, verification)
    if (!channelDenied && call == null && state.overlay == "app-update") {
        pageState.SaveableStateProvider("app-update") {
            SessionTranslation(session) {
                zoo.android.update.UpdateSettings(androidx.compose.ui.platform.LocalContext.current, env.dark, env.locale, ::back,
                    state::navigateTab)
            }
        }
        return
    }
    if (!channelDenied && call == null && state.overlay == "encryption" && platform.e2ee != null) {
        pageState.SaveableStateProvider("encryption") {
            SessionTranslation(session) { EncryptionRoute(session, platform, ::back, state::navigateTab) }
        }
        return
    }
    // スレッドは既定で通常入力欄を出し、返信送信で自動参加・アーカイブ自動再Openを行う（親が削除済み・投稿権限なし/管理者のみ投稿の非管理者は不可）。
    val canReplyInThread = threadCanReopen
    // チャンネル一覧は、チャンネル・メンバー・未読・ピン・スレッドが変わったときだけ作り直す（下書きの入力では作り直さない）。
    val notifications = key(session) { session.repo.notifications.rows.collectAsState() }
    // 通知の更新でほかの画面を再描画せず、一覧を表示するときだけ件数を集計する。
    val mentions = remember(notifications) {
        derivedStateOf(structuralEqualityPolicy()) { unreadMentionsByChannel(notifications.value) }
    }
    val channelSections by remember(state, listedChannels, usersById, listedMembers, mentions) {
        derivedStateOf {
            state.channelSections(listedChannels, usersById, listedMembers, includeSelfDmRow = true, mentions = mentions.value)
        }
    }
    val conversationTitle = remember(state, channel, pendingDm, usersById, listedMembers, env.locale) {
        when {
            channel == null -> ""
            pendingDm != null || channel.isDmChannel() -> state.dmTitle(channel, usersById, listedMembers)
            else -> channel.text("channel_name")
        }
    }
    RecordConversationShortcut(context, session, channelId, channel, member, conversationTitle, encrypted)
    val postReads = rememberPostNoticeReads(session, state, env, route, showFullCall || zapCovering, notifications)
    // ホームを表示するか、戻る操作でプレビューするときだけ投稿を表示用に変換する。
    fun homeScreen(reads: MessageNoticeReads? = null): AndroidScreen.Home {
        val posts = state.home.posts.map { state.entry(it, usersById) }
        return AndroidScreen.Home(
            state.withOutgoing("/home", posts, newestFirst = true), state.home.timeline, state.home.canLoadOlder,
            noticeReads = reads, newNoteCount = state.home.newNoteCount, loadingNewNotes = state.home.loadingNewNotes,
            newNotesError = state.home.newNotesError, loadFailed = state.home.error || state.home.olderError, online = env.online,
            openZap = { zap.open() },
            onVisiblePosts = homeStartup.onVisiblePosts, onCachedMediaDrawn = homeStartup.onCachedMediaDrawn,
        )
    }
    val (syncedJoinedIds, candidates, postCandidates) = rememberComposerMembers(session, channelId, state)
    fun conversationInput() = if (viewingUnreadWindow) InputState() else state.input(channelId.orEmpty(), canPost,
        candidates, sensitiveChannel = channel?.flag("is_nsfw") == true, notices = conversationNotices,
        typing = typingLine.takeIf { currentThread == null },
        canTranslate = canTranslate)
    fun threadInput() = state.input("$channelId:$currentThread", canReplyInThread, candidates,
        sensitiveChannel = channel?.flag("is_nsfw") == true, notices = conversationNotices + listOfNotNull(threadNotice),
        typing = typingLine, canTranslate = canTranslate)
    val canCallConversation = channel != null && navigation.conversation == null && !channel.present("archive_at") &&
        env.online && call == null && !encrypted && (!channel.isDmChannel() || member)
    fun channelSettingsScreen(row: Row, notificationsOnly: Boolean) = AndroidScreen.ChannelSettings(
        conversationTitle,
        state.channelSettings(row, member, encrypted, notificationLevel, channelMembers, usersById,
            memberCount, notificationsOnly),
        row.text("id"), notificationsOnly = notificationsOnly,
    )

    fun channelList() = AndroidScreen.Channels(
        channelSections, moreThreads = state.joinedThreads.hasMore,
        threadsFailed = state.joinedThreads.error, threadsLoading = state.joinedThreads.loading,
        themeTopics = themeTopics, unreadReady = unreadReady, threadsLoaded = state.joinedThreads.loaded,
    )
    // 戻り先を現在の表示データから組み立てられるときだけ、操作を伴わないプレビューを出す。
    fun backPreview(): AndroidScreen? {
        val overlay = state.overlay
        if (overlay in setOf("post", "profile") && !state.returnsToBaseScreen) return null
        if (overlay in setOf("thread-members", "members", "add-member", "edit-entry")) return null
        if (currentThread != null && (overlay != null || channel == null)) return null
        if (channel != null && (currentThread != null || overlay != null)) {
            return channelBackPreview(overlay, settings = { channelSettingsScreen(channel, false) }) {
                if (mainResume.showCachedRows || mainResume.window != null ||
                    !canPreviewLiveConversation(focusWindow?.scope, unreadVisit.id != null)
                ) null
                else AndroidScreen.Conversation(channelId.orEmpty(), conversationTitle, channel.text("description"),
                    conversationMessages, conversationInput(), lockedTitle = channel.isDmChannel() && encrypted,
                    canCall = canCallConversation, channelDetails = checkNotNull(channelDetails))
            }
        }
        if (overlay == null && navigation.current.origin?.overlay != null) return null
        val path = if (overlay != null) env.path else navigation.previous?.path ?: return null
        return when (path.substringBefore('?')) {
            "/settings" -> state.category(settingsParent(overlay), env, fullScreenAllowed) ?: AndroidScreen.Settings(state.settingsIndex())
            "/home" -> homeScreen()
            "/search" -> state.searchScreen(usersById, channels, memberships, deniedChannels)
            "/" -> channelList()
            else -> null
        }
    }
    val noticeReads = rememberMessageNoticeReads(session, state, env, channelId,
        ready = member && initialMessageSyncReady && !messageSyncFailed && !showSavedBase && !historyFromDisk, showFullCall = showFullCall)
    val screen = when {
        showFullCall -> checkNotNull(callScreen)
        channelDenied -> AndroidScreen.OpeningConversation("denied:$channelId",
            session.t("channelLink.channelUnavailable"), env.online, failed = true)
        state.overlay == "people" -> AndroidScreen.Directory(session.t("home.userSearch"), state.query, parent = TopPage.Home, results =
            state.people.map { SelectionItem(it.text("id"), author(it), it.text("user_name"), isUserName = true) })
        state.overlay == "profile" -> profileScreen(session, state, usersById, env, postParent, postReads)
        state.overlay == "bubble-participants" -> AndroidScreen.Directory(session.t("bubbleChat.participants"), state.query,
            bubbleParticipants.filter { it.title.contains(state.query, true) }, parent = TopPage.Bubble)
        state.overlay == "browse" -> AndroidScreen.Directory(session.t("channels.browseTitle"), state.query,
            visibleChannels(channels).filterNot { it.isDmChannel() }
                .filter { it.text("channel_name").contains(state.query, ignoreCase = true) }
                .map { SelectionItem(it.text("id"), it.text("channel_name"), it.text("description")) })
        state.overlay == "dm" -> AndroidScreen.Directory(session.t("android.dm.createTitle"), state.query,
            users.filter {
                // 自分自身（メモ用の DM）は、単独でだけ選べる。ほかの人を選んでいる間は候補にしない。
                (it.text("id") != session.config.userId || state.dmTargets.all { id -> id == session.config.userId }) &&
                    (session.config.userId !in state.dmTargets || it.text("id") == session.config.userId) &&
                    !it.flag("is_deactivated") && it.dmUserName() != null &&
                    (!it.flag("is_bot") || (!state.encryptedDm && it.flag("bot_dm_enabled"))) &&
                    (it.dmUserName()?.contains(state.query, ignoreCase = true) == true ||
                        it.text("user_name").contains(state.query.removePrefix("@"), ignoreCase = true))
            }.map {
                val self = it.text("id") == session.config.userId
                val name = it.dmUserName().orEmpty()
                SelectionItem(it.text("id"),
                    if (self) session.t("dms.selfName", "name" to name) else name,
                    it.text("user_name"), isUserName = true, selected = it.text("id") in state.dmTargets)
            },
            session.t("android.dm.start"), env.online && !state.saving && state.dmTargets.isNotEmpty(),
            state.dmEncryptionOption(usersById),
            encryptedDmId = state.selectedEncryptedDmId(channels))
        state.overlay == "thread-settings" && currentThread != null ->
            AndroidScreen.SettingsDetail(session.t("android.thread.settingsTitle"), state.threadSettings(currentThread, threadCanReopen, member), parent = TopPage.Channels)
        state.overlay == "thread-members" -> AndroidScreen.Directory(session.t("android.thread.participantsTitle"), state.query,
            state.threadDetails.array("participants").rows().filter { author(it).contains(state.query, true) }
                .map { SelectionItem(it.text("id"), author(it), it.text("user_name"), isUserName = true) }, scopeId = currentThread)
        state.overlay == "add-member" -> {
            val existing = channelMembers.mapTo(mutableSetOf()) { it.text("user_id") }
            val canInvite = channel != null && state.canEditMembers(channel)
            AndroidScreen.Directory(session.t("members.addLabel"), state.query, users.filter {
                author(it).contains(state.query, true) || it.text("user_name").contains(state.query, true)
            }.map { user ->
                val id = user.text("id")
                SelectionItem(id, author(user), user.text("user_name"), isUserName = true, unavailable = when {
                    id in existing -> session.t("android.members.alreadyJoined")
                    !canInvite -> session.t("android.members.cannotInvite")
                    else -> null
                })
            }.sortedBy { it.unavailable != null }, scopeId = channelId)
        }
        state.overlay == "members" -> AndroidScreen.Directory(session.t("members.title"), state.query,
            users.filter { u -> channelMembers.any { it.text("user_id") == u.text("id") } && author(u).contains(state.query, true) }
                .map { SelectionItem(it.text("id"), author(it), it.text("user_name"), isUserName = true) }, scopeId = channelId)
        state.overlay == "public-profile" -> AndroidScreen.EditChannel(
            session.t("activitypubSettings.editProfile"), state.channelName, state.channelDescription, session.t("common.save"),
            env.online && state.publicProfile != null && !state.saving && state.publicProfileValid(),
            nameLabel = session.t("activitypubSettings.displayName"),
            descriptionLabel = session.t("activitypubSettings.bio"),
            nameHint = state.publicProfile?.text("default_display_name")?.ifBlank { null },
            description2 = session.t("settings.scopeAccount") + " · " + session.t("settings.audience") + "\n" + session.t("activitypubSettings.description") + "\n" + session.t("activitypubSettings.nameHint"),
            // オフラインでは取得を始めないので、読み込み中ではなくオフラインと出す（復帰すると取得を始める）。
            offline = state.publicProfile == null && !env.online,
            loading = state.publicProfile == null && !state.publicProfileFailed && env.online,
            loadFailed = state.publicProfile == null && state.publicProfileFailed && env.online,
            notice = when {
                state.publicProfileSaved -> session.t("activitypubSettings.saved")
                state.publicProfileFailed && state.publicProfile != null -> session.t("common.writeError")
                else -> null
            },
            parent = TopPage.Settings,
        )
        state.overlay == "channel-info" && channel != null ->
            state.channelInformation(channel, conversationTitle, encrypted, env.online)
        state.overlay == "create" -> AndroidScreen.EditChannel(
            session.t("channels.createTitle"), state.channelName, state.channelDescription, session.t("android.channel.create"),
            env.online && state.channelName.isNotBlank() && !state.saving, creating = true,
            privateChannel = state.channelPrivate, saveError = state.channelSaveError,
            sensitive = state.channelSensitive, encrypted = state.channelEncrypted.takeIf { state.channelPrivate },
        )
        state.overlay in setOf("channel-settings", "channel-notifications", "channel-notification-settings", "archive", "unarchive") && channel != null ->
            channelSettingsScreen(channel, state.overlay in setOf("channel-notifications", "channel-notification-settings"))
        state.overlay == "new-post" -> {
            val syncedChannels by session.repo.channels.synchronizedRows.collectAsState()
            val syncedMembers by session.repo.members.synchronizedRows.collectAsState()
            val channelRows = syncedChannels ?: channels
            val memberRows = syncedMembers ?: memberships
            val postChannels = remember(channelRows, memberRows, session, session.canAdminister) {
                homePostChannels(channelRows, memberRows, session.config.userId, session.canAdminister)
            }
            val channelPending = state.postChannelPending(postChannels, syncedChannels != null && syncedMembers != null)
            AndroidScreen.NewPost(
                InputState(state.postDraft, mentionCandidates = postCandidates, canSend = env.online && !state.saving && state.postSettingsReady &&
                    !channelPending && !state.federationPending && state.postFiles.canSend(state.postDraft), selection = state.postSelection),
                state.recent, state.photosOpen, state.postVisibility.takeIf { state.postSettingsReady },
                state.postFiles.items.map { draft ->
                    val ratio = draft.uploaded?.let { row -> timelineAttachmentMedia(row) { draft.name } }?.imageAspectRatio
                        ?: draft.bitmap?.let { bitmap -> bitmap.width.toFloat() / bitmap.height }
                    RecentPhoto(draft.file.text("id"), draft.name, draft.failed, draft.description, draft.sensitive, aspectRatio = ratio)
                },
                state.federatePost.takeIf { state.postSettingsReady && (state.federationAvailable || state.federationPending) }, quoting = state.quoteDraft,
                channels = postChannels,
                channelId = state.postChannelId,
                channelPending = channelPending,
                federationPending = state.federationPending,
            )
        }
        state.overlay == "edit-entry" -> AndroidScreen.EditEntry(
            InputState(state.editDraft, expanded = true, canSend = env.online && !state.saving && state.editDraft.isNotBlank(),
                mentionCandidates = if (state.editingPost) postCandidates else candidates,
                selection = state.editSelection, characterLimit = 40_000), original = state.editing?.item?.body,
            // 投稿の編集は、開いた下の画面のタブ（チャンネルの投稿の詳細からならチャンネル）を選択中にする。
            parent = if (state.editingPost) postParent else TopPage.Channels)
        state.overlay == "post" && state.postDetail.isNotEmpty() -> postScreen(state, usersById, env, postParent, postReads, postCandidates)
        state.overlay == "post" -> AndroidScreen.PostLoading(env.online, state.postLoadFailed, postParent, id = state.openedPostId)
        state.overlay in setOf("theme", "language", "navigation-tabs", "notifications", "search-engine", "navigation-cache", "attachment-cache", "call-audio") -> state.settingsDetail(env, notificationOptions)
        searching -> state.searchScreen(usersById, channels, memberships, deniedChannels)
        route == "/home" -> homeScreen(postReads)
        route == "/notifications" -> state.inbox.screen(notifications.value, state.followResponses)
        route == "/bubble" -> AndroidScreen.Bubble(bubbles.map { state.entry(it, usersById) },
            bubbleInput(session, bubbleDraft, bubbleParticipants), bubbleParticipants.map { it.title })
        route == "/settings" -> state.category(state.overlay, env, fullScreenAllowed) ?: AndroidScreen.Settings(state.settingsIndex())
        channel != null && awaitingViewport -> AndroidScreen.OpeningConversation(
            currentThread?.let { "thread:$it" } ?: "channel:$channelId", conversationTitle, env.online)
        channel != null && (threadRoot != null || deletedRoot) -> {
          // 入力やカードの更新で全チャンネルの行を絞り直さず、送信待ちの返信だけを後から合わせる。
          val (root, replies) = remember(currentThread, threadRoot, threadReplies, messages, rowsById, encrypted, session, env.locale) {
              val entries = buildList {
                  add(threadRoot ?: TimelineItem(currentThread.orEmpty(), "", session.t("threads.rootDeleted"), ""))
                  for (item in messages) if (item.id in threadReplies) {
                      // 親が削除されたスレッドの返信は読み取り専用。
                      add(if (threadRoot == null) item.copy(editable = false, canReact = false, canRepost = false) else item)
                  }
              }
              // 暗号化の境目は、画面に出す親と返信の中で決める。
              val thread = withEncryptionBoundary(entries, rowsById, encrypted, session::t)
              thread.first() to thread.drop(1)
          }
          val threadHeaderAction = when {
            !member || threadRoot == null || channel.present("archive_at") -> null
            // 参加状態が未取得の間は、再Openだけを実行しないよう、静的なアーカイブ表記にする。
            threadArchived && !threadMembershipKnown -> null
            threadArchived && threadCanReopen && threadNotJoined -> ThreadHeaderAction(
                "thread-reopen-and-join",
                session.t("threads.reopenAndJoinHeader"),
                enabled = env.online && !state.saving,
            )
            threadArchived && threadCanReopen -> ThreadHeaderAction(
                "thread-unarchive",
                session.t("threads.reopen"),
                enabled = env.online && !state.saving,
            )
            !threadArchived && threadNotJoined -> ThreadHeaderAction(
                "thread-join",
                session.t("threads.join"),
                enabled = env.online && !state.saving,
            )
            else -> null
          }
          AndroidScreen.Thread(
            conversationTitle,
            root,
            state.withOutgoing("$channelId:$currentThread", replies),
            threadInput(), threadFocus,
            focusRequest = focusRequest.takeIf { threadFocus != null },
            visitId = historyEntry.id,
            historicalWindow = viewingHistory != null,
            returnToLatest = resume.finish.takeIf { resumedHistory != null || (showSavedBase && resume.historyFailed) },
            lockedTitle = channel.isDmChannel() && encrypted,
            loadEarlierHistory = loadEarlierHistory,
            loadLaterHistory = loadLaterHistory,
            noticeReads = noticeReads,
            headerAction = threadHeaderAction,
            archivedBadge = threadArchived && threadHeaderAction == null,
            loadOlder = viewingHistory == null && !showSavedBase && pageStates[PageScope.Replies(currentThread.orEmpty())]?.let { it.hasOlder && !it.loading } == true,
            historyReady = !env.online || showSavedBase || viewingHistory != null ||
                pageStates[PageScope.Replies(currentThread.orEmpty())]?.loaded == true,
            // 新しいリンクは、以前に同じ返信を開いたときの位置よりリンク先を優先する。
            initialViewport = initialViewport.takeIf { threadFocus == null || historyEntry.restored },
            onViewport = rememberViewport,
          )
        }
        currentThread != null && channelId != null && (channel != null || channelsLoading) -> AndroidScreen.OpeningConversation(
            "thread:$currentThread", session.t("threads.title"), env.online, threadLoadFailed) { threadRetry++ }
        channel != null -> AndroidScreen.Conversation(channelId.orEmpty(), conversationTitle, channel.text("description"),
            conversationMessages, conversationInput(),
            lockedTitle = channel.isDmChannel() && encrypted,
            canCall = canCallConversation, channelDetails = checkNotNull(channelDetails),
            focusMessage = if (viewingUnreadWindow) unreadWindow?.targetId else focusMessage,
            // 未読の先頭が削除されても、次のページで同じ移動要求をやり直さない。
            focusRequest = if (viewingUnreadWindow) "unread:${unreadVisit.id}" else focusRequest,
            returnToLatest = if (viewingUnreadWindow || resumedHistory != null || (showSavedBase && resume.historyFailed)) {
                { resume.finish(); unreadVisit.returnToLatest() }
            } else null,
            visitId = navigation.visitId,
            historicalWindow = viewingHistory != null || viewingUnreadWindow,
            hideComposer = viewingUnreadWindow,
            loadEarlierHistory = loadEarlierHistory,
            loadLaterHistory = loadLaterHistory,
            cancelUnreadJump = if (unreadVisit.pending) ({ unreadVisit.pending = false }) else null,
            loadOlder = viewingHistory == null && !showSavedBase && !viewingUnreadWindow && pageStates[PageScope.Main]?.let { it.hasOlder && !it.loading } == true,
            historyReady = !env.online || mainPageReady || historyAvailable,
            loadingDetail = loadingDetail,
            unreadPositionPending = unreadPositionPending && !historyReadContinuous,
            showPendingHistory = historyAvailable || showSavedBase || historyFetchFailed || slowInitialHistory,
            allowUnreadReposition = env.online && readPositionsVerified,
            unreadHistoryIncomplete = unreadHistoryIncomplete && !historyReadContinuous,
            unreadJumpOffline = unreadHistoryIncomplete && !env.online && !viewingUnreadWindow &&
                cachedUnreadTarget == null && !unreadLookupUnavailable,
            jumpToUnread = if (!viewingUnreadWindow && ((unreadHistoryIncomplete && cachedUnreadTarget != null) ||
                (canLoadUnreadHistory && mainPageReady && readPositionsVerified))) {
                {
                    if (cachedUnreadTarget != null) openUnreadWindow()
                    else {
                        unreadVisit.pending = true
                        if (!unreadWindowLoading) unreadWindowRequest++
                    }
                }
            } else null,
            onUnreadPositioned = onUnreadPositioned.takeIf { viewingHistory == null && !viewingUnreadWindow && shouldSettleUnread },
            noticeReads = noticeReads,
            initialViewport = initialViewport,
            onViewport = rememberViewport,
            onReadThrough = onReadThrough.takeIf {
                !showSavedBase && !viewingUnreadWindow && (historyReadContinuous || viewingHistory == null && unreadPositioned)
            },
            retrySync = if (dmSyncDelayed && env.online) {
                { session.repo.channels.refresh(); session.repo.members.refresh(); dmSyncRetry++ }
            } else if (env.online && shouldRetryHistory) {
                { historyRetry++; messageTable?.refresh(reconnect = true); Unit }
            } else null)
        channelId != null && channelsLoading -> AndroidScreen.OpeningConversation(
            "channel:$channelId", session.t("common.loading"), env.online,
            loadingDetail = session.t("threads.loadingDetails.channel"))
        else -> channelList()
    }
    // 復元を待つのは履歴とその位置だけ。既読・入力中の通知や共有受け取りの開始条件は
    // 元の screen に残し、通常の入口で確定済みのヘッダーと下書きを先に配置する。
    val visibleScreen = if (screen is AndroidScreen.OpeningConversation && channel != null &&
        !channelDenied && awaitingViewport && focusSlot == null && !viewingUnreadWindow) {
        when {
            currentThread == null -> AndroidScreen.Conversation(
                channelId.orEmpty(), conversationTitle, channel.text("description"), emptyList(), conversationInput(),
                canCall = canCallConversation, lockedTitle = channel.isDmChannel() && encrypted,
                channelDetails = checkNotNull(channelDetails), visitId = navigation.visitId,
                historyReady = false, awaitingViewport = true,
            )
            threadRoot != null -> AndroidScreen.Thread(
                conversationTitle, threadRoot, emptyList(), threadInput(), visitId = historyEntry.id,
                lockedTitle = channel.isDmChannel() && encrypted, historyReady = false, awaitingViewport = true,
            )
            else -> screen
        }
    } else screen
    val historySend = when (screen) {
        is AndroidScreen.Conversation -> screen.input.lastSend
        is AndroidScreen.Thread -> screen.input.lastSend
        else -> null
    }
    ReturnToLiveAfterHistorySend(messageTable, focusRequest, currentThread,
        viewingHistory != null, showSavedBase, historySend) {
        if (resumedHistory != null || showSavedBase) resume.finish()
        else if (focusRequest != null) navigation.replace(route)
    }
    val openHashtag = remember(state, openBubbleChannel) {
        { id: String ->
            if (openBubbleChannel != null && id != state.navigation.conversation) openBubbleChannel(id)
            else state.openHashtag(id)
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
        (screen as? AndroidScreen.Channels ?: channelList()).copy(
            selected = currentThread ?: channelId,
            openChannelId = channelId.takeIf { conversationScreen },
        )
    } else null
    // 全画面の PDF・HTML が会話や一覧を覆っている間は、裏の画面のための取得（参加中のスレッド・入力中）を止め、閉じたら再開する。
    val documentCovering = state.documentPreview != null
    // AndroidScreens は一覧を実際に表示する間だけ、セッションの共有取得を保持する。
    val retainChannelList = remember(session) { session::retainJoinedThreads }
    // 入力中（Web の useTyping）。会話かスレッドを表示していて、書き込めるときだけ送受信する。
    val typingScope = when (screen) {
        is AndroidScreen.Conversation -> channelId?.let { it to null }
        is AndroidScreen.Thread -> channelId?.takeIf { canReplyInThread }?.let { id -> currentThread?.let { id to it } }
        else -> null
    }?.takeIf { canPost && env.online && env.visible && !documentCovering }
    LaunchedEffect(state, typingScope) {
        typingRoute = typingScope
        val (id, parent) = typingScope ?: return@LaunchedEffect
        val key = id + (parent?.let { ":$it" } ?: "")
        // 開いた時点の下書きでは送らず、本文が変わったときだけ入力中にする。
        state.typing.run(id, parent, snapshotFlow { state.draftText(key) }.drop(1).map { it.isNotBlank() })
    }
    val canFetchUnread = screen is AndroidScreen.Conversation && canLoadUnreadHistory &&
        mainPageReady && readPositionsVerified
    LaunchedEffect(messageTable, canFetchUnread, unreadCursor, unreadWindowRequest) {
        if (messageTable == null || !canFetchUnread) return@LaunchedEffect
        if (liveHistory?.isUnread == true && liveHistory.cursor == unreadCursor) return@LaunchedEffect
        unreadWindowLoading = true
        try {
            when (val result = kotlinx.coroutines.withTimeoutOrNull(30_000) {
                val viewportId = unreadRestore?.saved?.viewport?.messageId
                val saved = savedUnread?.takeIf { it.cursor == unreadCursor }
                val anchor = saved?.rows?.firstOrNull { it.text("id") == viewportId }
                messageTable.unreadWindow(unreadCursor, session.config.userId, reader, anchor, saved?.targetId)
            }) {
                UnreadWindowResult.Unavailable -> {
                    unreadLookupUnavailable = true
                    unreadCacheRejected = true
                    if (channelId != null) messageTable.displayCacheGeneration(generation)?.let { epoch ->
                        platform.discardConversation(channelId, ConversationSlot.Unread(unreadCursor), epoch)
                    }
                }
                is MessageHistoryWindow -> if (unreadVisit.pending) openUnreadWindow()
                null -> if (unreadVisit.pending) session.toast = session.t("common.errors.network")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (unreadVisit.pending) session.toast = session.t("common.errors.network")
        } finally {
            unreadWindowLoading = false
            unreadVisit.pending = false
        }
    }
    // 全画面の PDF・HTML が会話を覆っている間は、見ていない新着を既読にしない（閉じたら、その時点の表示位置から報告し直す）。
    val readEnabled = screen is AndroidScreen.Conversation && !showSavedBase && !viewingUnreadWindow && member && env.online &&
        env.visible && env.focused && !documentCovering && !zapCovering && readPositionsVerified && currentReadPosition != null && mainPageReady &&
        (historyReadContinuous || viewingHistory == null && unreadPositioned &&
            !unreadPositionPending && !unreadHistoryOutsideWindow)
    LaunchedEffect(session, channelId, messageTable, readEnabled) {
        if (!readEnabled || channelId == null || messageTable == null) return@LaunchedEffect
        snapshotFlow { visibleReadThrough }
            .combine(messageTable.replicatedRows) { id, confirmed ->
                // A locally inserted message can be used as a cursor only after sync confirms it.
                if (id == null) return@combine null
                val row = confirmed.firstOrNull { it.text("id") == id } ?: return@combine null
                if (row.present("deleted_at") || row.present("parent_id")) return@combine null
                timestampMillis(row.text("created_at"))?.let { id to it }
            }
            .distinctUntilChanged()
            .collect { cursor ->
                val (id, timestamp) = cursor ?: return@collect
                try {
                    session.markChannelRead(channelId, id, timestamp, onReadStart = freezeVisitRead) {
                        navigation.visible && navigation.channelId == channelId && navigation.thread == null
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Reaching the end again or returning to the screen retries the write.
                }
            }
    }
    val reaction = state.confirmingEntry?.takeIf { it.operation == EntryOperation.React }
    val insertingEmoji = state.inputMenu == InputTool.Emoji
    val pickerOpen = insertingEmoji || reaction != null
    val allowAccountEmoji = reaction == null || screen !is AndroidScreen.Home &&
        screen !is AndroidScreen.Post && screen !is AndroidScreen.Profile
    val usesAccountProfiles = when (screen) {
        is AndroidScreen.Conversation, is AndroidScreen.Thread, is AndroidScreen.Notifications,
        is AndroidScreen.Home, is AndroidScreen.Post, is AndroidScreen.Profile, is AndroidScreen.Bubble -> true
        else -> pickerOpen && allowAccountEmoji
    }
    LaunchedEffect(session, env.online, env.visible, usesAccountProfiles) {
        if (!env.online || !env.visible || !usesAccountProfiles) return@LaunchedEffect
        // Share the directory with the picker and stop refreshing when this screen is hidden.
        while (true) {
            session.loadAccountProfiles()
            delay(60_000)
        }
    }
    LoadScreenEmojiAndColors(session, state, screen, env, pickerOpen)
    val loadImage = rememberScreenImageLoader(session, platform, screen is AndroidScreen.Home, restoredHomeImages)
    val previewRequest = rememberPagePreviewRequest(session, screen, previewService.takeIf {
        env.online && env.visible && !documentCovering && !zapCovering && state.mediaPreview == null && !showFullCall
    }.orEmpty())
    // ホームタブを非表示にしても、チャンネルの投稿リンクはプレビューできる。
    val linkedPosts = rememberPostPreviews(session, shown = true,
        active = env.visible && env.online, limit = platform.navigationCacheLimit)
    val compactCall = callScreen?.takeIf { !showFullCall }
    val dispatch: (AndroidUiAction) -> Unit = { action ->
        when {
            action == AndroidUiAction.Back -> back()
            action == AndroidUiAction.MinimizeCall -> minimized = true
            action == AndroidUiAction.FloatCall -> call?.let { openPictureInPicture?.invoke(it.id) }
            action is AndroidUiAction.OpenSetting && action.id.startsWith("os-channel/") -> {
                val settings = Intent(android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, context.packageName)
                    .putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, action.id.substringAfter('/'))
                try { activityContext.startActivity(settings) }
                catch (_: android.content.ActivityNotFoundException) { enableNotifications() }
            }
            action == AndroidUiAction.OpenSetting("incoming-screen") -> openIncomingSettings?.invoke()
            action is AndroidUiAction.SelectResult && state.overlay == "members" && channel != null &&
                state.canEditMembers(channel) && action.id != session.config.userId -> {
                usersById[action.id]?.let { state.memberToRemove = SelectionItem(action.id, author(it)) }
            }
            else -> state.dispatch(action, screen, channel, displayedRows, dmPeer, conversationTitle, enableNotifications)
        }
    }
    val currentDispatch by rememberUpdatedState(dispatch)
    val openingConversation by rememberUpdatedState(screen is AndroidScreen.OpeningConversation)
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
                    snapshotFlow { !openingConversation || navigation.revision != next.revision }.first { it }
                    startupActions.remove(next)
                    if (navigation.revision == next.revision) {
                        currentDispatch(next.action)
                        withFrameNanos { }
                    }
                }
            }
            for (next in queued) {
                when (next) {
                    is StartupAction.Screen -> continue
                    is StartupAction.Send -> state.replaySend(next)
                    is StartupAction.Reaction -> state.replayReaction(next)
                }
                startupActions.remove(next)
            }
        }
    }
    Column(Modifier.fillMaxSize().then(if (compactCall != null) Modifier.statusBarsPadding() else Modifier)) {
        if (compactCall != null) {
            SessionTranslation(session) {
                MinimizedCallBar(compactCall, AndroidColors(env.dark)) { minimized = false }
            }
        }
        Box(Modifier.weight(1f)) {
            val admin = AdminPage.find(state.overlay)?.takeIf {
                route == "/settings" && session.canAdminister
            }
            val sharedManagement = admin == AdminPage.SharedSip
            if (channelDenied && !showFullCall) {
                // 拒否前の本文を画面遷移のアニメーションにも残さない。
                SessionTranslation(session) {
                    AndroidScreens(screen, env.dark, env.visible, dispatch = dispatch,
                        language = env.locale) { _, _ -> }
                }
            } else if (!showFullCall && admin != null && !sharedManagement) {
                key(session, admin) {
                    SessionTranslation(session) {
                        AdminRoute(admin, session, env.visible, platform, registry, platform.folders.registry.value ?: transientTopics.value,
                            users, channels, ::back, state::navigateTab)
                    }
                }
            } else if (!showFullCall && (sharedManagement || state.overlay == "sip" || (state.overlay == null && sipRoute))) {
                pageState.SaveableStateProvider(if (sharedManagement) "admin-shared-sip" else "sip") {
                    SessionTranslation(session) { SipRoute(session, phone, users, ::back, sharedManagement, state::navigateTab) }
                }
            } else {
                CompositionLocalProvider(
                    LocalTimelineImage provides remember(loadImage) { { media -> loadImage(media, null) } },
                    LocalTimelineImageWithPreview provides loadImage,
                    LocalTimelineImageRetry provides remember(session) { { media -> timelineImage(session, media, retry = true) } },
                    LocalTimelineImageOnline provides env.online,
                    LocalAttachmentImageDenied provides remember(session) { session.attachmentLinks::isDenied },
                    LocalCachedTimelineImage provides remember(session, homeStartup.onCachedMediaDrawn != null) { { media -> cachedTimelineImage(session, media) } },
                    LocalKitchenReactionImage provides emojiCatalog::kitchenReaction,
                    LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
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
                ) {
                    state.forwardingId?.let { id ->
                        val source = rowsById[id]
                        if (channel == null || source == null || messages.none { it.id == id && it.canForward }) {
                            LaunchedEffect(id) { state.forwardingId = null }
                        } else key(session, channelId, id) {
                            ForwardSheet(session, source, channel, channels, linkLists, memberships,
                                dismiss = { state.forwardingId = null })
                        }
                    }
                    // PDF が覆っている間は前面として扱わない（既読位置の報告・通知の閲覧済みを止める）。
                    AndroidScreens(visibleScreen, env.dark, env.visible && env.focused && !documentCovering && !zapCovering, channelListState = channelListState,
                        backGesture = backGesture, backPreview = ::backPreview, searchPosition = searchPosition,
                        historyEntryIds = navigation.entryIds,
                        channelListFilter = channelListFilter, collapsedThreadChannelSections = collapsedThreadChannelSections,
                        dispatch = dispatch,
                        language = env.locale, interaction = state.interaction.snapshot(), pageState = pageState, sidebar = sidebar,
                        retainChannelList = retainChannelList.takeIf { navigation.visible && !documentCovering },
                        themeTopicFolderState = platform.folders.expansion,
                        homeScroll = homeTimeline to homeListScroll,
                        homeHeader = homeScroll.header(homeAccountKey, homeTimeline),
                        remoteAudioLevel = { phone.remoteAudioLevel },
                        loadNotificationReactions = state.inbox::loadReactions,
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
                        val image = state.postFiles.items.find { it.file.text("id") == item.id }?.bitmap ?: recentImage
                        image?.let { Image(it, item.label, modifier, contentScale = ContentScale.Crop) }
                            ?: Box(modifier.background(androidx.compose.material3.MaterialTheme.colorScheme.surfaceVariant),
                                contentAlignment = Alignment.Center) { Text(item.label, maxLines = 1) }
                    }
                }
            }
        }
    }
    ConnectedMediaPreviews(session, state, env, channelDenied, showFullCall, channels, memberships, users)
    if (navigation.conversation == null && phone.error) {
        ZooDialog(
            AndroidColors(env.dark),
            onDismissRequest = phone::clearError,
            title = { Text(session.t(if (phone.roomFull) "call.full" else "androidPhone.callError")) },
            confirmButton = { DialogAction(session.t("common.close"), UiIcon.Close, click = phone::clearError) },
        )
    }
    if (channelDenied) return
    // 最近使った絵文字（標準とカスタム）。アカウント単位で端末に残す（iOS と同じ）。
    val recentEmojis = remember(session) { mutableStateListOf<String>().apply { addAll(platform.readRecentEmojis()) } }
    if (pickerOpen) {
        val unicode by produceState(emptyList<EmojiChoice>(), emojiCatalog) { value = emojiCatalog.unicode() }
        val dismiss = { state.inputMenu = null; state.confirmingEntry = null }
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
        EmojiPicker(
            title = if (reaction == null) session.t("reactions.tabEmoji") else session.t("reactions.picker"),
            colors = AndroidColors(env.dark),
            unicode = unicode,
            custom = remember(session.workspaceEmojis, session.accountProfiles, allowAccountEmoji, env.locale) {
                workspaceEmojiChoices(session.workspaceEmojis, uncategorizedEmoji) +
                    (if (allowAccountEmoji) accountEmojiChoices(session.accountProfiles, session.t("reactions.accountEmojiCategory")) else emptyList())
            },
            recent = recentEmojis.toList(),
            recentCategory = session.t("reactions.recent"),
            customLoading = session.workspaceEmojiLoading,
            customError = session.workspaceEmojiError,
            retryCustom = { session.scope.launch { session.loadWorkspaceEmojis(force = true) } },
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
                recentEmojis.remove(choice.value)
                recentEmojis.add(0, choice.value)
                while (recentEmojis.size > MAX_RECENT_EMOJIS) recentEmojis.removeAt(recentEmojis.lastIndex)
                platform.writeRecentEmojis(recentEmojis.toList())
            }
            if (reaction != null) {
                dismiss()
                state.dispatch(reaction.copy(value = choice.value), screen, channel, rows, dmPeer, null, enableNotifications)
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
                delete = { state.confirmDelete(screen is AndroidScreen.Home || screen is AndroidScreen.Post || screen is AndroidScreen.Profile) })
        }
    }
    state.attachmentAction?.let { action ->
        val file = action.item.attachments.firstOrNull { it.first == action.value }
        val size = action.item.attachmentSizes[action.value]?.takeIf { it.toLongOrNull() != null }?.let(::attachmentSize)
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
            AttachmentDownloadDialog(file?.second ?: session.t("attachments.selected"), size, AndroidColors(env.dark),
                { state.attachmentAction = null }, state::downloadAttachment)
        }
    }
    state.memberToRemove?.let { user ->
        ZooDialog(
            AndroidColors(env.dark),
            destructive = true,
            onDismissRequest = { state.memberToRemove = null },
            title = { Text(session.t("android.members.removeTitle")) },
            text = { Text(user.title) },
            confirmButton = { DialogAction(session.t("messages.delete"), UiIcon.Delete) { channel?.let { state.removeMember(it, user.id) } } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.memberToRemove = null } },
        )
    }
    state.leaveTarget?.let { target ->
        ZooDialog(
            AndroidColors(env.dark),
            destructive = true,
            onDismissRequest = { state.leaveTarget = null },
            title = { Text(if (target.second == null) session.t("android.leave.channelTitle") else session.t("android.leave.threadTitle")) },
            text = { Text(if (target.second == null) session.t("android.leave.channelDescription", "name" to conversationTitle)
                else session.t("android.leave.threadDescription")) },
            confirmButton = { DialogAction(session.t("android.leave.confirm"), UiIcon.Back) { state.leave(channelId, currentThread) } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.leaveTarget = null } },
        )
    }
    val confirmation = state.confirmingEncryptDm
    if (confirmation is ConnectedScreenState.DmConfirmation.Existing &&
        (confirmation.id != channelId || !member || channel == null || !state.canEncryptDm(channel, channelMembers, usersById))) {
        LaunchedEffect(confirmation) { state.confirmingEncryptDm = null }
    } else if (confirmation != null) {
        EncryptDmConfirmDialog(
            colors = AndroidColors(env.dark),
            title = session.t("e2ee.convert.titleDm"),
            description = session.t("e2ee.convert.description"),
            points = listOf(
                session.t("e2ee.convert.points.future"),
                session.t("e2ee.convert.points.earlier"),
                session.t("e2ee.convert.points.irreversible"),
            ),
            confirmLabel = session.t("e2ee.convert.confirm"),
            cancelLabel = session.t("common.cancelShort"),
            busy = state.saving,
            onDismiss = { if (!state.saving) state.confirmingEncryptDm = null },
            onConfirm = state::confirmEncryptDm,
        )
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
            confirmButton = { DialogAction(label, if (archive == "archive") UiIcon.Archive else UiIcon.Refresh) { state.archiveChannel(channel, archive) } },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { state.overlay = "channel-settings" } },
        )
    }
}

@Composable
private fun LoadScreenEmojiAndColors(
    session: Session, state: ConnectedScreenState, screen: AndroidScreen, env: Environment, pickerOpen: Boolean,
) {
    val needsWorkspaceEmoji = when (screen) {
        is AndroidScreen.Home -> screen.posts.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Profile -> screen.posts.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Post -> screen.root.needsWorkspaceEmoji || screen.replies.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Thread -> screen.root.needsWorkspaceEmoji || screen.replies.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Conversation -> screen.entries.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Bubble -> screen.entries.any { it.needsWorkspaceEmoji }
        is AndroidScreen.Search -> screen.state.results.any { it.needsWorkspaceEmoji }
        else -> false
    }
    val canLoadEmoji = env.online && env.visible
    val pickerEmojiDemand by rememberUpdatedState(pickerOpen)
    val entryEmojiDemand by rememberUpdatedState(needsWorkspaceEmoji)
    LaunchedEffect(session, state, canLoadEmoji) {
        if (!canLoadEmoji) return@LaunchedEffect
        snapshotFlow { Triple(pickerEmojiDemand, entryEmojiDemand, state.linkEmojiDemandVersion) }.collect { (picker, entries, _) ->
            if (picker || entries || state.linkEmojiDemandCount > 0) {
                try { session.loadWorkspaceEmojis() }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { /* Keep shortcode fallbacks if the catalog is unavailable. */ }
            }
        }
    }
    val instanceHosts = instanceHosts(screen)
    LaunchedEffect(instanceHosts, env.online, env.visible) {
        if (env.online && env.visible) state.loadInstanceColors(instanceHosts)
    }
}

@Composable
private fun ConnectedMediaPreviews(
    session: Session, state: ConnectedScreenState, env: Environment, channelDenied: Boolean,
    showFullCall: Boolean, channels: List<Row>, memberships: List<Row>, users: List<Row>,
) {
    val mediaSelection = state.mediaPreview.takeUnless { channelDenied }
    // Observe the current Shapes so a change to channel visibility closes an open search image.
    val canKeepMedia = remember(mediaSelection, channels, memberships, users) {
        mediaSelection?.let(state::canKeepMediaPreview) ?: true
    }
    val videoSelected = mediaSelection?.selected?.kind == TimelineMediaKind.Video
    // 前回の拒否が残っていても、新しく開いたときは権限を確認し直す。
    val videoDenied = videoSelected && mediaSelection.selected.attachmentId?.let { id ->
        val version = remember(session, mediaSelection) { session.attachmentLinks.accessVersion(id) }
        version != session.attachmentLinks.accessVersion(id)
    } == true
    val keepViewer = (env.visible || videoSelected) && !showFullCall && canKeepMedia && !videoDenied
    LaunchedEffect(mediaSelection, keepViewer, videoDenied) {
        if (videoDenied) state.dismissDeniedVideo(mediaSelection)
        else if (!keepViewer && state.mediaPreview === mediaSelection) state.mediaPreview = null
    }
    mediaSelection?.takeIf { keepViewer }?.let { selection ->
        val target = selection.searchTarget
        if (target?.messageId != null) {
            LaunchedEffect(selection) {
                session.repo.linkedMessages.observe(target.channelId, checkNotNull(target.messageId)).collect {
                    state.dismissUnavailableSearchPreview(selection, it)
                }
            }
        }
        key(session, selection) {
            val media = selection.selected
            val dismiss = { state.mediaPreview = null }
            val openOriginal: (TimelineMedia) -> Unit = { original ->
                if (state.canKeepMediaPreview(selection)) {
                    val id = original.attachmentId
                    if (id != null) session.attachmentLinks.download(
                        obj("id" to id, "file_name" to original.name),
                        force = selection.searchTarget != null,
                        save = state.attachments::downloadAttachment,
                    ) else original.url?.let { url -> session.run { state.attachments.open(url) } }
                } else dismiss()
            }
            if (media.kind == TimelineMediaKind.Image) {
                CompositionLocalProvider(
                    LocalTimelineImage provides remember(session) { { image -> timelineImage(session, image) } },
                    LocalTimelineImageWithPreview provides remember(session) {
                        { media, onCached -> timelineImage(session, media, onCached = onCached) }
                    },
                    LocalTimelineImageRetry provides remember(session) { { image -> timelineImage(session, image, retry = true) } },
                    LocalAttachmentImageDenied provides remember(session) { session.attachmentLinks::isDenied },
                    LocalCachedTimelineImage provides remember(session) { { image -> cachedTimelineImage(session, image) } },
                    LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
                ) {
                    TimelineImageViewer(selection, dismiss, openOriginal) { item, action ->
                        requestTimelineImageExport(session, state.attachments, item, action) {
                            state.canKeepMediaPreview(selection)
                        }
                    }
                }
            } else {
                TimelineVideoPreview(session, media, AndroidColors(env.dark), dismiss) {
                    openOriginal(media)
                }
            }
        }
    }
    // 裏に回っている間・全画面の通話中も外さない（取得したファイルと閲覧位置を保ち、描画だけ止める）。
    state.documentPreview?.takeUnless { channelDenied }?.let { source ->
        key(source) {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
                DocumentPreview(session, state.attachments, source, env.dark, active = env.visible && !showFullCall,
                    openExternally = state::openPdfExternally) {
                    state.documentPreview = null
                }
            }
        }
    }
}

@Composable
internal fun EncryptDmConfirmDialog(
    colors: AndroidColors,
    title: String,
    description: String,
    points: List<String>,
    confirmLabel: String,
    cancelLabel: String,
    busy: Boolean = false,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    ZooDialog(
        colors,
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column {
                Text("$description\n\n${points.joinToString("\n") { "• $it" }}")
            }
        },
        confirmButton = { DialogAction(confirmLabel, UiIcon.Lock, enabled = !busy, click = onConfirm) },
        dismissButton = { DialogAction(cancelLabel, UiIcon.Close, enabled = !busy, click = onDismiss) },
    )
}


private const val MAX_RECENT_EMOJIS = 24

internal fun threadFocusMessage(
    message: String?, thread: String?, linkedThread: String?, parent: String?, showingFocus: Boolean,
): String? = message.takeIf {
    thread != null && (linkedThread == thread || parent == thread || showingFocus)
}

/**
 * スレッドを閉じるとき、履歴の現在位置をチャンネル本体に置き換えるか。返信の通知（`message` の親がスレッド）や、
 * 一覧・リンクから開いたスレッド（`?thread=`）が経路に残っていると、別の画面から戻ったときに閉じたスレッドが開き直す。
 */
internal fun closingThreadLeavesRoute(path: String, thread: String, focusParent: String?): Boolean =
    focusParent == thread || linkedThread(path) == thread

// 未読への移動は会話内の位置変更なので、スレッドを閉じた後は元の画面へ直接戻る。
internal fun NavigationHistory.backFromContent(
    focusParent: String?,
    backInHistory: () -> NavigationHistory.Entry? = { back() },
    background: () -> Unit,
) {
    val currentThread = thread
    when {
        currentThread != null -> {
            if (closingThreadLeavesRoute(current.path, currentThread, focusParent)) replace(current.path.substringBefore('?'))
            thread = null
        }
        backInHistory() == null -> background()
    }
}

// 通知は設定と会話の両方から開ける。戻る確定時と同じ親画面を使う。
internal fun channelBackPreview(
    overlay: String?,
    settings: () -> AndroidScreen.ChannelSettings,
    conversation: () -> AndroidScreen.Conversation?,
): AndroidScreen? = if (settingsParent(overlay) == "channel-settings") settings() else conversation()

// 履歴を開いたスレッドやその上の設定では、通常の会話と表示範囲が異なる。
internal fun canPreviewLiveConversation(focusScope: PageScope?, fromUnreadWindow: Boolean): Boolean =
    !fromUnreadWindow && focusScope == null

private fun currentConversationDay(): Pair<ZoneId, LocalDate> {
    val zone = ZoneId.systemDefault()
    return zone to LocalDate.now(zone)
}

@Composable
private fun rememberConversationDay(context: Context): State<Pair<ZoneId, LocalDate>> =
    produceState(currentConversationDay(), context) {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                value = currentConversationDay()
            }
        }
        val filter = IntentFilter(Intent.ACTION_TIMEZONE_CHANGED).apply {
            addAction(Intent.ACTION_DATE_CHANGED)
            addAction(Intent.ACTION_TIME_CHANGED)
        }
        ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        value = currentConversationDay()
        awaitDispose { context.unregisterReceiver(receiver) }
    }

internal fun instanceHosts(screen: AndroidScreen): List<String> {
    val posts = when (screen) {
        is AndroidScreen.Home -> screen.posts
        is AndroidScreen.Profile -> screen.posts
        is AndroidScreen.Post -> listOf(screen.root) + screen.replies
        else -> return emptyList()
    }
    return buildSet {
        fun collect(entry: TimelineItem) {
            entry.postHeader?.takeIf { it.remoteServer && it.channel == null }?.server?.let { add(it) }
        }
        for (entry in posts) {
            collect(entry)
            if (screen !is AndroidScreen.Post) entry.replyTo?.post?.let(::collect)
        }
    }.sorted()
}

/** 投稿の詳細を重ねて開いた下の画面のタブ（会話の投稿リンクから開いたらチャンネル、ホームから開いたらホーム）。 */
internal fun postParentTab(route: String, searching: Boolean, inChannel: Boolean): TopPage = when {
    searching -> TopPage.Search
    route == "/notifications" -> TopPage.Notifications
    route == "/bubble" -> TopPage.Bubble
    route == "/settings" -> TopPage.Settings
    route == "/home" -> TopPage.Home
    inChannel || route == "/" || route.startsWith("/channels") -> TopPage.Channels
    else -> TopPage.Home
}

/**
 * 表示言語の辞書を、共通部品（ナビゲーションレールのタブ名など）へ渡す。設定の子画面（SIP・暗号化・アプリの更新）は
 * 会話などを包む `CompositionLocalProvider` の外で描くので、これで同じ翻訳を渡す。
 */
@Composable
internal fun SessionTranslation(session: Session, content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }, content = content)
}

private data class ComposerMembers(
    val joined: Set<String>?,
    val conversation: MentionCandidates?,
    val post: MentionCandidates?,
)

@Composable
private fun rememberComposerMembers(session: Session, channelId: String?, state: ConnectedScreenState): ComposerMembers {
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
    val postCandidates = if (state.overlay == "new-post" || state.overlay == "post" ||
        state.overlay == "edit-entry" && state.editingPost) {
        remember(session, syncedUsers) {
            val people = syncedUsers.orEmpty()
            MentionCandidates(people, people.mapTo(mutableSetOf()) { it.text("id") }, broadcast = false) {
                timelineAvatarUrl(session.config.apiBaseUrl, it)
            }
        }
    } else null
    return ComposerMembers(syncedJoinedIds, candidates, postCandidates)
}

@Composable
private fun bubbleInput(session: Session, draft: String, participants: List<SelectionItem>): InputState {
    val users by session.repo.users.connectionRows.collectChannelState()
    val candidates = remember(session, users, participants) {
        MentionCandidates(users.orEmpty(), participants.mapTo(mutableSetOf()) { it.id }, broadcast = false) {
            timelineAvatarUrl(session.config.apiBaseUrl, it)
        }
    }
    return InputState(draft, live = true, characterLimit = 1000, mentionCandidates = candidates)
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
    LaunchedEffect(state, channels) { state.purgeEncryptedDrafts(channels) }
    // 表示用の一覧（キャッシュ）と同期した一覧が同じでも、同期が済んだ時点で保存を待っている下書きを確定する。
    LaunchedEffect(state) { session.repo.channels.synchronizedRows.collect(state::confirmDraftChannels) }
    // 前回の送信待ちは、一覧が届いてから戻し、サーバーに届いたかを確かめる
    // （通信が戻ったとき・参加しているチャンネルが変わったとき・会話を開いたときも確かめ直す）。
    // 参加情報は、端末に保存した前回の分や切断前の分ではなく、今の接続で同期し終えたものだけで「届いていない」を決める
    // （再接続すると null に戻り、その接続で追いついたら届く。届いたら保留中の元の ID を確かめ直す）。
    LaunchedEffect(state, channels.isNotEmpty(), online, syncedJoinedIds, channelId) {
        // 通信が戻ったときは、画面に届く前の古い値を使わないよう、今の値を読み直す（再接続を始めた時点で null になっている）。
        val joined = syncedJoinedChannels(session.repo.members.connectionRows.value, session.config.userId)
        if (channels.isNotEmpty()) state.restorePendingSends(joined.orEmpty(), joined != null)
    }
}

@Composable
private fun ConnectedZap(session: Session, env: Environment, zap: ZapPresentation,
    usersById: Map<String, Row>, channels: List<Row>, memberships: List<Row>) {
    val zapLaunch = zap.launch
    if (zap.visible) SessionTranslation(session) {
        key(zapLaunch?.requestId) {
            val displayName = usersById[session.config.userId]?.let(::author).orEmpty()
            val shareChannels = remember(channels, memberships, session, session.canAdminister) {
                val joined = memberships.filter { it.text("user_id") == session.config.userId }
                    .mapTo(mutableSetOf()) { it.text("channel_id") }
                channels.filter {
                    it.text("id") in joined && !it.isDmChannel() && !it.flag("encrypted") &&
                        it.text("archive_at").isBlank() && it.text("deleted_at").isBlank() &&
                        (it.text("posting_policy") != "managers" || session.canAdminister ||
                            it.text("created_user_id") == session.config.userId)
                }.map { it.text("id") to it.text("channel_name") }.sortedBy { it.second }
            }
            ZapDialog(session.api, env.dark, env.locale, displayName, zapLaunch, shareChannels) {
                zap.close()
            }
        }
    }
}

private fun cachedHomeMedia(entry: TimelineItem): List<TimelineMedia> = buildList {
    fun icon(url: String?) {
        if (url != null) add(TimelineMedia(url, "", TimelineMediaKind.Image, url = url))
    }
    icon(entry.avatar)
    icon(entry.reposterAvatar)
    addAll(entry.media.filter { it.kind == TimelineMediaKind.Image })
    addAll(entry.emoji.filterKeys(entry.body::contains).values)
    entry.postHeader?.let { addAll(it.authorEmojis.filterKeys(entry.author::contains).values) }
    entry.linkCard?.image?.let(::add)
    entry.reactions.forEach { icon(it.image) }
    entry.quote?.let { quote ->
        icon(quote.avatar)
        addAll(quote.media.filter { it.kind == TimelineMediaKind.Image })
        addAll(quote.emoji.filterKeys(quote.body::contains).values)
        addAll(quote.authorEmojis.filterKeys(quote.author::contains).values)
    }
}

private data class HomeStartupCallbacks(
    val onVisiblePosts: ((List<TimelineItem>) -> Unit)?,
    val onCachedMediaDrawn: (() -> Unit)?,
)

@Composable
private fun homeStartupEffects(
    state: ConnectedScreenState, session: Session, platform: AndroidPlatform, savedHome: SavedHome?,
    restoredHomeImages: DecodedImageCache?, homeRoute: Boolean, homeOpen: Boolean, visible: Boolean, online: Boolean,
    owner: LifecycleOwner, previewService: String,
): HomeStartupCallbacks {
    var homeSelectionRestored by remember(state) { mutableStateOf(false) }
    var firstCachedRows by remember(state) { mutableStateOf<List<TimelineItem>>(emptyList()) }
    var visibleUrls by remember(state, homeOpen, state.home.timeline) { mutableStateOf<List<String>>(emptyList()) }
    LaunchedEffect(owner, session, homeOpen, visible, previewService, state.home.timeline) {
        if (!homeOpen || !visible || previewService.isBlank()) return@LaunchedEffect
        owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            session.previews.loadVisible(previewService, snapshotFlow { visibleUrls }, limit = 20)
        }
    }
    var cachedImagesReady by remember(state) {
        mutableStateOf(restoredHomeImages == null || savedHome?.posts.isNullOrEmpty())
    }
    var cachedImagesDrawn by remember(state) { mutableStateOf(cachedImagesReady) }
    val canRefreshHome = cachedImagesDrawn || state.home.posts.isEmpty()
    LaunchedEffect(homeOpen, visible, state.home.timeline, firstCachedRows, cachedImagesReady) {
        val images = restoredHomeImages ?: return@LaunchedEffect
        if (!homeOpen || !visible || cachedImagesReady || firstCachedRows.isEmpty()) return@LaunchedEffect
        coroutineScope {
            val previewImages = firstCachedRows.mapNotNull(TimelineItem::link).distinct().map { url ->
                async { session.previews.load("", url)?.image?.let { TimelineMedia(it, "", TimelineMediaKind.Image, url = it) } }
            }.awaitAll().filterNotNull()
            (firstCachedRows.flatMap(::cachedHomeMedia) + previewImages).distinct().map { media ->
                async {
                    val id = media.attachmentId
                    if (id == null) platform.restoreHomeImage(media, images)
                    else if (session.attachmentLinks.isDenied(id)) null
                    else try {
                        session.cachedAttachmentBitmap("$id:thumbnail")
                            ?: session.cachedAttachmentBitmap("$id:original")
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        null
                    }
                }
            }.awaitAll()
        }
        cachedImagesReady = true
    }
    LaunchedEffect(homeOpen, visible, online, canRefreshHome) {
        if (homeOpen && visible && canRefreshHome) {
            state.home.restoreSelection()
            homeSelectionRestored = true
            if (online) state.resumeHome()
        }
    }
    val homeFeedOpen = (homeRoute && homeSelectionRestored) || state.overlay in setOf("profile", "post")
    DisposableEffect(state, homeFeedOpen, visible) {
        val unsubscribe = if (visible && homeFeedOpen) {
            session.homeLive.subscribeWithReason(state::homeInvalidated)
        } else null
        onDispose { unsubscribe?.invoke() }
    }
    return HomeStartupCallbacks(
        onVisiblePosts = { rows ->
            if (!cachedImagesReady && firstCachedRows.isEmpty() && rows.isNotEmpty()) firstCachedRows = rows
            visibleUrls = rows.mapNotNull { it.link?.let(::publicUrlString) }.distinct().sorted()
        },
        onCachedMediaDrawn = if (cachedImagesReady && !cachedImagesDrawn && homeOpen && visible) {
            { cachedImagesDrawn = true }
        } else null,
    )
}

@Composable
private fun rememberScreenImageLoader(
    session: Session, platform: AndroidPlatform, home: Boolean, restoredImages: DecodedImageCache?,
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
    { url -> session.previews.cached(url, service) ?: startup[url]?.takeIf { it.matches(service) } }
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
    LaunchedEffect(previewOwner, session, service, previewLinks) {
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
    remember(session, owner, service, home) {
        if (home || service.isBlank()) null else LinkPreviewRequest { url, onlyIfSaved ->
            owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                if (onlyIfSaved) session.previews.restore(service, url)
                else session.previews.load(service, url)
            }
        }
    }
