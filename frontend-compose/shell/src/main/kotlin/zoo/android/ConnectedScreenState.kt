package zoo.android

import android.util.Base64
import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
    attachments: AttachmentActions = platform.attachments(),
    startupHomeTimeline: String? = null,
) : SettingsWindow, EncryptionWindow, ChannelWindow, SettingsContent, ShareWindow, ConversationHost, FeedWindow {
    override val previewsOpen get() = previews.documentPreview != null || previews.mediaPreview != null

    override fun performListAction(action: AndroidUiAction, screen: AndroidScreen, channel: Row?) =
        dispatch(action, screen, channel, emptyList(), null, null) {}

    override fun callSettings(fullScreenAllowed: Boolean?) = callCategory(app, phone.audioProcessing, fullScreenAllowed)

    override val pendingDmRows get() = pendingDms.values

    override val mediaOpen get() = previews.mediaPreview != null

    val search = SearchWindow(app, navigation, searchScope)
    val previews = MediaWindow(app, platform, navigation, attachments, search)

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
    override val feed = FeedController(app, platform, this, pendingEntries, startupHome, startupHomeTimeline)
    override val composer get() = feed.composer
    override fun advanceFeedScreen() { feedScreenRevision++ }
    override fun closeFeedMedia() { previews.mediaPreview = null }
    override fun clearFeedConfirmation() { confirmingEntry = null }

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
    fun openContentLink(link: ContentAppLink, zap: ZapPresentation) {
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
                openChannelLink(link.target, null)
            }
        }
    }

    fun openedFromNotification() {
        if (overlay == "navigation-tabs") overlay = null
        closePreviews()
    }

    /** 通知や共有先の画面を覆わないように、動画の再開と PDF の復号を止める。 */

    override fun closePreviews() = previews.closePreviews()

    fun closeDeniedConversation() {
        closePreviews()
        forwardingId = null
        confirmingEntry = null
        previews.attachmentAction = null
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
    override var editSelection by mutableStateOf<TextRange?>(null)
        private set
    override var editDraft by mutableStateOf("")
        private set
    override var query by mutableStateOf("")
    private var photoRequest = 0
    override val bubble = BubbleController(app)
    val joinedThreads get() = app.joinedThreads
    val typing = TypingPresence({ path, method, body -> app.api.request(path, method, body) }, platform.uuid())

    /** [typing] に渡す、会話・スレッドの下書きの本文（スナップショットの読み取り）。 */
    fun draftText(key: String): String = outbox.draft(key).text

    override var leaveTarget by mutableStateOf<Pair<String, String?>?>(null)
    override var photosOpen by mutableStateOf(false)
    override var recent by mutableStateOf<List<RecentPhoto>>(emptyList())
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
        val entry = mapper.entry(row, users, attachments, reactions, writable, allowPreview, app.t("sync.user"), parentDisplay = feed::knownParentDisplay)
        rememberEntry(PreparedEntry(row, entry))
        return withOperationStatus(entry)
    }

    override fun rememberEntry(entry: PreparedEntry) {
        app.noteUnknownEmojis(entry.emojiNames)
        entry.preview?.let(search.links::remember)
    }

    private val operationStates = mutableStateMapOf<Pair<String, EntryOperation>, EntryOperationStatus>()

    fun feedOptions() = FeedOptions(instanceColors.toMap(), operationStates.toMap(), feed.quoteDetailReadOnly)

    fun operationStatus(action: AndroidUiAction.ActOnEntry) = operationStates[action.item.id to action.operation]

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
        if (post) feed.react(action, remove, selectedReaction?.imageId)
        else {
            val path = "/api/messages/${action.item.id.encodeURLParameter()}/reactions"
            if (remove) app.api.request("$path?emoji=${action.value.encodeURLParameter()}", "DELETE")
            else app.api.request(path, "POST", obj("emoji" to action.value))
        }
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
            val endpoint = if (post) "home" else "messages"
            app.api.request("/api/$endpoint/${action.item.id.encodeURLParameter()}", "DELETE")
            if (confirmingEntry == action) confirmingEntry = null
            if (!post) {
                forwardedMessages.invalidate(action.item.id)
                search.links.removeMessage(action.item.id)
                deletedChannelId?.let { search.results.removeDeletedMessage(it, action.item.id) }
            }
            if (post) feed.postDeleted(action.item.id)
            else if (navigation.thread == action.item.id) navigation.thread = null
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

    override fun forgetSearchPreviews(rows: List<Row>) = search.forgetSearchPreviews(rows)

    val listData = ListData(search.controls, search.links,
        pins = channelPins::snapshot,
        people = feed::peopleForQuery,
        pendingDms = { pendingDms.entries.associate { it.value.text("id") to it.key.members } },
        pendingRows = { pendingDms.values.toList() })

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
                is AndroidScreen.Post -> feed.replyDraft = action.text
                is AndroidScreen.Bubble -> bubble.edit(action.text)
                else -> outbox.changeText(draftKey, action.text)
            }
            is AndroidUiAction.UseInputTool -> inputTool(action.tool, screen, channel, draftKey, rows)
            is AndroidUiAction.OpenPost -> feed.openPost(action.id)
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
                    val url = feed.profile.text("url")
                    if (publicUrl(url) != null) platform.action("open:$url")
                }
                action.id == "profile-follow" -> feed.toggleProfileFollow()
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
    fun openChannelLink(target: ChannelLinkTarget, parentId: String?) {
        overlay = null
        val next = parentId ?: target.threadId
        if (navigation.channelId == target.channelId) navigation.thread = next
        navigation.navigate(channelLinkDestination(target, next, kotlin.time.Clock.System.now().toEpochMilliseconds()))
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
        closePreviews()
        outbox.close()
        feed.close()
        channelFiles.values.forEach { it.close() }
    }
}
