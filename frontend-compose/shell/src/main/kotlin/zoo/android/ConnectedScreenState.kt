package zoo.android

import android.util.Base64
import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
    override val attachments: AttachmentActions = platform.attachments(),
    startupHomeTimeline: String? = null,
) : SettingsWindow, EncryptionWindow, ChannelWindow, SettingsContent, ShareWindow, ConversationHost, MediaWindow, FeedWindow {
    override val previewsOpen get() = documentPreview != null || mediaPreview != null

    override fun performListAction(action: AndroidUiAction, screen: AndroidScreen, channel: Row?) =
        dispatch(action, screen, channel, emptyList(), null, null) {}

    override fun callSettings(fullScreenAllowed: Boolean?) = callCategory(app, phone.audioProcessing, fullScreenAllowed)

    override val pendingDmRows get() = pendingDms.values

    override val mediaOpen get() = mediaPreview != null

    val globalSearch = GlobalSearchController(app, searchScope, initiallyVisible = false)
    override val home = HomeTimeline(app, app.scope, startupHome = startupHome, deferNewNotes = true, startupTimeline = startupHomeTimeline)
    private var homeNeedsLiveRefresh = false

    private val postLiveRevision = kotlinx.coroutines.flow.MutableStateFlow(0)

    override suspend fun observeActivePost() {
        // Keep only the latest revision while the request is in flight.
        postLiveRevision.collect { reloadActivePost(revalidate = true) }
    }

    override fun homeInvalidated(reason: HomeLive.Refresh) {
        if (overlay == "post") {
            homeNeedsLiveRefresh = true
            if (reason == HomeLive.Refresh.Change) postLiveRevision.update { it + 1 }
        } else if (overlay == "profile") {
            homeNeedsLiveRefresh = true
            // 復帰時は ProfileEffects がアカウントと投稿を取得する。
            if (reason == HomeLive.Refresh.Resume) return
            profileAccountRevision++
            refreshActiveProfile()
        } else {
            // The initial socket update covers changes between the first GET and subscription.
            // HomeTimeline queues it behind an in-flight refresh.
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }

    override fun resumeHome() {
        if (homeNeedsLiveRefresh || (!home.updating && home.needsRefresh())) {
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }
    val forwardedMessages = createForwardedMessages(app)
    override val inbox = NotificationInboxBinding(app)
    private val instanceColors = mutableStateMapOf<String, Int?>().apply { putAll(startupInstanceColors) }

    private val checkedInstanceColors = mutableSetOf<String>()

    suspend fun loadInstanceColors(hosts: List<String>) {
        for (batch in hosts.filterNot(checkedInstanceColors::contains).chunked(12)) {
            val query = batch.joinToString(",").encodeURLParameter()
            val response = try {
                app.api.request("/api/activitypub/instance-colors?hosts=$query").jsonObject
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return
            }
            batch.filter(response::containsKey).forEach { host ->
                checkedInstanceColors.add(host)
                instanceColors[host] = response.text(host).removePrefix("#")
                    .takeIf { it.length == 6 }?.toIntOrNull(16)
            }
            try {
                platform.writeCache(instanceColorsCacheKey, JsonObject(instanceColors.mapNotNull { (host, rgb) ->
                    rgb?.let { host to JsonPrimitive(it) }
                }.toMap()).toString())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Keep the colors for this session if the disk cache is unavailable.
            }
        }
    }

    override val interaction = InteractionSettingsBinding(platform)
    val photoBytes = mutableStateMapOf<String, ByteArray>()
    private val channelFiles = mutableMapOf<String, AttachmentDrafts>()
    private val pendingEntries = PendingEntryMapper { row, users, files, allowPreview ->
        entry(row, users, files, allowPreview = allowPreview)
    }
    override val composer = PostComposer(app, platform, pendingEntries, home) { open ->
        overlay = if (open) "new-post" else null
    }
    override val outbox = ConversationOutbox(
        app, platform, navigation, pendingEntries, channelFiles, ::pendingDm, { loadThread(it) },
        startupChannelDrafts, startupSends, startupRecoveredSends, syncedChannelRows, currentJoinedChannels,
    )
    /** 暗号化した添付として上げる下書き（[channelFiles] のキー）。 */
    private val encryptedFileKeys = mutableSetOf<String>()

    /**
     * チャンネルの添付の下書きを返す。チャンネルの暗号化の状態が、下書きを作ったときと違えば（既存のチャンネルを
     * 暗号化に切り替えた、など）、作り直す（古い上げ方を使い続けないため）。
     */
    override fun attachmentDrafts(key: String, channelId: String): AttachmentDrafts {
        val encrypted = app.isEncryptedChannel(channelId)
        channelFiles[key]?.let { existing ->
            if ((key in encryptedFileKeys) == encrypted) return existing
            existing.close()
        }
        return channelAttachments(channelId).also {
            channelFiles[key] = it
            if (encrypted) encryptedFileKeys += key else encryptedFileKeys -= key
        }
    }

    /**
     * チャンネルの添付の下書き。暗号化チャンネルでは、端末で暗号化してから上げ、本文の `attachments` に入れる値を
     * `encrypted` に持つ（docs/e2ee.md の「暗号化した添付」。平文はサーバーにも S3 にも渡さない）。
     */
    private fun channelAttachments(channelId: String): AttachmentDrafts {
        val encryption = platform.messageEncryption
        val upload: (suspend (Row) -> Row)? = if (!app.isEncryptedChannel(channelId)) null else { file ->
            val cipher = checkNotNull(encryption) { "e2ee.sendUnavailable" }.attachmentCipher
            val bytes = Base64.decode(platform.invoke("fileRead", file.text("id")), Base64.DEFAULT)
            val info = uploadEncryptedAttachment(app.api, cipher, channelId, bytes,
                file.text("name").ifBlank { "attachment" },
                attachmentType(file.text("name"), file.text("type")) ?: "application/octet-stream")
            obj("id" to info.text("attachment_id"), "encrypted" to info)
        }
        return AttachmentDrafts(app, channelId, app.scope, upload).apply { enabled = true }
    }

    /**
     * 暗号化した添付を取得して復号し、開くか保存する。[preview] で PDF・HTML ならアプリ内のビューアー、それ以外は Android の対応ビューアーで開く（ハッシュが合わなければ開かない）。平文の添付ならサーバーが
     * 拒否する種類は、取得も保存もしない（Web の `receivedAttachmentView`）。
     */
    /** 開いた暗号化添付の平文（メモリだけ。この画面の状態といっしょに、ログアウト・アカウント切替で捨てる。#945）。 */
    private val decryptedAttachments = zoo.DecryptedAttachmentCache()

    private fun openEncryptedAttachment(raw: String, preview: Boolean) {
        openEncryptedFile(app, platform, this, decryptedAttachments, raw, preview)
    }

    override var feedScreenRevision by mutableIntStateOf(0)
        private set
    private var currentOverlay by mutableStateOf<String?>(null)
    override var overlay: String?
        get() = currentOverlay
        set(value) {
            if (currentOverlay != value) {
                feedScreenRevision++
                confirmingEncryptDm = null
                memberToRemove = null
                leaveTarget = null
            }
            currentOverlay = value
        }
    var memberReturnOverlay: String? = "channel-settings"
        private set
    override var inputMenu by mutableStateOf<InputTool?>(null)
    override var memberToRemove by mutableStateOf<SelectionItem?>(null)
    private val channelPins = ChannelPins(app, platform)
    override val pins get() = channelPins.ids
    private data class DmSelection(val members: Set<String>, val encrypted: Boolean)
    private val pendingDms = mutableStateMapOf<DmSelection, Row>()

    /** DM を作る（あれば返る）か開く。一覧に届くまでの間も、同じ宛先なら同じ DM を使う。 */
    private suspend fun openDm(selection: DmSelection, expectedEncryptedId: String? = null) {
        // 作成を待つ間に別の画面へ移っていたら、DM の登録だけして移動しない（あとから選んだ画面を優先する）。
        val startedAt = listVisit()
        clearSyncedDms(app.repo.channels.rows.value, app.repo.members.rows.value)
        val cached = if (selection.members.size == 1 && !selection.encrypted) {
            pendingDms[DmSelection(selection.members, true)] ?: pendingDms[selection]
        } else {
            pendingDms[selection]
        }
        val channel = cached?.takeIf { expectedEncryptedId == null || it.text("id") == expectedEncryptedId && it.flag("encrypted") }
            ?: app.createDm(selection.members, selection.encrypted, expectedEncryptedId).also {
                // 一覧に届く前に開いた DM でも、下書きを端末に保存しない（開く前に登録する）。
                it.text("id").takeIf(String::isNotBlank)?.let(outbox::markPrivate)
                if (selection.members.size == 1 && it.flag("encrypted")) {
                    pendingDms.remove(DmSelection(selection.members, false))
                    pendingDms[DmSelection(selection.members, true)] = it
                } else {
                    pendingDms[selection] = it
                }
            }
        if (listVisit() != startedAt) return
        overlay = null
        navigation.navigate("/channels/${channel.text("id").encodeURLParameter()}")
    }

    /** サイドバーの「自分（メモ）」から、自分自身との DM を作って開く。 */
    private fun openSelfDm() {
        if (saving) return
        request {
            saving = true
            try { openDm(DmSelection(setOf(app.config.userId), false)) } finally { saving = false }
        }
    }

    fun pendingDm(id: String?): Row? = pendingDms.values.firstOrNull { it.text("id") == id }

    fun clearSyncedDms(channels: List<Row>, memberships: List<Row>) {
        if (pendingDms.isEmpty()) return
        val joined = memberships.asSequence().filter { it.text("user_id") == app.config.userId }
            .map { it.text("channel_id") }.toSet()
        val synced = channels.asSequence().filter { it.text("id") in joined }.associateBy { it.text("id") }
        pendingDms.entries.removeAll { (_, row) ->
            val current = synced[row.text("id")]
            current != null && (!row.flag("encrypted") || current.flag("encrypted"))
        }
    }
    override var dmTargets by mutableStateOf<Set<String>>(emptySet())
        private set
    override var encryptedDm by mutableStateOf(false)

    override var confirmingEncryptDm by mutableStateOf<DmConfirmation?>(null)

    override fun dmEncryptionOption(users: Map<String, Row>): Boolean? =
        encryptedDm.takeIf { dmTargets.all { id -> id == app.config.userId || users[id]?.flag("is_bot") == false } }

    override fun canEncryptDm(channel: Row, members: List<Row>, users: Map<String, Row>): Boolean {
        if (!channel.isDmChannel() || channel.indicatesEncryption() || channel.present("archive_at")) return false
        val me = app.config.userId
        val peer = channel.text("channel_name").directDmPeer(me)
        if (peer != null) return peer == me || users[peer]?.flag("is_bot") == false
        val others = members.map { it.text("user_id") }.filterNot { it == me }
        return others.isNotEmpty() && others.all { users[it]?.flag("is_bot") == false }
    }

    override fun selectedEncryptedDmId(channels: List<Row>): String? = dmTargets.singleOrNull()?.let {
        // 履歴だけの保留は平文送信を止めるが、作成画面から同じ DM を開き直すことは許す。
        encryptedDmsByPeer(channels + pendingDms.values, app.config.userId)[it]
    }

    /** 作成は選択した相手、会話設定からの切り替えは確認時の ID に固定する。 */
    override fun confirmEncryptDm() {
        val confirmation = confirmingEncryptDm ?: return
        if (saving) return
        if (!platform.env.online) {
            app.toast = app.t("common.errors.network")
            return
        }
        confirmingEncryptDm = null
        val visit = listVisit()
        request {
            saving = true
            try {
                when (confirmation) {
                    is DmConfirmation.Create -> openDm(DmSelection(confirmation.targets, true))
                    is DmConfirmation.Existing -> {
                        if (overlay != "channel-settings" || navigation.channelId != confirmation.id) return@request
                        try {
                            app.encryptDm(confirmation.id)
                        } catch (failure: ApiException) {
                            val blocker = failure.body?.array("blockers")?.firstOrNull()?.jsonPrimitive?.content
                            app.toast = when {
                                failure.body?.text("code") == "E2EE_DISABLED" -> app.t("e2ee.errors.disabled")
                                blocker in setOf("apps", "webhooks", "encrypted_dm") -> app.t("e2ee.convert.blockers.$blocker")
                                blocker == "channel_notes" -> app.t("notes.tab") + " — " + app.t("common.errors.conflict")
                                failure.status == 409 -> app.t("common.errors.conflict")
                                failure.status == 403 -> app.t("common.errors.forbidden")
                                else -> throw failure
                            }
                            return@request
                        }
                        if (visit == listVisit() && overlay == "channel-settings" && navigation.channelId == confirmation.id) {
                            overlay = null
                            app.toast = app.t("e2ee.convert.success")
                        }
                    }
                }
            } finally { saving = false }
        }
    }
    override var threadDetails by mutableStateOf<Row>(obj())
        private set
    override var forwardingId by mutableStateOf<String?>(null)
    override var editing by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
        private set
    override var mediaPreview by mutableStateOf<TimelineMediaSelection?>(null)
    /** アプリ内で開いている PDF・HTML。 */
    private var previewSource by mutableStateOf<DocumentSource?>(null)
    /** 開いている PDF・HTML。復号中のものを閉じる・置き換えるときは、その取得を取り消す。 */
    override var documentPreview: DocumentSource?
        get() = previewSource
        set(value) {
            (previewSource as? DocumentSource.Decrypting)?.takeIf { it !== value }?.job?.cancel()
            previewSource = value
        }
    fun openContentLink(link: ContentAppLink, zap: ZapPresentation) {
        fun dismissOverlays() {
            zap.close()
            closePreviews()
        }
        when (link) {
            is ContentAppLink.Browser -> return platform.openInBrowser(android.net.Uri.parse(link.url))
            is ContentAppLink.Post -> {
                dismissOverlays()
                openPost(link.id)
            }
            is ContentAppLink.Channel -> {
                dismissOverlays()
                openChannelLink(link.target, null)
            }
        }
    }

    fun openedFromNotification() {
        if (overlay == "navigation-tabs") overlay = null
        closePreviews()
    }

    /** 通知や共有先の画面を覆わないように、動画の再開と PDF の復号を止める。 */
    override fun closePreviews() {
        mediaPreview = null
        documentPreview = null
    }

    fun closeDeniedConversation() {
        closePreviews()
        forwardingId = null
        confirmingEntry = null
        attachmentAction = null
        memberToRemove = null
        leaveTarget = null
        confirmingEncryptDm = null
        inputMenu = null
        if (editing != null) finishEditing()
        overlay = null
    }
    override var confirmingEntry by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
    override var editingPost = false
        private set
    private var returnOverlay: String? = null
    private val feedBackStack = ArrayDeque<FeedOrigin>()
    val returnsToBaseScreen: Boolean
        get() = when (val origin = feedBackStack.lastOrNull()) {
            null -> true
            is FeedOrigin.Surface -> origin.overlay == null
            else -> false
        }
    override var postRevision by mutableIntStateOf(0)
        private set
    private var postDetailRevision by mutableIntStateOf(-1)
    private var openedQuoteSourceId: String? = null
    private var quoteDetailReadOnly by mutableStateOf(false)
    private var confirmedQuoteSourceId: String? = null
    private var directPostDenied = false
    override val postPending: Boolean get() = postDetailRevision != postRevision
    override var postReloadRequest by mutableIntStateOf(0)
        private set
    override var postLoadFailed by mutableStateOf(false)
        private set
    override var editSelection by mutableStateOf<TextRange?>(null)
        private set
    override var replyLastSend by mutableStateOf<String?>(null)
    override var replyFocusRequest by mutableIntStateOf(0)
        private set
    override var replySelection by mutableStateOf<TextRange?>(null)
        private set
    override var editDraft by mutableStateOf("")
        private set
    override var openedPostId by mutableStateOf<String?>(null)
        private set
    var people by mutableStateOf<List<Row>>(emptyList())
        private set
    override var profile by mutableStateOf<Row>(obj())
        private set
    override var profileTimeline by mutableStateOf<HomeTimeline?>(null)
        private set
    override var profileAccountLoadFailed by mutableStateOf(false)
        private set
    private var profileAccountRevision by mutableIntStateOf(0)
    override var profileAccountRetry by mutableIntStateOf(0)
        private set
    override var profileReloadRequest by mutableIntStateOf(0)
        private set
    private val followStates = mutableStateMapOf<String, FollowState>()
    private val followRevisions = mutableMapOf<String, Int>()
    private val pendingFollows = mutableStateMapOf<String, Boolean>()
    override val followBusy get() = profile.text("id") in pendingFollows
    override val followResponses = mutableStateMapOf<String, FollowResponse>()
    override val followState: FollowState? get() = followStates[profile.text("id")]
    override var query by mutableStateOf("")
    private val searchControls = SearchControls(globalSearch)
    val searchText get() = searchControls.text
    val searchDirectory get() = searchControls.directory
    private var peopleTerm by mutableStateOf("")
    private val reply = ReplyDraft()
    override var replyDraft: String
        get() = reply.value
        set(value) { reply.value = value }
    private var photoRequest = 0
    override val bubble = BubbleController(app)
    val joinedThreads get() = app.joinedThreads
    val typing = TypingPresence({ path, method, body -> app.api.request(path, method, body) }, platform.uuid())

    /** [typing] に渡す、会話・スレッドの下書きの本文（スナップショットの読み取り）。 */
    fun draftText(key: String): String = outbox.draft(key).text

    override var leaveTarget by mutableStateOf<Pair<String, String?>?>(null)
    override var photosOpen by mutableStateOf(false)
    override var recent by mutableStateOf<List<RecentPhoto>>(emptyList())
    override var postDetail by mutableStateOf<List<Row>>(emptyList())
    override var saving by mutableStateOf(false)
        private set
    override var channelSaveError by mutableStateOf<String?>(null)
    override var channelName by mutableStateOf("")
    override var channelDescription by mutableStateOf("")
    override var channelPrivate by mutableStateOf(false)
        private set
    override var channelSensitive by mutableStateOf(false)
        private set
    override var channelEncrypted by mutableStateOf(false)
        private set

    /** Serializes notification-level PATCHes per channel so the last selection is saved last. */
    private val notificationLevelLocks = mutableMapOf<String, Mutex>()
    var linkEmojiDemandCount by mutableIntStateOf(0)
        private set

    var linkEmojiDemandVersion by mutableLongStateOf(0L)
        private set

    fun setLinkEmojiDemand(active: Boolean) {
        linkEmojiDemandCount += if (active) 1 else -1
        if (active) linkEmojiDemandVersion++
    }

    override val workspaceEmojiIndex by derivedStateOf {
        workspaceEmojiImages(app.config.apiBaseUrl, app.workspaceEmojis)
    }

    fun entry(
        row: Row, users: Map<String, Row>, attachments: List<Row> = emptyList(),
        reactions: List<Row> = emptyList(), writable: Boolean = false,
        allowPreview: Boolean = true,
    ): TimelineItem {
        val mapper = TimelineEntryMapper(
            app.config.apiBaseUrl, app.config.userId, platform::time, platform::day, workspaceEmojiIndex, instanceColors,
            mediaName,
        )
        val entry = mapper.entry(row, users, attachments, reactions, writable, allowPreview, app.t("sync.user"), parentDisplay = ::knownParentDisplay)
        rememberEntry(PreparedEntry(row, entry))
        return withOperationStatus(entry)
    }

    override fun rememberEntry(entry: PreparedEntry) {
        app.noteUnknownEmojis(entry.emojiNames)
        entry.preview?.let(searchPreviewLinks::remember)
    }

    fun postDetailEntries(users: Map<String, Row>): List<TimelineItem> = postDetail.map { row ->
        val item = entry(row, users)
        if (quoteDetailReadOnly) item.copy(canReact = false, canRepost = false, canQuoteRenote = false, readOnlyPost = true)
        else item
    }

    fun postOriginalUrl(): String? {
        val id = openedPostId ?: return null
        if (overlay != "post") return null
        return postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id && it.flag("remote") }
            ?.let { publicUrl(id)?.toString() }
            ?: "/home/posts/${id.encodeURLParameter()}"
    }

    private val operationStates = mutableStateMapOf<Pair<String, EntryOperation>, EntryOperationStatus>()

    fun feedOptions() = FeedOptions(instanceColors.toMap(), operationStates.toMap(), quoteDetailReadOnly)

    fun operationStatus(action: AndroidUiAction.ActOnEntry) = operationStates[action.item.id to action.operation]

    // 一覧の行ごとに全投稿を探索しない。表示中の投稿に次いで、開いた詳細のキャッシュを使う。
    private val postDisplays by derivedStateOf {
        postInteractionIndex(home.posts, profileTimeline?.posts.orEmpty(), postDetail)
    }

    private fun knownParentDisplay(id: String): Row? {
        val cached = app.cachedHomeDetail("post:$id").firstNotNullOfOrNull { row ->
            val post = row.nested("post").ifEmpty { row }
            if (post.text("id") == id) row.nested("display").ifEmpty { post } else null
        }
        val current = postDisplays[id] ?: return cached
        return if (cached == null) current else JsonObject(cached + current)
    }

    private fun operationStatuses(id: String) = buildMap {
        for (operation in listOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.Delete)) {
            operationStates[id to operation]?.let { put(operation, it) }
        }
    }

    fun withOperationStatuses(entries: List<TimelineItem>): List<TimelineItem> =
        if (operationStates.isEmpty()) entries else entries.map(::withOperationStatus)

    fun withOperationStatus(entry: TimelineItem): TimelineItem {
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
        val selectedReaction = action.item.reactions.firstOrNull {
            it.selected && it.value == action.value &&
                (action.reactionImageId == null || it.imageId == action.reactionImageId)
        }
        val remove = action.removeReaction ?: (selectedReaction != null)
        if (post) app.api.request("/api/activitypub/reactions", if (remove) "DELETE" else "POST",
            obj("post_id" to action.item.id, "reaction" to action.value,
                "emoji_id" to (action.reactionImageId ?: selectedReaction?.imageId)))
        else {
            val path = "/api/messages/${action.item.id.encodeURLParameter()}/reactions"
            if (remove) app.api.request("$path?emoji=${action.value.encodeURLParameter()}", "DELETE")
            else app.api.request(path, "POST", obj("emoji" to action.value))
        }
        if (post) {
            updatePostDisplay(action.item.id) { display ->
                updatedReactionDisplay(display, action, remove)
            }
            refreshPost()
        }
    }

    // 書き込み応答には件数がない。通常の再同期まで、同じ投稿の一覧・詳細の既知状態を揃える。
    private fun updatePostDisplay(id: String, change: (Row) -> Row) {
        fun update(row: Row): Row {
            val post = row.nested("post").ifEmpty { row }
            if (post.text("id") != id) return row
            val field = when {
                row.present("display") -> "display"
                row.present("post") -> "post"
                else -> null
            }
            val display = field?.let { row.nested(it) } ?: row
            val updated = JsonObject(display + change(display))
            return if (field == null) updated else JsonObject(row + (field to updated))
        }
        home.updatePostDisplay(::update)
        profileTimeline?.updatePostDisplay(::update)
        postDetail = postDetail.map(::update)
        val cached = app.cachedHomeDetail("post:$id")
        if (cached.isNotEmpty()) app.cacheHomeDetail("post:$id", cached.map(::update))
    }

    private fun updatedReactionDisplay(display: Row, action: AndroidUiAction.ActOnEntry, remove: Boolean): Row {
        val reactions = display.array("reactions").rows()
        var matched = false
        val next = reactions.mapNotNull { badge ->
            val same = badge.text("reaction") == action.value && (action.reactionImageId == null ||
                badge.nested("emoji").text("image_id") == action.reactionImageId)
            if (same) matched = true
            // チャンネル連携では複数の絵文字を選択できる。通常の APub 投稿は一人一つ。
            val selected = if (same) !remove else badge.flag("selected") && (remove || action.item.postHeader?.channel != null)
            if (selected == badge.flag("selected")) return@mapNotNull badge
            val count = (badge.text("count").toLongOrNull() ?: 0) + if (selected) 1 else -1
            if (count <= 0) null else JsonObject(badge + obj("count" to count, "selected" to selected))
        }.toMutableList()
        if (!matched && !remove) next.add(obj("reaction" to action.value, "count" to 1, "selected" to true,
            "emoji" to action.reactionImageId?.let { obj("image_id" to it) }))
        // リモートの合計には、絵文字別の内訳を取得できないいいねも含まれる。
        val before = reactions.sumOf { it.text("count").toLongOrNull() ?: 0L }
        val delta = next.sumOf { it.text("count").toLongOrNull() ?: 0L } - before
        val likes = display.text("likes").toLongOrNull() ?: before
        return obj("reactions" to JsonArray(next), "likes" to (likes + delta).coerceAtLeast(0L))
    }

    suspend fun replayReaction(reaction: StartupAction.Reaction) {
        val key = reaction.action.item.id to EntryOperation.React
        snapshotFlow { operationStates[key] != EntryOperationStatus.Sending && platform.env.online }.first { it }
        changeReaction(reaction.action, reaction.post)?.join()
    }

    private fun showPostForInteraction(id: String) {
        val alreadyOpen = overlay == "post" && openedPostId == id
        if (!alreadyOpen) openPost(id)
        when {
            !platform.env.online -> app.showToast(app.t("offline.bannerTitle"))
            alreadyOpen && postPending && !postLoadFailed -> app.showToast(app.t("common.loading"))
            alreadyOpen -> app.toast = app.t("common.errors.network")
        }
    }

    private fun runEntryAction(action: AndroidUiAction.ActOnEntry, post: Boolean, encrypted: Boolean) {
        if (overlay == "post" && quoteDetailReadOnly && action.item.id == openedPostId &&
            action.operation in setOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.QuoteRenote)
        ) return
        val id = action.item.id.encodeURLParameter()
        val path = if (post) "/api/home/$id" else "/api/messages/$id"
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
                else changeEntry(action) {
                    app.api.request("/api/activitypub/reposts", if (reposted) "DELETE" else "POST",
                        obj("post_id" to action.item.id))
                    updatePostDisplay(action.item.id) { display ->
                        val count = (display.text("reposts").toLongOrNull() ?: 0) + if (reposted) -1 else 1
                        obj("reposted" to !reposted, "reposts" to count.coerceAtLeast(0))
                    }
                    refreshPost()
                }
            }
            EntryOperation.Attachment -> attachmentAction = action
            EntryOperation.AttachmentPreview -> openAttachment(action, preview = true)
            EntryOperation.Link -> if (!encrypted && publicUrl(action.value) != null) platform.action("open:${action.value}")
            EntryOperation.Media -> if (!encrypted) {
                val media = if (action.quotedMedia) action.item.quote?.media.orEmpty() else action.item.media
                selectMediaPreview(media, action.value)?.let {
                    mediaPreview = it
                }
            }
            EntryOperation.Quote -> action.item.quote?.let { quote ->
                val postId = quote.postId
                if (postId != null) openPost(postId, quoteSourceId = action.item.id)
                else if (quote.canOpen) platform.action("open:${quote.uri}")
            }
        }
    }

    var attachmentAction by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)

    fun downloadAttachment() {
        val action = attachmentAction ?: return
        attachmentAction = null
        openAttachment(action, preview = false)
    }

    private fun openAttachment(action: AndroidUiAction.ActOnEntry, preview: Boolean) {
        action.item.encryptedFiles[action.value]?.let { openEncryptedAttachment(it, preview); return }
        val name = action.item.attachments.firstOrNull { it.first == action.value }?.second ?: return
        val type = action.item.attachmentTypes[action.value].orEmpty()
        if (preview && isHtmlAttachment(name, type)) {
            if ((action.item.attachmentSizes[action.value]?.toLongOrNull() ?: 0) > MaxHtmlBytes) {
                app.toast = app.t("attachments.previewLimit")
            } else {
                documentPreview = DocumentSource.Signed(action.value, name, type)
            }
            return
        }
        if (preview && (isPdfAttachment(name) || action.value in action.item.pdfAttachments)) {
            documentPreview = DocumentSource.Signed(action.value, name)
            return
        }
        fetchAttachment(action.value, name, type, preview)
    }

    /**
     * アプリ内のビューアーが接続先（VPN の中のストレージなど、公開の HTTPS でないもの）を断った PDF を、
     * ほかの添付と同じ経路（署名付き URL から取得して、対応するアプリに渡す）で開く。
     */
    override fun openPdfExternally(source: DocumentSource.Signed) {
        if (documentPreview === source) documentPreview = null
        fetchAttachment(source.attachmentId, source.name, "application/pdf", preview = true)
    }

    private fun fetchAttachment(id: String, name: String, declared: String, preview: Boolean) {
        app.scope.launch {
            try {
                val bytes = app.api.getBytes(app.attachmentLinks.get(id))
                if (preview) {
                    attachments.previewFile(bytes, name, attachmentViewerType(name, declared))
                } else {
                    attachments.saveFile(bytes, name, attachmentType(name, declared) ?: "application/octet-stream")
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                app.toast = app.t(if (preview) "attachments.loadError" else "attachments.downloadError")
            }
        }
    }

    override fun confirmDelete(post: Boolean) {
        val action = confirmingEntry?.takeIf { it.operation == EntryOperation.Delete && it.item.editable } ?: return
        val deletedChannelId = navigation.channelId
        changeEntry(action) {
            val endpoint = if (post) "home" else "messages"
            app.api.request("/api/$endpoint/${action.item.id.encodeURLParameter()}", "DELETE")
            if (confirmingEntry == action) confirmingEntry = null
            if (!post) {
                forwardedMessages.invalidate(action.item.id)
                searchPreviewLinks.removeMessage(action.item.id)
                deletedChannelId?.let { globalSearch.removeDeletedMessage(it, action.item.id) }
            }
            if (post) {
                val deletedId = action.item.id
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.post(deletedId)))
                discardPost(deletedId)
                if (openedPostId == deletedId) {
                    if (overlay == "post") closePost() else clearPost()
                }
                refreshPost()
            } else if (navigation.thread == action.item.id) navigation.thread = null
        }
    }

    private fun discardPost(id: String) {
        postRevision++
        mediaPreview = null
        home.remove(id)
        app.activityPubNotifications.discardPost(id)
        updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Post && it.id == id } }
        profileTimeline?.remove(id)
        postDetail = postDetail.mapNotNull { it.withoutUnavailableHomePost(id) }
    }

    override fun refreshActiveProfile(includeHead: Boolean) {
        if (overlay != "profile" || !platform.env.online || !platform.env.visible) return
        val timeline = profileTimeline ?: return
        timeline.requestProfileRefresh(includeHead)
    }

    private fun setProfileTimeline(id: String?) {
        profileTimeline?.close()
        profileTimeline = id?.let { HomeTimeline(app, app.scope, actorId = it).apply { restoreCachedWindow() } }
    }

    private var restoredFeedRevision by mutableIntStateOf(-1)
    override val feedDisplayReady: Boolean get() = restoredFeedRevision == feedScreenRevision

    override suspend fun restoreFeedDisplay() {
        val revision = feedScreenRevision
        if (feedDisplayReady) return
        val content = postRevision
        when (overlay) {
            "profile" -> {
                val id = profile.text("id")
                val cached = app.platform.readActivityPubDisplay(ActivityPubDisplay.profile(id))
                if (revision != feedScreenRevision) return
                if (cached.text("id") == id) {
                    profile = JsonObject(profile + cached)
                }
                profileTimeline?.restoreProfileDisplay()
            }
            "post" -> {
                val id = openedPostId ?: return
                // The thread key represents a successful direct read, even
                // when the current entry point is a quote.
                val saved = app.platform.readActivityPubDisplay(ActivityPubDisplay.thread(id)).array("posts").rows()
                if (revision != feedScreenRevision) return
                if (postRevision == content && !directPostDenied && saved.any { it.postId() == id }) {
                    val known = postDetail.firstOrNull { it.postId() == id }
                    confirmedQuoteSourceId = null
                    postDetail = when {
                        openedQuoteSourceId != null -> saved
                        known == null || postDetail.size > 1 -> postDetail.ifEmpty { saved }
                        else -> mergeKnownPost(known, id, saved)
                    }
                }
            }
            else -> return
        }
        if (revision == feedScreenRevision) restoredFeedRevision = revision
    }

    private fun Row.postId() = nested("post").ifEmpty { this }.text("id")

    private fun quoteDetailKey(source: String, id: String) = "quote:${source.length}:$source$id"

    private fun mergeKnownPost(known: Row, id: String, cached: List<Row>): List<Row> {
        val root = cached.firstOrNull { it.postId() == id }
        val post = known.nested("post").ifEmpty { known }
        val enriched = root?.let { JsonObject(it.nested("post").ifEmpty { it } + post) } ?: post
        return listOf(enriched) + cached.filterNot { it === root }
    }

    private suspend fun refreshOpenPost(id: String) {
        val revision = postRevision
        val screen = feedScreenRevision
        fun isCurrent() = overlay == "post" && openedPostId == id &&
            postRevision == revision && feedScreenRevision == screen
        val quoteSourceId = openedQuoteSourceId
        val diskGeneration = app.platform.activityPubDisplayGeneration()
        if (!isCurrent()) return
        val detail = try {
            app.readActivityPub("/api/home/${id.encodeURLParameter()}/thread", diskGeneration).rows()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiException) {
            if (failure.status !in listOf(403, 404, 410)) throw failure
            if (!isCurrent()) return
            // Some originals are visible only through the quote. Revalidate the
            // source and use only the embedded post that the server still returns.
            val quoted = if (failure.status == 404 && quoteSourceId != null) {
                // Keep only a body already confirmed via this same source while checking it again.
                directPostDenied = true
                if (confirmedQuoteSourceId != quoteSourceId) postDetail = emptyList()
                quoteDetailReadOnly = true
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.thread(id)))
                if (!isCurrent()) return
                app.removeCachedHomeDetail("post:$id")
                try {
                    val row = app.api.request("/api/home/${quoteSourceId.encodeURLParameter()}").jsonObject
                    val post = row.nested("post").ifEmpty { row }
                    post.nested("quote").nested("post").takeIf {
                        post.text("id") == quoteSourceId && it.text("id") == id
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (sourceFailure: Exception) {
                    if (isCurrent()) {
                        postDetail = emptyList()
                        confirmedQuoteSourceId = null
                        app.removeCachedHomeDetail(quoteDetailKey(quoteSourceId, id))
                    }
                    if (sourceFailure !is ApiException || sourceFailure.status !in setOf(403, 404)) throw sourceFailure
                    null
                }
            } else null
            if (isCurrent()) {
                if (quoted == null) {
                    postDetail = emptyList()
                    confirmedQuoteSourceId = null
                    quoteSourceId?.let { app.removeCachedHomeDetail(quoteDetailKey(it, id)) }
                    closeUnavailablePost(id, screen, failure.status)
                } else {
                    quoteDetailReadOnly = true
                    confirmedQuoteSourceId = quoteSourceId
                    postDetail = listOf(obj("post" to quoted))
                    app.cacheHomeDetail(quoteDetailKey(requireNotNull(quoteSourceId), id), postDetail)
                    postDetailRevision = revision
                }
            }
            return
        }
        if (isCurrent()) {
            if (detail.none { it.postId() == id }) {
                closeUnavailablePost(id, screen)
            } else {
                quoteDetailReadOnly = false
                confirmedQuoteSourceId = null
                directPostDenied = false
                postDetail = detail
                app.cacheHomeDetail("post:$id", detail)
                postDetailRevision = revision
                val rows = ActivityPubDisplay.rows(detail, 1_000)
                // Detail page membership can change without a post being deleted.
                // A missing reply alone is not proof of a 404.
                if (rows.rows().any { it.postId() == id }) {
                    app.platform.saveActivityPubDisplay(ActivityPubDisplay.thread(id), obj("posts" to rows), diskGeneration)
                } else {
                    app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.thread(id)), diskGeneration)
                }
            }
        }
    }

    private suspend fun closeUnavailablePost(id: String, screen: Int, status: Int? = null) {
        app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.post(id)))
        app.toast = app.t(when (status) {
            403 -> "common.errors.forbidden"
            404 -> "common.errors.notFound"
            else -> "home.postUnavailable"
        })
        discardPost(id)
        if (overlay == "post" && openedPostId == id && feedScreenRevision == screen) closePost()
        if (platform.env.path == "/home") home.refresh(retain = true)
    }

    suspend fun reloadActivePost(revalidate: Boolean = false) {
        val id = openedPostId ?: return
        if (overlay != "post" || !revalidate && postDetailRevision == postRevision) return
        val screen = feedScreenRevision
        val content = postRevision
        postLoadFailed = false
        try {
            refreshOpenPost(id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (overlay == "post" && openedPostId == id && feedScreenRevision == screen &&
                postRevision == content) postLoadFailed = true
        }
    }

    private fun refreshPost() {
        postRevision++
        home.refresh(retain = true)
    }

    private suspend fun revalidateAfterUnfollow() {
        app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.audience))
        postRevision++
        profileTimeline?.let { timeline ->
            timeline.discardWindow()
            setProfileTimeline(profile.text("id"))
        }
        postDetail = emptyList()
        postDetailRevision = -1
        mediaPreview = null
        if (overlay == "profile" || overlay == "post") confirmingEntry = null
        home.reloadAfterAudienceChange()
    }

    suspend fun searchPeople(term: String) {
        val visit = listVisit()
        val result = if (term.isBlank()) emptyList()
        else app.api.request("/api/activitypub/search?q=${term.encodeURLParameter()}").rows()
        kotlinx.coroutines.currentCoroutineContext().ensureActive()
        if (visit == listVisit() && overlay == "people" && query == term) {
            peopleTerm = term
            people = result
        }
    }

    private fun openProfile(person: Row) {
        val id = person.text("id")
        val source = overlay
        if (id.isBlank() || (source == "profile" && profile.text("id") == id)) return
        rememberFeedOrigin(source)
        clearPost()
        profile = person
        profileAccountLoadFailed = false
        setProfileTimeline(id)
        overlay = "profile"
        feedScreenRevision++
    }

    override suspend fun observeProfileAccount() {
        if (overlay != "profile") return
        val initial = profileAccountRevision
        // 初回取得中の通知も取りこぼさず、応答を反映してから最新の通知を一度だけ処理する。
        snapshotFlow { profileAccountRevision }.collect { revision ->
            reloadProfileAccount()
            // 初回の直後はすぐに追従し、以降のライブ更新は Web と同じく 30 秒単位にまとめる。
            if (revision != initial) delay(30_000)
        }
    }

    private suspend fun reloadProfileAccount() {
        if (overlay != "profile") return
        val person = profile
        val id = person.text("id")
        val screen = feedScreenRevision
        val followRevision = followRevisions[id]
        val diskGeneration = app.platform.activityPubDisplayGeneration()
        fun isCurrent() = overlay == "profile" && feedScreenRevision == screen && profile.text("id") == id
        if (!isCurrent()) return
        profileAccountLoadFailed = false
        val account = try {
            app.readActivityPub("/api/activitypub/accounts?actor=${id.encodeURLParameter()}", diskGeneration).jsonObject
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: Exception) {
            if (failure is ApiException && failure.status in setOf(403, 404, 410) && isCurrent()) {
                app.platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.actor(id)))
                if (!isCurrent()) return
                followStates.remove(id)
                updateFeedHistory { item -> item.takeUnless { it is FeedOrigin.Profile && it.account.text("id") == id } }
                if (isCurrent()) {
                    profile = obj()
                    profileTimeline?.discardWindow()
                    closeProfile()
                    app.toast = app.t("common.errors.notFound")
                }
            } else if (isCurrent()) {
                profileAccountLoadFailed = true
            }
            return
        }
        if (!isCurrent()) return
        if (account.text("id").let { it.isNotEmpty() && it != id }) {
            profileAccountLoadFailed = true
            return
        }
        profile = JsonObject(person + account)
        // The account endpoint owns profile text; don't persist an optimistic follow action.
        val display = JsonObject((account - "following") + ("id" to JsonPrimitive(id)))
        app.platform.saveActivityPubDisplay(ActivityPubDisplay.profile(id), display, diskGeneration)
        if (!isCurrent()) return
        if (id !in pendingFollows && followRevisions[id] == followRevision) {
            if (!profile.flag("remote") || id == app.config.userId) followStates.remove(id)
            else followStates[id] = when {
                !account.present("following") -> FollowState.Follow
                account.flag("following") -> FollowState.Unfollow
                else -> FollowState.CancelRequest
            }
        }
    }

    fun closeProfile() {
        restoreFeedOrigin()
    }

    private fun toggleProfileFollow() {
        val id = profile.text("id")
        val state = followStates[id] ?: return
        if (!platform.env.online || id in pendingFollows) return
        pendingFollows[id] = true
        val actor = profile.text("actor_id").ifBlank { id }
        val revision = (followRevisions[id] ?: 0) + 1
        followRevisions[id] = revision
        request {
            try {
                if (state == FollowState.Follow) {
                    app.api.request("/api/activitypub/follows", "POST", obj("actor" to actor))
                    followStates[id] = updateFollowState(actor)
                } else {
                    app.api.request("/api/activitypub/follows", "DELETE", obj("actor" to actor))
                    followStates[id] = FollowState.Follow
                    revalidateAfterUnfollow()
                }
            } finally {
                pendingFollows.remove(id)
                followRevisions[id] = revision + 1
            }
        }
    }

    private suspend fun updateFollowState(actor: String): FollowState {
        val follows = app.api.request("/api/activitypub/follows").rows()
        val followed = follows.firstOrNull { it.text("actor_id") == actor && it.text("direction") == "outgoing" }
        return when {
            followed == null -> FollowState.Follow
            followed.flag("accepted") -> FollowState.Unfollow
            else -> FollowState.CancelRequest
        }
    }

    fun input(
        key: String, canPost: Boolean, candidates: MentionCandidates? = null, sensitiveChannel: Boolean = false,
        notices: List<String> = emptyList(), typing: String? = null,
    ): TimelineInput = object : TimelineInput {
        override val lastSend by derivedStateOf { outbox.draft(key).lastSend }

        override fun current() = composerState(key, canPost, sensitiveChannel).copy(
            mentionCandidates = candidates, notices = notices, typing = typing,
            draftKey = key,
        )
    }

    private fun composerState(key: String, canPost: Boolean, sensitiveChannel: Boolean): InputState {
        val draft = outbox.draft(key)
        val files = channelFiles[key]
        return draft.copy(
            canSend = canPost && !saving && (files == null || files.canSend(draft.text)),
            hasAttachments = files?.items?.isNotEmpty() == true,
            thumbnails = files?.items.orEmpty().mapNotNull { item -> item.bitmap?.let { item.file.text("id") to it } }.toMap(),
            failedFiles = files?.items?.filter { it.failed }?.map { it.file.text("id") }?.toSet().orEmpty(),
            files = files?.items?.map { it.file.text("id") to it.name }.orEmpty(),
            // 暗号化チャンネルの添付は、本文に入れて暗号化するので、添付ごとのセンシティブ指定を送れない。
            sensitiveFiles = when {
                key in encryptedFileKeys -> null
                // NSFW チャンネルでは、サーバーがすべての添付をセンシティブにする。解除できないので、オンのまま固定する。
                sensitiveChannel -> files?.items?.map { it.file.text("id") }.orEmpty().toSet()
                else -> files?.items?.filter { it.sensitive }?.map { it.file.text("id") }.orEmpty().toSet()
            },
            sensitiveLocked = sensitiveChannel && key !in encryptedFileKeys,
        )
    }

    suspend fun loadCachedPins() = channelPins.restore()
    suspend fun refreshPins() = channelPins.refresh()

    private var threadRequest = 0L

    /** `refreshList` が false のときは、参加中スレッドの一覧を読み直さない（続く操作のあとに 1 回だけ読み直す）。 */
    override suspend fun loadThread(id: String, operation: String?, refreshList: Boolean) {
        val requestId = ++threadRequest
        val visit = navigation.visitId
        val path = "/api/threads/${id.encodeURLParameter()}"
        val result = try {
            if (operation == null) app.api.request(path) else app.api.request("$path/$operation", "POST")
        } catch (failure: ApiException) {
            kotlinx.coroutines.currentCoroutineContext().ensureActive()
            if (operation == null && requestId == threadRequest && navigation.visitId == visit &&
                navigation.thread == id && failure.status in setOf(403, 404, 410)) {
                threadDetails = obj()
                joinedThreads.removeThread(id)
            }
            throw failure
        }
        if (operation == null) kotlinx.coroutines.currentCoroutineContext().ensureActive()
        if (requestId == threadRequest && navigation.visitId == visit && navigation.thread == id &&
            navigation.channelId !in app.repo.channelsWithoutAccess.value) {
            threadDetails = result.jsonObject.nested("data")
        }
        if (operation == "leave") joinedThreads.removeThread(id)
        if (operation != null && refreshList) app.refreshJoinedThreads()
    }

    /** [includeSelfDmRow] は、サイドバーの一覧だけで true にする（共有先では、作る前のセルフ DM を選べない）。 */
    fun channelSections(
        channels: List<Row>, users: Map<String, Row>, members: List<Row>, includeSelfDmRow: Boolean = false,
        mentions: Map<String, Int> = emptyMap(),
        eligible: (Row) -> Boolean = { true },
    ): List<ChannelSection> {
        val threads = joinedThreads.byChannel()
        return channelSections(channels, users, members, app.config.userId, app.env.locale, app.config.apiBaseUrl, pins,
            hasUnread = { app.channelReadPositions[it]?.hasUnread == true },
            includeSelfDmRow = includeSelfDmRow, mentions = mentions, encryptedIds = app.encryptedChannelIds(channels), eligible = eligible,
            threads = { id ->
                threads[id].orEmpty().map { it.channelItem { key -> app.t(key) } }
            }, translate = { app.t(it) })
    }

    private val searchPreviewLinks = SearchPreviewLinks()

    override fun forgetSearchPreviews(rows: List<Row>) {
        rows.forEach { row ->
            if (row.present("deleted_at") || row.present("ciphertext")) {
                searchPreviewLinks.remove(row.text("channel_id"), row.text("id"))
                if (row.present("deleted_at")) globalSearch.removeDeletedMessage(row.text("channel_id"), row.text("id"))
            }
        }
    }

    val listData = ListData(searchControls, searchPreviewLinks,
        pins = channelPins::snapshot,
        people = { if (peopleTerm == query) people else emptyList() },
        pendingDms = { pendingDms.entries.associate { it.value.text("id") to it.key.members } },
        pendingRows = { pendingDms.values.toList() })

    private fun openSearchCandidate(action: AndroidUiAction.OpenSearchCandidate) {
        when (action.directory) {
            SearchDirectory.Channels -> {
                val channel = currentSearchChannel(action.id)?.takeUnless { it.isDmChannel() } ?: return
                searchControls.rememberSearch(returning = true)
                navigation.navigate("/channels/${channel.text("id").encodeURLParameter()}")
            }
            SearchDirectory.Users -> {
                val user = app.repo.users.displayRows.value.firstOrNull {
                    it.text("id") == action.id && isSearchUser(it)
                } ?: return
                searchControls.rememberSearch()
                openProfile(user)
            }
        }
    }

    private fun searchMemberChannels(members: List<Row>): Set<String> =
        members.asSequence().filter { it.text("user_id") == app.config.userId && !it.present("deleted_at") }
            .map { it.text("channel_id") }.toSet()

    private fun isSearchGuest(user: Row?): Boolean = user == null || user.flag("is_guest")

    private fun isSearchUser(user: Row): Boolean =
        !user.flag("is_deactivated") && user.dmUserName() != null

    private fun currentSearchChannel(id: String): Row? {
        if (id in app.repo.channelsWithoutAccess.value) return null
        val members = searchMemberChannels(app.repo.members.rows.value)
        val guest = isSearchGuest(app.repo.users.displayRows.value.firstOrNull { it.text("id") == app.config.userId })
        return app.repo.channels.rows.value.firstOrNull { it.text("id") == id }
            ?.takeIf { searchChannelVisible(it, id in members, guest, app.isEncryptedChannel(id)) }
    }

    override fun dismissDeniedVideo(selection: TimelineMediaSelection) {
        if (mediaPreview !== selection) return
        mediaPreview = null
        platform.toast(app.t("android.media.video") + " — " + app.t("android.media.previewFailed"))
    }

    override fun canKeepMediaPreview(selection: TimelineMediaSelection): Boolean {
        val target = selection.searchTarget ?: return true
        val channel = currentSearchChannel(target.channelId) ?: return false
        if (channel.flag("is_nsfw") && !selection.selected.sensitive) return false
        val message = target.messageId?.let { app.repo.linkedMessages.peek(target.channelId, it) }
        return message == null || !searchParentUnavailable(message)
    }

    override fun dismissUnavailableSearchPreview(selection: TimelineMediaSelection, message: LinkedMessageState) {
        if (mediaPreview != selection || !searchParentUnavailable(message)) return
        val target = selection.searchTarget ?: return
        val parent = message.row
        if (parent is LinkedRow.Missing || (parent is LinkedRow.Found && parent.row.present("deleted_at"))) {
            target.messageId?.let { globalSearch.removeDeletedMessage(target.channelId, it) }
        }
        mediaPreview = null
    }

    private fun searchParentUnavailable(message: LinkedMessageState): Boolean =
        message.hasCiphertext || message.accessRejected || when (val parent = message.row) {
            LinkedRow.Missing -> true
            is LinkedRow.Found -> parent.row.present("deleted_at") || parent.row.present("ciphertext")
            LinkedRow.Loading, LinkedRow.Failed -> false
        }

    private fun openSearchMedia(action: AndroidUiAction.OpenSearchMedia) {
        val search = globalSearch
        val row = search.items.firstOrNull {
            isGlobalSearchFile(it, search.type) && globalSearchKey(it, search.type) == action.key
        } ?: return
        val id = row.text("channel_id")
        val parent = row.text("message_id").takeIf { it.isNotBlank() } ?: return
        val media = currentSearchChannel(id)?.let { searchImage(row, it) } ?: return
        if (media.sensitive && !action.revealedSensitive) return
        val selection = TimelineMediaSelection(listOf(media), 0, ChannelLinkTarget(id, parent))
        if (canKeepMediaPreview(selection)) {
            searchControls.rememberSearch()
            mediaPreview = selection
        }
    }

    private fun searchImage(row: Row, channel: Row): TimelineMedia? =
        timelineAttachmentMedia(row, mediaName)?.takeIf { it.kind == TimelineMediaKind.Image }
            ?.let { it.copy(sensitive = it.sensitive || channel.flag("is_nsfw")) }

    fun dmTitle(channel: Row, users: Map<String, Row>, members: List<Row>): String {
        val name = channel.text("channel_name")
        val id = channel.text("id")
        return dmDisplay(name, app.config.userId, users, app.env.locale, { app.t(it) }) {
            pendingDms.entries.firstOrNull { it.value.text("id") == id }?.key?.members
                ?: members.filter { it.text("channel_id") == id }.map { it.text("user_id") }
        }.title
    }

    /** 下部のナビゲーションやレールのタブへ移る（設定の子画面のレールからも使う）。 */
    override fun navigateTab(page: TopPage) {
        overlay = null
        if (page == TopPage.Search) searchControls.reopenTab()
        // The search tab reopens the last words and kind; returning keeps the loaded results.
        navigation.navigate(page.path(GlobalSearchRoute(globalSearch.query, globalSearch.type, globalSearch.filters)))
    }

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen, channel: Row?, rows: List<Row>, callPeerId: String?, callPeerName: String?, enableNotifications: () -> Unit) {
        val channelId = channel?.text("id").orEmpty()
        val draftKey = channelId + (navigation.thread?.let { ":$it" } ?: "")
        when (action) {
            is AndroidUiAction.ActOnEntry -> runEntryAction(action,
                screen is AndroidScreen.Home || screen is AndroidScreen.Post || screen is AndroidScreen.Profile,
                channelId.isNotBlank() && app.isEncryptedChannel(channelId))
            is AndroidUiAction.SaveTabs, AndroidUiAction.RetryPublicProfile -> Unit // SettingsBinding
            is AndroidUiAction.Navigate -> navigateTab(action.page)
            is AndroidUiAction.OpenChannel -> if (action.id == SelfDmPendingId) openSelfDm() else {
                overlay = null
                navigation.navigate("/channels/${action.id.encodeURLParameter()}")
                // 分割表示で開いているスレッドの親を選んだときは、パスが変わらないのでスレッドを明示的に閉じる。
                if (action.id == channelId) navigation.thread = null
            }
            is AndroidUiAction.OpenChannelSettings -> if (action.id == channelId && channel != null) {
                val details = (screen as? AndroidScreen.Conversation)?.channelDetails
                when (action.destination) {
                    ChannelDestination.Settings -> overlay = "channel-settings"
                    ChannelDestination.Notifications -> if (details?.notificationLevel != null) {
                        overlay = "channel-notifications"
                    }
                    ChannelDestination.Members, ChannelDestination.AddMember -> {
                        val add = action.destination == ChannelDestination.AddMember
                        if (!add || canEditMembers(channel)) {
                            memberReturnOverlay = null
                            query = ""
                            overlay = if (add) "add-member" else "members"
                        }
                    }
                }
            }
            is AndroidUiAction.OpenThread -> if (channel != null) navigation.thread = action.id
            is AndroidUiAction.OpenNotification -> {
                if (action.path.startsWith("post:")) openPost(action.path.removePrefix("post:"))
                else navigation.navigate(action.path)
            }
            is AndroidUiAction.RespondFollow -> if (followResponses[action.activity].canRespond) request {
                if (!followResponses[action.activity].canRespond) return@request
                followResponses[action.activity] = FollowResponse.Sending
                try {
                    app.api.request("/api/activitypub/follows/respond", "POST",
                        obj("actor" to action.actor, "activity_id" to action.activity, "accept" to action.accept))
                    followResponses[action.activity] = if (action.accept) FollowResponse.Accepted else FollowResponse.Rejected
                    app.activityPubNotifications.refresh()
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { followResponses[action.activity] = FollowResponse.Retry }
            }
            is AndroidUiAction.SelectInput -> when (screen) {
                is AndroidScreen.EditEntry -> editSelection = action.range
                is AndroidScreen.NewPost -> composer.postSelection = action.range
                is AndroidScreen.Post -> replySelection = action.range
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
            is AndroidUiAction.RetryFile -> (if (screen is AndroidScreen.NewPost) composer.postFiles else channelFiles[draftKey])?.retry(action.id)
            is AndroidUiAction.RemoveFile -> {
                val attachments = if (screen is AndroidScreen.NewPost) composer.postFiles else channelFiles[draftKey]
                attachments?.items?.firstOrNull { it.file.text("id") == action.id }?.let { attachments.remove(it) }
            }
            is AndroidUiAction.OpenChannelThread -> {
                overlay = null
                // スレッドだけを指定する（`message` を付けると、親の投稿日時までチャンネルの履歴をさかのぼって取得する）。
                // 親と返信は、スレッドの表示の取得に任せる。
                navigation.openChannelThread(action.channelId, action.threadId)
            }
            AndroidUiAction.LoadMoreThreads -> app.scope.launch { joinedThreads.loadMore() }
            AndroidUiAction.RetryThreads -> app.scope.launch { joinedThreads.retry() }
            is AndroidUiAction.ToggleFileSensitive -> if (draftKey !in encryptedFileKeys) {
                channelFiles[draftKey]?.items?.firstOrNull { it.file.text("id") == action.id }?.let { it.sensitive = !it.sensitive }
            }
            AndroidUiAction.RetryNotifications -> app.activityPubNotifications.refresh()
            AndroidUiAction.LoadMoreNotifications -> app.activityPubNotifications.loadMore()
            is AndroidUiAction.ViewedNotification -> inbox.dispatch(action)
            is AndroidUiAction.Toggle -> Unit // SettingsBinding, CallBinding
            is AndroidUiAction.TextChanged -> when (screen) {
                is AndroidScreen.EditEntry -> editDraft = action.text
                is AndroidScreen.NewPost -> composer.postDraft = action.text
                is AndroidScreen.Post -> replyDraft = action.text
                is AndroidScreen.Bubble -> bubble.edit(action.text)
                else -> outbox.changeText(draftKey, action.text)
            }
            is AndroidUiAction.UseInputTool -> inputTool(action.tool, screen, channel, draftKey, rows)
            is AndroidUiAction.OpenPost -> openPost(action.id)
            AndroidUiAction.RetryPost -> postReloadRequest++
            AndroidUiAction.OpenPostOriginal -> if (screen is AndroidScreen.Post) {
                postOriginalUrl()?.let { platform.action("open:$it") }
            }
            AndroidUiAction.RetryProfile -> profileReloadRequest++
            AndroidUiAction.RetryProfileViewport -> refreshActiveProfile(includeHead = false)
            AndroidUiAction.RetryProfileAccount -> profileAccountRetry++
            AndroidUiAction.ShowNewNotes -> home.showNewNotes()
            AndroidUiAction.ScrollToNewNotes -> home.scrollToNewNotes()
            AndroidUiAction.RetryTimeline -> if (home.olderError) home.older()
                else home.refresh(retain = home.posts.isNotEmpty())
            is AndroidUiAction.OpenProfile -> openProfile(action.author)
            is AndroidUiAction.ReplyToPost -> if (!quoteDetailReadOnly || action.id != openedPostId) {
                openPost(action.id, focusReply = true)
            }
            is AndroidUiAction.Search -> query = action.query
            is AndroidUiAction.SearchMessages, AndroidUiAction.SubmitSearch,
            is AndroidUiAction.SelectSearchType, is AndroidUiAction.SelectSearchDirectory,
            AndroidUiAction.ClearRecentSearches, is AndroidUiAction.RepeatSearch,
            is AndroidUiAction.SelectSearchFilter, is AndroidUiAction.SelectSearchPeriod,
            AndroidUiAction.ResetSearchFilters, is AndroidUiAction.ToggleSearchFilter,
            AndroidUiAction.LoadOlderResults, AndroidUiAction.RetrySearch -> searchControls.dispatch(action)
            is AndroidUiAction.OpenSearchCandidate -> openSearchCandidate(action)
            is AndroidUiAction.OpenSearchResult -> {
                val search = globalSearch
                search.items.firstOrNull { globalSearchKey(it, search.type) == action.key }
                    ?.takeIf { currentSearchChannel(it.text("channel_id")) != null }
                    // `open` makes each tap a new request: the conversation keeps the last opened target and
                    // would otherwise stay where it was scrolled when the same result is opened again.
                    ?.let {
                        searchControls.rememberSearch()
                        navigation.navigate(globalSearchDestination(it, search.type) + "&open=${kotlin.time.Clock.System.now().toEpochMilliseconds()}")
                    }
            }
            is AndroidUiAction.OpenSearchMedia -> openSearchMedia(action)
            is AndroidUiAction.SelectResult -> when (overlay) {
                "people" -> people.firstOrNull { it.text("id") == action.id }?.let(::openProfile)
                "add-member" -> if (channel != null) addMember(channel, action.id)
                "browse" -> { overlay = null; navigation.navigate("/channels/${action.id.encodeURLParameter()}") }
                "dm" -> {
                    // 自分自身との DM（メモ用）は、ほかの人と組み合わせず、単独でだけ選べる。
                    if (action.id in dmTargets) dmTargets -= action.id
                    else if (action.id == app.config.userId) dmTargets = setOf(action.id)
                    else if (dmTargets.size < 9) dmTargets = dmTargets - app.config.userId + action.id
                }
                else -> Unit
            }
            is AndroidUiAction.OpenSetting -> when {
                action.id.startsWith("admin") && !app.canAdminister -> Unit
                action.id == "toggle-federation" -> composer.toggleFederation()
                action.id == "profile-original" -> {
                    val url = profile.text("url")
                    if (publicUrl(url) != null) platform.action("open:$url")
                }
                action.id == "profile-follow" -> toggleProfileFollow()
                action.id == "encrypt-dm" && overlay == "channel-settings" && channel?.isDmChannel() == true &&
                    !channel.present("archive_at") && !channel.indicatesEncryption() && !saving -> {
                    confirmingEncryptDm = DmConfirmation.Existing(channelId)
                }
                action.id == "submit-dm" && dmTargets.isNotEmpty() && !saving -> {
                    val expectedId = (screen as? AndroidScreen.Directory)?.encryptedDmId
                        ?: selectedEncryptedDmId(app.repo.channels.rows.value)
                    val selection = DmSelection(dmTargets, encryptedDm && expectedId == null)
                    if (selection.encrypted && selection.members.size == 1) {
                        confirmingEncryptDm = DmConfirmation.Create(selection.members)
                    } else {
                        request {
                            saving = true
                            try { openDm(selection, expectedId) } finally { saving = false }
                        }
                    }
                }
                action.id == "channel-private" -> {
                    channelPrivate = !channelPrivate
                    if (!channelPrivate) channelEncrypted = false
                }
                action.id == "channel-sensitive" -> channelSensitive = !channelSensitive
                action.id == "channel-encrypted" -> if (channelPrivate) channelEncrypted = !channelEncrypted else Unit
                action.id == "encrypted-dm" -> encryptedDm = !encryptedDm
                action.id == "thread-settings" || action.id == "thread-members" -> {
                    query = ""
                    overlay = action.id
                }
                action.id == "leave" && channel != null -> leaveTarget = channelId to null
                action.id == "thread-leave" && channel != null && navigation.thread != null -> leaveTarget = channelId to navigation.thread
                action.id == "thread-reopen-and-join" -> navigation.thread?.let { id ->
                    request {
                        // 再Openと参加を続けて行い、一覧の読み直しは 1 回にまとめる。再Openだけ成功して参加が失敗しても、
                        // 再Openの結果（threadDetails）は反映済みで、一覧も読み直す。
                        try {
                            loadThread(id, "unarchive", refreshList = false)
                            loadThread(id, "join", refreshList = false)
                        } finally {
                            app.refreshJoinedThreads()
                        }
                    }
                }
                action.id in setOf("thread-join", "thread-unarchive") ->
                    navigation.thread?.let { id -> request { loadThread(id, action.id.removePrefix("thread-")) } }
                action.id in setOf("pin", "unpin") && channel != null -> channelPins.change(channelId, action.id == "pin")
                action.id.startsWith("notification:") && channel != null -> {
                    val level = action.id.substringAfter(':')
                    // 設定行が届く前に現在値を確定できないので、書き込みもしない（Web と同じ）。
                    if (level in setOf("all", "mentions", "mute") &&
                        channelNotificationLevel(app.repo.notificationSettings.rows.value, channelId) != null
                    ) {
                        if (!platform.env.online) {
                            // request() はオフラインだと PATCH を送らず黙って戻るので、
                            // 選択が保存されなかったことを利用者に伝える（共通の通信エラー表示）。
                            app.toast = app.t("common.errors.network")
                        } else {
                            val lock = notificationLevelLocks.getOrPut(channelId) { Mutex() }
                            request {
                                lock.withLock {
                                    app.api.request(
                                        "/api/channels/${channelId.encodeURLParameter()}/notification-settings",
                                        "PATCH", obj("level" to level))
                                }
                            }
                        }
                    }
                }
                action.id in setOf("members", "add-member") && channel != null -> {
                    if (action.id == "members" || canEditMembers(channel)) {
                        memberReturnOverlay = "channel-settings"
                        query = ""
                        overlay = action.id
                    }
                }
                action.id == "channel-info" && channel != null -> {
                    channelSaveError = null
                    channelName = channel.text("channel_name")
                    channelDescription = channel.text("description")
                    channelPrivate = channel.flag("is_private")
                    channelSensitive = channel.flag("is_nsfw")
                    channelEncrypted = app.isEncryptedChannel(channelId)
                    overlay = "channel-info"
                }
                action.id == "join" && channel != null -> request {
                    val visit = listVisit()
                    app.api.request("/api/channels/${channelId.encodeURLParameter()}/${action.id}", "POST")
                    if (visit == listVisit()) overlay = null
                }
                else -> { query = ""; overlay = action.id }
            }
            is AndroidUiAction.ChannelNameChanged -> channelName = action.name
            is AndroidUiAction.ChannelDescriptionChanged -> channelDescription = action.description
            AndroidUiAction.SubmitChannel -> if (!saving) {
                val edit = channelEdit()
                if (edit.validFor(channel, app)) request {
                    if (saving || edit != channelEdit()) return@request
                    saving = true
                    channelSaveError = null
                    try {
                        edit.save(app)
                        if (edit == channelEdit()) overlay = null
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        if (edit == channelEdit()) channelSaveError = app.t("android.channelEditor.saveFailed")
                    } finally { saving = false }
                }
            }
            AndroidUiAction.Browse -> { query = ""; overlay = "browse" }
            AndroidUiAction.CreateChannel -> {
                channelSaveError = null
                channelName = ""
                channelDescription = ""
                channelPrivate = false
                channelSensitive = false
                channelEncrypted = false
                overlay = "create"
            }
            AndroidUiAction.CreateDm -> {
                query = ""
                dmTargets = emptySet()
                encryptedDm = false
                confirmingEncryptDm = null
                overlay = "dm"
            }
            AndroidUiAction.RemoveQuote -> composer.quote(null)
            AndroidUiAction.ComposePost -> overlay = "new-post"
            AndroidUiAction.SystemPhotos -> composer.postFiles.pick(photos = true)
            is AndroidUiAction.SelectPhoto -> request { composer.postFiles.add(platform.invoke("pickRecentPhoto", action.id)) }
            is AndroidUiAction.SelectTimeline -> if (action.id != home.timeline) {
                home.select(action.id)
            }
            AndroidUiAction.LoadOlderPosts -> if (screen is AndroidScreen.Profile) profileTimeline?.older() else home.older()
            is AndroidUiAction.ProfileViewport -> profileTimeline?.let { timeline ->
                if (overlay == "profile" && !timeline.loading && !timeline.error && timeline.viewport(action.ids, action.atTop)) {
                    refreshActiveProfile(includeHead = false)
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
            is AndroidScreen.Post -> InputState(replyDraft, selection = replySelection)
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
            is AndroidScreen.Post -> { replyDraft = text; replySelection = cursor }
            else -> outbox.putDraft(key, draft.copy(text = text, selection = cursor))
        }
        inputMenu = null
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
                            val row = rows.firstOrNull { it.text("id") == action.item.id }
                            val post = editingPost
                            if (!post && row == null) return@request
                            val text = editDraft
                            val visit = feedScreenRevision
                            if (text.isBlank()) return@request
                            val id = action.item.id.encodeURLParameter()
                            if (!post && app.isEncryptedChannel(channelId)) {
                                val encryption = platform.messageEncryption ?: error("Encryption unavailable")
                                val names = app.repo.users.rows.value.map { it.text("id") to it.text("user_name") }
                                encryption.edit(requireNotNull(row), text, zoo.encryptedMentions(text, names))
                            } else {
                                if (!post) {
                                    app.requirePlaintextChannel(channelId)
                                }
                                val endpoint = if (post) "home" else "messages"
                                app.api.request("/api/$endpoint/$id", "PATCH", obj("content" to text))
                                if (!post) forwardedMessages.invalidate(action.item.id)
                            }
                            if (editing === action && overlay == "edit-entry" && feedScreenRevision == visit && editDraft == text) {
                                finishEditing()
                            }
                            if (post) refreshPost()
                        }
                        is AndroidScreen.Post -> {
                            val id = screen.root.id
                            val text = replyDraft
                            val draftRevision = reply.revision
                            val options = replyOptions(id) ?: return@request
                            if (text.isBlank()) return@request
                            app.api.request("/api/home", "POST", obj("content" to text,
                                "visibility" to options.visibility, "apub" to options.federate, "in_reply_to" to id))
                            val sent = platform.uuid()
                            if (overlay == "post" && openedPostId == id && reply.revision == draftRevision) {
                                replyLastSend = sent
                                replyDraft = ""
                                replySelection = null
                            }
                            updateSavedPost(id) { saved ->
                                if (saved.draftRevision == draftRevision) saved.copy(draft = "", selection = null, lastSend = sent)
                                else saved
                            }
                            refreshPost()
                        }
                        else -> Unit
                    }
                } finally { saving = false }
            }
            InputTool.Emoji -> inputMenu = tool
        }
    }

    /** 本文のリンクと埋め込みカードから、アプリ内でチャンネル・メッセージへ移動する。 */
    fun openChannelLink(target: ChannelLinkTarget, parentId: String?) {
        overlay = null
        val next = parentId ?: target.threadId
        if (navigation.channelId == target.channelId) navigation.thread = next
        navigation.navigate(channelLinkDestination(target, next, kotlin.time.Clock.System.now().toEpochMilliseconds()))
    }

    override fun replyOptions(id: String): HomeReplyOptions? {
        if (quoteDetailReadOnly && id == openedPostId) return null
        val parent = postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id } ?: return null
        return composer.replyOptions(parent)
    }

    private fun updateSavedPost(id: String, update: (FeedOrigin.Post) -> FeedOrigin.Post) {
        updateFeedHistory { saved ->
            if (saved is FeedOrigin.Post && saved.id == id) update(saved) else saved
        }
    }

    private fun updateFeedHistory(transform: (FeedOrigin) -> FeedOrigin?) {
        val updated = feedBackStack.mapNotNull(transform)
        feedBackStack.clear()
        feedBackStack.addAll(updated)
        navigation.updateSavedFeeds(transform)
    }

    fun openHashtag(id: String) {
        // リンク先で別の投稿を開くと、その画面の履歴が始まる。元の投稿とその前の履歴を一緒に退避する。
        val feed = if (overlay == "post" || overlay == "profile") {
            rememberFeedOrigin(overlay)
            feedBackStack.toList().also { feedBackStack.clear() }
        } else emptyList()
        navigation.openHashtag(id, overlay, feed)
        overlay = null
    }

    fun backInHistory() = navigation.back { origin ->
        if (origin.feed.isEmpty()) overlay = origin.overlay
        else {
            feedBackStack.clear()
            feedBackStack.addAll(origin.feed)
            restoreFeedOrigin()
        }
    }

    private fun rememberFeedOrigin(source: String?) {
        val previous = when (source) {
            "post" -> openedPostId?.let { FeedOrigin.Post(it, replyDraft, replySelection, replyFocusRequest, replyLastSend, openedQuoteSourceId, reply.revision) }
                ?: FeedOrigin.Surface(null)
            "profile" -> FeedOrigin.Profile(profile)
            else -> {
                feedBackStack.clear()
                FeedOrigin.Surface(source)
            }
        }
        feedBackStack.addLast(previous)
    }

    private fun restoreFeedOrigin() {
        setProfileTimeline(null)
        feedScreenRevision++
        when (val previous = feedBackStack.removeLastOrNull()) {
            is FeedOrigin.Post -> {
                openedPostId = previous.id
                openedQuoteSourceId = previous.quoteSourceId
                val detailKey = previous.quoteSourceId?.let { quoteDetailKey(it, previous.id) } ?: "post:${previous.id}"
                val cached = app.cachedHomeDetail(detailKey)
                confirmedQuoteSourceId = previous.quoteSourceId?.takeIf { cached.isNotEmpty() }
                directPostDenied = confirmedQuoteSourceId != null
                postDetail = cached.ifEmpty { app.cachedHomeDetail("post:${previous.id}") }
                quoteDetailReadOnly = previous.quoteSourceId != null
                postDetailRevision = -1
                reply.restore(previous.draft, previous.draftRevision)
                replySelection = previous.selection
                replyFocusRequest = previous.focusRequest
                replyLastSend = previous.lastSend
                overlay = "post"
            }
            is FeedOrigin.Profile -> {
                profile = previous.account
                profileAccountLoadFailed = false
                setProfileTimeline(previous.account.text("id"))
                overlay = "profile"
            }
            is FeedOrigin.Surface -> overlay = previous.overlay
            null -> overlay = null
        }
    }

    private fun openPost(id: String, focusReply: Boolean = false, quoteSourceId: String? = null) {
        val source = overlay
        if (source == "post" && openedPostId == id) {
            if (focusReply) replyFocusRequest++
            return
        }
        val known = sequenceOf(postDetail, profileTimeline?.posts.orEmpty(), home.posts).flatten()
            .map { it.nested("post").ifEmpty { it } }
            .flatMap { post ->
                val parent = post.nested("parent")
                sequenceOf(post, parent, post.nested("quote").nested("post"), parent.nested("quote").nested("post"))
            }
            .firstOrNull { it.text("id") == id }
        rememberFeedOrigin(source)
        setProfileTimeline(null)
        clearPost()
        openedPostId = id
        openedQuoteSourceId = quoteSourceId
        val cached = if (quoteSourceId == null) app.cachedHomeDetail("post:$id") else emptyList()
        quoteDetailReadOnly = quoteSourceId != null
        postDetail = when {
            known == null -> cached
            quoteSourceId != null -> listOf(obj("post" to known))
            else -> mergeKnownPost(known, id, cached)
        }
        replyFocusRequest = if (focusReply) 1 else 0
        overlay = "post"
        feedScreenRevision++
    }

    fun closePost() {
        clearPost()
        restoreFeedOrigin()
    }

    private fun clearPost() {
        openedPostId = null
        openedQuoteSourceId = null
        quoteDetailReadOnly = false
        confirmedQuoteSourceId = null
        directPostDenied = false
        postLoadFailed = false
        replyLastSend = null
        postDetail = emptyList()
        postDetailRevision = -1
        replyDraft = ""
        replySelection = null
        replyFocusRequest = 0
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
        documentPreview = null
        mediaPreview = null
        outbox.close()
        home.close()
        profileTimeline?.close()
        composer.postFiles.close()
        channelFiles.values.forEach { it.close() }
    }
}
