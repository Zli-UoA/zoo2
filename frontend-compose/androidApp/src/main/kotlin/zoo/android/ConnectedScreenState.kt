package zoo.android

import android.util.Base64
import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.phone.CallAudioProcessing
import zoo.phone.DeepFilterStatus
import zoo.phone.PhoneController

/** ホームからの起動と App Link からの起動を、同じダイアログで扱う。 */
internal class ZapPresentation {
    var visible by mutableStateOf(false)
        private set
    var launch by mutableStateOf<ZapLaunchLink?>(null)
        private set

    fun open(link: ZapLaunchLink? = null) {
        launch = link
        visible = true
    }

    fun close() {
        visible = false
        launch = null
    }
}

internal fun TopPage.path(search: GlobalSearchController? = null): String = when (this) {
    TopPage.Home -> "/home"
    TopPage.Channels -> "/"
    TopPage.Search -> globalSearchPath(search?.query.orEmpty(), search?.type ?: GlobalSearchType.All, search?.filters ?: GlobalSearchFilters())
    TopPage.Notifications -> "/notifications"
    TopPage.Bubble -> "/bubble"
    TopPage.Settings -> "/settings"
}

internal fun topPage(path: String): TopPage = when (path.substringBefore('?').substringBefore('#')) {
    "/home" -> TopPage.Home
    "/search" -> TopPage.Search
    "/notifications" -> TopPage.Notifications
    "/bubble" -> TopPage.Bubble
    "/settings" -> TopPage.Settings
    else -> TopPage.Channels
}

private const val CALL_NOISE_SUPPRESSION = "call-noise-suppression"
private const val CALL_ECHO_CANCELLATION = "call-echo-cancellation"
private const val CALL_AUTO_GAIN_CONTROL = "call-auto-gain-control"
private const val CALL_AUDIO_RETRY = "call-audio-retry"
private const val CALL_DEEPFILTER_RETRY = "call-deepfilter-retry"

internal class ConnectedScreenState(
    private val app: Session,
    private val platform: AndroidPlatform,
    private val phone: PhoneController,
    startupHome: SavedHome? = null,
    startupInstanceColors: Map<String, Int> = emptyMap(),
    startupChannelDrafts: Map<String, InputState> = emptyMap(),
    startupSends: List<StartupAction.Send> = emptyList(),
    /** 起動画面で扱った、入力欄に戻した送信（null は使わない印）。 */
    startupRecoveredSends: Map<String, RecoveredSend?> = emptyMap(),
    /** 今の接続で同期したチャンネル一覧。起動中に送った本文の送信先を確かめる。 */
    private val syncedChannelRows: kotlinx.coroutines.flow.StateFlow<List<Row>?> = app.repo.channels.synchronizedRows,
    /** 今の接続で同期し終えた、自分が参加しているチャンネル（無効になっていれば null）。送信待ちの照合の応答を受けた時点で読む。 */
    private val currentJoinedChannels: () -> Set<String>? = {
        syncedJoinedChannels(app.repo.members.connectionRows.value, app.config.userId)
    },
    val navigation: NavigationHistory = NavigationHistory(),
    searchScope: kotlinx.coroutines.CoroutineScope = app.scope,
    val attachments: AndroidPlatform.Attachments = platform.attachments(),
    startupHomeTimeline: String? = null,
) {
    val globalSearch = GlobalSearchController(app, searchScope)
    val home = HomeTimeline(app, app.scope, startupHome = startupHome, deferNewNotes = true, startupTimeline = startupHomeTimeline)
    private var homeNeedsLiveRefresh = false

    private val postLiveRevision = kotlinx.coroutines.flow.MutableStateFlow(0)

    suspend fun observeActivePost() {
        // Keep only the latest revision while the request is in flight.
        postLiveRevision.collect { reloadActivePost(revalidate = true) }
    }

    fun homeInvalidated(reason: HomeLive.Refresh) {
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

    fun resumeHome() {
        if (homeNeedsLiveRefresh || (!home.updating && home.needsRefresh())) {
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }
    val forwardedMessages = createForwardedMessages(app)
    val inbox = NotificationInboxBinding(app)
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

    val interaction = InteractionSettingsBinding(platform)
    val photoBytes = mutableStateMapOf<String, ByteArray>()
    val postFiles = AttachmentDrafts(app, "", app.scope) { file ->
        attachmentPayload(app.api.request("/api/home/images", "POST", obj(
            "name" to file.text("name"), "content_type" to attachmentType(file.text("name"), file.text("type")),
            "data" to platform.invoke("fileRead", file.text("id")),
        )))
    }.apply {
        maxImageSize()
        onDiscard = { row ->
            app.scope.launch {
                try { app.api.request("/api/home/images/${row.text("id").encodeURLParameter()}", "DELETE") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { }
            }
        }
    }
    private val channelFiles = mutableMapOf<String, AttachmentDrafts>()
    /** 暗号化した添付として上げる下書き（[channelFiles] のキー）。 */
    private val encryptedFileKeys = mutableSetOf<String>()

    suspend fun receiveShare(
        share: IncomingShare, channelId: String?,
        directValid: (() -> Boolean)? = null,
        rooms: kotlinx.coroutines.flow.StateFlow<List<Row>?> = if (share.directRequested) app.repo.channels.connectionRows else app.repo.channels.synchronizedRows,
        membership: kotlinx.coroutines.flow.StateFlow<List<Row>?> = if (share.directRequested) app.repo.members.connectionRows else app.repo.members.synchronizedRows,
        receivedWithoutSession: Boolean = false,
    ): String? {
        // The signed-in picker already lists joined, writable channels, including offline drafts.
        if (channelId == null || (!share.directRequested && !receivedWithoutSession)) {
            return receiveShare(share, channelId, confirmed = null)
        }
        // A Direct Share shortcut can outlive the previous connection and its membership snapshot.
        val (channels, members) = withTimeoutOrNull(10_000) {
            combine(rooms, membership, ::Pair).first { (channels, members) -> channels != null && members != null }
        } ?: return app.t("android.share.destinationUnverified")
        fun available(rows: List<Row>?, memberships: List<Row>?): Row? {
            val channel = rows?.firstOrNull { it.text("id") == channelId } ?: return null
            val user = app.config.userId
            if (!channel.allowsPosting(user, app.canAdminister) ||
                !shareChannelAvailable(channel, memberships.orEmpty(), user)) return null
            val known = rows + pendingDms.values
            val encrypted = encryptedDmsByPeer(known, user, app.encryptedChannelIds(known))
            return channel.takeUnless { it.supersededDm(user, encrypted) }
        }
        val channel = available(channels, members)
        if (channel == null) {
            return app.t("android.share.destinationUnavailable")
        }
        return receiveShare(share, channelId, channel) {
            directValid?.invoke() != false && available(rooms.value, membership.value) == channel
        }
    }

    /** [confirmed] は、同期し終えた一覧で確かめた共有先の行（確かめていなければ null）。 */
    internal suspend fun receiveShare(
        share: IncomingShare, channelId: String?, confirmed: Row?, stillValid: () -> Boolean = { true },
    ): String? {
        if (channelId != null && confirmed != null) {
            // 確かめた共有先が DM・暗号化チャンネルなら、一覧の反映を待たずに、共有した本文を最初からメモリにだけ持つ。
            purgeEncryptedDrafts(listOf(confirmed))
            if (share.files.isNotEmpty()) {
                val records = app.encryptionRecords().first { it != EncryptionRecords.Loading }
                if (records != EncryptionRecords.Loaded) return app.t("common.writeError")
                if (confirmed.indicatesEncryption()) app.rememberEncryptedChannel(channelId)
            }
        }
        val files = if (share.files.isEmpty()) null else platform.registerFiles(share.files)
        // Reading provider metadata may suspend across logout or a membership change.
        if (!stillValid()) {
            files?.let { json.parseToJsonElement(it).jsonObject.array("files").rows() }
                ?.forEach { platform.action("fileRelease:${it.text("id")}") }
            return app.t("android.share.destinationUnavailable")
        }
        if (files != null) {
            val attachments = if (channelId == null) postFiles else attachmentDrafts(channelId, channelId)
            attachments.addShare(files)?.let { return it }
        }
        closePreviews()
        if (channelId == null) {
            postDraft = share.appendTo(postDraft)
            postSelection = TextRange(postDraft.length)
            overlay = "new-post"
        } else {
            val old = draft(channelId)
            val text = share.appendTo(old.text)
            putDraft(channelId, old.copy(text = text, selection = TextRange(text.length)))
            navigation.thread = null
            overlay = null
            navigation.navigate("/channels/${channelId.encodeURLParameter()}")
        }
        return null
    }

    /**
     * チャンネルの添付の下書きを返す。チャンネルの暗号化の状態が、下書きを作ったときと違えば（既存のチャンネルを
     * 暗号化に切り替えた、など）、作り直す（古い上げ方を使い続けないため）。
     */
    private fun attachmentDrafts(key: String, channelId: String): AttachmentDrafts {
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
        val encryption = platform.messageEncryption ?: return
        val info = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        val view = receivedAttachment(info)
        if (view.blocked) { app.toast = app.t("e2ee.attachments.blocked"); return }
        if ((info.text("size").toLongOrNull() ?: Long.MAX_VALUE) > MAX_ATTACHMENT_BYTES) {
            app.toast = app.t("attachments.downloadError")
            return
        }
        val name = view.name.ifBlank { "attachment" }
        // PDF・HTML は押した時点で読み込み中のビューアーを開く。閉じたり別の添付を開いたりしたら取得を取り消し、移動先の画面を覆わない。
        val html = info.text("mimetype").takeIf { preview && isHtmlAttachment(name, it) }
        if (html != null && info.text("size").toLong() > MaxHtmlBytes) {
            app.toast = app.t("attachments.previewLimit")
            return
        }
        val pdf = preview && (isPdfAttachment(view.name) || view.mimetype == "application/pdf")
        val pending = if (pdf || html != null) DocumentSource.Decrypting(name, html).also { documentPreview = it } else null
        val job = app.scope.launch {
            val bytes = try {
                if (html == null) fetchEncryptedAttachment(app.api, encryption.attachmentCipher, info, decryptedAttachments)
                else kotlinx.coroutines.withTimeoutOrNull(15_000) {
                    fetchEncryptedAttachment(app.api, encryption.attachmentCipher, info, decryptedAttachments, MaxHtmlBytes)
                } ?: run {
                    if (pending != null && documentPreview === pending) {
                        pending.retry = { openEncryptedAttachment(raw, preview = true) }
                    }
                    return@launch
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 取得や照合の失敗。ハッシュが合わない場合も含むので、中身が変わったおそれを伝える。
                if (pending != null && documentPreview === pending) documentPreview = null
                app.toast = app.t("e2ee.attachments.decryptFailed")
                return@launch
            }
            try {
                when {
                    // 置き換えで自分の取得を取り消さないよう、先に job を外す。
                    pending != null -> if (documentPreview === pending) {
                        pending.job = null
                        documentPreview = DocumentSource.Decrypted(bytes, name, pending.htmlType)
                    }
                    preview -> attachments.previewFile(bytes, name, attachmentViewerType(view.name, view.mimetype))
                    else -> attachments.saveFile(bytes, name, view.mimetype)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { app.toast = app.t("attachments.downloadError") }
        }
        pending?.job = job
    }

    var feedScreenRevision by mutableIntStateOf(0)
        private set
    private var currentOverlay by mutableStateOf<String?>(null)
    var overlay: String?
        get() = currentOverlay
        set(value) {
            if (currentOverlay != value) {
                feedScreenRevision++
                confirmingEncryptDm = null
            }
            currentOverlay = value
        }
    var memberReturnOverlay: String? = "channel-settings"
        private set
    var inputMenu by mutableStateOf<InputTool?>(null)
    var memberToRemove by mutableStateOf<SelectionItem?>(null)
    /** サーバーで確定したピン留め。起動直後は端末の控えを入れ、取得・書き込みの応答で上書きする。 */
    private var confirmedPins by mutableStateOf(platform.startupPins ?: ChannelPinState(emptyList(), 0))
    /** 控えでなく、サーバーの応答を採用したか。採用前は、控えより古い版の応答でも採用する。 */
    private var pinsFromServer = false
    private var pinCacheRead = platform.startupPins != null
    /** 応答待ちのピン留め・解除。応答を待たずに一覧へ反映する。 */
    private var pendingPins by mutableStateOf<List<PendingPin>>(emptyList())
    private var pinOperationSeq = 0L
    /** ピンの書き込みを 1 件ずつ順に送る。応答もサーバーの処理順に届き、重ねた操作と食い違わない。 */
    private val pinWriteLock = Mutex()
    /** 控えの保存を直列にする。古い版の保存が、新しい版の保存を追い越して上書きしないようにする。 */
    private val pinCacheLock = Mutex()
    /** 端末の控えに保存できた最後の状態。保存に失敗した状態は入れない（次の採用で保存し直す）。 */
    private var persistedPins: ChannelPinState? = platform.startupPins
    private val pins: List<String> get() = pinsWithPending(confirmedPins.ids, pendingPins)
    private data class DmSelection(val members: Set<String>, val encrypted: Boolean)
    private val pendingDms = mutableStateMapOf<DmSelection, Row>()

    /** DM を作る（あれば返る）か開く。一覧に届くまでの間も、同じ宛先なら同じ DM を使う。 */
    private suspend fun openDm(selection: DmSelection, expectedEncryptedId: String? = null) {
        // 作成を待つ間に別の画面へ移っていたら、DM の登録だけして移動しない（あとから選んだ画面を優先する）。
        val startedAt = navigation.current.path
        val startedOverlay = overlay
        clearSyncedDms(app.repo.channels.rows.value, app.repo.members.rows.value)
        val cached = if (selection.members.size == 1 && !selection.encrypted) {
            pendingDms[DmSelection(selection.members, true)] ?: pendingDms[selection]
        } else {
            pendingDms[selection]
        }
        val channel = cached?.takeIf { expectedEncryptedId == null || it.text("id") == expectedEncryptedId && it.flag("encrypted") }
            ?: app.createDm(selection.members, selection.encrypted, expectedEncryptedId).also {
                // 一覧に届く前に開いた DM でも、下書きを端末に保存しない（開く前に登録する）。
                it.text("id").takeIf(String::isNotBlank)?.let(memoryOnlyDraftChannels::add)
                if (selection.members.size == 1 && it.flag("encrypted")) {
                    pendingDms.remove(DmSelection(selection.members, false))
                    pendingDms[DmSelection(selection.members, true)] = it
                } else {
                    pendingDms[selection] = it
                }
            }
        if (navigation.current.path != startedAt || overlay != startedOverlay) return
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
    var dmTargets by mutableStateOf<Set<String>>(emptySet())
        private set
    var encryptedDm by mutableStateOf(false)
    sealed interface DmConfirmation {
        data class Create(val targets: Set<String>) : DmConfirmation
        data class Existing(val id: String) : DmConfirmation
    }
    var confirmingEncryptDm by mutableStateOf<DmConfirmation?>(null)

    fun dmEncryptionOption(users: Map<String, Row>): Boolean? =
        encryptedDm.takeIf { dmTargets.all { id -> id == app.config.userId || users[id]?.flag("is_bot") == false } }

    fun canEncryptDm(channel: Row, members: List<Row>, users: Map<String, Row>): Boolean {
        if (!channel.isDmChannel() || channel.indicatesEncryption() || channel.present("archive_at")) return false
        val me = app.config.userId
        val peer = channel.text("channel_name").directDmPeer(me)
        if (peer != null) return peer == me || users[peer]?.flag("is_bot") == false
        val others = members.map { it.text("user_id") }.filterNot { it == me }
        return others.isNotEmpty() && others.all { users[it]?.flag("is_bot") == false }
    }

    fun selectedEncryptedDmId(channels: List<Row>): String? = dmTargets.singleOrNull()?.let {
        // 履歴だけの保留は平文送信を止めるが、作成画面から同じ DM を開き直すことは許す。
        encryptedDmsByPeer(channels + pendingDms.values, app.config.userId)[it]
    }

    /** 作成は選択した相手、会話設定からの切り替えは確認時の ID に固定する。 */
    fun confirmEncryptDm() {
        val confirmation = confirmingEncryptDm ?: return
        if (saving) return
        if (!platform.env.online) {
            app.toast = app.t("common.errors.network")
            return
        }
        confirmingEncryptDm = null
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
                        if (overlay == "channel-settings" && navigation.channelId == confirmation.id) {
                            overlay = null
                            app.toast = app.t("e2ee.convert.success")
                        }
                    }
                }
            } finally { saving = false }
        }
    }
    var threadDetails by mutableStateOf<Row>(obj())
        private set
    var forwardingId by mutableStateOf<String?>(null)
    var editing by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
        private set
    var mediaPreview by mutableStateOf<TimelineMediaSelection?>(null)
    /** アプリ内で開いている PDF・HTML。 */
    private var previewSource by mutableStateOf<DocumentSource?>(null)
    /** 開いている PDF・HTML。復号中のものを閉じる・置き換えるときは、その取得を取り消す。 */
    var documentPreview: DocumentSource?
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
    private fun closePreviews() {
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
    var confirmingEntry by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
    var editingPost = false
        private set
    private var returnOverlay: String? = null
    sealed interface FeedOrigin {
        data class Surface(val overlay: String?) : FeedOrigin
        data class Post(val id: String, val draft: String, val selection: TextRange?,
            val focusRequest: Int, val lastSend: String?, val quoteSourceId: String?) : FeedOrigin
        data class Profile(val account: Row) : FeedOrigin
    }
    private val feedBackStack = ArrayDeque<FeedOrigin>()
    val returnsToBaseScreen: Boolean
        get() = when (val origin = feedBackStack.lastOrNull()) {
            null -> true
            is FeedOrigin.Surface -> origin.overlay == null
            else -> false
        }
    var postRevision by mutableIntStateOf(0)
        private set
    private var postDetailRevision by mutableIntStateOf(-1)
    private var openedQuoteSourceId: String? = null
    private var quoteDetailReadOnly by mutableStateOf(false)
    private var confirmedQuoteSourceId: String? = null
    private var directPostDenied = false
    val postPending: Boolean get() = postDetailRevision != postRevision
    var postReloadRequest by mutableIntStateOf(0)
        private set
    var postLoadFailed by mutableStateOf(false)
        private set
    var editSelection by mutableStateOf<TextRange?>(null)
        private set
    var replyLastSend by mutableStateOf<String?>(null)
    var replyFocusRequest by mutableIntStateOf(0)
        private set
    var replySelection by mutableStateOf<TextRange?>(null)
        private set
    var editDraft by mutableStateOf("")
        private set
    var openedPostId by mutableStateOf<String?>(null)
        private set
    var people by mutableStateOf<List<Row>>(emptyList())
        private set
    var profile by mutableStateOf<Row>(obj())
        private set
    var profileTimeline by mutableStateOf<HomeTimeline?>(null)
        private set
    var profileAccountLoadFailed by mutableStateOf(false)
        private set
    private var profileAccountRevision by mutableIntStateOf(0)
    var profileAccountRetry by mutableIntStateOf(0)
        private set
    var profileReloadRequest by mutableIntStateOf(0)
        private set
    private val followStates = mutableStateMapOf<String, FollowState>()
    private val followRevisions = mutableMapOf<String, Int>()
    private val pendingFollows = mutableStateMapOf<String, Boolean>()
    val followBusy get() = profile.text("id") in pendingFollows
    val followResponses = mutableStateMapOf<String, FollowResponse>()
    val followState: FollowState? get() = followStates[profile.text("id")]
    var federatePost by mutableStateOf(false)
        private set
    val federationAvailable: Boolean
        get() = app.activityPubAvailable == true
    val federationPending: Boolean
        get() = federatePost && app.activityPubAvailable == null
    var query by mutableStateOf("")
    /** The `/search` field; the controller searches it after typing pauses. */
    var searchText by mutableStateOf(globalSearch.query)
    var searchDirectory by mutableStateOf<SearchDirectory?>(null)
        private set
    private var recentSearches by mutableStateOf<List<RecentSearch>>(emptyList())
    private var searchScopeReveal by mutableIntStateOf(0)
    private var returningFromSearchCandidate = false

    fun restoreSearchInput(routeQuery: String, startupInput: String?) {
        if (searchDirectory == null && !returningFromSearchCandidate) {
            searchText = startupInput?.takeIf { it.trim() == routeQuery.trim() } ?: routeQuery
        }
        returningFromSearchCandidate = false
    }

    fun followSearchRoute(route: GlobalSearchRoute, startupInput: String?) {
        globalSearch.followRoute(route)?.let { query ->
            searchDirectory = null
            searchText = startupInput?.takeIf { it.trim() == query.trim() } ?: query
        }
    }

    private fun rememberSearch() {
        val text = searchText.trim()
        if (text.isEmpty() || searchQueryProblem(text) != null) return
        val directory = searchDirectory
        val recent = RecentSearch(text, if (directory == null) globalSearch.type else GlobalSearchType.All,
            directory, if (directory == null) globalSearch.filters else GlobalSearchFilters())
        recentSearches = (listOf(recent) + recentSearches.filterNot { it.text == text }).take(6)
    }

    private fun submitSearch(type: GlobalSearchType = globalSearch.type, filters: GlobalSearchFilters = globalSearch.filters) {
        if (searchDirectory == null) {
            // Keep the existing IME action: search immediately, or refresh the same query.
            if (searchText.trim() == globalSearch.query && type == globalSearch.type && filters == globalSearch.filters) globalSearch.refresh()
            else globalSearch.search(searchText, type, filters)
        }
        rememberSearch()
    }
    var postSelection by mutableStateOf<TextRange?>(null)
    var quoteDraft by mutableStateOf<TimelineItem?>(null)
    var postDraft by mutableStateOf("")
    var replyDraft by mutableStateOf("")
    val bubble = BubbleController(app)
    val joinedThreads get() = app.joinedThreads
    val typing = TypingPresence({ path, method, body -> app.api.request(path, method, body) }, platform.uuid())

    /** [typing] に渡す、会話・スレッドの下書きの本文（スナップショットの読み取り）。 */
    fun draftText(key: String): String = draft(key).text

    var leaveTarget by mutableStateOf<Pair<String, String?>?>(null)
    var photosOpen by mutableStateOf(false)
    var recent by mutableStateOf<List<RecentPhoto>>(emptyList())
    var postDetail by mutableStateOf<List<Row>>(emptyList())
    var saving by mutableStateOf(false)
        private set
    var channelSaveError by mutableStateOf<String?>(null)
    var channelName by mutableStateOf("")
    var channelDescription by mutableStateOf("")
    var channelPrivate by mutableStateOf(false)
        private set
    var channelSensitive by mutableStateOf(false)
        private set
    var channelEncrypted by mutableStateOf(false)
        private set
    var postVisibility by mutableStateOf("unlisted")
        private set
    /** 自分の公開プロフィール（`GET /api/activitypub/profile`）。読み込むまでは null。 */
    var publicProfile by mutableStateOf<Row?>(null)
        private set
    var publicProfileFailed by mutableStateOf(false)
        private set
    var publicProfileSaved by mutableStateOf(false)
        private set
    /** 「再試行」で増やす。取得は画面側の効果がこの値を見て行う（画面を離れると取り消される）。 */
    var publicProfileAttempt by mutableIntStateOf(0)
        private set

    /** 公開プロフィールの編集を開いたときに読む。編集中の欄は、読み込んだ値で始める。 */
    suspend fun loadPublicProfile() {
        publicProfileFailed = false
        val screen = feedScreenRevision
        try {
            val profile = app.api.request("/api/activitypub/profile").jsonObject
            // 編集欄はチャンネルの作成・編集と共用なので、読み込みを始めた編集画面を開いている間だけ書き込む。
            if (!publicProfileEditorIsCurrent(screen)) return
            publicProfile = profile
            // 読み込みを待つ間に書き始めた欄は、読み込んだ値で上書きしない。
            if (channelName.isEmpty()) channelName = profile.text("display_name")
            if (channelDescription.isEmpty()) channelDescription = profile.text("summary")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (publicProfileEditorIsCurrent(screen)) publicProfileFailed = true
        }
    }

    /** 公開プロフィールの編集画面を、[screen] の時点から開いたままか（閉じて開き直した画面には、前の応答を入れない）。 */
    private fun publicProfileEditorIsCurrent(screen: Int) = overlay == "public-profile" && feedScreenRevision == screen

    /** Web の設定と同じ上限（表示名 100 文字、自己紹介 1000 文字）と、制御文字を含まないこと。 */
    fun publicProfileValid(): Boolean {
        val name = channelName.trim()
        return name.codePointCount() <= 100 && name.none { it.isISOControl() } &&
            channelDescription.codePointCount() <= 1000 && '\u0000' !in channelDescription
    }

    var postChannelId by mutableStateOf<String?>(null)
        private set
    private var savedPostSettings by mutableStateOf<Row?>(null)
    val postSettingsReady get() = savedPostSettings != null
    private val postSettingsKey = homePreferenceKey(app, "zoo-home-post-settings:v1:")

    private fun visibilityForDraft(value: String): String =
        PostAudience.optionsForQuote(quoteDraft?.postHeader?.audience)
            .firstOrNull { it.apiValue == value }?.apiValue ?: PostAudience.Unlisted.apiValue

    suspend fun restorePostSettings() {
        if (postSettingsReady) return
        val saved = parseHomePostSettings(readHomePreference(app, postSettingsKey), defaultApub = false)
        postVisibility = visibilityForDraft(saved.text("visibility"))
        federatePost = saved.flag("apub")
        postChannelId = saved.text("channel_id").takeIf(String::isNotEmpty)
        savedPostSettings = saved
    }

    fun postChannelPending(channels: List<SelectionItem>, initialSyncSucceeded: Boolean): Boolean =
        !initialSyncSucceeded && postVisibility != "followers" &&
            postChannelId?.let { id -> channels.none { it.id == id } } == true

    /** Serializes notification-level PATCHes per channel so the last selection is saved last. */
    private val notificationLevelLocks = mutableMapOf<String, Mutex>()
    private val drafts = mutableStateMapOf<String, InputState>().apply { putAll(startupChannelDrafts) }

    /**
     * 今のセッションで同期した一覧（`synchronizedRows`）から、通常の平文チャンネル（DM・暗号化でない）と確認したチャンネル。
     * 下書きと送信待ちの本文は、ここに入ったチャンネルの分だけ端末に書く（[persistable]）。確認するまで（キャッシュの一覧だけ
     * 見えている間や、送信先が一覧に無いとき）はメモリにだけ持ち、確認できたら書く（[confirmDraftChannels]）。
     */
    private val confirmedPlainChannels = mutableSetOf<String>()

    /** 下書き・送信待ちの本文を端末に書いてよいか（確認済みの平文チャンネルで、DM・暗号化と分かっていない）。 */
    private fun persistable(key: String): Boolean = key.substringBefore(':') in confirmedPlainChannels && !memoryOnlyDraft(key)

    /**
     * 会話とスレッドの下書き。本文だけを端末（アカウント単位の保存先）にも残し、アプリを閉じても戻せるようにする
     * （iOS と同じ）。まだ触っていない会話は、保存した本文から始める。送信すると消す。
     * 暗号化チャンネル・DM の下書きは平文で端末に残さず、メモリにだけ持つ（docs/e2ee.md の「平文を残さない」）。
     * DM は平文でも作れる（`createDm` の `encrypted` が false）ので、暗号化の有無によらずメモリだけにする。
     */
    private val draftVersions = mutableMapOf<String, Long>()
    // snapshotFlow also reads drafts. Invalidate the plain cache without writing Compose state during a read.
    // 送信後の打ち直しや A→B→A の編集も、翻訳を始めたときとは別の下書きとして扱う。
    private val draftRevisions = mutableMapOf<String, Long>()
    private fun advanceDraft(key: String) {
        draftRevisions[key] = (draftRevisions[key] ?: 0L) + 1
    }

    private val invalidatedDrafts = mutableSetOf<String>()
    private fun draft(key: String): InputState {
        val version = platform.draftVersion(key)
        if (draftVersions.put(key, version)?.let { it != version } == true && !memoryOnlyDraft(key)) {
            loadedDrafts.remove(key)
            recoveredSends.remove(key)
            draftSources.remove(key)
            invalidatedDrafts.add(key)
            advanceDraft(key)
        }
        val local = drafts[key]
        if (local != null && key !in invalidatedDrafts) return local
        return InputState(text = loadedDrafts.getOrPut(key) { platform.readDraft(key) })
    }

    /**
     * 端末から読み込んだ下書き（まだ入力していない会話の分）。読み込んだ本文は、暗号化と分かって端末の保存値を消したあとも
     * メモリ上の下書きとして残す（未編集の復元本文を失わない）。状態ではなくキャッシュなので、描画中に書いてよい。
     */
    private val loadedDrafts = mutableMapOf<String, String>()

    /** 暗号化チャンネル・DM の、端末に保存した下書きと送信待ちの本文を消す。下書きの本文は先にメモリへ移して残す。 */
    private fun purgeChannelDrafts(channels: Set<String>) {
        if (channels.isEmpty()) return
        platform.readChannelDrafts(channels).forEach { (key, text) -> loadedDrafts.putIfAbsent(key, text) }
        // 初めて DM・暗号化と分かったチャンネルは、メモリ上で消したものがなくても、書き終えたかを確かめる（前に apply で消した
        // 下書きが端末へ書けていなければ、平文が残っている）。書けなければ、書き終えるまで確かめ直す。
        platform.clearChannelDrafts(channels)
        flushInputLater()
        heldPendingSends.entries.removeAll { it.value.substringBefore(':') in channels }
    }

    /** `persist = false` は、端末への保存を呼び出し側が送信待ちの本文と一緒に書くとき。 */
    private fun putDraft(key: String, value: InputState, persist: Boolean = true) {
        val previous = draft(key).text
        invalidatedDrafts.remove(key)
        if (value.text != previous) advanceDraft(key)
        drafts[key] = value
        // 本文を変えたら（全部消したときも）、戻した送信の元の ID は使わない（後で同じ文面を別件として送ったときに、古い ID を
        // 使わない）。戻したときは、本文を入れたあとに元の ID を付け直す（[recoverPendingSend]）。
        if (value.text != previous) recoveredSends[key] = null
        // 入力欄を空にしたら、復元元の送信待ちとの関係も外す（以後に入力した本文は、新しく書いたものとして扱う）。
        if (value.text.isEmpty() && previous.isNotEmpty()) draftSources.remove(key)
        val channel = key.substringBefore(':')
        if (memoryOnlyDraft(key)) { if (purgedDraftChannels.add(channel)) purgeChannelDrafts(setOf(channel)) }
        else if (persist && persistable(key) && value.text != previous) {
            platform.writeDraft(key, value.text)
            draftVersions[key] = platform.draftVersion(key)
        }
    }

    /** 送信待ちの本文を入力欄へ戻す。端末の記録は 1 回の書き込みで移す。 */
    private fun recoverPendingSend(id: String, key: String, text: String, persisted: Boolean, recovered: RecoveredSend) {
        // 同じ内容をそのまま送り直すときは、元の送信 ID を使う（元の送信が後から届いていても、二重にしない）。
        // 本文を入れた（本文の変更で印が外れた）あとに付ける。添付だけの送信（本文が空）でも同じ。
        if (persisted && persistable(key)) {
            putDraft(key, InputState(text), persist = false)
            recoveredSends[key] = recovered
            draftSources.remove(key)
            platform.movePendingSendToDraft(id, key, text, recovered.json())
            draftVersions[key] = platform.draftVersion(key)
        } else if (persisted && !memoryOnlyDraft(key)) {
            // まだ平文と確認していない。本文はメモリに戻し、端末の送信待ちは確認できるまで残す。
            putDraft(key, InputState(text))
            recoveredSends[key] = recovered
            heldPendingSends[id] = key
            draftSources[key] = id
        } else {
            putDraft(key, InputState(text))
            recoveredSends[key] = recovered
            draftSources.remove(key)
            if (persisted) platform.removePendingSend(id)
            if (persistable(key)) platform.writeRecoveredSend(key, recovered.json())
        }
    }

    /** 暗号化を確認したチャンネル（このセッションで端末の下書きを消し終えたもの）。 */
    private val purgedDraftChannels = mutableSetOf<String>()

    /**
     * 平文のときに端末へ保存した下書きを、暗号化に切り替わったと分かった時点で、チャンネル本体と配下の全スレッドの分まで消す。
     * 開いていないスレッドの下書きも残さない。チャンネル一覧が変わるたびに呼ぶ。
     */
    fun purgeEncryptedDrafts(channels: List<Row>, synced: List<Row>? = app.repo.channels.synchronizedRows.value) {
        // 暗号化の判定は一覧を 1 回だけ走査して求める（行ごとに isEncryptedChannel を呼ぶと一覧の長さの 2 乗になる）。
        val encrypted = app.encryptedChannelIds(channels)
        val purge = mutableSetOf<String>()
        channels.forEach { row ->
            val id = row.text("id")
            if (id.isBlank()) return@forEach
            if (id in encrypted || row.isDmChannel()) memoryOnlyDraftChannels.add(id)
            if (id in memoryOnlyDraftChannels && purgedDraftChannels.add(id)) purge += id
        }
        // 端末の保存値は、消すチャンネルをまとめて 1 回だけ走査する。
        purgeChannelDrafts(purge)
        confirmDraftChannels(synced)
    }

    /**
     * 保存を待っている下書きのチャンネルを、今の接続で同期した一覧で確かめる。通常の平文チャンネルなら、メモリの下書き
     * （空にした・送ったものは空として）を端末に書く。DM・暗号化ならメモリにだけ残す。一覧に無いものは待ち続ける。
     */
    fun confirmDraftChannels(synced: List<Row>?) {
        // 前に端末へ書けなかった書き込み（確認・下書きの削除・暗号化と分かったチャンネルの消去）は、書き終えるまで同期のたびに
        // 確かめ直す（メモリ上の値は書いてあるので、書き終えるのを待つだけでよい）。
        if (platform.inputUnflushed) flushInputLater()
        if (synced == null) return
        // 暗号化は一覧から 1 回で求めた集合で判定し、保存を待っているものは、新しく確認したチャンネルの分だけまとめて照合する
        // （チャンネルごとに一覧や下書きを走査しない）。
        val encrypted = app.encryptedChannelIds(synced)
        val memoryOnly = mutableSetOf<String>()
        val purge = mutableSetOf<String>()
        val plain = mutableSetOf<String>()
        synced.forEach { row ->
            val id = row.text("id")
            if (id.isBlank()) return@forEach
            if (id in encrypted || row.isDmChannel()) {
                // 平文と確認したあとに暗号化されたチャンネルも、以後は端末に書かない。
                confirmedPlainChannels.remove(id)
                memoryOnlyDraftChannels.add(id)
                memoryOnly += id
                if (purgedDraftChannels.add(id)) purge += id
            } else if (confirmedPlainChannels.add(id) && id !in memoryOnlyDraftChannels && pendingDm(id) == null) plain += id
        }
        purgeChannelDrafts(purge)
        fun channelOf(key: String) = key.substringBefore(':')
        if (memoryOnly.isNotEmpty()) {
            // 確認前に送った本文も、端末には書かずにメモリにだけ残す。戻すまで残していた前回の送信待ちは消す。
            deferredPendingSends.entries.removeAll { channelOf(it.value.key) in memoryOnly }
            heldPendingSends.entries.removeAll { (sendId, key) ->
                (channelOf(key) in memoryOnly).also { if (it) platform.removePendingSend(sendId) }
            }
        }
        if (plain.isEmpty()) return
        // 下書き・戻した送信の記録・送信待ちは、まとめて 1 回の編集で書く（途中で終了しても、本文と元の ID を失わず、
        // 下書きと送信待ちの両方にも残らない）。
        val draftWrites = mutableMapOf<String, String>()
        drafts.forEach { (key, value) ->
            if (key !in invalidatedDrafts && channelOf(key) in plain && value.text != platform.readDraft(key)) draftWrites[key] = value.text
        }
        // 戻した送信の記録も、メモリの状態（使った・消したものは null）に合わせる。
        val recoveredWrites = recoveredSends.filterKeys { channelOf(it) in plain }.mapValues { (_, recovered) -> recovered?.json() }
        // 戻すまで端末に残していた前回の送信待ちは、今も入力欄か確認前の送信の復元元（[draftSources]）なら、今の下書きと送信待ちへ
        // 移す。入力欄を空にして書き直したなどで復元元でなくなったものは、送信待ちのまま残す（今の下書きと別の本文を、消さずに
        // 再起動後も戻せる）。
        val held = heldPendingSends.filterValues { channelOf(it) in plain }
        val sendSources = deferredPendingSends.values.mapNotNullTo(mutableSetOf()) { it.source }
        val moved = held.filter { (sendId, key) -> draftSources[key] == sendId || sendId in sendSources }
        val pendingRemovals = moved.keys.toSet()
        moved.values.forEach { key -> draftWrites[key] = draft(key).text }
        // 確認前に送った本文は、応答を待っているものも送れなかったものも（起動中に送った本文も含む）、元の ID の送信待ちとして
        // 同じ書き込みで書く（下書きを消したあとに終了しても、本文と送信 ID を失わない）。送れたら、送信の処理が消す。
        val pendingWrites = deferredPendingSends.filter { (_, deferred) ->
            channelOf(deferred.key) in plain && !deferred.written && persistable(deferred.key)
        }.mapValues { (_, deferred) -> deferred.record }
        // 以後の要求は、ここで書く送信待ちに頼る。要求の前に、端末へ書き終えたかを確かめる（[AndroidPlatform.flushInput]）。
        fun unchanged(key: String) = draftVersions[key]?.let { it == platform.draftVersion(key) } ?: true
        val owned = draftWrites.filterKeys(::unchanged)
        platform.writeConfirmed(owned, recoveredWrites.filterKeys(::unchanged), pendingWrites, pendingRemovals)
        owned.keys.forEach { draftVersions[it] = platform.draftVersion(it) }
        heldPendingSends.keys.removeAll(held.keys)
        pendingWrites.keys.forEach { deferredPendingSends[it]?.written = true }
        // 送れなかった送信待ちは、このあと要求を始めないので、ここで端末へ書き終えたかを確かめる（IO のスレッドで待つ）。
        if (pendingWrites.isNotEmpty()) flushInputLater()
    }

    /** 要求を伴わない書き込みを、端末へ書き終えたか確かめる（IO のスレッドで待つ。書けなければ確かめ直す）。 */
    private fun flushInputLater() {
        app.scope.launch { platform.flushInput() }
    }

    /**
     * 端末へ書けなかった入力の書き込みを、書き終えるまで間隔を空けて確かめ直す（5 秒から倍にして 60 秒まで）。同じ一覧の
     * 再同期は通知されないので、一覧の変化を待たない。書けたら止め、画面を閉じたら止める。
     */
    private val flushRetry: Job = app.scope.launch {
        platform.inputUnflushedState.collectLatest { unflushed ->
            if (!unflushed) return@collectLatest
            var wait = 5_000L
            while (true) {
                delay(wait)
                if (platform.flushInput()) break
                wait = (wait * 2).coerceAtMost(60_000L)
            }
        }
    }

    /**
     * 平文と確認する前のチャンネル（[confirmedPlainChannels] に無いもの）へ送った本文。確認するまでは端末に書かず、
     * 通常の平文チャンネルと確認したら、応答を待っているものも送れなかったものも送信待ちとして書く（アプリを閉じても戻せる）。
     * 確認後に送れなかったものは、その時点で書く（[persistDeferredSend]）。
     */
    private class DeferredPendingSend(val key: String, private val base: JsonObject) {
        var failed = false
        var written = false
        /** 登録済みスラッシュコマンドの API の要求を始めた（元の ID では実行を確かめられない）。 */
        var command = false
        /** この送信が入力欄から引き継いだ復元元（[draftSources]）。確認の書き込みで、この送信の送信待ちに置き換える。 */
        var source: String? = null
        val record: JsonObject get() = if (command) JsonObject(base + ("command" to JsonPrimitive(true))) else base
    }
    private val deferredPendingSends = mutableMapOf<String, DeferredPendingSend>().apply {
        // 起動中に送った本文は、入力欄から消えている。平文と確認して下書きを消す書き込みで、送信待ちとして一緒に書く
        // （送信を始める前に終了しても、本文と元の ID を失わない）。送ったら消し、入力欄に戻したら除く。
        startupSends.forEach { send ->
            put(send.id, DeferredPendingSend(send.channelId, JsonObject(obj("key" to send.channelId, "text" to send.text,
                "created_at" to platform.now()) + RecoveredSend(send.id, send.text, emptyList(), emptySet()).attachments())).apply { failed = true })
        }
    }

    /** 送信に失敗して入力欄に戻した送信（入力欄 → 送信）。平文と確認したチャンネルでは、下書きと一緒に端末にも置く。 */
    // 値が null のものは、戻した送信を使った・下書きを消した印（端末の記録がまだ残っていても読まない）。
    private val recoveredSends = mutableMapOf<String, RecoveredSend?>().apply { putAll(startupRecoveredSends) }

    /** 入力欄に戻した送信を取り出す（メモリに無ければ端末から読む）。取り出したあとは使えない印を付ける。 */
    private fun takeRecoveredSend(key: String): RecoveredSend? {
        val saved = if (key in recoveredSends) recoveredSends[key] else platform.readRecoveredSend(key)?.let(RecoveredSend::from)
        recoveredSends[key] = null
        return saved
    }

    /**
     * 平文と確認する前に「下書きに戻す」を押した、前回の送信待ち（送信 ID → 入力欄）。戻した本文はメモリにだけ置き、
     * 端末の記録は、平文と確認して下書きへ移せるまで残す（確認前に終了しても本文を失わない）。DM・暗号化と分かったら消す。
     */
    private val heldPendingSends = mutableMapOf<String, String>()

    /**
     * 入力欄の本文の復元元（入力欄 → [heldPendingSends] の送信 ID）。再送に使う元の ID（[recoveredSends]）と違い、本文を
     * 編集しても残す（末尾に空白を足したコマンドも、同じコマンドとして実行される）。入力欄を空にしたとき、送信が引き継いだときに外す。
     * 送信は、要求の前（コマンド）か届いたあと（通常の投稿）に、復元元の送信待ちを消す（再起動後に戻して二重に送らせない）。
     */
    private val draftSources = mutableMapOf<String, String>()

    /**
     * 平文と確認する前に、端末に残る下書き（前回のアプリで書いたもの）に頼っている送信（入力欄 → 送信 ID）。入力欄から送った
     * 送信は、送るときにほかの送信が 1 つも無ければ、端末の下書きを引き継ぐ（届いたら消す・コマンドの要求の前に消す）。ほかの
     * 送信が残っている間に送った本文は引き継がない（先に送った本文の、端末に残る唯一の写しを消さない）。送信は、届いた・
     * 実行されたかを確かめられない（本文を戻せない）ときに外し、送れなかったあいだは残す。入力欄へ戻したら外す（入力欄が引き継ぐ）。
     */
    // 起動中に送った本文も、端末の下書きから送ったもの。届くか入力欄へ戻すまで残す（あとで入力欄から送った本文が届いても、
    // 戻した本文や、まだ送っている本文の端末の下書きを消さない）。
    private val diskDraftSends = mutableMapOf<String, MutableSet<String>>().apply {
        startupSends.forEach { getOrPut(it.channelId) { mutableSetOf() }.add(it.id) }
    }

    private fun releaseDiskDraft(key: String, id: String) {
        val sends = diskDraftSends[key] ?: return
        sends.remove(id)
        if (sends.isEmpty()) diskDraftSends.remove(key)
    }

    /** [id] が、[key] の入力欄に戻して端末に残している送信待ちなら、その ID。 */
    private fun heldSource(key: String, id: String?): String? = id?.takeIf { heldPendingSends[it] == key }

    private fun persistDeferredSend(id: String, deferred: DeferredPendingSend) {
        if (!deferred.failed || deferred.written || !persistable(deferred.key)) return
        platform.writePendingSend(id, deferred.record)
        deferred.written = true
    }

    /** 下書きを端末に保存しないチャンネル（暗号化を確認したチャンネルと DM）。暗号化は解除されないので、一度入れたら外さない。 */
    private val memoryOnlyDraftChannels = mutableSetOf<String>()

    private fun memoryOnlyDraft(key: String): Boolean =
        key.substringBefore(':').let { it in memoryOnlyDraftChannels || pendingDm(it) != null || app.isEncryptedChannel(it) }

    private fun inputKey(channelId: String?, threadId: String?) =
        channelId?.let { it + (threadId?.let { ":$it" } ?: "") }

    fun expandedInput(channelId: String?, threadId: String?): Boolean =
        inputKey(channelId, threadId)?.let { draft(it).expanded } == true

    fun collapseInput(channelId: String?, threadId: String?): Boolean {
        val key = inputKey(channelId, threadId) ?: return false
        val draft = draft(key).takeIf { it.expanded } ?: return false
        putDraft(key, draft.copy(expanded = false))
        return true
    }

    private fun AttachmentDrafts.maxImageSize() {
        acceptedTypes = imageTypes
        maximumBytes = 8L * 1024 * 1024
        enabled = true
    }

    var linkEmojiDemandCount by mutableIntStateOf(0)
        private set

    var linkEmojiDemandVersion by mutableLongStateOf(0L)
        private set

    fun setLinkEmojiDemand(active: Boolean) {
        linkEmojiDemandCount += if (active) 1 else -1
        if (active) linkEmojiDemandVersion++
    }

    val workspaceEmojiIndex by derivedStateOf {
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
        app.noteUnknownEmojis(row.nested("display_data").nested("emojis").keys)
        if (entry.postHeader == null) searchPreviewLinks.remember(row, entry.link.takeUnless { row.present("deleted_at") })
        return withOperationStatus(entry)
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

    fun withOperationStatus(entry: TimelineItem): TimelineItem {
        val parent = entry.replyTo?.post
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

    private fun summalyCard(url: String, attachedImages: Set<String> = emptySet()): EntryCard? {
        val preview = app.previews.cached(url) ?: return null
        return summalyCard(url, preview, attachedImages)
    }

    private fun displayEmoji(
        data: Row, metadata: Row, body: String, isPost: Boolean, displayedBlocks: List<String> = emptyList(),
    ): Map<String, TimelineMedia> =
        timelineBodyEmojis(app.config.apiBaseUrl, data, metadata, body, isPost, workspaceEmojiIndex, displayedBlocks)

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

    private val startupSendOrder = StartupSendOrder(startupSends)

    suspend fun replaySend(send: StartupAction.Send) {
        try {
            // A cached channel can have changed its encryption setting since it was last opened.
            val channel = withTimeoutOrNull(10_000) {
                val channels = syncedChannelRows.filterNotNull().first()
                snapshotFlow { platform.env.online }.first { it }
                channels.firstOrNull { it.text("id") == send.channelId && !it.present("archive_at") && !it.present("deleted_at") }
            }
            if (channel == null) {
                // 今の一覧で送信先を確認できなかった（DM かもしれない）。戻した本文は、確認できるまで端末に書かない。
                restoreUnsentMessage(send)
                return
            }
            // 送信先を確かめた同期済みの一覧で、平文かどうかを先に確定する（送信待ちとして端末に書くかを決める）。
            syncedChannelRows.value?.let(::confirmDraftChannels)
            // 確認の書き込み（起動中の本文を元の ID の送信待ちとして書き、下書きを消す）を端末へ書けなければ、送らずに本文を戻す
            // （送信 ID を残せないまま送って、届いたあとに終了すると、再起動後に下書きから別の ID で送り直せてしまう）。
            // DM・暗号化と分かったときは、何も端末に書いていないので確かめない。
            if (persistable(send.channelId) && !platform.flushInput()) {
                restoreUnsentMessage(send)
                return
            }
            sendRestored(send, channel)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            restoreUnsentMessage(send)
        } finally {
            startupSendOrder.complete(send.channelId)
        }
    }

    /** 同期済みの一覧で確かめた送信先へ、起動中に送った本文を送る。 */
    internal suspend fun sendRestored(send: StartupAction.Send, channel: Row) {
        if (channel.indicatesEncryption()) app.rememberEncryptedChannel(send.channelId)
        val job = queueSend(false, send.channelId, send.channelId, channel.flag("is_nsfw"), restoredSend = send)
        if (job == null) restoreUnsentMessage(send) else job.join()
    }

    private fun restoreUnsentMessage(send: StartupAction.Send) {
        outgoing.removeAll { it.entry.id == send.id }
        val key = send.channelId
        val draft = draft(key)
        val text = listOf(draft.text, send.text).filter(String::isNotEmpty).joinToString("\n")
        // 戻した送信を起動中に送り直した本文（元の ID を持つ）は、本文だけを戻したなら元の ID も戻す（次の送り直しで二重にしない）。
        // 待っている間に書いた本文と合わせたときは、別の投稿として新しい ID で送る。
        val recovered = if (send.reusesId && text == send.text) RecoveredSend(send.id, send.text, emptyList(), emptySet()) else null
        val pending = deferredPendingSends.remove(send.id)?.written == true
        // 戻した本文は入力欄にある。端末の下書きは、入力欄が引き継ぎ直す（ほかの送信が残っていれば、それが終わるまで消さない）。
        releaseDiskDraft(key, send.id)
        if (pending && persistable(key)) {
            // 送信待ちとして書いていた本文は、下書きと元の ID へ 1 回の書き込みで移す。
            putDraft(key, draft.copy(text = text, selection = null), persist = false)
            recoveredSends[key] = recovered
            platform.movePendingSendToDraft(send.id, key, text, recovered?.json())
            draftVersions[key] = platform.draftVersion(key)
        } else {
            putDraft(key, draft.copy(text = text, selection = null))
            if (recovered != null) {
                recoveredSends[key] = recovered
                if (persistable(key)) platform.writeRecoveredSend(key, recovered.json())
            }
            if (pending) platform.removePendingSend(send.id)
        }
        app.toast = app.t("common.writeError")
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
                quoteDraft = action.item
                postVisibility = visibilityForDraft(postVisibility)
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
    fun openPdfExternally(source: DocumentSource.Signed) {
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

    fun confirmDelete(post: Boolean) {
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

    fun refreshActiveProfile(includeHead: Boolean = true) {
        if (overlay != "profile" || !platform.env.online || !platform.env.visible) return
        val timeline = profileTimeline ?: return
        timeline.requestProfileRefresh(includeHead)
    }

    private fun setProfileTimeline(id: String?) {
        profileTimeline?.close()
        profileTimeline = id?.let { HomeTimeline(app, app.scope, actorId = it).apply { restoreCachedWindow() } }
    }

    private var restoredFeedRevision by mutableIntStateOf(-1)
    val feedDisplayReady: Boolean get() = restoredFeedRevision == feedScreenRevision

    suspend fun restoreFeedDisplay() {
        val revision = feedScreenRevision
        if (feedDisplayReady) return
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
                if (!directPostDenied && saved.any { it.postId() == id }) {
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
        postLoadFailed = false
        try {
            refreshOpenPost(id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (overlay == "post" && openedPostId == id) postLoadFailed = true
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
        people = if (term.isBlank()) emptyList()
        else app.api.request("/api/activitypub/search?q=${term.encodeURLParameter()}").rows()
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

    suspend fun observeProfileAccount() {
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

    private fun draftTranslation(key: String, original: String): DraftTranslation {
        val version = draftRevisions[key] ?: 0L
        val channel = key.substringBefore(':')
        val thread = key.substringAfter(':', "").ifBlank { null }
        fun current() = navigation.visible && navigation.channelId == channel && navigation.thread == thread &&
            draft(key).text == original && (draftRevisions[key] ?: 0L) == version && app.translations.available(channel)
        fun replace(text: String) = putDraft(key, draft(key).copy(text = text, selection = TextRange(text.length)))
        return DraftTranslation(key, version, translate = { target ->
            val result = if (current()) app.translations.draft(channel, original, target) else null
            when {
                result == null -> null
                !current() -> {
                    app.toast = app.t("translation.errors.draftChanged")
                    null
                }
                result == original -> null
                else -> {
                    replace(result)
                    draftRevisions[key]
                }
            }
        }, restore = { if (current()) replace(it) })
    }

    fun input(
        key: String, canPost: Boolean, candidates: MentionCandidates? = null, sensitiveChannel: Boolean = false,
        notices: List<String> = emptyList(), typing: String? = null, canTranslate: Boolean = false,
    ): TimelineInput = object : TimelineInput {
        override val expanded by derivedStateOf { draft(key).expanded }
        override val lastSend by derivedStateOf { draft(key).lastSend }

        override fun current() = composerState(key, canPost, sensitiveChannel).copy(
            mentionCandidates = candidates, notices = notices, typing = typing,
            draftKey = key,
            translation = if (canTranslate) draftTranslation(key, draft(key).text) else null,
        )
    }

    private fun composerState(key: String, canPost: Boolean, sensitiveChannel: Boolean): InputState {
        val draft = draft(key)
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

    private val pinCacheKey get() = channelPinCacheKey(app.config.apiBaseUrl, app.config.userId)

    /** 前回サーバーで確定したピン留めを、取得を待たずに出す。サーバーの応答を採用済みなら使わない。 */
    suspend fun loadCachedPins() {
        if (pinCacheRead) return
        pinCacheRead = true
        val cached = try { platform.readCache(pinCacheKey) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { null }
        val state = cached?.let(::decodeChannelPinCache) ?: return
        if (!pinsFromServer) {
            confirmedPins = state
            persistedPins = state
        }
    }

    suspend fun refreshPins() {
        channelPinState(app.api.request("/api/channel-pins"))?.let { adoptPins(it) }
    }

    /** 応答を採用する。並行した取得や書き込みの応答が前後しても、古い版で巻き戻さない。 */
    private suspend fun adoptPins(state: ChannelPinState) {
        if (pinsFromServer && state.version < confirmedPins.version) return
        pinsFromServer = true
        confirmedPins = state
        pinCacheLock.withLock {
            // 待っている間に新しい版を採用していたら、その版を保存する（古い版で上書きしない）。
            val latest = confirmedPins
            if (latest == persistedPins) return@withLock
            try {
                platform.writeCache(pinCacheKey, encodeChannelPinCache(latest))
                persistedPins = latest
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
            }
        }
    }

    /** 応答を待たずに一覧へ反映してから送る。失敗したら重ねた操作を外して元の並びに戻す。 */
    private fun setChannelPinned(channelId: String, pinned: Boolean) {
        if (!platform.env.online) {
            app.toast = app.t("common.errors.network")
            return
        }
        val operation = PendingPin(++pinOperationSeq, channelId, pinned)
        pendingPins = pendingPins + operation
        app.scope.launch {
            try {
                pinWriteLock.withLock {
                    val response = if (pinned) app.api.request("/api/channel-pins", "POST", obj("channel_id" to channelId))
                        else app.api.request("/api/channel-pins/${channelId.encodeURLParameter()}", "DELETE")
                    val state = channelPinState(response)
                    if (state != null) adoptPins(state) else refreshPins()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                app.toast = app.t("common.errors.network")
            } finally {
                pendingPins = pendingPins.filterNot { it.id == operation.id }
            }
        }
    }

    /** `refreshList` が false のときは、参加中スレッドの一覧を読み直さない（続く操作のあとに 1 回だけ読み直す）。 */
    suspend fun loadThread(id: String, operation: String? = null, refreshList: Boolean = true) {
        val path = "/api/threads/${id.encodeURLParameter()}"
        val result = try {
            if (operation == null) app.api.request(path) else app.api.request("$path/$operation", "POST")
        } catch (failure: ApiException) {
            if (operation == null && failure.status in setOf(403, 404, 410)) joinedThreads.removeThread(id)
            throw failure
        }
        if (navigation.thread == id) threadDetails = result.jsonObject.nested("data")
        if (operation == "leave") joinedThreads.removeThread(id)
        if (operation != null && refreshList) app.refreshJoinedThreads()
    }

    fun threadSettings(threadId: String, canManage: Boolean, member: Boolean): List<SettingsGroup> {
        val detail = threadDetails.takeIf { it.text("id") == threadId } ?: return emptyList()
        val joined = detail.text("membership") == "joined"
        val archived = detail.present("thread_archive_at")
        return listOf(SettingsGroup(app.t("threads.title"), buildList {
            if (archived && canManage) {
                if (!joined) add(SettingsEntry.Destination("thread-reopen-and-join", app.t("threads.reopenAndJoin")))
                add(SettingsEntry.Destination("thread-unarchive", app.t("threads.reopen")))
            } else if (!archived && member) {
                add(SettingsEntry.Destination(if (joined) "thread-leave" else "thread-join", if (joined) app.t("members.leave") else app.t("members.join")))
            }
            add(SettingsEntry.Destination("thread-members", app.t("bubbleChat.participants"), detail.text("participant_count").ifBlank { null }))
        }))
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

    fun forgetSearchPreviews(rows: List<Row>) {
        rows.forEach { row ->
            if (row.present("deleted_at") || row.present("ciphertext")) {
                searchPreviewLinks.remove(row.text("channel_id"), row.text("id"))
                if (row.present("deleted_at")) globalSearch.removeDeletedMessage(row.text("channel_id"), row.text("id"))
            }
        }
    }

    fun searchScreen(
        users: Map<String, Row>, channels: List<Row>, members: List<Row>, deniedChannels: Set<String>,
    ): AndroidScreen.Search {
        val search = globalSearch
        val memberChannels = searchMemberChannels(members)
        val guest = isSearchGuest(users[app.config.userId])
        // 候補と本文の結果で、同じ名簿と暗号化 ID を使う。
        val encryptedChannels = app.encryptedChannelIds(channels)
        val accessibleChannels = channels.filter { channel ->
            val id = channel.text("id")
            id !in deniedChannels && searchChannelVisible(channel, id in memberChannels, guest, id in encryptedChannels)
        }
        val channelsById = accessibleChannels.associateBy { it.text("id") }
        val messagesByChannel = mutableMapOf<String, Map<String, Row>>()
        val year = platform.day(platform.now()).substringBefore('/')
        return AndroidScreen.Search(SearchScreenState(
            searchText, search.query, search.type,
            if (searchDirectory != null || searchText.trim() != search.query) emptyList() else search.items.mapNotNull { row ->
                val channel = channelsById[row.text("channel_id")] ?: return@mapNotNull null
                val file = isGlobalSearchFile(row, search.type)
                val dm = channel.isDmChannel() || row.isDmChannel()
                val searchAuthor = row.nested("author")
                val user = users[row.text("user_id")] ?: searchAuthor
                val link = if (file || row.text("kind") == "note") null else {
                    val current = messagesByChannel.getOrPut(row.text("channel_id")) {
                        app.repo.cachedMessages(row.text("channel_id")).associateBy { it.text("id") }
                    }[row.text("id")]
                    searchPreviewLinks.cached(row, current)
                }
                val createdAt = row.text("created_at")
                val day = platform.day(createdAt).let { if (it.substringBefore('/') == year) it.substringAfter('/') else it }
                // コードの開始記号を失わないよう、検索結果は MFM の描画後に短縮する。
                val body = if (file) row.text("file_name") else row.text("snippet")
                val emoji = if (file) emptyMap() else displayEmoji(row, row, body, isPost = false)
                SearchResultItem(
                    key = globalSearchKey(row, search.type),
                    author = user.dmUserName() ?: searchAuthor.dmUserName() ?: app.t("sync.user"),
                    body = body,
                    time = listOf(day, platform.time(createdAt)).filter { it.isNotBlank() }.joinToString(" "),
                    destination = if (dm) dmTitle(channel, users, members) else row.text("channel_name"),
                    dm = dm,
                    inThread = row.text("parent_id").isNotEmpty(),
                    file = file,
                    fileSize = if (file) attachmentSize(row.text("file_size")) else null,
                    emoji = emoji,
                    needsWorkspaceEmoji = !file && hasMissingWorkspaceEmoji(body, emoji),
                    avatar = timelineAvatarUrl(app.config.apiBaseUrl, user, searchAuthor),
                    media = if (file) searchImage(row, channel) else null,
                    linkCard = link?.let { summalyCard(it) },
                )
            },
            loading = search.loading, loadingOlder = search.loadingOlder, error = search.error, loaded = search.loaded,
            canLoadOlder = search.nextCursor != null, searchedUntil = search.searchedUntil,
            problem = searchQueryProblem(search.query),
            filters = if (searchDirectory == null) searchFilters(users, accessibleChannels) else SearchFilterState(),
            directory = searchDirectory,
            candidates = searchCandidates(users.values, accessibleChannels),
            recent = recentSearches,
            scopeReveal = searchScopeReveal,
        ))
    }

    private fun searchCandidates(users: Collection<Row>, channels: List<Row>): List<SearchCandidate> {
        val text = searchText.trim()
        val search = globalSearch
        val directory = searchDirectory
        if (text.isEmpty() || (directory == null && search.type != GlobalSearchType.All)) return emptyList()
        val limit = if (directory == null) 3 else 20
        return buildList {
            val channelTerm = text.removePrefix("#")
            if (directory != SearchDirectory.Users && !text.startsWith('@') && channelTerm.isNotBlank()) {
                channels.asSequence()
                    .filter { !it.isDmChannel() && it.text("channel_name").contains(channelTerm, ignoreCase = true) }
                    .sortedWith(compareBy<Row>(
                        { !it.text("channel_name").equals(channelTerm, ignoreCase = true) },
                        { it.text("channel_name").lowercase() },
                    )).take(limit).forEach {
                        add(SearchCandidate(it.text("id"), SearchDirectory.Channels, it.text("channel_name"),
                            privateChannel = it.flag("is_private")))
                    }
            }
            val userTerm = text.removePrefix("@")
            if (directory != SearchDirectory.Channels && !text.startsWith('#') && userTerm.isNotBlank()) {
                users.asSequence().filter(::isSearchUser)
                    .filter { author(it).contains(userTerm, ignoreCase = true) || it.text("user_name").contains(userTerm, ignoreCase = true) }
                    .sortedWith(compareBy<Row>(
                        { !it.text("user_name").equals(userTerm, ignoreCase = true) && !author(it).equals(userTerm, ignoreCase = true) },
                        { author(it).lowercase() },
                    )).take(limit).forEach {
                        add(SearchCandidate(it.text("id"), SearchDirectory.Users, author(it),
                            it.text("user_name").takeIf(String::isNotBlank)?.let { name -> "@$name" }))
                    }
            }
        }
    }

    private fun openSearchCandidate(action: AndroidUiAction.OpenSearchCandidate) {
        when (action.directory) {
            SearchDirectory.Channels -> {
                val channel = currentSearchChannel(action.id)?.takeUnless { it.isDmChannel() } ?: return
                rememberSearch()
                returningFromSearchCandidate = true
                navigation.navigate("/channels/${channel.text("id").encodeURLParameter()}")
            }
            SearchDirectory.Users -> {
                val user = app.repo.users.displayRows.value.firstOrNull {
                    it.text("id") == action.id && isSearchUser(it)
                } ?: return
                rememberSearch()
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

    fun dismissDeniedVideo(selection: TimelineMediaSelection) {
        if (mediaPreview !== selection) return
        mediaPreview = null
        platform.toast(app.t("android.media.video") + " — " + app.t("android.media.previewFailed"))
    }

    fun canKeepMediaPreview(selection: TimelineMediaSelection): Boolean {
        val target = selection.searchTarget ?: return true
        val channel = currentSearchChannel(target.channelId) ?: return false
        if (channel.flag("is_nsfw") && !selection.selected.sensitive) return false
        val message = target.messageId?.let { app.repo.linkedMessages.peek(target.channelId, it) }
        return message == null || !searchParentUnavailable(message)
    }

    fun dismissUnavailableSearchPreview(selection: TimelineMediaSelection, message: LinkedMessageState) {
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
            rememberSearch()
            mediaPreview = selection
        }
    }

    private fun searchImage(row: Row, channel: Row): TimelineMedia? =
        timelineAttachmentMedia(row, mediaName)?.takeIf { it.kind == TimelineMediaKind.Image }
            ?.let { it.copy(sensitive = it.sensitive || channel.flag("is_nsfw")) }

    /** Web's picker choices: the user first, then names in order; channels that search can reach (no DMs or encrypted ones). */
    private fun searchFilters(users: Map<String, Row>, channels: List<Row>): SearchFilterState {
        val filters = globalSearch.filters
        val me = app.config.userId
        val people = users.values
            .sortedWith(compareBy<Row>({ it.text("id") != me }, { author(it).lowercase() }))
            .map { user ->
                val name = author(user)
                SearchFilterOption(
                    user.text("id"),
                    if (user.text("id") == me) app.t("globalSearch.filters.me", "name" to name) else name,
                    user.text("user_name").ifBlank { null }?.let { "@$it" },
                )
            }
        val reachable = visibleChannels(channels)
            .filterNot { it.isDmChannel() }
            .map {
                SearchFilterOption(it.text("id"), it.text("channel_name"),
                    mark = if (it.flag("is_private")) SearchFilterMark.PrivateChannel else SearchFilterMark.Channel)
            }
        val today = searchToday()
        return SearchFilterState(people, reachable, filters.from, filters.channels, filters.mine, filters.noBots,
            searchPeriodOf(filters, today), filters.after, filters.before?.let { shiftSearchDay(it, -1) }, today)
    }

    fun dmTitle(channel: Row, users: Map<String, Row>, members: List<Row>): String {
        val name = channel.text("channel_name")
        val id = channel.text("id")
        return dmDisplay(name, app.config.userId, users, app.env.locale, { app.t(it) }) {
            pendingDms.entries.firstOrNull { it.value.text("id") == id }?.key?.members
                ?: members.filter { it.text("channel_id") == id }.map { it.text("user_id") }
        }.title
    }

    fun canEditMembers(channel: Row): Boolean = !channel.flag("is_dm") &&
        !channel.present("archive_at") && canManage(channel, app.config.userId, app.canAdminister)

    fun addMember(channel: Row, userId: String) {
        if (!canEditMembers(channel)) return
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/users", "POST", obj("user_id" to userId))
            query = ""
            overlay = "members"
        }
    }

    fun removeMember(channel: Row, userId: String) {
        if (!canEditMembers(channel) || userId == app.config.userId) return
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/users/${userId.encodeURLParameter()}", "DELETE")
            memberToRemove = null
        }
    }

    private fun channelVisibility(channel: Row, encrypted: Boolean): Pair<UiIcon, String> = when {
        encrypted -> UiIcon.ChannelLockKeyhole to app.t("channelLink.encryptedChannel")
        channel.isDmChannel() -> UiIcon.Groups to app.t("dms.title")
        channel.flag("is_private") -> UiIcon.ChannelLock to app.t("channelLink.privateChannel")
        else -> UiIcon.ChannelHash to app.t("android.channel.publicChannel")
    }

    private fun channelPin(channel: Row, member: Boolean): SettingsEntry.Destination? {
        if (!member || channel.present("archive_at")) return null
        val pinned = channel.text("id") in pins
        return SettingsEntry.Destination(
            if (pinned) "unpin" else "pin",
            if (pinned) app.t("channelPins.unpin") else app.t("channelPins.pin"),
        )
    }

    fun channelHeaderDetails(
        channel: Row, member: Boolean, encrypted: Boolean, notificationLevel: String?, memberCount: String?,
    ): ChannelHeaderDetails {
        val visibility = channelHeaderVisibility(channel, encrypted)
        val archived = channel.present("archive_at")
        return ChannelHeaderDetails(
            visibility = visibility?.first,
            visibilityLabel = visibility?.second?.let { app.t(it) }.orEmpty(),
            topic = channel.text("topic"),
            memberCount = memberCount,
            canAddMember = canEditMembers(channel),
            notificationLevel = if (member && !archived) notificationLevelLabel(notificationLevel) else null,
            pin = channelPin(channel, member),
            archived = archived,
        )
    }

    private fun notificationLevelLabel(level: String?): String = app.t(when (level) {
        "all" -> "android.channel.notifyAllPosts"
        "mentions" -> "notifications.filterMentions"
        "mute" -> "android.channel.notifyMentionsOnly"
        else -> "notifications.levelLoading"
    })

    private fun channelNotificationEntries(level: String?): List<SettingsEntry> {
        if (level == null) return listOf(SettingsEntry.Information("notification:loading", notificationLevelLabel(null)))
        return listOf(
            SettingsEntry.Choice("notification:all", notificationLevelLabel("all"), level == "all",
                app.t("android.channel.notifyAllPostsDetail")),
            SettingsEntry.Choice("notification:mentions", notificationLevelLabel("mentions"), level == "mentions",
                app.t("android.channel.notifyMentionsDetail")),
            SettingsEntry.Choice("notification:mute", notificationLevelLabel("mute"), level == "mute",
                app.t("android.channel.notifyMentionsOnlyDetail")),
        )
    }

    private fun canEditChannel(channel: Row) = !channel.isDmChannel() && !channel.present("archive_at") &&
        canManage(channel, app.config.userId, app.canAdminister)

    fun channelInformation(channel: Row, title: String, encrypted: Boolean, online: Boolean): AndroidScreen {
        val heading = app.t("android.channel.information")
        val editable = canEditChannel(channel)
        val details = SettingsGroup("", buildList {
            if (!editable) add(SettingsEntry.Information("name", app.t("android.channelEditor.name"), title))
            channel.text("topic").takeIf(String::isNotBlank)?.let {
                add(SettingsEntry.Information("topic", app.t("android.channel.topic"), it))
            }
            if (!editable) channel.text("description").takeIf(String::isNotBlank)?.let {
                add(SettingsEntry.Information("description", app.t("android.channelEditor.description"), it))
            }
            if (editable && !encrypted) {
                add(SettingsEntry.Toggle("channel-private", app.t("slackImport.private"), channelPrivate))
            } else {
                add(SettingsEntry.Information("visibility", channelVisibility(channel, encrypted).second))
            }
            if (channel.present("archive_at")) add(SettingsEntry.Information("archived", app.t("moderation.archived")))
            if (editable) add(SettingsEntry.Toggle("channel-sensitive", app.t("android.channelEditor.sensitive"), channelSensitive))
        })
        if (!editable) return AndroidScreen.SettingsDetail(heading, listOf(details), TopPage.Channels, settingsId = "channel-info")
        return AndroidScreen.EditChannel(heading, channelName, channelDescription, app.t("common.save"),
            online && channelName.isNotBlank() && !saving, saveError = channelSaveError, channelDetails = details)
    }

    fun channelSettings(
        channel: Row, member: Boolean, encrypted: Boolean, notificationLevel: String?,
        members: List<Row>, users: Map<String, Row>, memberCount: String? = null, notificationsOnly: Boolean = false,
    ): List<SettingsGroup> {
        val archived = channel.present("archive_at")
        val dm = channel.isDmChannel()
        val manages = !dm && canManage(channel, app.config.userId, app.canAdminister)
        // 通知設定は既存の Shape から表示する。初回の同期前は選択を出さない。
        if (notificationsOnly) {
            return if (member && !archived) listOf(SettingsGroup("", channelNotificationEntries(notificationLevel)))
            else emptyList()
        }

        return listOf(
            SettingsGroup(app.t("moderation.manageChannel"), buildList {
                add(SettingsEntry.Destination("channel-info", app.t("android.channel.information"),
                    categoryIcon = channelVisibility(channel, encrypted).first))
                add(SettingsEntry.Destination("members", app.t("android.channel.viewMembers"), memberCount, UiIcon.Groups))
                if (canEditMembers(channel)) {
                    add(SettingsEntry.Destination("add-member", app.t("members.addLabel"), categoryIcon = UiIcon.UserAdd))
                }
                if (!dm && !archived && !member && !channel.flag("is_private")) {
                    add(SettingsEntry.Destination("join", app.t("members.join"), categoryIcon = UiIcon.UserAdd))
                }
                // 送信前に保存した履歴は平文を防ぐ。応答を失ったときは同じ ID で再試行できる。
                if (member && canEncryptDm(channel, members, users)) {
                    add(SettingsEntry.Destination("encrypt-dm", app.t("e2ee.convert.actionDm"),
                        categoryIcon = UiIcon.ChannelLockKeyhole))
                }
            }),
            SettingsGroup(app.t("android.channel.personalSettings"), buildList {
                if (member && !archived) {
                    add(SettingsEntry.Destination("channel-notification-settings", app.t("notifications.title"),
                        notificationLevelLabel(notificationLevel), UiIcon.Bell, wrapValue = true))
                }
                channelPin(channel, member)?.let { add(it.copy(categoryIcon = UiIcon.Pin)) }
            }),
            SettingsGroup(app.t("android.channel.confirmActions"), buildList {
                if (!dm && !archived && member) {
                    add(SettingsEntry.Confirmation("leave", app.t("members.leave")))
                }
                if (manages) {
                    add(SettingsEntry.Confirmation(if (archived) "unarchive" else "archive",
                        if (archived) app.t("android.channel.unarchive") else app.t("moderation.archive"),
                        if (archived) UiIcon.Refresh else UiIcon.Archive, destructive = !archived))
                }
            }),
        ).filter { it.entries.isNotEmpty() }
    }

    fun settingsIndex() = settingsIndex(app.canAdminister, platform.e2ee != null,
        platform.tabs.hiddenGroup { app.t(it) }) { app.t(it) }

    fun category(id: String?, env: Environment, fullScreenAllowed: Boolean?): AndroidScreen.SettingsDetail? {
        val device = app.t("settings.scopeDevice")
        val account = app.t("settings.scopeAccount")
        fun page(title: String, vararg groups: SettingsGroup, scopeNote: String? = null) =
            AndroidScreen.SettingsDetail(app.t(title), groups.filter { it.entries.isNotEmpty() }, settingsId = id, scopeNote = scopeNote)
        return when (id) {
            "account" -> page("settings.account",
                SettingsGroup(account, buildList {
                    if (platform.issuer != null) add(SettingsEntry.Destination("account-profile", app.t("android.settings.editNameIcon")))
                    add(SettingsEntry.Destination("public-profile", app.t("activitypubSettings.editProfile"), app.t("settings.audience")))
                    add(SettingsEntry.Destination("public-page", app.t("android.settings.viewPublicPage")))
                }),
                SettingsGroup(device, listOf(SettingsEntry.Action("logout", app.t("auth.logout"), UiIcon.Logout))))
            "display" -> page("settings.display",
                SettingsGroup(device, listOf(
                    SettingsEntry.Destination("theme", app.t("theme.title"), themeChoices().firstOrNull { it.first == env.theme }?.second ?: env.theme),
                    SettingsEntry.Destination("language", app.t("language.title"),
                        if (platform.savedLocale == null) app.t("language.system") else appLanguageNames[env.locale] ?: env.locale),
                    SettingsEntry.Destination("navigation-tabs", app.t("androidTabs.title")),
                    SettingsEntry.Toggle("swipe", app.t("settings.swipeReply"), env.swipeReply),
                    SettingsEntry.Toggle("haptics", app.t("settings.operationHaptics"), env.operationHaptics))),
                SettingsGroup(account, listOf(SettingsEntry.Destination("search-engine", app.t("search.engine"), searchEngines[app.searchEngine]))))
            "call" -> page("call.settingsTab",
                SettingsGroup(device, buildList {
                    add(SettingsEntry.Destination("call-audio", app.t("call.audioProcessingTitle"), denoiseLabel(phone.audioProcessing.denoise)))
                    if (fullScreenAllowed != null) add(SettingsEntry.Destination("incoming-screen", app.t("androidPhone.incomingScreenSettings"),
                        if (fullScreenAllowed) app.t("android.settings.allowed") else app.t("android.settings.permissionNeeded")))
                }), SettingsGroup(account, listOf(SettingsEntry.Destination("sip", app.t("sip.title")))))
            "device" -> page("settings.device", SettingsGroup("", listOf(
                SettingsEntry.Destination("navigation-cache", app.t("androidNavigationCache.title"), cacheLimitLabel(platform.navigationCacheLimit)),
                SettingsEntry.Destination("attachment-cache", app.t("androidAttachmentCache.title"), attachmentCacheSizeLabel(platform.attachmentCacheSizeMiB)),
                SettingsEntry.Destination("app-update", app.t("androidUpdate.title")))), scopeNote = device)
            "labs" -> page("labs.tab", SettingsGroup("", listOf(
                SettingsEntry.Toggle("messageTranslation", app.t("labs.features.messageTranslation.name"),
                    platform.messageTranslationEnabled, app.t("labs.features.messageTranslation.description"))),
                description = app.t("labs.experimentalNote")), scopeNote = device)
            "admin" -> if (app.canAdminister) adminIndex { app.t(it) } else null
            else -> null
        }
    }

    private fun denoiseLabel(mode: String) = when (mode) {
        "rnnoise" -> app.t("call.denoiseRnnoise")
        "deepfilter" -> app.t("call.denoiseDeepFilter")
        else -> app.t("call.denoiseOff")
    }

    /**
     * 高品質を選んでいるときの案内（取得の進み具合、取得の失敗、エンジンが軽量で代わりをしている理由）。
     * [engineNotices] が false なら（エンジンで使えないことを案内しているとき）、軽量で代わりをしている前提の案内は出さない。
     */
    private fun MutableList<SettingsEntry>.addDeepFilterNotices(engineNotices: Boolean) {
        val download = phone.deepFilter?.state
        when {
            download == null || download.status == DeepFilterStatus.Failed -> {
                // 失敗の文言は「今は軽量で除去しています」と続くので、エンジンで使えないとき（その案内を出している）は再試行だけを出す
                if (engineNotices) add(SettingsEntry.Information("call-deepfilter-failed", app.t("call.denoiseDeepFilterDownloadFailed")))
                if (download != null) add(SettingsEntry.Destination(CALL_DEEPFILTER_RETRY, app.t("call.denoiseDeepFilterRetry")))
            }
            download.status != DeepFilterStatus.Ready -> {
                val percent = "percent" to (download.progress * 100).toInt().coerceIn(0, 100).toString()
                // 「終わるまでは軽量で除去します」は、エンジンで使えないとき（その案内を出している）は言えないので、進み具合だけを出す
                add(SettingsEntry.Information("call-deepfilter-downloading",
                    if (engineNotices) app.t("call.denoiseDeepFilterDownloading", percent)
                    else app.t("call.denoiseDeepFilterDownloadingOnly", percent)))
            }
            !engineNotices -> {}
            // 取得済みでも初期化に時間がかかると、準備ができるまで軽量で送っている
            phone.denoiseStatus == "loading" ->
                add(SettingsEntry.Information("call-deepfilter-loading", app.t("call.denoiseDeepFilterLoading")))
            phone.denoiseStatus == "fallback" ->
                add(SettingsEntry.Information("call-deepfilter-fallback", app.t("call.denoiseDeepFilterFallback")))
            phone.denoiseStatus == "overloaded" ->
                add(SettingsEntry.Information("call-deepfilter-overloaded", app.t("call.denoiseDeepFilterOverloaded")))
        }
    }

    /**
     * 通話の音声処理の項目。設定の子画面と、通話中の三点メニューから開くシートで同じものを使う
     * （Web の CallAudioProcessingSwitches と同じ項目と文言）。
     */
    fun callAudioGroups(): List<SettingsGroup> {
        val current = phone.audioProcessing
        return listOf(
            SettingsGroup(app.t("call.denoiseLabel"), buildList {
                add(SettingsEntry.Choice("call-denoise:off", app.t("call.denoiseOff"), current.denoise == "off"))
                add(SettingsEntry.Choice("call-denoise:rnnoise", app.t("call.denoiseRnnoise"), current.denoise == "rnnoise",
                    app.t("call.denoiseDescription")))
                add(SettingsEntry.Choice("call-denoise:deepfilter", app.t("call.denoiseDeepFilter"), current.denoise == "deepfilter",
                    app.t("call.denoiseDeepFilterDescription")))
                val unavailable = phone.denoiseUnavailable && current.denoise != "off"
                if (unavailable) add(SettingsEntry.Information("call-denoise-unavailable", app.t("call.denoiseUnavailable")))
                // ダウンロードの失敗と再試行は、エンジンで使えるかとは別に出す（軽量も使えない端末でも、取り直せるように）
                if (current.denoise == "deepfilter") addDeepFilterNotices(engineNotices = !unavailable)
                // 通話中の変更を反映できなかったら知らせ、同じ設定をもう一度反映できるようにする
                if (phone.audioProcessingFailed) {
                    add(SettingsEntry.Information("call-audio-failed",
                        app.t(if (phone.audioProcessingUnconfirmed) "call.audioProcessingUnconfirmed" else "call.audioProcessingFailed")))
                    add(SettingsEntry.Destination(CALL_AUDIO_RETRY, app.t("call.audioProcessingRetry")))
                }
            }),
            SettingsGroup("", listOf(
                SettingsEntry.Toggle(CALL_NOISE_SUPPRESSION, app.t("call.noiseSuppressionLabel"), current.noiseSuppression),
                SettingsEntry.Toggle(CALL_ECHO_CANCELLATION, app.t("call.echoCancellationLabel"), current.echoCancellation),
                SettingsEntry.Toggle(CALL_AUTO_GAIN_CONTROL, app.t("call.autoGainControlLabel"), current.autoGainControl),
            ), description = app.t("call.audioProcessingHint")),
        )
    }

    /** 通話の音声処理のスイッチ。該当しない項目なら false。 */
    private fun toggleCallAudio(action: AndroidUiAction.Toggle): Boolean {
        val current = phone.audioProcessing
        phone.updateAudioProcessing(when (action.id) {
            CALL_NOISE_SUPPRESSION -> current.copy(noiseSuppression = action.value)
            CALL_ECHO_CANCELLATION -> current.copy(echoCancellation = action.value)
            CALL_AUTO_GAIN_CONTROL -> current.copy(autoGainControl = action.value)
            else -> return false
        })
        return true
    }

    /** テーマの値と表示名。設定トップの現在値とテーマの選択画面で同じ表記にする。 */
    private fun themeChoices() = listOf("system" to app.t("android.settings.themeSystem"), "light" to app.t("theme.light"), "dark" to app.t("theme.dark"))

    private fun cacheLimitLabel(limit: Int) = if (limit == 0) app.t("androidNavigationCache.off")
        else app.t("androidNavigationCache.entries", "count" to limit.toString())

    private fun attachmentCacheSizeLabel(sizeMiB: Int) =
        when {
            sizeMiB == 0 -> app.t("androidNavigationCache.off")
            sizeMiB >= 1024 -> "${sizeMiB / 1024} GiB"
            else -> "$sizeMiB MiB"
        }

    fun settingsDetail(env: Environment, notificationOptions: List<SettingsEntry>): AndroidScreen {
        if (overlay == "navigation-tabs") return AndroidScreen.SettingsDetail(
            app.t("androidTabs.title"), emptyList(), editTabs = true, settingsId = overlay, scopeNote = app.t("settings.scopeDevice"),
        )
        if (overlay == "call-audio") return AndroidScreen.SettingsDetail(
            app.t("call.audioProcessingTitle"), callAudioGroups(), scopeNote = app.t("settings.scopeDevice"),
            settingsId = overlay, microphoneTest = if (phone.call == null) { colors -> MicrophoneTest(colors, phone::prepareMicTest) } else null,
        )
        val (title, entries) = when (overlay) {
            "theme" -> app.t("theme.title") to themeChoices()
                .map { SettingsEntry.Choice("theme:${it.first}", it.second, env.theme == it.first) }
            // 先頭の「端末の言語に従う」は、言語を選んでいないときに選択中にし、端末の言語から決めた言語を添える。
            // 言語を選んだら、その言語だけを選択中にする（自動で決めた言語と、選んだ言語を区別する）。
            "language" -> app.t("language.title") to buildList<SettingsEntry> {
                val saved = platform.savedLocale
                add(SettingsEntry.Choice("locale:system", app.t("language.system"), saved == null,
                    appLanguageNames[platform.deviceLocale()]))
                appLanguageNames.forEach { (locale, name) -> add(SettingsEntry.Choice("locale:$locale", name, saved == locale)) }
            }
            "navigation-cache" -> app.t("androidNavigationCache.title") to buildList<SettingsEntry> {
                navigationCacheLimits.forEach { limit ->
                    add(SettingsEntry.Choice("navigation-cache:$limit", cacheLimitLabel(limit),
                        platform.navigationCacheLimit == limit))
                }
            }
            "attachment-cache" -> app.t("androidAttachmentCache.title") to buildList<SettingsEntry> {
                attachmentCacheSizesMiB.forEach { sizeMiB ->
                    add(SettingsEntry.Choice("attachment-cache:$sizeMiB", attachmentCacheSizeLabel(sizeMiB),
                        platform.attachmentCacheSizeMiB == sizeMiB))
                }
            }
            "search-engine" -> app.t("search.engine") to searchEngines.map {
                SettingsEntry.Choice("engine:${it.key}", it.value, app.searchEngine == it.key)
            }
            else -> app.t("notifications.title") to notificationOptions
        }
        val groupTitle = app.t(if (overlay == "search-engine") "settings.scopeAccount" else "settings.scopeDevice")
        val description = when (overlay) {
            "navigation-cache" -> app.t("androidNavigationCache.description") + " " + app.t("android.navigationCache.reloadHint")
            "attachment-cache" -> app.t("androidAttachmentCache.description")
            "notifications" -> app.t("notifications.settingsHint")
            else -> null
        }
        return AndroidScreen.SettingsDetail(title, buildList {
            add(SettingsGroup("", entries, description))
            if (overlay == "navigation-cache") add(SettingsGroup(app.t("android.navigationCache.clearDetail"),
                listOf(SettingsEntry.Action("clear-navigation-cache", app.t("android.navigationCache.clear"), UiIcon.Delete))))
        }, settingsId = overlay, scopeNote = groupTitle)
    }

    /** 下部のナビゲーションやレールのタブへ移る（設定の子画面のレールからも使う）。 */
    fun navigateTab(page: TopPage) {
        overlay = null
        if (page == TopPage.Search && searchDirectory == null && !returningFromSearchCandidate) searchText = globalSearch.query
        // The search tab reopens the last words and kind; returning keeps the loaded results.
        navigation.navigate(page.path(globalSearch))
    }

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen, channel: Row?, rows: List<Row>, callPeerId: String?, callPeerName: String?, enableNotifications: () -> Unit) {
        val channelId = channel?.text("id").orEmpty()
        val draftKey = channelId + (navigation.thread?.let { ":$it" } ?: "")
        when (action) {
            is AndroidUiAction.ActOnEntry -> runEntryAction(action,
                screen is AndroidScreen.Home || screen is AndroidScreen.Post || screen is AndroidScreen.Profile,
                channelId.isNotBlank() && app.isEncryptedChannel(channelId))
            is AndroidUiAction.SaveTabs -> platform.saveTabs(action.tabs)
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
                is AndroidScreen.NewPost -> postSelection = action.range
                is AndroidScreen.Post -> replySelection = action.range
                is AndroidScreen.Conversation, is AndroidScreen.Thread ->
                    putDraft(draftKey, draft(draftKey).copy(selection = action.range))
                else -> Unit
            }
            is AndroidUiAction.SetPhotoSensitive -> if (screen is AndroidScreen.NewPost) {
                postFiles.items.find { it.file.text("id") == action.id }?.sensitive = action.sensitive
            }
            is AndroidUiAction.DescribePhoto -> if (screen is AndroidScreen.NewPost && action.description.codePointCount(0, action.description.length) <= 1000) {
                postFiles.items.find { it.file.text("id") == action.id }?.description = action.description
            }
            is AndroidUiAction.RetryFile -> (if (screen is AndroidScreen.NewPost) postFiles else channelFiles[draftKey])?.retry(action.id)
            is AndroidUiAction.RemoveFile -> {
                val attachments = if (screen is AndroidScreen.NewPost) postFiles else channelFiles[draftKey]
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
            AndroidUiAction.RetryPublicProfile -> if (publicProfile == null && publicProfileFailed) {
                publicProfileFailed = false
                publicProfileAttempt++
            }
            is AndroidUiAction.ToggleFileSensitive -> if (draftKey !in encryptedFileKeys) {
                channelFiles[draftKey]?.items?.firstOrNull { it.file.text("id") == action.id }?.let { it.sensitive = !it.sensitive }
            }
            AndroidUiAction.RetryNotifications -> app.activityPubNotifications.refresh()
            AndroidUiAction.LoadMoreNotifications -> app.activityPubNotifications.loadMore()
            is AndroidUiAction.ViewedNotification -> inbox.dispatch(action)
            is AndroidUiAction.Toggle -> if (action.id == "messageTranslation") platform.enableMessageTranslation(action.value)
                else if (!toggleCallAudio(action)) interaction.dispatch(action)
            is AndroidUiAction.TextChanged -> when (screen) {
                is AndroidScreen.EditEntry -> editDraft = action.text
                is AndroidScreen.NewPost -> postDraft = action.text
                is AndroidScreen.Post -> replyDraft = action.text
                is AndroidScreen.Bubble -> bubble.edit(action.text)
                else -> putDraft(draftKey, draft(draftKey).copy(text = action.text))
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
            is AndroidUiAction.SearchMessages -> searchText = action.text
            AndroidUiAction.SubmitSearch -> submitSearch()
            is AndroidUiAction.SelectSearchType -> {
                searchDirectory = null
                globalSearch.search(searchText, action.type)
            }
            is AndroidUiAction.SelectSearchDirectory -> {
                searchDirectory = action.directory
            }
            AndroidUiAction.ClearRecentSearches -> recentSearches = emptyList()
            is AndroidUiAction.RepeatSearch -> with(action.recent) {
                if (this in recentSearches) {
                    searchText = text
                    searchDirectory = directory
                    searchScopeReveal++
                    submitSearch(type, filters)
                }
            }
            is AndroidUiAction.OpenSearchCandidate -> openSearchCandidate(action)
            is AndroidUiAction.SelectSearchFilter -> {
                val search = globalSearch
                search.search(searchText, filter = when (action.field) {
                    SearchFilterField.From -> search.filters.copy(from = action.ids)
                    SearchFilterField.In -> search.filters.copy(channels = action.ids)
                    SearchFilterField.Period -> search.filters
                })
            }
            is AndroidUiAction.SelectSearchPeriod -> {
                val search = globalSearch
                search.search(searchText, filter = search.filters.copy(after = action.after, before = action.before))
            }
            AndroidUiAction.ResetSearchFilters -> globalSearch.search(searchText, filter = GlobalSearchFilters())
            is AndroidUiAction.ToggleSearchFilter -> {
                val search = globalSearch
                search.search(searchText, filter = when (action.flag) {
                    SearchFilterFlag.Mine -> search.filters.copy(mine = !search.filters.mine)
                    SearchFilterFlag.NoBots -> search.filters.copy(noBots = !search.filters.noBots)
                })
            }
            is AndroidUiAction.OpenSearchResult -> {
                val search = globalSearch
                search.items.firstOrNull { globalSearchKey(it, search.type) == action.key }
                    ?.takeIf { currentSearchChannel(it.text("channel_id")) != null }
                    // `open` makes each tap a new request: the conversation keeps the last opened target and
                    // would otherwise stay where it was scrolled when the same result is opened again.
                    ?.let {
                        rememberSearch()
                        navigation.navigate(globalSearchDestination(it, search.type) + "&open=${kotlin.time.Clock.System.now().toEpochMilliseconds()}")
                    }
            }
            is AndroidUiAction.OpenSearchMedia -> openSearchMedia(action)
            AndroidUiAction.LoadOlderResults -> globalSearch.loadOlder()
            AndroidUiAction.RetrySearch -> globalSearch.retry()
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
                action.id.startsWith("open-tab:") -> platform.tabs.shortcut(action.id)?.let(::navigateTab)
                action.id == "toggle-federation" -> if (postSettingsReady && (federationAvailable || federationPending)) federatePost = !federatePost else Unit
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
                action.id in setOf("pin", "unpin") && channel != null -> setChannelPinned(channelId, action.id == "pin")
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
                action.id == "public-profile" -> {
                    publicProfile = null
                    publicProfileSaved = false
                    channelName = ""
                    channelDescription = ""
                    overlay = "public-profile"
                }
                action.id == "account-profile" -> platform.issuer?.let { issuer ->
                    accountProfileUrl(issuer)?.let { platform.action("open:$it") }
                }
                action.id == "public-page" ->
                    platform.action("open:${endpoint(app.config.apiBaseUrl, "/public/users/${app.config.userId.encodeURLParameter()}")}")
                action.id == "os-notifications" -> enableNotifications()
                action.id == "logout" -> request { platform.invoke("logout") }
                action.id.startsWith("theme:") || action.id.startsWith("locale:") -> platform.action(action.id)
                action.id == "clear-navigation-cache" -> {
                    app.clearNavigationCache()
                    app.toast = app.t("android.navigationCache.cleared")
                }
                action.id.startsWith("navigation-cache:") ->
                    action.id.substringAfter(':').toIntOrNull()?.takeIf { it in navigationCacheLimits }?.let { limit ->
                        platform.saveNavigationCacheLimit(limit)
                        app.setNavigationCacheLimit(limit)
                    }
                action.id.startsWith("attachment-cache:") ->
                    action.id.substringAfter(':').toIntOrNull()?.let { sizeMiB ->
                        app.scope.launch {
                            if (!platform.saveAttachmentCacheSize(sizeMiB)) app.toast = app.t("offline.deleteFailed")
                        }
                    }
                action.id.startsWith("engine:") -> app.searchPreferences.save(action.id.substringAfter(':'))
                action.id == CALL_AUDIO_RETRY -> phone.retryAudioProcessing()
                action.id == CALL_DEEPFILTER_RETRY -> phone.deepFilter?.ensure()
                action.id.startsWith("call-denoise:") -> action.id.substringAfter(':')
                    .takeIf { it in CallAudioProcessing.DENOISE_MODES }
                    ?.let { phone.updateAudioProcessing(phone.audioProcessing.copy(denoise = it)) }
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
                    app.api.request("/api/channels/${channelId.encodeURLParameter()}/${action.id}", "POST")
                    overlay = null
                }
                else -> { query = ""; overlay = action.id }
            }
            is AndroidUiAction.ChannelNameChanged -> { channelName = action.name; publicProfileSaved = false }
            is AndroidUiAction.ChannelDescriptionChanged -> { channelDescription = action.description; publicProfileSaved = false }
            AndroidUiAction.SubmitChannel -> if (overlay == "public-profile") {
                if (!saving && publicProfile != null && publicProfileValid()) request {
                    saving = true
                    publicProfileFailed = false
                    val screen = feedScreenRevision
                    try {
                        val sentName = channelName
                        val sentSummary = channelDescription
                        val saved = app.api.request("/api/activitypub/profile", "PUT",
                            obj("display_name" to sentName, "summary" to sentSummary)).jsonObject
                        // 応答を待つ間に別の画面へ移ったら（開き直した編集画面も含む）、共用の編集欄には書き込まない。
                        if (!publicProfileEditorIsCurrent(screen)) return@request
                        publicProfile = saved
                        // 応答を待つ間に書き足した欄は、そのまま残す（保存済みとは出さない）。
                        val unchanged = channelName == sentName && channelDescription == sentSummary
                        if (channelName == sentName) channelName = saved.text("display_name")
                        if (channelDescription == sentSummary) channelDescription = saved.text("summary")
                        publicProfileSaved = unchanged
                    } catch (failure: Exception) {
                        if (failure is CancellationException) throw failure
                        if (publicProfileEditorIsCurrent(screen)) publicProfileFailed = true
                    } finally { saving = false }
                }
            } else if (!saving) request {
                channelSaveError = null
                saving = true
                try {
                    val payload = obj("channel_name" to channelName.trim(), "description" to channelDescription,
                        "is_private" to channelPrivate, "is_nsfw" to channelSensitive)
                    if (overlay == "channel-info") {
                        if (channel == null || !canEditChannel(channel)) return@request
                        app.repo.channels.write(app.api, "/api/channels/${channelId.encodeURLParameter()}", "PATCH", payload)
                    } else if (overlay == "create") {
                        app.createChannel(kotlinx.serialization.json.JsonObject(payload + ("encrypted" to JsonPrimitive(channelEncrypted))))
                    } else return@request
                    overlay = null
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { channelSaveError = app.t("android.channelEditor.saveFailed") }
                finally { saving = false }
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
            AndroidUiAction.RemoveQuote -> quoteDraft = null
            AndroidUiAction.ComposePost -> overlay = "new-post"
            AndroidUiAction.SystemPhotos -> postFiles.pick(photos = true)
            is AndroidUiAction.SelectPhoto -> request { postFiles.add(platform.invoke("pickRecentPhoto", action.id)) }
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
            is AndroidUiAction.SelectPostVisibility -> if (postSettingsReady &&
                visibilityForDraft(action.id) == action.id) {
                postVisibility = action.id
                if (postVisibility == "followers") postChannelId = null
            }
            is AndroidUiAction.SelectPostChannel -> if (postSettingsReady && postVisibility != "followers") {
                postChannelId = action.id
            }
            AndroidUiAction.MinimizeCall, AndroidUiAction.FloatCall -> Unit
            AndroidUiAction.Answer -> phone.answer()
            AndroidUiAction.HangUp -> phone.hangup()
            AndroidUiAction.MuteCall -> phone.mute()
            AndroidUiAction.SpeakerCall -> phone.speaker()
            AndroidUiAction.ToggleCamera -> phone.toggleCamera()
            AndroidUiAction.SwitchCamera -> phone.switchCamera()
            AndroidUiAction.ExitVideoFullscreen -> phone.exitVideoFullscreen()
            AndroidUiAction.DismissCameraError -> phone.clearCameraError()
            is AndroidUiAction.SetCallQuality -> phone.changeVideoQuality(action.mode)
            is AndroidUiAction.WatchCallDiagnostics -> phone.watchDiagnostics(action.on)
            is AndroidUiAction.InviteToCall -> phone.inviteToChannelCall(action.userId)
            is AndroidUiAction.CancelCallInvite -> phone.cancelChannelInvite(action.id)
            AndroidUiAction.StartCall -> if (channel != null && !channel.present("archive_at") && app.env.online) {
                val name = channel.text("channel_name")
                if (channel.isDmChannel()) phone.callDm(channelId, callPeerName.orEmpty().ifBlank { app.t("dms.untitled") }, callPeerId)
                else phone.callChannel(channelId, name)
            }
            AndroidUiAction.SignIn, AndroidUiAction.Back -> Unit
        }
    }

    fun leave(currentChannel: String?, currentThread: String?) {
        val target = leaveTarget ?: return
        leaveTarget = null
        if (target.first != currentChannel || target.second != null && target.second != currentThread) return
        request {
            val thread = target.second
            if (thread == null) {
                val joinedAt = app.repo.membershipJoinedAt(target.first)
                app.api.request("/api/channels/${target.first.encodeURLParameter()}/leave", "POST")
                val room = app.repo.channels.replicatedRows.value.firstOrNull { it.text("id") == target.first }
                if (room?.readableAfterLeave() == true) app.repo.forgetChannelMembership(target.first, joinedAt)
                else app.repo.invalidateChannel(target.first)
                overlay = null
                navigation.navigate("/")
            } else {
                loadThread(thread, "leave")
            }
        }
    }

    fun archiveChannel(channel: Row, operation: String) {
        if (channel.flag("is_dm") || !canManage(channel, app.config.userId, app.canAdminister)) return
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/$operation", "POST")
            overlay = "channel-settings"
        }
    }

    fun insertText(screen: AndroidScreen, channelId: String, value: String) {
        val key = channelId + (navigation.thread?.let { ":$it" } ?: "")
        val draft = when (screen) {
            is AndroidScreen.EditEntry -> InputState(editDraft, selection = editSelection)
            is AndroidScreen.NewPost -> InputState(postDraft, selection = postSelection)
            is AndroidScreen.Post -> InputState(replyDraft, selection = replySelection)
            else -> draft(key)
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
            is AndroidScreen.NewPost -> { postDraft = text; postSelection = cursor }
            is AndroidScreen.Post -> { replyDraft = text; replySelection = cursor }
            else -> putDraft(key, draft.copy(text = text, selection = cursor))
        }
        inputMenu = null
    }

    private data class Outgoing(val destination: String, val entry: TimelineItem, val onConfirmed: (() -> Unit)? = null)
    private val outgoing = mutableStateListOf<Outgoing>().apply {
        addAll(startupSends.map { Outgoing(it.channelId, it.timelineItem(app.t("members.you"))) })
    }
    private val sendLocks = mutableMapOf<String, Mutex>()

    fun reconcileOutgoing(confirmed: List<Row>) {
        if (outgoing.isEmpty()) return
        val ids = confirmed.mapTo(mutableSetOf()) { it.text("id") }
        outgoing.filter { it.entry.id in ids }.forEach {
            outgoing.remove(it)
            unconfirmedSends.remove(it.entry.id)
            platform.removePendingSend(it.entry.id)
            it.onConfirmed?.invoke()
        }
    }

    /**
     * 前回のアプリで応答を受け取れないまま残った本文。サーバーが受け付けていたかを元の ID で確かめるまでは「送信中」と表示し、
     * 再送（「下書きに戻す」）はさせない。受け付けていれば消し、届いていなければ失敗した送信として戻す。
     */
    private var pendingSendsRestored = false
    private var waitingForSends: Job? = null
    private val unconfirmedSends = mutableMapOf<String, UnconfirmedSend>()

    /** 前回のアプリから引き継いだ、届いたかをまだ決めていない送信。`command` は登録済みスラッシュコマンドとして送ったもの。 */
    private data class UnconfirmedSend(val key: String, val text: String, val command: Boolean, val recovered: RecoveredSend)
    private var confirmingSends = false

    /**
     * 自分が参加しているチャンネル。`unavailable` を「届いていない」と決めてよいかの判定に使う。
     * 端末に保存した前回の参加情報や切断前の参加情報は使わず、今の接続で同期し終えたもの（`membershipSynced`）だけで決める。
     * 再接続すると `membershipSynced` は false に戻り、その接続で追いついて true になったときに保留中の元の ID を確かめ直す。
     */
    private var joinedChannelIds: Set<String> = emptySet()
    private var membershipSynced = false
    /** 参加情報が変わるたびに進める。照合の間に変わったら、その応答では決めずに確かめ直す。 */
    private var membershipVersion = 0
    private var reconfirmSends = false

    /**
     * チャンネル一覧が届いたあと・通信が戻ったとき・参加しているチャンネルが変わったとき・会話を開いたときに呼ぶ
     * （DM・暗号化チャンネルの本文は戻さずに消す）。
     */
    fun restorePendingSends(joined: Set<String>, membershipSynced: Boolean) {
        if (joined != joinedChannelIds || membershipSynced != this.membershipSynced) {
            joinedChannelIds = joined
            this.membershipSynced = membershipSynced
            membershipVersion++
            if (confirmingSends) reconfirmSends = true
        }
        if (!pendingSendsRestored) {
            pendingSendsRestored = true
            val skipped = mutableSetOf<String>()
            platform.readPendingSends().forEach { (id, saved) ->
                if (outgoing.any { it.entry.id == id }) return@forEach
                if (id in platform.sendingIds.value) skipped += id else restorePendingSend(id, saved)
            }
            // A recreated window cannot observe the original window's outgoing list.
            // Wait only for the sends skipped above and re-read records still on disk.
            if (skipped.isNotEmpty()) waitingForSends = app.scope.launch {
                while (skipped.isNotEmpty()) {
                    val active = platform.sendingIds.first { ids -> skipped.any { it !in ids } }
                    val completed = skipped - active
                    skipped.removeAll(completed)
                    for (id in completed) {
                        val saved = platform.readPendingSend(id) ?: continue
                        if (outgoing.none { it.entry.id == id }) restorePendingSend(id, saved)
                    }
                    if (confirmingSends) reconfirmSends = true else confirmPendingSends()
                }
            }
        }
        confirmPendingSends()
    }

    private fun restorePendingSend(id: String, saved: JsonObject) {
        val key = saved.text("key")
        val text = saved.text("text")
        if (key.isBlank() || text.isBlank() || memoryOnlyDraft(key)) {
            platform.removePendingSend(id)
            return
        }
        val authorId = app.config.userId
        val row = obj("id" to id, "user_id" to authorId, "content" to text, "created_at" to saved.text("created_at"))
        val entry = entry(row, mapOf(authorId to obj("display_name" to app.t("members.you"))), emptyList(), allowPreview = false)
        unconfirmedSends[id] = UnconfirmedSend(key, text, command = saved.flag("command"), recovered = RecoveredSend.of(id, saved))
        outgoing.add(Outgoing(key, entry.copy(delivery = EntryDelivery.Sending, editable = false, canReact = false, canRepost = false)))
    }

    /** 元の ID でサーバーに届いたかを確かめる（`POST /api/messages/forwards/resolve`。100 件ずつ）。 */
    private fun confirmPendingSends() {
        if (confirmingSends || unconfirmedSends.isEmpty() || !platform.env.online) return
        confirmingSends = true
        reconfirmSends = false
        setConfirmRetry(null)
        app.scope.launch {
            var failed = false
            try {
                unconfirmedSends.keys.toList().chunked(100).forEach { ids ->
                    val version = membershipVersion
                    val statuses = resolvedSendStatuses(app.api.request("/api/messages/forwards/resolve", "POST",
                        obj("ids" to JsonArray(ids.map(::JsonPrimitive)))))
                    if (statuses == null) { failed = true; return@forEach }
                    // 照合の間に参加情報が変わったら、この応答では決めない（下で元の ID を確かめ直す）。
                    if (version != membershipVersion) { reconfirmSends = true; return@forEach }
                    // 応答が届いた時点の参加情報も読み直す。再接続や権限の変更で無効になった（画面の効果がまだ写していない）
                    // ときは、切断前の参加情報で「届いていない」と決めない。
                    val joinedNow = currentJoinedChannels()
                    ids.forEach { id -> settleRestoredSend(id, statuses[id], joinedNow) }
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { failed = true }
            finally {
                confirmingSends = false
                // 確かめられなかった分は「送信中」のまま残す（再送はさせない）。通信が戻ったとき・会話を開いたときにも確かめ直すが、
                // オンラインのままサーバーが戻ったときのために、確かめ直すだけの操作を出す。
                if (failed) setConfirmRetry { confirmPendingSends() }
                else if (reconfirmSends) confirmPendingSends()
            }
        }
    }

    private fun setConfirmRetry(retry: (() -> Unit)?) {
        for (index in outgoing.indices) {
            val item = outgoing[index]
            if (item.entry.id in unconfirmedSends && item.entry.retryDelivery !== retry)
                outgoing[index] = item.copy(entry = item.entry.copy(retryDelivery = retry))
        }
    }

    private fun settleRestoredSend(id: String, status: String?, joinedNow: Set<String>?) {
        val (key, text, command, recovered) = unconfirmedSends[id] ?: return
        val member = restoredSendMember(key, membershipSynced, joinedChannelIds, joinedNow)
        when (restoredSendOutcome(status, member = member, command)) {
            RestoredSendOutcome.Delivered -> {
                unconfirmedSends.remove(id)
                outgoing.removeAll { it.entry.id == id }
                platform.removePendingSend(id)
            }
            RestoredSendOutcome.NotDelivered -> {
                unconfirmedSends.remove(id)
                val index = outgoing.indexOfFirst { it.entry.id == id }
                if (index < 0) { platform.removePendingSend(id); return }
                outgoing[index] = outgoing[index].copy(entry = outgoing[index].entry.copy(delivery = EntryDelivery.Failed,
                    retryDelivery = null,
                    recoverDraft = {
                        // 入力欄に本文か添付があるときは戻さない（別の投稿用の添付が、戻した本文に付かないように）。
                        if (draft(key).text.isNotEmpty() || !channelFiles[key]?.items.isNullOrEmpty()) {
                            app.toast = app.t("android.composer.sendDraftFirst")
                        } else {
                            outgoing.removeAll { it.entry.id == id }
                            recoverPendingSend(id, key, text, persisted = true, recovered)
                        }
                    }))
            }
            // 見えないチャンネル（外れている間）や応答に無い ID は決めずに残し、参加し直したときなどに確かめ直す。
            RestoredSendOutcome.Undetermined -> Unit
            // 実行されたかを確かめられないコマンド。再実行させないよう、本文は戻さずに「送信を確認できませんでした」で終える。
            RestoredSendOutcome.Unconfirmable -> {
                unconfirmedSends.remove(id)
                platform.removePendingSend(id)
                val index = outgoing.indexOfFirst { it.entry.id == id }
                if (index >= 0) outgoing[index] = outgoing[index].copy(entry = outgoing[index].entry.copy(
                    delivery = EntryDelivery.Failed, retryDelivery = null, recoverDraft = null))
            }
        }
    }

    fun withOutgoing(key: String, entries: List<TimelineItem>, newestFirst: Boolean = false): List<TimelineItem> {
        val pending = outgoing.filter { it.destination == key }.map { it.entry }
        if (pending.isEmpty()) return entries
        val ids = pending.map { it.id }.toSet()
        val confirmed = entries.filterNot { it.id in ids }
        return if (newestFirst) pending.asReversed() + confirmed else confirmed + pending
    }

    private fun queueSend(
        homePost: Boolean, channelId: String, key: String, sensitiveChannel: Boolean, restoredSend: StartupAction.Send? = null,
    ): Job? {
        if (!platform.env.online) return null
        if (!homePost && restoredSend == null && draftVersions[key]?.let { it != platform.draftVersion(key) } == true) {
            draft(key)
            return null
        }
        val destination = if (homePost) "/home" else key
        val files = if (restoredSend != null) null else if (homePost) postFiles else channelFiles[key]
        val text = restoredSend?.text ?: if (homePost) postDraft else draft(key).text
        if (files?.canSend(text) == false || (text.isBlank() && files?.items.isNullOrEmpty())) return null
        val sent = files?.items.orEmpty().toList()
        val uploaded = sent.map { requireNotNull(it.uploaded) }
        val parent = navigation.thread.takeIf { restoredSend == null }
        val quoted = quoteDraft.takeIf { homePost }
        val visibility = postVisibility
        val federationPreference = federatePost
        val federate = federationPreference && federationAvailable
        val linkedChannel = if (homePost) {
            if (!postSettingsReady || federationPending) return null
            val syncedChannels = app.repo.channels.synchronizedRows.value
            val syncedMembers = app.repo.members.synchronizedRows.value
            val channelRows = syncedChannels ?: app.repo.channels.rows.value
            val channels = homePostChannels(
                channelRows, syncedMembers ?: app.repo.members.rows.value,
                app.config.userId, app.canAdminister,
            )
            if (postChannelPending(channels, syncedChannels != null && syncedMembers != null)) return null
            postChannelId?.takeIf { selected -> visibility != "followers" && channels.any { it.id == selected } }
                ?.let { id -> channelRows.firstOrNull { it.text("id") == id } }
        } else null
        val linkedChannelId = linkedChannel?.text("id")
        val sensitivePreview = sensitiveChannel || linkedChannel?.flag("is_nsfw") == true
        val encrypted = !homePost && app.isEncryptedChannel(channelId)
        val attachmentIds = uploaded.map { it.text("id") }
        val sensitiveIds = sent.zip(uploaded).filter { (draft, _) -> draft.sensitive }.mapTo(mutableSetOf()) { (_, upload) -> upload.text("id") }
        // 入力欄に戻した送信を、本文・添付・センシティブ指定を変えずに送り直すときは、元の送信 ID を使う（サーバーは同じ ID の
        // 投稿を返すので、元の送信が届いていても二重にならない）。添付が違えば 409 になり、センシティブ指定はサーバーが照合しないので、
        // どちらかを変えたら新しい ID で送る。暗号文は送るたびに変わるので、暗号化チャンネルでは使わない。
        // 起動中に送った本文（restoredSend）も、前回戻した送信と同じ内容なら元の ID を引き継ぐ。
        // 使った記録はメモリでは消した印（null）にし、端末の記録は、平文と確認して下書きを消す（送信待ちへ移す）書き込みで一緒に消す。
        // 起動中に送った本文は、起動画面が送信を受け付けた時点で元の ID を持たせている（[StartupAction.Send.reusesId]）。
        val recovered = if (homePost) null else takeRecoveredSend(key)
            ?.takeIf { restoredSend == null && !encrypted && it.matches(text, attachmentIds, sensitiveIds) }?.id
        val id = when {
            restoredSend == null -> recovered ?: platform.uuid()
            // 暗号文は送るたびに変わるので、暗号化と分かったチャンネルでは元の ID を使わない。
            restoredSend.reusesId && encrypted -> platform.uuid()
            else -> restoredSend.id
        }
        // この送信の復元元（確認前に「下書きに戻す」で戻し、端末に残している前回の送信待ち。[draftSources]）。入力欄から引き継ぐ。
        // 新しく入力した本文（入力欄を空にしてから書いたもの）には復元元がない。
        val source = if (homePost || restoredSend != null) null
            else heldSource(key, draftSources.remove(key)) ?: heldSource(key, id)
        val authorId = app.config.userId
        val author = app.repo.users.rows.value.firstOrNull { it.text("id") == authorId }
        val row = obj(
            "id" to id, "user_id" to authorId, "content" to text, "created_at" to platform.now(),
            "visibility" to visibility.takeIf { homePost },
        )
        val attachments = sent.zip(uploaded) { draft, upload ->
            obj("id" to upload.text("id"), "file_name" to draft.name,
                "content_type" to draft.type.takeUnless { encrypted }, "is_sensitive" to (draft.sensitive || sensitivePreview),
                "width" to draft.bitmap?.width, "height" to draft.bitmap?.height)
        }
        val localImages = sent.zip(uploaded).associate { (draft, upload) -> upload.text("id") to draft.bitmap }
        val preview = entry(row, mapOf(authorId to (author ?: obj("display_name" to app.t("members.you")))),
            attachments, allowPreview = !encrypted)
        val entry = preview.copy(
            delivery = EntryDelivery.Sending, editable = false, canReact = false, canRepost = false,
            media = preview.media.map { it.copy(localImage = localImages[it.key]) },
            quote = quoted?.let { original ->
                val header = original.postHeader
                val username = original.postAuthor?.text("user_name").orEmpty().ifBlank { header?.handle.orEmpty() }
                val authority = if (header?.remoteServer == true) original.authorId else app.config.apiBaseUrl
                TimelineQuote("", original.id, original.author, original.body, original.media, original.emoji,
                    avatar = original.avatar, local = true, handle = quoteHandle(username, authority),
                    authorEmojis = header?.authorEmojis.orEmpty(), dateTime = header?.dateTime.orEmpty(),
                    remoteHost = header?.server?.takeIf { header.remoteServer })
            },
        )
        val releaseSubmission = files?.takeIf { sent.isNotEmpty() }?.retainForSubmission()
        // 平文チャンネルの本文は、サーバーが受け付けるまで送信 ID ごとに端末へ残す（失敗のあとにアプリを閉じても戻せる）。
        // 起動中に送った本文（restoredSend）も、行き先を確認できたら残す（前回の送信待ちの読み込みは、送信中の ID を飛ばす）。
        // 平文と確認できていないチャンネル（復元中の下書きの保存を待っているもの）は、確認できるまで端末に書かない。
        val plainText = !homePost && text.isNotBlank() && !memoryOnlyDraft(key)
        val persisted = plainText && persistable(key)
        val pendingRecord = JsonObject(obj("key" to key, "text" to text, "created_at" to row.text("created_at")) +
            RecoveredSend(id, text, attachmentIds, sensitiveIds).attachments())
        val deferred = if (plainText && !persisted) DeferredPendingSend(key, pendingRecord).also {
            it.source = source
            deferredPendingSends[id] = it
        } else null
        // 確認前に入力欄から送るときは、端末に残る下書きを引き継ぐ（ほかに頼っている送信が無ければ。[diskDraftSends]）。
        val reliesOnDiskDraft = deferred != null && restoredSend == null
        val sentVersion = draftVersions[key]
        val takesDiskDraft = reliesOnDiskDraft && diskDraftSends[key].isNullOrEmpty()
        fun ownsDiskDraft() = takesDiskDraft && sentVersion == platform.draftVersion(key)
        if (reliesOnDiskDraft) diskDraftSends.getOrPut(key) { mutableSetOf() }.add(id)
        // 起動中に送った本文は、起動画面での送信 ID で数えている。
        val diskDraftId = restoredSend?.id ?: id
        // 確認前に、端末の下書きに送信 ID を付けた（要求の前に、端末へ書き終えたかを確かめる）。
        var wroteRecoveredId = false
        fun forgetDeferred() { if (deferredPendingSends.remove(id)?.written == true) platform.removePendingSend(id) }
        val pending = Outgoing(destination, entry)
        val reservedIndex = if (restoredSend == null) -1 else outgoing.indexOfFirst { it.entry.id == restoredSend.id }
        if (reservedIndex < 0) outgoing.add(pending) else outgoing[reservedIndex] = pending
        files?.items?.clear()
        if (homePost) {
            postChannelId = linkedChannelId
            quoteDraft = null
            postDraft = ""
            postSelection = null
            overlay = null
        // 要求が頼る端末の記録は、ここでメモリに書き（順番を保ち、入力欄もすぐ空にする）、要求の前に端末へ書き終えたかを確かめる
        // （[AndroidPlatform.flushInput]。UI のスレッドでは待たない）。書けなければ要求を始めず、送れなかった送信として本文を戻せる。
        } else if (restoredSend != null) {
            // 起動中に送った本文は、もう入力欄に無い（下書きは触らない）。行き先を確認できていれば、送信待ちとして端末に残す。
            if (persisted) platform.writePendingSend(id, pendingRecord)
        } else if (persisted) {
            // 下書きを消すのと送信待ちの本文を残すのは 1 回で書く（途中で終了しても本文を失わず、両方にも残らない）。
            putDraft(key, InputState(lastSend = id), persist = false)
            // 送信の順番を待つ間は、まだ何も送っていないので、通常の送信待ちとして残す（終了しても下書きに戻せる）。
            platform.moveDraftToPendingSend(key, id, pendingRecord, sentVersion)
            draftVersions[key] = platform.draftVersion(key)
        } else {
            putDraft(key, InputState(lastSend = id))
            // 確認前は本文を端末に書かないが、端末に残る下書きと同じ本文を送るなら、その下書きに送信 ID を付けておく（応答の前に
            // 終了しても、再起動後に変えずに送り直せば同じ ID で送るので、届いていても二重にならない）。新しい本文は書かない。
            if (ownsDiskDraft() && attachmentIds.isEmpty() && platform.readDraft(key) == text) {
                platform.writeRecoveredSend(key, RecoveredSend(id, text, emptyList(), emptySet()).json())
                wroteRecoveredId = true
            }
        }
        val lock = sendLocks.getOrPut(destination) { Mutex() }
        platform.sendingIds.update { it + id }
        return app.scope.launch {
            var serverAccepted = false
            // 登録済みスラッシュコマンドの API を呼んだあと（404 で通常の投稿へ切り替えるまで）。ここで失敗すると、実行されたかが分からない。
            var commandRequested = false
            // 確認前のコマンドの要求の前に、端末から消した記録（実行前に断られたら書き戻す）。
            var cleared: AndroidPlatform.ClearedDraft? = null
            // 応答を待つ間に暗号化と分かった（端末の本文を消した）チャンネルには、本文を書き戻さない。
            suspend fun unmarkCommand(): Boolean {
                commandRequested = false
                deferred?.command = false
                return !((persisted || deferred?.written == true) && !memoryOnlyDraft(key)) ||
                    platform.writePendingSendDurably(id, pendingRecord)
            }
            // コマンドが実行される前に断られた（4xx）・コマンドが無く通常の投稿へ切り替えた。要求の前に消した端末の記録を書き戻す
            // （送れなかったときに終了しても、本文を失わない）。確認を済ませた・DM や暗号化と分かったときは、確認の書き込みに任せる。
            // 書けたかを返す（通常の投稿へ切り替えるときは、書けなければ要求を始めない）。
            suspend fun commandNotRun(): Boolean {
                val unmarked = unmarkCommand()
                val restore = cleared ?: return unmarked
                cleared = null
                if (deferred?.written == true || persistable(key) || memoryOnlyDraft(key)) return unmarked
                restore.pendingSends.keys.forEach { heldPendingSends[it] = key }
                return platform.restoreClearedDraft(restore) && unmarked
            }
            try {
                suspend fun submit() {
                    // 要求が頼る端末の記録（送信待ち・送信 ID・確認の書き込み）を書き終えてから始める。
                    // DM・暗号化のチャンネルなど、端末に何も書いていない送信は、ほかの書き込みの失敗で止めない。順番を待つ間に
                    // DM・暗号化と分かったチャンネルも、記録は消したので（[purgeChannelDrafts]）、それには頼らない。
                    if (!homePost && !memoryOnlyDraft(key) && (persisted || wroteRecoveredId || deferred?.written == true))
                        check(platform.flushInput()) { "The send could not be saved before the request" }
                    if (homePost) {
                        val descriptions = sent.mapNotNull { item ->
                            item.description.takeIf { it.isNotBlank() }?.let { item.uploaded!!.text("id") to JsonPrimitive(it) }
                        }.toMap()
                        app.api.request("/api/home", "POST", obj("content" to text, "visibility" to visibility, "quote_post_id" to quoted?.id,
                            "image_ids" to JsonArray(uploaded.map { JsonPrimitive(it.text("id")) }),
                            "image_descriptions" to JsonObject(descriptions), "apub" to federate, "channel_id" to linkedChannelId,
                            "sensitive_image_ids" to JsonArray(sent.filter { it.sensitive }.mapNotNull { it.uploaded?.get("id") })))
                        val saved = obj(
                            "visibility" to visibility,
                            "apub" to federate,
                            "channel_id" to linkedChannelId,
                        )
                        savedPostSettings = saved
                        writeHomePreference(app, postSettingsKey, saved.toString())
                        home.refresh(retain = true)
                    } else check(app.send(channelId, text, parent,
                        onParentResolved = { from, to -> if (navigation.thread == from) navigation.thread = to },
                        attachmentIds = uploaded.filter { it["encrypted"] == null }.map { it.text("id") },
                        sensitiveAttachmentIds = sent.zip(uploaded).filter { (draft, upload) -> draft.sensitive && upload["encrypted"] == null }
                            .map { (_, upload) -> upload.text("id") },
                        encryptedAttachments = uploaded.mapNotNull { it["encrypted"] as? JsonObject }, messageId = id, onAccepted = { serverAccepted = true },
                        // 登録済みスラッシュコマンドの要求を始める直前（認証ヘッダーを得たあと）に印を付ける。コマンドの API は元の ID を
                        // 使わないので、以後に応答を失ったものは、再起動後も元の ID では実行を確かめられない（二度実行させない）。
                        // 印を端末に書けなければ要求を始めない（送れなかった失敗として、本文を戻せる）。
                        onCommandRequest = {
                            // 確認前の送信は、確認の書き込みで印の付いた記録を書く。すでに書いていれば、ここで印を付ける。
                            deferred?.command = true
                            // まだ書いていない（平文と確認していない）ときは、本文を端末に書けないので、端末に残る元の下書きを
                            // 書き終えるまで待って消してから要求を始める（確認前に終了しても、再起動後に下書きから再実行させない）。
                            // 消せなければ要求を始めない（送れなかった失敗として、本文を戻せる）。
                            // このコマンドの復元元の送信待ち（「下書きに戻す」で戻したが、確認前なので端末に残している）も、同じ書き込みで
                            // 消す（コマンドの API は送信 ID を使わないので、残すと再起動後に戻して再実行できてしまう）。同じ入力欄の
                            // ほかの送信待ち（送り直して失敗した別の投稿など）は消さない。
                            if (deferred != null && !deferred.written) {
                                val held = setOfNotNull(heldSource(key, source))
                                val (removed, durable) = platform.clearDraftDurably(key, held, draft = ownsDiskDraft())
                                if (!durable) {
                                    // 書けなかった。メモリ上の値を戻す（あとの書き込みで、消したつもりの状態を端末に書かない）。待つ間に
                                    // DM・暗号化と分かって消したチャンネルには、平文を書き戻さない。平文と確認した（確認の書き込みが
                                    // 今の下書きと、この送信・復元元の送信待ちを書いた）ときも戻さない。消したあとに書かれた値と、
                                    // 確認が移した・消した復元元の送信待ちも戻さない（[AndroidPlatform.putCleared]）。
                                    if (!memoryOnlyDraft(key) && !persistable(key) && !deferred.written)
                                        platform.putCleared(removed, pendingSends = held.filterTo(mutableSetOf()) { heldPendingSends[it] == key })
                                    unmarkCommand()
                                    throw IllegalStateException("Draft could not be cleared before the command")
                                }
                                cleared = removed
                                heldPendingSends.keys.removeAll(held)
                            }
                            if ((persisted || deferred?.written == true) && !memoryOnlyDraft(key) &&
                                !platform.writePendingSendDurably(id, JsonObject(pendingRecord + ("command" to JsonPrimitive(true))))) {
                                // 書き込みに失敗しても、メモリ上の値には印が入っている。印のない記録に戻してから、要求を始めずに終える。
                                unmarkCommand()
                                throw IllegalStateException("Pending command could not be saved")
                            }
                            commandRequested = true
                        },
                        // サーバーが実行する前に断った（4xx）。印を外し、送れなかった送信として本文を戻せるようにする。
                        onCommandRejected = { commandNotRun() },
                        // コマンドが無く、通常の投稿として元の ID で送り直す。印を外し、以後は通常の投稿と同じく元の ID で確かめる。
                        onCommandFallback = { check(commandNotRun()) { "The draft could not be restored before the post" } }))
                }
                if (restoredSend != null) submit()
                else lock.withLock {
                    if (!homePost) startupSendOrder.await(channelId)
                    submit()
                }
                if (persisted || heldPendingSends.remove(id) != null) platform.removePendingSend(id)
                // 確認前に送った入力欄の本文が届いた。確認前から端末に残る下書きと、復元元の送信待ちを消す（再起動後に未送信として
                // 戻さない）。確認を済ませていれば、確認の書き込みが今の下書きを書いているので触らない。
                if (deferred != null && !deferred.written && restoredSend == null) {
                    val consumed = setOfNotNull(heldSource(key, source))
                    heldPendingSends.keys.removeAll(consumed)
                    platform.clearSentDraft(key, consumed, draft = ownsDiskDraft())
                }
                forgetDeferred()
                releaseDiskDraft(key, diskDraftId)
                files?.release(sent)
                val index = outgoing.indexOf(pending)
                if (serverAccepted && index >= 0) outgoing[index] = pending.copy(entry = entry.copy(delivery = EntryDelivery.AwaitingSync))
                else outgoing.remove(pending)
                // 返信送信でサーバー側が自動参加・自動再Openするため、開いているスレッド詳細と一覧を同期する。
                if (!homePost && parent != null) {
                    app.scope.launch {
                        try { loadThread(parent) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (_: Exception) { }
                        app.refreshJoinedThreads()
                    }
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                val index = outgoing.indexOf(pending)
                if (index < 0 || commandRequested) {
                    forgetDeferred()
                    releaseDiskDraft(key, diskDraftId)
                } else deferred?.let {
                    // 送れなかった本文は、平文と確認できたら（確認済みなら今）送信待ちとして端末に残す。
                    it.failed = true
                    persistDeferredSend(id, it)
                }
                if (index < 0) files?.release(sent)
                // 実行されたかを確かめられないコマンド。二度実行させないよう、前回のアプリから戻したときと同じく本文は戻さない。
                else if (commandRequested) {
                    if (persisted) platform.removePendingSend(id)
                    outgoing[index] = pending.copy(onConfirmed = { files?.release(sent) },
                        entry = entry.copy(delivery = EntryDelivery.Failed, recoverDraft = null))
                }
                else outgoing[index] = pending.copy(onConfirmed = { files?.release(sent) }, entry = entry.copy(delivery = EntryDelivery.Failed,
                    recoverDraft = {
                        val current = if (homePost) postDraft else draft(key).text
                        if (current.isNotEmpty() || (homePost && quoteDraft != null) || !files?.items.isNullOrEmpty()) app.toast = app.t("android.composer.sendDraftFirst")
                        else {
                            if (homePost) {
                                quoteDraft = quoted
                                postDraft = text
                                postVisibility = visibility
                                federatePost = federationPreference
                                postChannelId = linkedChannelId
                                overlay = "new-post"
                            } else {
                                recoverPendingSend(id, key, text, persisted || deferredPendingSends.remove(id)?.written == true,
                                    RecoveredSend(id, text, attachmentIds, sensitiveIds))
                                // 復元元を引き継いだ送信を戻したら、入力欄の復元元も戻す（編集して送り直しても、元の送信待ちを消せる）。
                                heldSource(key, source)?.let { draftSources[key] = it }
                                // 端末の下書きに頼っていたら、入力欄が引き継ぎ直す（ほかに頼っている送信が無ければ、次の送信が引き継ぐ）。
                                releaseDiskDraft(key, diskDraftId)
                            }
                            files?.items?.addAll(sent)
                            outgoing.removeAll { it.entry.id == id }
                        }
                    }))
            } finally {
                releaseSubmission?.invoke()
                if (outgoing.none { it.destination == destination && it.entry.delivery == EntryDelivery.Sending }) sendLocks.remove(destination)
            }
        }.also { job -> job.invokeOnCompletion { platform.sendingIds.update { it - id } } }
    }

    private fun inputTool(tool: InputTool, screen: AndroidScreen, channel: Row?, key: String, rows: List<Row>) {
        val channelId = channel?.text("id").orEmpty()
        if (tool == InputTool.Send && (screen is AndroidScreen.NewPost || screen is AndroidScreen.Conversation || screen is AndroidScreen.Thread)) {
            val homePost = screen is AndroidScreen.NewPost
            queueSend(homePost, channelId, key, sensitiveChannel = !homePost && channel?.flag("is_nsfw") == true)
            return
        }
        when (tool) {
            InputTool.Expand -> when (screen) {
                is AndroidScreen.Conversation, is AndroidScreen.Thread -> {
                    val draft = draft(key)
                    putDraft(key, draft.copy(expanded = !draft.expanded))
                }
                else -> Unit
            }
            InputTool.Attach -> when (screen) {
                is AndroidScreen.NewPost -> {
                    photosOpen = !photosOpen
                    if (photosOpen) request {
                        var data = kotlinx.serialization.json.Json.parseToJsonElement(platform.invoke("recentPhotos", "")).jsonObject
                        if (data.flag("supported") && !data.flag("allowed")) {
                            data = kotlinx.serialization.json.Json.parseToJsonElement(platform.invoke("requestRecentPhotos", "")).jsonObject
                        }
                        photoBytes.clear()
                        recent = data.array("photos").rows().mapNotNull {
                            val id = it.text("id")
                            if (id.isBlank()) return@mapNotNull null
                            photoBytes[id] = Base64.decode(it.text("thumbnail"), Base64.DEFAULT)
                            RecentPhoto(id, it.text("name"))
                        }
                    }
                }
                is AndroidScreen.Thread, is AndroidScreen.Conversation -> if (channelId.isNotBlank()) {
                    attachmentDrafts(key, channelId).pick()
                }
                else -> Unit
            }
            InputTool.Send -> if (!saving) request {
                saving = true
                try {
                    when (screen) {
                        is AndroidScreen.Bubble -> bubble.edit("")
                        is AndroidScreen.EditEntry -> {
                            val action = editing ?: return@request
                            val row = rows.firstOrNull { it.text("id") == action.item.id }
                            val post = editingPost
                            if (!post && row == null) return@request
                            if (editDraft.isBlank()) return@request
                            val id = action.item.id.encodeURLParameter()
                            if (!post && app.isEncryptedChannel(channelId)) {
                                val encryption = platform.messageEncryption ?: error("Encryption unavailable")
                                val names = app.repo.users.rows.value.map { it.text("id") to it.text("user_name") }
                                encryption.edit(requireNotNull(row), editDraft, zoo.encryptedMentions(editDraft, names))
                            } else {
                                if (!post) {
                                    app.requirePlaintextChannel(channelId)
                                }
                                val endpoint = if (post) "home" else "messages"
                                app.api.request("/api/$endpoint/$id", "PATCH", obj("content" to editDraft))
                                if (!post) forwardedMessages.invalidate(action.item.id)
                            }
                            finishEditing()
                            if (post) refreshPost()
                        }
                        is AndroidScreen.Post -> {
                            val id = screen.root.id
                            val text = replyDraft
                            val options = replyOptions(id) ?: return@request
                            if (text.isBlank()) return@request
                            app.api.request("/api/home", "POST", obj("content" to text,
                                "visibility" to options.visibility, "apub" to options.federate, "in_reply_to" to id))
                            val sent = platform.uuid()
                            if (overlay == "post" && openedPostId == id) {
                                replyLastSend = sent
                                if (replyDraft == text) {
                                    replyDraft = ""
                                    replySelection = null
                                }
                            }
                            updateSavedPost(id) { saved ->
                                if (saved.draft == text) saved.copy(draft = "", selection = null, lastSend = sent)
                                else saved.copy(lastSend = sent)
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

    fun replyOptions(id: String): HomeReplyOptions? {
        if (quoteDetailReadOnly && id == openedPostId) return null
        val saved = savedPostSettings ?: return null
        val parent = postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id } ?: return null
        return homeReplyOptions(saved, parent, app.activityPubAvailable)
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
            "post" -> openedPostId?.let { FeedOrigin.Post(it, replyDraft, replySelection, replyFocusRequest, replyLastSend, openedQuoteSourceId) }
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
                replyDraft = previous.draft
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

    private fun request(block: suspend () -> Unit) {
        if (!platform.env.online) return
        app.scope.launch {
            try { block() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { app.toast = app.t("common.errors.network") }
        }
    }

    fun close() {
        waitingForSends?.cancel()
        flushRetry.cancel()
        home.close()
        profileTimeline?.close()
        postFiles.close()
        channelFiles.values.forEach { it.close() }
    }
}

/** 認証サーバーのアカウント設定（Web の `accountProfileUrl`）。issuer のパスは使わず、同じオリジンの `/settings/profile` を開く。 */
internal fun accountProfileUrl(issuer: String): String? = runCatching {
    val uri = java.net.URI(issuer.trim())
    val scheme = uri.scheme?.lowercase()?.takeIf { it == "https" || it == "http" } ?: return null
    val authority = uri.rawAuthority?.takeIf { it.isNotBlank() } ?: return null
    "$scheme://$authority/settings/profile"
}.getOrNull()?.let(::publicUrl)?.toString()

internal fun attachmentViewerType(name: String, declared: String): String {
    val extension = name.trimEnd { it == '.' || it.isWhitespace() }.substringAfterLast('.', "").lowercase()
    // SVG・TIFF はアプリ内では描かず、対応する外部のビューアーへ正しい型で渡す。
    val inferred = when (extension) {
        "log" -> "text/plain"
        "svg" -> "image/svg+xml"
        "tif", "tiff" -> "image/tiff"
        else -> attachmentType(name, "")
    }
    val unknown = "application/octet-stream"
    if (inferred != unknown) return inferred ?: unknown
    val validated = attachmentType(name, declared) ?: return unknown
    return (if (validated == "image/x-tiff") "image/tiff" else validated).takeIf { it in extensionlessViewerTypes } ?: unknown
}

private val extensionlessViewerTypes = setOf(
    "text/plain", "text/csv", "application/pdf",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif", "image/tiff",
    "audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/flac",
    "video/mp4", "video/webm", "video/quicktime",
)

internal data class HomeReplyOptions(val visibility: String, val federate: Boolean)

internal fun homeReplyOptions(saved: Row, parent: Row, activityPubAvailable: Boolean?): HomeReplyOptions? {
    val parentVisibility = parent.text("visibility").takeIf(String::isNotBlank) ?: return null
    val visibility = if (parentVisibility == "local") "local" else {
        zoo.homeReplyVisibility(saved.text("visibility"), parentVisibility, parent.text("channel_id").isNotBlank())
    }
    val wantsFederation = visibility != "local" && parent.flag("apub") && saved.flag("apub")
    if (wantsFederation && activityPubAvailable == null) return null
    return HomeReplyOptions(visibility, wantsFederation && activityPubAvailable == true)
}

internal fun homePostChannels(
    channels: List<Row>, memberships: List<Row>, userId: String, isAdmin: Boolean,
): List<SelectionItem> {
    if (userId.isBlank()) return emptyList()
    val joined = memberships.filter { it.text("user_id") == userId }.mapTo(mutableSetOf()) { it.text("channel_id") }
    return channels.asSequence()
        .filter {
            it.text("id") in joined && !it.flag("is_private") && !it.isDmChannel() &&
                !it.present("archive_at") && !it.present("deleted_at") &&
                it.allowsPosting(userId, isAdmin)
        }
        .map { SelectionItem(it.text("id"), it.text("channel_name")) }
        .sortedBy { it.title }
        .toList()
}

/**
 * 入力欄に戻した送信。本文・添付・センシティブ指定が同じまま送り直すときだけ、元の送信 ID を使う
 * （サーバーは同じ ID で本文と添付が同じなら既存の投稿を返す。センシティブ指定は照合しないので、ここで比べる）。
 */
internal data class RecoveredSend(val id: String, val text: String, val attachmentIds: List<String>, val sensitiveIds: Set<String>) {
    fun matches(text: String, attachmentIds: List<String>, sensitiveIds: Set<String>): Boolean =
        this.text == text && this.attachmentIds == attachmentIds && this.sensitiveIds == sensitiveIds

    /** 送信待ちの記録に足す、添付とセンシティブ指定。 */
    fun attachments(): Map<String, JsonElement> = mapOf(
        "attachment_ids" to JsonArray(attachmentIds.map(::JsonPrimitive)),
        "sensitive_ids" to JsonArray(sensitiveIds.map(::JsonPrimitive)),
    )

    fun json(): JsonObject = JsonObject(mapOf("id" to JsonPrimitive(id), "text" to JsonPrimitive(text)) + attachments())

    companion object {
        private fun JsonObject.ids(name: String): List<String> =
            (this[name] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

        /** 送信待ちの記録（[id] の送信）から。 */
        fun of(id: String, record: JsonObject) =
            RecoveredSend(id, record.text("text"), record.ids("attachment_ids"), record.ids("sensitive_ids").toSet())

        fun from(saved: JsonObject): RecoveredSend? = saved.text("id").takeIf { it.isNotBlank() }?.let { of(it, saved) }
    }
}
