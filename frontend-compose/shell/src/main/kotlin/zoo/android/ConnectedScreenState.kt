package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*
import zoo.phone.PhoneController

class ConnectedScreenState(
    override val app: Session,
    override val platform: ScreenPlatform,
    private val phone: PhoneController,
    startupHome: SavedHome? = null,
    startupInstanceColors: Map<String, Int> = emptyMap(),
    startupChannelDrafts: Map<String, InputState> = emptyMap(),
    startupSends: List<StartupAction.Send> = emptyList(),
    /** 起動画面で扱った、入力欄に戻した送信（null は使わない印）。 */
    startupRecoveredSends: Map<String, RecoveredSend?> = emptyMap(),
    /** 今の接続で同期したチャンネル一覧。起動中に送った本文の送信先を確かめる。 */
    syncedChannelRows: kotlinx.coroutines.flow.StateFlow<List<Row>?> = app.repo.channels.synchronizedRows,
    /** 今の接続で同期し終えた、自分が参加しているチャンネル（無効になっていれば null）。送信待ちの照合の応答を受けた時点で読む。 */
    currentJoinedChannels: () -> Set<String>? = {
        syncedJoinedChannels(app.repo.members.connectionRows.value, app.config.userId)
    },
    override val navigation: NavigationHistory = NavigationHistory(),
    searchScope: kotlinx.coroutines.CoroutineScope = app.scope,
    attachments: AttachmentActions = platform.attachments(),
    startupHomeTimeline: String? = null,
    startupNotifications: CachedNotifications? = null,
) : SettingsWindow, ChannelHost, SettingsContent, ShareWindow, ConversationHost, FeedWindow {
    override var deviceNotificationOptions by mutableStateOf<List<SettingsEntry.Destination>>(emptyList())
    override val previewsOpen get() = previews.documentPreview != null || previews.mediaPreview != null

    override fun performListAction(action: AndroidUiAction, screen: AndroidScreen, channel: Row?) =
        dispatch(action, screen, channel, emptyList(), null, null) {}

    override fun callSettings(fullScreenAllowed: Boolean?) = callCategory(app, phone.audioProcessing, fullScreenAllowed)

    val channelWindow = ChannelController(app, platform, this)
    override val pendingDmRows get() = channelWindow.pendingDmRows
    override fun markPrivate(channelId: String) = outbox.markPrivate(channelId)

    override val mediaOpen get() = previews.mediaPreview != null

    val search = SearchWindow(app, navigation, searchScope)
    val previews = MediaWindow(app, platform, navigation, attachments, search)

    val forwardedMessages = app.forwardedMessages
    private val messages = ConversationMessages(app, forwardedMessages::invalidate)
    override val inbox = NotificationInboxBinding(app, startupNotifications)

    override val interaction = InteractionSettingsBinding(platform)
    val photoBytes = mutableStateMapOf<String, ByteArray>()
    private val pendingEntries = PendingEntryMapper { row, users, files, allowPreview ->
        entry(row, users, files, allowPreview = allowPreview)
    }
    override val feed = FeedController(app, platform, this, pendingEntries, startupHome, startupHomeTimeline, startupInstanceColors)
    override val composer get() = feed.composer
    override fun advanceFeedScreen() { feedScreenRevision++ }
    override fun closeFeedMedia() { previews.mediaPreview = null }
    override fun clearFeedConfirmation() { confirmingEntry = null }

    override val outbox = ConversationOutbox(
        app, platform, navigation, pendingEntries, channelWindow::pendingDm, { channelWindow.loadThread(it) },
        startupChannelDrafts, startupSends, startupRecoveredSends, syncedChannelRows, currentJoinedChannels,
    )
    override fun attachmentDrafts(key: String, channelId: String) = outbox.attachments.forChannel(key, channelId)

    override var feedScreenRevision by mutableIntStateOf(0)
        private set
    private var currentOverlay by mutableStateOf<String?>(null)
    override var overlay: String?
        get() = currentOverlay
        set(value) {
            if (currentOverlay != value) {
                feedScreenRevision++
                channelWindow.clearConfirmations()
            }
            currentOverlay = value
        }
    override var inputMenu by mutableStateOf<InputTool?>(null)
    /** 本人のステータスの編集シート（設定の「ステータスを更新する」から開く）。 */
    var statusEditor by mutableStateOf<UserStatusEditorState?>(null)
    /** ステータスの編集中に、共通の絵文字シートを開いているか。 */
    var pickingStatusEmoji by mutableStateOf(false)
    private var statusEditorOpening: Job? = null
    override fun openStatusEditor() {
        // 本人の値が分かる前や、先の保存（PATCH）の応答を待つ間に開くと、古い値で保存して絵文字や期限を戻してしまう。
        // 応答（最長で保存の上限の 15 秒）を待ち、その時点の本人の値と版で開く。待機はこのアカウント設定の訪問に結び付け、
        // 離れたら取り消す（[cancelStatusEditorOpening]）。移動先の画面にシートを出さない。
        if (app.ownUserStatus.value.current == null) return
        // 名簿にいない本人の値の読み込みに失敗していたら、押したときに読み直す。
        app.retryOwnUserStatus()
        if (statusEditorOpening?.isActive == true) return
        val visit = SettingsVisit(this)
        statusEditorOpening = app.scope.launch {
            val own = app.ownUserStatus.first { it.editable }.current ?: return@launch
            if (!visit.current(this@ConnectedScreenState)) return@launch
            // サーバーの清掃前に期限を過ぎた行は、開いた時刻で未設定として始める（版は保つ）。
            statusEditor = own.activeAt(System.currentTimeMillis()).let { UserStatusEditorState(it.status, it.rev) }
        }
    }
    /** 通知の一時停止のシート（設定 → アカウントの「通知」から開く）。 */
    var pausingNotifications by mutableStateOf(false)
    /** 手動の離席・通知の一時停止を保存中。続けて押しても 1 件ずつにする。 */
    var savingPresence by mutableStateOf(false)
        private set
    /**
     * 通知の一時停止のシートを開いたときの停止の期限（停止していなければ null）。シートの項目はこの値で決め、開いている間に
     * ほかの端末の変更があっても、指の下の項目を入れ替えない。
     */
    var pauseMenuUntil: Long? by mutableStateOf(null)
        private set
    /** シートを開いたときの本人の設定の版。選んだ保存の `base_rev` に送り、開いた後のほかの端末の変更を 409 で知る。 */
    private var pauseMenuRev: Long? = null
    override fun openNotificationPause() {
        // 名簿で見た新しい版の読み込みに失敗していたら、また名簿に本人の行がなければ読み直す（シートの項目は開いた時点の値で決め、読み直した値は次に開いたときに使う）。
        app.presence.retryOwn()
        val own = app.presence.own.value
        if (!own.loaded) return
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        pauseMenuUntil = own.dndUntil?.takeIf { own.notificationsPaused(now) }
        pauseMenuRev = app.presence.settingsRev
        pausingNotifications = true
    }
    override fun setManualAway(away: Boolean, baseRev: Long?) {
        if (!app.presence.own.value.loaded) return
        savePresence { if (!app.presence.setManualAway(away, baseRev)) app.toast = app.t("userStatus.presenceFailed") }
    }
    /** [minutes] 分、押した時刻から通知を一時停止する。null で再開する。 */
    fun pauseNotifications(minutes: Int?) {
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        pausingNotifications = false
        // 押す前に期限を過ぎて「通知を再開」が消えていたら、何もしない（ほかの操作に置き換えない）。
        if (minutes == null && !app.presence.own.value.notificationsPaused(now)) return
        val until = minutes?.let { now + it * 60_000L }
        val rev = pauseMenuRev
        savePresence { app.presence.pauseNotifications(until, baseRev = rev) }
    }
    private fun savePresence(block: suspend () -> Unit) {
        if (savingPresence) return
        savingPresence = true
        app.scope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: OwnProfileConflict) {
                // 別の端末などの変更が先に保存されていた。現在値を受け取ったので、確かめてから選び直してもらう。
                app.toast = app.t("userStatus.settingConflict")
            } catch (_: Exception) {
                app.toast = app.t("userStatus.saveFailed")
            } finally {
                savingPresence = false
            }
        }
    }
    /** タイムゾーンを保存中。応答まで次の切り替え・選択を受け付けない。 */
    var savingZone by mutableStateOf(false)
        private set
    /** 手動のタイムゾーンを選ぶ一覧を開いているとき、選択中にする値（開いたときの値）。 */
    var zonePicker by mutableStateOf<String?>(null)
    override fun setZoneAutomatic(automatic: Boolean) {
        val zone = app.presence.zone.value ?: return
        if (zone.automatic == automatic) return
        if (automatic) return saveZone(null)
        // 自動のあいだに示していた値（端末の値、なければアカウントの値、なければ UTC）を手動の値にし、保存できたら、その値を
        // 選択中にした一覧を開く。端末の値をサーバーが知らなければ（400）、それを示してアカウントの値（なければ UTC）を
        // 手動で保存する（同じ 400 で手動にできなくなることを避ける。Web と同じ）。応答の前にアカウントの設定から
        // 離れていたら開かない（次に開いたときに古い一覧を出さない）。
        val shown = app.repo.platform.deviceTimeZone()?.takeIf { it.isNotBlank() } ?: zone.name ?: "UTC"
        val fallback = (zone.name ?: "UTC").takeIf { it != shown }
        val visit = SettingsVisit(this)
        // 応答でタイムゾーンが未対応に戻った（サーバーが旧版に戻った）ら、選んでも保存できないので開かない。
        saveZone(shown, fallback) { saved, sent ->
            if (visit.current(this) && app.presence.zone.value != null) zonePicker = saved?.name ?: sent
        }
    }
    override fun openZonePicker() {
        val zone = app.presence.zone.value ?: return
        if (zone.automatic) return
        zonePicker = zone.name ?: app.repo.platform.deviceTimeZone() ?: "UTC"
    }
    /**
     * 一覧で選んだ手動のタイムゾーン。手動で同じ値なら送らない（示している値がサーバーより古いかもしれない読み直しの
     * 待ちの間は、同じ値でも送る）。自動のあいだに選んだら手動にする。
     */
    fun chooseZone(name: String) {
        zonePicker = null
        val zone = app.presence.zone.value ?: return
        if (!zone.automatic && zone.name == name && !app.presence.zoneSettling.value) return
        saveZone(name)
    }
    /**
     * [name] が null なら自動に戻す（端末の値を送る）。[fallback] があれば、[name] が 400 のときに、それを示してから [fallback] を
     * 手動で保存する。[saved] には保存の結果と送った値を渡す。止めた後（ログアウト・アカウントの切り替え）の失敗は示さない。
     */
    private fun saveZone(name: String?, fallback: String? = null, saved: (OwnZone?, String?) -> Unit = { _, _ -> }) {
        if (savingZone) return
        savingZone = true
        fun invalid(failure: Exception) = failure is ApiException && failure.status == 400
        app.scope.launch {
            try {
                var sent = name
                val zone = try {
                    app.timeZones.choose(name)
                } catch (failure: ApiException) {
                    if (fallback == null || !invalid(failure) || app.timeZones.isStopped || app.presence.isStopped) throw failure
                    app.toast = app.t("userStatus.zoneInvalid")
                    sent = fallback
                    app.timeZones.choose(fallback)
                }
                if (!app.timeZones.isStopped) saved(zone, sent)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (app.timeZones.isStopped || app.presence.isStopped) return@launch
                app.toast = app.t(if (invalid(failure)) "userStatus.zoneInvalid" else "userStatus.zoneSaveFailed")
            } finally {
                savingZone = false
            }
        }
    }
    override fun cancelStatusEditorOpening() {
        statusEditorOpening?.cancel()
        statusEditorOpening = null
    }
    override var forwardingId by mutableStateOf<String?>(null)
    override var editing by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
        private set
    fun openContentLink(link: ContentAppLink, zap: ZapPresentation, origin: NavigationHistory.Origin? = null) {
        fun dismissOverlays() {
            zap.close()
            closePreviews()
        }
        when (link) {
            is ContentAppLink.Browser -> return platform.openInBrowser(android.net.Uri.parse(link.url))
            is ContentAppLink.Post -> {
                dismissOverlays()
                feed.openPost(link.id)
            }
            is ContentAppLink.Channel -> {
                dismissOverlays()
                openChannelLink(link.target, null, origin)
            }
        }
    }

    fun openedFromNotification() {
        if (overlay == "navigation-tabs") overlay = null
        // 元の会話で開いたメンバーの詳細を、移動先の会話に残さない（削除の確認が別の会話に向かないように）。
        // 本人のステータスの編集（statusEditor）は設定に戻ったときに続けられるよう残し、設定の外では描かない。
        channelWindow.userDetail = null
        closePreviews()
    }

    /** 通知や共有先の画面を覆わないように、動画の再開と PDF の復号を止める。 */

    override fun closePreviews() = previews.closePreviews()

    fun closeDeniedConversation() {
        closePreviews()
        forwardingId = null
        confirmingEntry = null
        previews.attachmentAction = null
        channelWindow.clearConfirmations()
        inputMenu = null
        if (editing != null) finishEditing()
        overlay = null
    }
    override var confirmingEntry by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
    override var editingPost = false
        private set
    private var returnOverlay: String? = null
    override var editSelection by mutableStateOf<TextRange?>(null)
        private set
    override var editDraft by mutableStateOf("")
        private set
    override var query by mutableStateOf("")
    private var photoRequest = 0
    override val bubble = BubbleController(app)
    override val typing = TypingPresence({ path, method, body -> app.api.request(path, method, body) }, platform.uuid())

    override var photosOpen by mutableStateOf(false)
    override var recent by mutableStateOf<List<RecentPhoto>>(emptyList())
    override var saving by mutableStateOf(false)
    var linkEmojiDemandCount by mutableIntStateOf(0)
        private set

    var linkEmojiDemandVersion by mutableLongStateOf(0L)
        private set

    fun setLinkEmojiDemand(active: Boolean) {
        linkEmojiDemandCount += if (active) 1 else -1
        if (active) linkEmojiDemandVersion++
    }

    override val workspaceEmojiIndex get() = app.workspaceEmojiIndex

    fun entry(
        row: Row, users: Map<String, Row>, attachments: List<Row> = emptyList(),
        reactions: List<Row> = emptyList(), writable: Boolean = false,
        allowPreview: Boolean = true,
    ): TimelineItem {
        val mapper = TimelineEntryMapper(
            app.config.apiBaseUrl, app.config.userId, platform::time, platform::day, workspaceEmojiIndex, feed.instanceColors,
            mediaName,
        )
        val entry = mapper.entry(row, users, attachments, reactions, writable, allowPreview, app.t("sync.user"), parentDisplay = feed::knownParentDisplay)
        rememberEntry(PreparedEntry(row, entry))
        return withOperationStatus(entry)
    }

    override fun rememberEntry(entry: PreparedEntry) {
        app.noteUnknownEmojis(entry.emojiNames)
        entry.preview?.let(search.links::remember)
    }

    private val operationStates = mutableStateMapOf<Pair<String, EntryOperation>, EntryOperationStatus>()

    fun feedOptions() = FeedOptions(feed.instanceColors.toMap(), operationStates.toMap(), feed.quoteDetailReadOnly)

    fun operationStatus(action: AndroidUiAction.ActOnEntry) = operationStates[action.item.id to action.operation]

    private fun operationStatuses(id: String) = buildMap {
        for (operation in listOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.Delete)) {
            operationStates[id to operation]?.let { put(operation, it) }
        }
    }

    override fun withOperationStatuses(entries: List<TimelineItem>): List<TimelineItem> =
        if (operationStates.isEmpty()) entries else entries.map(::withOperationStatus)

    override fun withOperationStatus(entry: TimelineItem): TimelineItem {
        val parent = entry.replyTo?.post
        if (operationStates.isEmpty() && entry.operationStatus.isEmpty() && parent?.operationStatus.isNullOrEmpty()) return entry
        val reply = if (parent == null) entry.replyTo else ReplyParent(parent.copy(
            operationStatus = operationStatuses(parent.id),
        ))
        return entry.copy(replyTo = reply, operationStatus = operationStatuses(entry.id))
    }

    private fun changeEntry(action: AndroidUiAction.ActOnEntry, change: suspend () -> Unit): Job? {
        val key = action.item.id to action.operation
        if (operationStates[key] == EntryOperationStatus.Sending) return null
        if (!platform.env.online) {
            operationStates[key] = EntryOperationStatus.Offline
            return null
        }
        operationStates[key] = EntryOperationStatus.Sending
        return app.scope.launch {
            try {
                change()
                operationStates.remove(key)
            } catch (cancelled: CancellationException) {
                operationStates.remove(key)
                throw cancelled
            } catch (error: Exception) {
                operationStates[key] = if (error is ApiException && error.status == 403)
                    EntryOperationStatus.Denied else EntryOperationStatus.Failed
            }
        }
    }

    /** 名前のない添付の表示名（「画像」「動画」）。 */
    private val mediaName: (TimelineMediaKind) -> String = { kind -> translatedTimelineMediaName(kind) { app.t(it) } }
    private fun changeReaction(action: AndroidUiAction.ActOnEntry, post: Boolean): Job? = changeEntry(action) {
        if (post) feed.react(action) else messages.react(action)
    }

    suspend fun replayReaction(reaction: StartupAction.Reaction) {
        val key = reaction.action.item.id to EntryOperation.React
        snapshotFlow { operationStates[key] != EntryOperationStatus.Sending && platform.env.online }.first { it }
        changeReaction(reaction.action, reaction.post)?.join()
    }

    private fun showPostForInteraction(id: String) {
        val alreadyOpen = overlay == "post" && feed.openedPostId == id
        if (!alreadyOpen) feed.openPost(id)
        when {
            !platform.env.online -> app.showToast(app.t("offline.bannerTitle"))
            alreadyOpen && feed.postPending && !feed.postLoadFailed -> app.showToast(app.t("common.loading"))
            alreadyOpen -> app.toast = app.t("common.errors.network")
        }
    }

    private fun runEntryAction(action: AndroidUiAction.ActOnEntry, post: Boolean, encrypted: Boolean) {
        if (overlay == "post" && feed.quoteDetailReadOnly && action.item.id == feed.openedPostId &&
            action.operation in setOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.QuoteRenote)
        ) return
        when (action.operation) {
            EntryOperation.Forward -> if (!post && !encrypted && action.item.canForward && action.item.delivery == null) {
                forwardingId = action.item.id
            }
            EntryOperation.Edit -> if (action.item.editable) {
                returnOverlay = overlay
                editing = action
                editingPost = post
                editDraft = action.item.body
                editSelection = null
                overlay = "edit-entry"
            }
            EntryOperation.Delete -> if (action.item.editable) confirmingEntry = action
            EntryOperation.React -> if (action.item.canReact) {
                if (post && !action.item.reactionsKnown) showPostForInteraction(action.item.id)
                else if (action.value.isBlank()) {
                    confirmingEntry = action
                } else changeReaction(action, post)
            }
            EntryOperation.QuoteRenote -> if (post && action.item.canQuoteRenote) {
                composer.quote(action.item)
                overlay = "new-post"
            }
            EntryOperation.Repost -> if (post && action.item.canRepost) {
                val reposted = action.item.reposted
                if (reposted == null) showPostForInteraction(action.item.id)
                else changeEntry(action) { feed.repost(action, reposted) }
            }
            EntryOperation.Attachment -> previews.attachmentAction = action
            EntryOperation.AttachmentPreview -> previews.openAttachment(action, preview = true)
            EntryOperation.Link -> if (!encrypted && publicUrl(action.value) != null) platform.action("open:${action.value}")
            EntryOperation.Media -> if (!encrypted) {
                val media = if (action.quotedMedia) action.item.quote?.media.orEmpty() else action.item.media
                selectMediaPreview(media, action.value)?.let {
                    previews.mediaPreview = it
                }
            }
            EntryOperation.Quote -> action.item.quote?.let { quote ->
                val postId = quote.postId
                if (postId != null) feed.openPost(postId, quoteSourceId = action.item.id)
                else if (quote.canOpen) platform.action("open:${quote.uri}")
            }
        }
    }

    override fun confirmDelete(post: Boolean) {
        val action = confirmingEntry?.takeIf { it.operation == EntryOperation.Delete && it.item.editable } ?: return
        val deletedChannelId = navigation.channelId
        changeEntry(action) {
            if (post) feed.deletePost(action.item.id) else messages.delete(action.item.id)
            if (confirmingEntry == action) confirmingEntry = null
            if (!post) {
                search.links.removeMessage(action.item.id)
                deletedChannelId?.let { search.results.removeDeletedMessage(it, action.item.id) }
            }
            if (post) feed.postDeleted(action.item.id)
            else if (navigation.thread == action.item.id) navigation.thread = null
        }
    }

    override fun forgetSearchPreviews(rows: List<Row>) = search.forgetSearchPreviews(rows)

    val listData = ListData(search.controls, search.links,
        people = feed::peopleForQuery,
        pendingDms = channelWindow::pendingMembers,
        pendingRows = { pendingDmRows.toList() })

    /** 下部のナビゲーションやレールのタブへ移る（設定の子画面のレールからも使う）。 */
    override fun navigateTab(page: TopPage) {
        overlay = null
        if (page == TopPage.Search) search.controls.reopenTab()
        // The search tab reopens the last words and kind; returning keeps the loaded results.
        navigation.navigate(page.path(GlobalSearchRoute(search.results.query, search.results.type, search.results.filters)))
    }

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen, channel: Row?, rows: List<Row>, callPeerId: String?, callPeerName: String?, enableNotifications: () -> Unit) {
        val channelId = channel?.text("id").orEmpty()
        val draftKey = channelId + (navigation.thread?.let { ":$it" } ?: "")
        when (action) {
            is AndroidUiAction.ActOnEntry -> runEntryAction(action,
                screen is AndroidScreen.Home || screen is AndroidScreen.Post || screen is AndroidScreen.Profile,
                channelId.isNotBlank() && app.isEncryptedChannel(channelId))
            is AndroidUiAction.SaveTabs, is AndroidUiAction.EditKeywords, AndroidUiAction.RetryPublicProfile -> Unit // SettingsBinding
            is AndroidUiAction.Navigate -> navigateTab(action.page)
            is AndroidUiAction.OpenChannelThread, AndroidUiAction.LoadMoreThreads, AndroidUiAction.RetryThreads,
            is AndroidUiAction.OpenChannel, is AndroidUiAction.OpenChannelSettings,
            is AndroidUiAction.ChannelNameChanged, is AndroidUiAction.ChannelDescriptionChanged,
            AndroidUiAction.SubmitChannel, AndroidUiAction.Browse, AndroidUiAction.CreateChannel,
            AndroidUiAction.CreateDm -> channelWindow.dispatch(action, screen, channel)
            is AndroidUiAction.OpenThread -> if (channel != null) navigation.thread = action.id
            is AndroidUiAction.OpenNotification -> {
                if (action.path.startsWith("post:")) feed.openPost(action.path.removePrefix("post:"))
                else navigation.navigate(action.path)
            }
            is AndroidUiAction.RespondFollow -> feed.respondFollow(action)
            is AndroidUiAction.SelectInput -> when (screen) {
                is AndroidScreen.EditEntry -> editSelection = action.range
                is AndroidScreen.NewPost -> composer.postSelection = action.range
                is AndroidScreen.Post -> feed.selectReply(action.range)
                is AndroidScreen.Conversation, is AndroidScreen.Thread ->
                    outbox.putDraft(draftKey, outbox.draft(draftKey).copy(selection = action.range))
                else -> Unit
            }
            is AndroidUiAction.SetPhotoSensitive -> if (screen is AndroidScreen.NewPost) {
                composer.postFiles.items.find { it.file.text("id") == action.id }?.sensitive = action.sensitive
            }
            is AndroidUiAction.DescribePhoto -> if (screen is AndroidScreen.NewPost && action.description.codePointCount(0, action.description.length) <= 1000) {
                composer.postFiles.items.find { it.file.text("id") == action.id }?.description = action.description
            }
            is AndroidUiAction.RetryFile -> (if (screen is AndroidScreen.NewPost) composer.postFiles else outbox.attachments[draftKey])?.retry(action.id)
            is AndroidUiAction.RemoveFile -> {
                val attachments = if (screen is AndroidScreen.NewPost) composer.postFiles else outbox.attachments[draftKey]
                attachments?.items?.firstOrNull { it.file.text("id") == action.id }?.let { attachments.remove(it) }
            }
            is AndroidUiAction.ToggleFileSensitive -> outbox.attachments.toggleSensitive(draftKey, action.id)
            AndroidUiAction.RetryNotifications -> app.activityPubNotifications.refresh()
            AndroidUiAction.LoadMoreNotifications -> app.activityPubNotifications.loadMore()
            is AndroidUiAction.ViewedNotification -> inbox.dispatch(action)
            is AndroidUiAction.Toggle -> Unit // SettingsBinding, CallBinding
            is AndroidUiAction.TextChanged -> when (screen) {
                is AndroidScreen.EditEntry -> editDraft = action.text
                is AndroidScreen.NewPost -> composer.postDraft = action.text
                is AndroidScreen.Post -> feed.replyDraft = action.text
                is AndroidScreen.Bubble -> bubble.edit(action.text)
                else -> outbox.changeText(draftKey, action.text)
            }
            is AndroidUiAction.UseInputTool -> inputTool(action.tool, screen, channel, draftKey, rows)
            is AndroidUiAction.OpenPost, AndroidUiAction.ComposePost -> feed.openHomeSelection(action)
            AndroidUiAction.RetryPost -> feed.retryPost()
            AndroidUiAction.OpenPostOriginal -> if (screen is AndroidScreen.Post) {
                feed.postOriginalUrl()?.let { platform.action("open:$it") }
            }
            AndroidUiAction.RetryProfile -> feed.retryProfile()
            AndroidUiAction.RetryProfileViewport -> feed.refreshActiveProfile(includeHead = false)
            AndroidUiAction.RetryProfileAccount -> feed.retryProfileAccount()
            AndroidUiAction.ShowNewNotes -> feed.home.showNewNotes()
            AndroidUiAction.ScrollToNewNotes -> feed.home.scrollToNewNotes()
            AndroidUiAction.RetryTimeline -> if (feed.home.olderError) feed.home.older()
                else feed.home.refresh(retain = feed.home.posts.isNotEmpty())
            is AndroidUiAction.OpenProfile -> feed.openProfile(action.author)
            is AndroidUiAction.ReplyToPost -> if (!feed.quoteDetailReadOnly || action.id != feed.openedPostId) {
                feed.openPost(action.id, focusReply = true)
            }
            is AndroidUiAction.Search -> query = action.query
            is AndroidUiAction.SearchMessages, AndroidUiAction.SubmitSearch,
            is AndroidUiAction.SelectSearchType, is AndroidUiAction.SelectSearchDirectory,
            AndroidUiAction.ClearRecentSearches, is AndroidUiAction.RepeatSearch,
            is AndroidUiAction.SelectSearchFilter, is AndroidUiAction.SelectSearchPeriod,
            AndroidUiAction.ResetSearchFilters, is AndroidUiAction.ToggleSearchFilter,
            AndroidUiAction.LoadOlderResults, AndroidUiAction.RetrySearch -> search.controls.dispatch(action)
            is AndroidUiAction.OpenSearchCandidate -> search.openSearchCandidate(action, feed::openProfile)
            is AndroidUiAction.OpenSearchResult -> search.openSearchResult(action)
            is AndroidUiAction.OpenSearchMedia -> search.openSearchMedia(action) { previews.mediaPreview = it }
            is AndroidUiAction.SelectResult -> when (overlay) {
                "people" -> feed.people.firstOrNull { it.text("id") == action.id }?.let(feed::openProfile)
                else -> channelWindow.dispatch(action, screen, channel)
            }
            is AndroidUiAction.OpenSetting -> when {
                action.id.startsWith("admin") && !app.canAdminister -> Unit
                action.id == "toggle-federation" -> composer.toggleFederation()
                action.id == "profile-original" -> {
                    val url = feed.profile.text("url")
                    if (publicUrl(url) != null) platform.action("open:$url")
                }
                action.id == "profile-follow" -> feed.toggleProfileFollow()
                action.id in channelSettingActions || action.id in setOf("submit-dm", "encrypted-dm") ||
                    action.id.startsWith("notification:") -> channelWindow.dispatch(action, screen, channel)
                else -> { query = ""; overlay = action.id }
            }
            AndroidUiAction.RemoveQuote -> composer.quote(null)
            AndroidUiAction.SystemPhotos -> composer.postFiles.pick(photos = true)
            is AndroidUiAction.SelectPhoto -> request { composer.postFiles.add(platform.invoke("pickRecentPhoto", action.id)) }
            is AndroidUiAction.SelectTimeline -> if (action.id != feed.home.timeline) {
                feed.home.select(action.id)
            }
            AndroidUiAction.LoadOlderPosts -> if (screen is AndroidScreen.Profile) feed.profileTimeline?.older() else feed.home.older()
            is AndroidUiAction.ProfileViewport -> feed.profileTimeline?.let { timeline ->
                if (overlay == "profile" && !timeline.loading && !timeline.error && timeline.viewport(action.ids, action.atTop)) {
                    feed.refreshActiveProfile(includeHead = false)
                }
            }
            AndroidUiAction.LoadOlderMessages -> if (channelId.isNotBlank()) app.scope.launch {
                app.repo.messages(channelId).loadOlder(navigation.thread?.let(PageScope::Replies) ?: PageScope.Main)
            }
            is AndroidUiAction.SelectPostVisibility -> composer.selectVisibility(action.id)
            is AndroidUiAction.SelectPostChannel -> composer.selectChannel(action.id)
            // 通話の操作は CallBinding で処理する。
            AndroidUiAction.MinimizeCall, AndroidUiAction.FloatCall, AndroidUiAction.Answer, AndroidUiAction.HangUp,
            AndroidUiAction.MuteCall, AndroidUiAction.SpeakerCall, AndroidUiAction.ToggleCamera, AndroidUiAction.SwitchCamera,
            AndroidUiAction.ExitVideoFullscreen, AndroidUiAction.DismissCameraError, is AndroidUiAction.SetCallQuality,
            is AndroidUiAction.WatchCallDiagnostics, is AndroidUiAction.InviteToCall, is AndroidUiAction.CancelCallInvite,
            AndroidUiAction.StartCall -> Unit
            AndroidUiAction.SignIn, AndroidUiAction.Back -> Unit
        }
    }

    fun insertText(screen: AndroidScreen, channelId: String, value: String) {
        val key = channelId + (navigation.thread?.let { ":$it" } ?: "")
        val draft = when (screen) {
            is AndroidScreen.EditEntry -> InputState(editDraft, selection = editSelection)
            is AndroidScreen.NewPost -> InputState(composer.postDraft, selection = composer.postSelection)
            is AndroidScreen.Post -> InputState(feed.replyDraft, selection = feed.replySelection)
            else -> outbox.draft(key)
        }
        val start = (draft.selection?.min ?: draft.text.length).coerceIn(0, draft.text.length)
        val end = (draft.selection?.max ?: draft.text.length).coerceIn(start, draft.text.length)
        val selection = draft.text.substring(start, end)
        val inserted = when {
            selection.isEmpty() -> value
            value.length > 4 && value.startsWith("**") && value.endsWith("**") -> "**$selection**"
            value.length > 2 && value.startsWith("*") && value.endsWith("*") -> "*$selection*"
            value.length > 2 && value.startsWith("`") && value.endsWith("`") -> "`$selection`"
            value.startsWith("\n> ") -> "\n" + selection.lineSequence().joinToString("\n") { "> $it" }
            else -> value
        }
        val text = draft.text.replaceRange(start, end, inserted)
        val cursor = TextRange(start + inserted.length)
        when (screen) {
            is AndroidScreen.EditEntry -> { editDraft = text; editSelection = cursor }
            is AndroidScreen.NewPost -> { composer.postDraft = text; composer.postSelection = cursor }
            is AndroidScreen.Post -> { feed.replyDraft = text; feed.selectReply(cursor) }
            else -> outbox.putDraft(key, draft.copy(text = text, selection = cursor))
        }
    }

    private fun inputTool(tool: InputTool, screen: AndroidScreen, channel: Row?, key: String, rows: List<Row>) {
        val channelId = channel?.text("id").orEmpty()
        if (tool == InputTool.Send && (screen is AndroidScreen.NewPost || screen is AndroidScreen.Conversation || screen is AndroidScreen.Thread)) {
            if (screen is AndroidScreen.NewPost) composer.send()
            else outbox.send(channelId, key, sensitiveChannel = channel?.flag("is_nsfw") == true)
            return
        }
        when (tool) {
            InputTool.Photos -> if ((screen is AndroidScreen.Conversation || screen is AndroidScreen.Thread) && channelId.isNotBlank()) {
                attachmentDrafts(key, channelId).pick(photos = true)
            }
            InputTool.Attach -> when (screen) {
                is AndroidScreen.NewPost -> {
                    photosOpen = !photosOpen
                    val ticket = ++photoRequest
                    val visit = feedScreenRevision
                    if (photosOpen) request {
                        val page = recentPostPhotos(platform) {
                            ticket == photoRequest && photosOpen && overlay == "new-post" && visit == feedScreenRevision &&
                                navigation.visible && platform.env.visible
                        } ?: return@request
                        photoBytes.clear()
                        photoBytes.putAll(page.bytes)
                        recent = page.rows
                    }
                }
                is AndroidScreen.Thread, is AndroidScreen.Conversation -> if (channelId.isNotBlank()) {
                    attachmentDrafts(key, channelId).pick()
                }
                else -> Unit
            }
            InputTool.Send -> if (!saving && platform.env.online) app.acceptFeedSend request@ {
                saving = true
                try {
                    when (screen) {
                        is AndroidScreen.Bubble -> bubble.edit("")
                        is AndroidScreen.EditEntry -> {
                            val action = editing ?: return@request
                            val post = editingPost
                            val text = editDraft
                            val visit = feedScreenRevision
                            if (text.isBlank()) return@request
                            if (post) feed.editPost(action.item.id, text)
                            else if (!messages.edit(channelId, action.item.id, rows, text)) return@request
                            if (editing === action && overlay == "edit-entry" && feedScreenRevision == visit && editDraft == text) {
                                finishEditing()
                            }
                            if (post) feed.refreshPost()
                        }
                        is AndroidScreen.Post -> feed.submitReply(screen.root.id)
                        else -> Unit
                    }
                } finally { saving = false }
            }
            InputTool.Emoji -> inputMenu = tool
        }
    }

    /** 本文のリンクと埋め込みカードから、アプリ内でチャンネル・メッセージへ移動する。 */
    fun openChannelLink(target: ChannelLinkTarget, parentId: String?, origin: NavigationHistory.Origin? = null) {
        overlay = null
        val next = parentId ?: target.threadId
        if (navigation.channelId == target.channelId) navigation.thread = next
        navigation.navigate(channelLinkDestination(target, next, kotlin.time.Clock.System.now().toEpochMilliseconds()),
            origin = origin)
    }

    fun finishEditing() {
        editing = null
        editDraft = ""
        editSelection = null
        overlay = returnOverlay
        returnOverlay = null
    }

    override fun request(block: suspend () -> Unit) {
        if (!platform.env.online) return
        app.scope.launch {
            try { block() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { app.toast = app.t("common.errors.network") }
        }
    }

    fun close() {
        previews.close()
        outbox.close()
        feed.close()
    }
}
