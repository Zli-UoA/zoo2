package zoo.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import androidx.compose.runtime.*
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import zoo.*
import zoo.android.ui.*
import zoo.conversation.BodyStatus
import zoo.conversation.ConversationIntent
import zoo.domain.ChannelPolicy
import zoo.domain.ConversationTarget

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
private fun rememberMessageNoticeReads(
    session: Session, state: ConversationHost, env: Environment, channelId: String?,
    ready: Boolean, covered: Boolean,
): MessageNoticeReads? {
    // Activity とバブルが同じ Session を使うため、描画しているウィンドウのフォーカスも確認する。
    val windowFocused = androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused
    return if (windowFocused && channelId != null && ready &&
        env.online && env.visible && env.focused && !covered) {
        val inbox = session.notificationInbox
        val window = inbox.display.collectChannelState().value ?: return null
        val visit = remember(session, state.navigation.visitId, channelId) { Any() }
        val input = remember(visit, window) {
            val user = session.config.userId
            FeedInput<Map<String, Set<String>>> { messageNoticeIds(window.notices, window.federated, user, channelId) }
        }
        // 準備中は以前の通知と同期中の行を混ぜない。遷移やフォーカスの喪失で購読を閉じる。
        val prepared = rememberPreparedFeed(visit, input)?.takeIf { it.input === input } ?: return null
        remember(prepared) {
            MessageNoticeReads(prepared.content, { ids -> if (inbox.confirmed(window)) inbox.viewedIds(ids) })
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

/** 一覧が表示に使う名簿を会話でも使う。操作の可否は現在の接続の行で再確認する。 */
class ConversationSelection(
    val channelId: String?,
    val channel: Row?,
    val channelDetails: ChannelHeaderDetails?,
    val heading: ConversationHeading?,
    val savedHeading: ConversationHeading?,
    val encrypted: Boolean,
    val member: Boolean,
    val dmSyncPending: Boolean,
    val channelsLoading: Boolean,
    val membershipsLoading: Boolean,
    val deniedChannels: Set<String>,
    val listedMembers: List<Row>,
    val usersById: Map<String, Row>,
    val mentionUsernames: Set<String>,
    val threadDetails: Row,
)

/** 戻る操作と転送に使えるのは、今回の訪問で表示を確定した行だけ。 */
class ConversationRoute internal constructor(
    val thread: String?,
    val backParent: String?,
    val showingUnread: Boolean,
    val canReopen: Boolean,
    private val conversation: BoundConversation?,
    val pages: @Composable (title: String, candidates: MentionCandidates?, inCall: Boolean, covered: Boolean) -> ConversationPages,
    val observe: @Composable (screen: AndroidScreen, documentCovering: Boolean, zapCovering: Boolean) -> Unit,
) {
    val rowsById get() = conversation?.view?.body?.rowsById.orEmpty()
    val displayedRows get() = conversation?.view?.body?.rows?.displayed.orEmpty()

    fun canForward(id: String) = conversation?.view?.body?.item(id)?.canForward == true

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen): Boolean {
        val store = conversation?.store
        when {
            action == AndroidUiAction.LoadOlderMessages && store != null -> store.dispatch(ConversationIntent.LoadOlder)
            action is AndroidUiAction.UseInputTool && action.tool == InputTool.Send &&
                (screen is AndroidScreen.Conversation || screen is AndroidScreen.Thread) ->
                store?.dispatch(ConversationIntent.Send)
            else -> return false
        }
        return true
    }
}

class ConversationPages internal constructor(
    val backPreview: () -> AndroidScreen.Conversation?,
    val screen: () -> AndroidScreen?,
    val restore: (channel: String, focus: String?, thread: String?, saved: AndroidScreen) -> AndroidScreen?,
    val visible: @Composable (AndroidScreen) -> AndroidScreen,
)

/** アーカイブ後も参加者は読める。入力と送信は接続後の制限を使う。 */
internal fun AndroidScreen.restoreConversation(
    target: ConversationTarget, member: Boolean, policy: ChannelPolicy?, resolvingReply: Boolean,
    input: () -> TimelineInput, outgoingFor: (String) -> List<TimelineItem>,
): AndroidScreen? {
    if (!member || policy?.deleted != false) return null
    return when {
        this is AndroidScreen.Conversation && id == target.channelId && target.threadId == null ->
            copy(input = input(), entries = entries.withPending(outgoingFor(id)),
                visitId = target.visitId, onViewport = null, allowUnreadReposition = false)
        this is AndroidScreen.Thread && (target.threadId == root.id || target.threadId == null && resolvingReply) ->
            copy(input = input(), replies = replies.withPending(outgoingFor("${target.channelId}:${root.id}")),
                visitId = target.visitId, onViewport = null, readOnly = target.threadId == null)
        else -> null
    }
}

/** バブルと通常の Activity で履歴・未読位置・スレッドの復元条件をそろえる。 */
@Composable
fun ConversationSelection.bindConversationRoute(
    session: Session,
    platform: ScreenPlatform,
    state: ConversationHost,
    env: Environment,
    background: () -> Unit,
    incomingShare: @Composable (UnreadVisit) -> Unit,
): ConversationRoute {
    val navigation = state.navigation
    val channelDenied = channelId != null && channelId in deniedChannels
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
    // loaded と行を別々に購読すると、初回に「取得済み・0 件」の組み合わせを作ってしまう。
    val batch = messageTable?.messageBatch?.collectChannelState()?.value
    val rows = batch?.rows.orEmpty()
    val pageStates = batch?.pages.orEmpty()
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    val historyEntry = navigation.current
    var focusFailed by remember(messageTable, historyEntry.id, env.path) { mutableStateOf(false) }
    val unreadVisit = historyEntry.rememberUnreadVisit(messageTable)
    val linkedMessage = remember(env.path) { focusMessageId(env.path) }
    val (focusMessage, routeFocus) = unreadVisit.liveFocus(env.path, linkedMessage.takeUnless { focusFailed })
    val focusRequest = routeFocus?.let { "${historyEntry.id}:$it" }
    val currentReadPosition = session.channelReadPositions[channelId]
    var visitReadPosition by remember(session, messageTable, historyEntry.id) { mutableStateOf<ChannelReadPosition?>(null) }
    var unreadPositioned by remember(session, messageTable, historyEntry.id) { mutableStateOf(false) }
    val currentThread = navigation.thread.takeUnless { channelDenied }
    val baseSlot = currentThread?.let(ConversationSlot::Replies) ?: ConversationSlot.Main
    val viewingUnreadWindow = unreadVisit.id != null && navigation.thread == null
    val canResume = focusMessage == null && focusRequest == null && unreadVisit.id == null
    val confirmedChannels = if (messageTable != null) session.repo.channels.connectionRows.collectChannelState().value else null
    val confirmedMembers = if (messageTable != null) session.repo.members.connectionRows.collectChannelState().value else null
    // 再接続で名簿を取り直す間も、表示中の会話の操作メニューは直前の行から組み立てる。
    // 新しい名簿が届いたら、参加の取り消しやチャンネルの削除を優先する。
    val confirmedChannel = remember(ListRef(confirmedChannels), channelId) {
        confirmedChannels?.find { it.text("id") == channelId }
    }
    val headerCurrent = confirmedChannel != null && confirmedChannel == channel &&
        confirmedMembers != null && confirmedMembers === listedMembers
    val headings = remember(heading, savedHeading, headerCurrent, channelDenied) {
        heading?.let {
            DisplaySources(saved = if (headerCurrent) savedHeading else it, current = it.takeIf { headerCurrent }, denied = channelDenied)
        }
    }
    val actionMembers = confirmedMembers ?: listedMembers
    val displayedMember = channelId != null && remember(ListRef(actionMembers), channelId, session) {
        actionMembers.any { it.text("channel_id") == channelId && it.text("user_id") == session.config.userId }
    }
    val joined = confirmedMembers != null && displayedMember
    val policy = (if (confirmedChannels == null) channel else confirmedChannel)
        ?.channelPolicy(session.config.userId, session.canAdminister, encrypted)
    val canInteract = env.online && !channelDenied && !viewingUnreadWindow && policy?.canParticipate(displayedMember) == true
    // 送信・再開・入力中の通知は両方の表が追いついてから。送信直前にも sendConversation で照合する。
    val canPost = canInteract && confirmedChannel != null && joined && member && policy.allowsPosting

    // 暗号ストアが変わったら（解錠、鍵の受信、鍵バックアップの取り込み）、表示中の行を復号し直す。
    val encryption = platform.messageEncryption
    val cryptoChanges by (encryption?.changes ?: remember { kotlinx.coroutines.flow.MutableStateFlow(0L) }).collectAsState()
    val canTranslate = channelId != null && platform.messageTranslationEnabled && env.visible && env.online &&
        !encrypted && translationAvailable(session, channelId)
    val detector = rememberTranslationDetector(session, env.locale, platform.messageTranslationEnabled, deniedChannels, encrypted)
    val localDay by rememberConversationDay(context)
    val appearance = if (messageTable != null && channelId != null && batch != null) {
        rememberConversationAppearance(session, platform, state, channelId, usersById,
            mentionUsernames, localDay, env.locale, encrypted, cryptoChanges, canInteract,
            channel != null && forwardChannelAvailable(channel, encrypted), canTranslate, detector)
    } else null
    val basePage = pageStates[currentThread?.let(PageScope::Replies) ?: PageScope.Main]
    val initialMapper = appearance?.plain?.takeIf { canResume && basePage?.loaded != true }
    val mainSource = conversationRestore(platform, messageTable, channelId, ConversationSlot.Main, env.visible,
        mapper = initialMapper.takeIf { currentThread == null })
    val repliesSource = conversationRestore(platform, messageTable, channelId,
        baseSlot.takeIf { it is ConversationSlot.Replies }, env.visible, mapper = initialMapper)
    val mainRestore by mainSource.collectChannelState()
    val repliesRestore by repliesSource.collectChannelState()
    val baseRestore = if (currentThread == null) mainRestore else repliesRestore
    val cachedBaseRows = baseRestore?.rows.orEmpty()
    val mainPage = pageStates[PageScope.Main]
    val cachedMainPage = batch?.cachedMainPage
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
    val focusRestore by conversationRestore(platform, messageTable, channelId, focusSlot, env.visible).collectChannelState()
    val unreadRestore by conversationRestore(platform, messageTable, channelId,
        unreadSlot.takeIf {
            currentReadPosition != null && (currentThread == null || unreadVisit.id != null) && focusSlot == null
        }, env.visible,
        protect = unreadVisit.id != null).collectChannelState()
    val savedFocus = focusRestore?.history
    val savedUnread = unreadRestore?.history
    var verifiedLiveFocus by remember(messageTable, focusRequest) { mutableStateOf(false) }
    var unreadCacheRejected by remember(messageTable, unreadSlot) { mutableStateOf(false) }
    val unreadWindow = liveHistory?.takeIf { it.isUnread } ?: savedUnread.takeUnless { unreadCacheRejected }
    incomingShare(unreadVisit)

    fun openUnreadWindow() {
        unreadVisit.id = platform.uuid()
    }
    // A search/link and the unread button both select the same kind of paged history.
    val verifiedFocus = liveHistory?.takeIf { !it.isUnread && it.targetId == focusMessage }
    val focusWindow = verifiedFocus ?: savedFocus.takeUnless { verifiedLiveFocus || focusFailed }
    LaunchedEffect(navigation.visitId, focusWindow?.scope) {
        (focusWindow?.scope as? PageScope.Replies)?.rootId?.let { navigation.thread = it }
    }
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
    val visitRead = visitReadPosition ?: currentReadPosition
    val parentHistory = focusWindow?.takeIf { it.scope == PageScope.Main } ?: mainResume.window
    val conversation = if (appearance != null && messageTable != null && channelId != null && batch != null) {
        val window = remember(currentThread, baseRestore, viewingHistory, parentHistory, unreadWindow,
            unreadVisit.id, showSavedBase, historyFromDisk, focusMessage, env.online, liveFocusCovered, cachedFocusCovered,
            focusRestore, unreadRestore) {
            val viewport = when {
                viewingUnreadWindow -> unreadRestore?.saved?.viewport
                historyFromDisk -> focusRestore?.saved?.viewport
                else -> baseRestore?.saved?.viewport
            }
            ConversationWindow(currentThread, baseRestore, viewingHistory, parentHistory, unreadWindow,
                unreadVisit.id != null, showSavedBase, historyFromDisk, focusMessage, env.online, liveFocusCovered,
                cachedFocusCovered, viewport)
        }
        bindConversation(state, session, messageTable, ConversationTarget(navigation.visitId, channelId, currentThread),
            batch, window, appearance, visitRead, canPost, messageSyncFailed || initialMessagePageFailed, env.visible,
            focusRequest, unreadVisit.id, cryptoChanges,
            baseSource = if (canResume && viewingHistory == null && !showThreadLinkReplies) {
                if (currentThread == null) mainSource else repliesSource
            } else null, useSavedBase = resume.useSavedBase, headings = headings)
    } else null
    val store = conversation?.store
    val body = conversation?.view?.body
    val displayedRows = body?.rows?.displayed.orEmpty()
    val rowsById = body?.rowsById.orEmpty()
    val threadFromUnreadWindow = currentThread != null && unreadVisit.id != null
    val parentBody = if (currentThread == null) body else conversation?.parent
    val conversationMessages = state.withOperationStatuses(parentBody?.entries.orEmpty())
    val threadRoot = currentThread?.let { id ->
        val root = body?.threadRoot ?: parentBody?.item(id).takeIf {
            body?.deletedRoot != true && rows.none { it.text("id") == id && it.present("deleted_at") }
        }
        root?.let(state::withOperationStatus)
    }
    val currentDisplay = conversation?.matchesWindow == true && body?.batch?.revision == batch?.revision
    val sendEnabled = canPost && conversation?.view?.canSend == true
    LaunchedEffect(unreadWindow, viewingUnreadWindow) {
        if (viewingUnreadWindow && unreadWindow == null) unreadVisit.id = null
    }
    val recipientNotices by (encryption?.recipients ?: remember { kotlinx.coroutines.flow.MutableStateFlow(emptyMap()) }).collectAsState()
    // ユーザー一覧にない参加者を表示するときだけ、表示中の投稿から名前を補う。
    fun participantName(id: String): String = usersById[id]?.dmUserName() ?: body?.embeddedNames?.get(id) ?: session.t("sync.user")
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
    val threadDetail = threadDetails.takeIf { it.text("id") == currentThread } ?: obj()
    val threadArchived = currentThread != null &&
        if (threadDetail.text("id") == currentThread) threadDetail.present("thread_archive_at")
        else rowsById[currentThread]?.present("thread_archive_at") == true
    val readPositionsVerified = session.hasVerifiedReadPositions
    val awaitingInitialRead = env.online && (member || membershipsLoading) &&
        !readPositionsVerified && !session.channelReadPositionsChecked
    val freezeVisitRead: (ChannelReadPosition) -> Unit = { position ->
        if (visitReadPosition == null) visitReadPosition = position
    }
    val onUnreadPositioned = {
        currentReadPosition?.let(freezeVisitRead)
        unreadPositioned = true
    }
    val onReadThrough: (String?) -> Unit = remember(store) {
        { id -> store?.dispatch(ConversationIntent.ReadThrough(id)) }
    }
    // 参加済み・未参加・未取得を区別する（未取得の間は再Openだけを出さず、送信で参加する可能性も案内する）。
    val threadMembership = threadDetail.text("membership")
    val threadNotJoined = threadMembership in setOf("none", "left")
    val threadMembershipKnown = threadMembership.isNotEmpty()
    // 再Open・再Openを伴う送信には投稿権限が要る（管理者のみ投稿のチャンネルは、作成者と管理者だけ）。
    val threadCanReopen = canPost && threadRoot != null
    val channelArchived = channel?.present("archive_at") == true
    val conversationNotices = if (channelArchived) encryptionLines + session.t("android.channel.archivedNotice") else encryptionLines
    val threadNotice = when {
        channelArchived || !threadArchived -> null
        // 送信時の動作の案内は復元中にも表示する。再開と送信の操作は現在の接続で確認してから許可する。
        threadRoot != null && env.online && channel?.channelPolicy(session.config.userId, session.canAdminister)?.canPost(member) == true ->
            session.t(if (threadMembershipKnown && !threadNotJoined) "threads.reopenOnSend" else "threads.reopenAndJoinOnSend")
        else -> session.t("android.thread.archivedNotice")
    }
    val route = env.path.substringBefore('?')
    val generation = batch?.generation ?: 0
    val firstUnreadInWindow = body?.firstUnread
    val latestOtherTimestamp = body?.latestOther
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
    val historyAvailable = visiblePage?.loaded == true || body?.isEmpty == false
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
    val historyFetchFailed = messageSyncFailed || initialMessagePageFailed || conversation?.view?.status == BodyStatus.Failed
    val shouldRetryHistory = historyFetchFailed || (!mainPageReady && slowInitialHistory)
    val shouldSettleUnread = currentDisplay && env.online && readPositionsVerified && currentReadPosition != null && mainPageReady &&
        !unreadPositioned && !unreadPositionPending
    val waitingForTarget = focusMessage != null && focusMessage !in rowsById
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
    val focusRow = focusMessage?.let { id -> rows.firstOrNull { it.text("id") == id } ?: rowsById[id] }
    val focusParent = focusRow?.text("parent_id")
    // Keep a deleted parent's thread readable and prevent replies to it.
    val deletedRoot = body?.deletedRoot == true
    LaunchedEffect(navigation.visitId, focusMessage, focusParent) {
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
    val loadEarlierHistory: (() -> Unit)? = if (canPageHistory && viewingHistory.hasOlder) {
        { if (historyPageRequest == null) historyPageRequest = false }
    } else null
    val loadLaterHistory: (() -> Unit)? = if (canPageHistory && viewingHistory.hasNewer) {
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
        if (currentDisplay && (!showSavedBase || !showThreadLinkReplies)) {
            if (showSavedBase) lastCachedViewport = position
            saveViewport(position)
        }
    }
    val awaitingViewport = messageTable != null && env.visible && (baseRestore == null ||
        (body?.window?.restore == null && conversation?.view?.status != BodyStatus.Failed) ||
        (focusSlot != null && focusRestore == null) ||
        (savedFocus?.scope as? PageScope.Replies)?.rootId?.let { it != currentThread } == true)
    val canReplyInThread = sendEnabled && threadRoot != null

    return ConversationRoute(
        thread = currentThread,
        backParent = focusParent,
        showingUnread = viewingUnreadWindow,
        canReopen = threadCanReopen,
        conversation = conversation,
        pages = { fallbackTitle, candidates, inCall, covered ->
            val displayed = body?.heading?.takeIf { it.access === heading?.access }
            val conversationTitle = displayed?.title ?: fallbackTitle
            val description = displayed?.description ?: channel?.text("description").orEmpty()
            val details = if (displayed == null) channelDetails else channelDetails?.copy(
                topic = displayed.topic, memberCount = displayed.memberCount,
            )
            val noticeReads = rememberMessageNoticeReads(session, state, env, channelId,
                ready = member && initialMessageSyncReady && !messageSyncFailed && !showSavedBase && !historyFromDisk, covered = covered)
            fun conversationInput() = if (viewingUnreadWindow) InputState() else state.input(channelId.orEmpty(), sendEnabled,
                candidates, sensitiveChannel = channel?.flag("is_nsfw") == true, notices = conversationNotices,
                typing = typingLine.takeIf { currentThread == null })
            fun threadInput() = state.input("$channelId:$currentThread", canReplyInThread, candidates,
                sensitiveChannel = channel?.flag("is_nsfw") == true, notices = conversationNotices + listOfNotNull(threadNotice),
                typing = typingLine)
            val canCallConversation = channel != null && navigation.conversation == null && !channel.present("archive_at") &&
                env.online && !inCall && !encrypted && (!channel.isDmChannel() || member)
            fun backPreview(): AndroidScreen.Conversation? =
                if (channel == null || mainResume.showCachedRows || mainResume.window != null ||
                    !canPreviewLiveConversation(focusWindow?.scope, unreadVisit.id != null)
                ) null
                else AndroidScreen.Conversation(channelId.orEmpty(), conversationTitle, description,
                    conversationMessages, conversationInput(), lockedTitle = channel.isDmChannel() && encrypted,
                    canCall = canCallConversation, channelDetails = checkNotNull(details))

            fun openingThread(id: String, failed: Boolean = false) = AndroidScreen.OpeningConversation(
                "thread:$id", session.t("threads.title"), env.online, failed,
                threadChannelName = conversationTitle.takeIf { channel != null },
                lockedTitle = channel?.isDmChannel() == true && encrypted,
                retry = if (failed) ({ threadRetry++ }) else null,
            )

            fun screen(): AndroidScreen? = when {
                channel != null && awaitingViewport && currentThread != null -> openingThread(currentThread)
                channel != null && awaitingViewport -> AndroidScreen.OpeningConversation(
                    "channel:$channelId", conversationTitle, env.online)
                channel != null && (threadRoot != null || deletedRoot) -> {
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
                        threadRoot ?: TimelineItem(currentThread.orEmpty(), "", session.t("threads.rootDeleted"), ""),
                        state.withOperationStatuses(body?.entries.orEmpty()),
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
                currentThread != null && channelId != null && (channel != null || channelsLoading) ->
                    openingThread(currentThread, threadLoadFailed)
                channel != null -> AndroidScreen.Conversation(channelId.orEmpty(), conversationTitle, description,
                    conversationMessages, conversationInput(),
                    lockedTitle = channel.isDmChannel() && encrypted,
                    canCall = canCallConversation, channelDetails = checkNotNull(details),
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
                else -> null
            }

            fun restore(savedChannel: String, focus: String?, thread: String?, saved: AndroidScreen): AndroidScreen? {
                if (!awaitingViewport || channelDenied || viewingUnreadWindow || savedChannel != channelId ||
                    focus != focusMessage || deletedRoot) return null
                val isThread = saved is AndroidScreen.Thread
                val visit = if (isThread) historyEntry.id else navigation.visitId
                return saved.restoreConversation(ConversationTarget(visit, savedChannel, currentThread), displayedMember, policy,
                    resolvingReply = thread == null && focusMessage != null,
                    input = { if (isThread) threadInput() else conversationInput() }, outgoingFor = state.outbox::outgoingFor)
            }

            ConversationPages(::backPreview, ::screen, ::restore) { screen ->
                // 復元を待つのは履歴とその位置だけ。既読・入力中の通知や共有受け取りの開始条件は
                // 元の screen に残し、通常の入口で確定済みのヘッダーと下書きを先に配置する。
                val visibleScreen = if (screen is AndroidScreen.OpeningConversation && channel != null &&
                    !channelDenied && awaitingViewport && focusSlot == null && !viewingUnreadWindow) {
                    when {
                        currentThread == null -> AndroidScreen.Conversation(
                            channelId.orEmpty(), conversationTitle, description, emptyList(), conversationInput(),
                            canCall = canCallConversation, lockedTitle = channel.isDmChannel() && encrypted,
                            channelDetails = checkNotNull(details), visitId = navigation.visitId,
                            historyReady = false, awaitingViewport = true,
                        )
                        threadRoot != null -> AndroidScreen.Thread(
                            conversationTitle, threadRoot, emptyList(), threadInput(), visitId = historyEntry.id,
                            lockedTitle = channel.isDmChannel() && encrypted, historyReady = false, awaitingViewport = true,
                        )
                        else -> screen
                    }
                } else screen
                val historyInput = when (visibleScreen) {
                    is AndroidScreen.Conversation -> visibleScreen.input
                    is AndroidScreen.Thread -> visibleScreen.input
                    else -> null
                }
                ReturnToLiveAfterHistorySend(messageTable, focusRequest, currentThread,
                    viewingHistory != null, showSavedBase, historyInput?.lastSend,
                    awaitingViewport = awaitingViewport && historyInput != null) {
                    if (resumedHistory != null || showSavedBase) resume.finish()
                    else if (focusRequest != null) navigation.replace(route)
                }
                visibleScreen
            }
        },
        observe = { screen, documentCovering, zapCovering ->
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
            // 新着の変換中に進行中の既読送信を取り消さない。次の候補は確定した表示の版と照合する。
            val readEnabled = conversation?.matchesWindow == true && screen is AndroidScreen.Conversation &&
                !showSavedBase && !viewingUnreadWindow && member && joined && env.online &&
                env.visible && env.focused && !documentCovering && !zapCovering && readPositionsVerified && currentReadPosition != null && mainPageReady &&
                (historyReadContinuous || viewingHistory == null && unreadPositioned &&
                    !unreadPositionPending && !unreadHistoryOutsideWindow)
            LaunchedEffect(session, channelId, messageTable, store, readEnabled) {
                if (!readEnabled || messageTable == null || store == null) return@LaunchedEffect
                store.state.combine(messageTable.messageBatch) { view, latest ->
                    val snapshot = view.body?.takeIf { it.batch.revision == latest.revision } ?: return@combine null
                    val id = view.readThrough ?: return@combine null
                    snapshot.confirmedTime(id)?.let { id to it }
                }.distinctUntilChanged()
                    .collect { cursor ->
                        val (id, timestamp) = cursor ?: return@collect
                        try {
                            session.markChannelRead(channelId, id, timestamp, onReadStart = freezeVisitRead) {
                                navigation.visible && navigation.channelId == channelId && navigation.thread == null &&
                                    store.state.value.readThrough == id && channelId !in session.repo.channelsWithoutAccess.value
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            // Reaching the end again or returning to the screen retries the write.
                        }
                    }
            }
        },
    )
}
