package zoo.android

import android.util.Base64
import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import zoo.*
import zoo.android.ui.*
import zoo.phone.PhoneController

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

internal class ConnectedScreenState(
    private val app: Session,
    private val platform: AndroidPlatform,
    private val phone: PhoneController,
    startupHome: SavedHome? = null,
) {
    val home = HomeTimeline(app, app.scope, startupHome = startupHome)
    private var homeNeedsLiveRefresh = false

    fun homeInvalidated() {
        if (overlay == "profile") {
            homeNeedsLiveRefresh = true
            refreshActiveProfile()
        } else {
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }

    fun resumeHome() {
        if (homeNeedsLiveRefresh || home.needsRefresh()) {
            homeNeedsLiveRefresh = false
            home.refresh(retain = true)
        }
    }
    val inbox = NotificationInboxBinding(app)
    private val instanceColors = mutableStateMapOf<String, Int?>()

    suspend fun loadInstanceColors(hosts: List<String>) {
        for (batch in hosts.filterNot(instanceColors::containsKey).chunked(12)) {
            val query = batch.joinToString(",").encodeURLParameter()
            val response = try {
                app.api.request("/api/activitypub/instance-colors?hosts=$query").jsonObject
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return
            }
            batch.filter(response::containsKey).forEach { host ->
                instanceColors[host] = response.text(host).removePrefix("#")
                    .takeIf { it.length == 6 }?.toIntOrNull(16)
            }
        }
    }

    val interaction = InteractionSettingsBinding(app)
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

    suspend fun receiveShare(share: IncomingShare, channelId: String?, verifyDestination: Boolean): String? {
        if (verifyDestination && channelId != null) {
            val (channels, members) = withTimeoutOrNull(10_000) {
                combine(app.repo.channels.synchronizedRows, app.repo.members.synchronizedRows, ::Pair)
                    .first { (channels, members) -> channels != null && members != null }
            } ?: return "共有先を確認できませんでした。もう一度お試しください"
            val channel = channels.orEmpty().firstOrNull { it.text("id") == channelId }
            if (channel == null || !shareChannelAvailable(channel, members.orEmpty(), app.config.userId)) {
                return "この共有先は利用できません"
            }
            if (share.images.isNotEmpty()) {
                val records = app.encryptionRecords().first { it != EncryptionRecords.Loading }
                if (records != EncryptionRecords.Loaded) return app.t("common.writeError")
                if (channel.flag("encrypted")) app.rememberEncryptedChannel(channelId)
            }
        }
        val files = if (share.images.isEmpty()) null else platform.registerFiles(share.images)
        if (files != null) {
            val attachments = if (channelId == null) postFiles else attachmentDrafts(channelId, channelId)
            attachments.addShare(files)?.let { return it }
        }
        fun append(original: String) = listOf(original, share.text).filter { it.isNotBlank() }.joinToString("\n")
        if (channelId == null) {
            postDraft = append(postDraft)
            postSelection = TextRange(postDraft.length)
            overlay = "new-post"
        } else {
            val old = draft(channelId)
            val text = append(old.text)
            putDraft(channelId, old.copy(text = text, selection = TextRange(text.length)))
            app.thread = null
            overlay = null
            platform.navigate("/channels/${channelId.encodeURLParameter()}")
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
     * 暗号化した添付を取得して復号し、開くか保存する。[preview] で PDF ならアプリ内のビューアー、それ以外は Android の対応ビューアーで開く（ハッシュが合わなければ開かない）。平文の添付ならサーバーが
     * 拒否する種類は、取得も保存もしない（Web の `receivedAttachmentView`）。
     */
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
        // PDF は押した時点で読み込み中のビューアーを開く。閉じたり別の添付を開いたりしたら取得を取り消し、移動先の画面を覆わない。
        val pdf = preview && (isPdfAttachment(view.name) || view.mimetype == "application/pdf")
        val pending = if (pdf) DocumentSource.Decrypting(name).also { documentPreview = it } else null
        val job = app.scope.launch {
            val bytes = try {
                fetchEncryptedAttachment(app.api, encryption.attachmentCipher, info)
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 取得や照合の失敗。ハッシュが合わない場合も含むので、中身が変わったおそれを伝える。
                if (pending != null && documentPreview === pending) documentPreview = null
                app.toast = app.t("e2ee.attachments.decryptFailed")
                return@launch
            }
            try {
                when {
                    // PDF はアプリ内で開く（iOS と同じ）。保存はプレビューの保存ボタンから行う。
                    // 置き換えで自分の取得を取り消さないよう、先に job を外す。
                    pending != null -> if (documentPreview === pending) {
                        pending.job = null
                        documentPreview = DocumentSource.Decrypted(bytes, name)
                    }
                    preview -> platform.previewFile(bytes, name, attachmentViewerType(view.name, view.mimetype))
                    else -> platform.saveFile(bytes, name, view.mimetype)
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
            }
            currentOverlay = value
        }
    var inputMenu by mutableStateOf<InputTool?>(null)
    var memberToRemove by mutableStateOf<SelectionItem?>(null)
    private var pins by mutableStateOf<List<String>>(emptyList())
    private data class DmSelection(val members: Set<String>, val encrypted: Boolean)
    private val pendingDms = mutableStateMapOf<DmSelection, Row>()

    fun pendingDm(id: String?): Row? = pendingDms.values.firstOrNull { it.text("id") == id }

    fun clearSyncedDms(channels: List<Row>, memberships: List<Row>) {
        if (pendingDms.isEmpty()) return
        val joined = memberships.asSequence().filter { it.text("user_id") == app.config.userId }
            .map { it.text("channel_id") }.toSet()
        val synced = channels.asSequence().map { it.text("id") }.filter { it in joined }.toSet()
        pendingDms.entries.removeAll { it.value.text("id") in synced }
    }
    var dmTargets by mutableStateOf<Set<String>>(emptySet())
        private set
    var encryptedDm by mutableStateOf(false)
    var threadDetails by mutableStateOf<Row>(obj())
        private set
    var editing by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
        private set
    var mediaPreview by mutableStateOf<TimelineMediaSelection?>(null)
    /** アプリ内で開いている PDF。 */
    private var previewSource by mutableStateOf<DocumentSource?>(null)
    /** 開いている PDF。復号中のものを閉じる・置き換えるときは、その取得を取り消す。 */
    var documentPreview: DocumentSource?
        get() = previewSource
        set(value) {
            (previewSource as? DocumentSource.Decrypting)?.takeIf { it !== value }?.job?.cancel()
            previewSource = value
        }
    /** 通知から別の画面へ移ったとき。開いていた PDF は移動先を覆わないよう閉じる（復号中なら取得も取り消す）。 */
    fun openedFromNotification() {
        documentPreview = null
    }
    var confirmingEntry by mutableStateOf<AndroidUiAction.ActOnEntry?>(null)
    var editingPost = false
        private set
    private var returnOverlay: String? = null
    private sealed interface FeedOrigin {
        data class Surface(val overlay: String?) : FeedOrigin
        data class Post(val id: String, val draft: String, val selection: TextRange?,
            val focusRequest: Int, val lastSend: String?) : FeedOrigin
        data class Profile(val account: Row) : FeedOrigin
    }
    private val feedBackStack = ArrayDeque<FeedOrigin>()
    var postRevision by mutableIntStateOf(0)
        private set
    private var postDetailRevision by mutableIntStateOf(-1)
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
    var profileAccountRetry by mutableIntStateOf(0)
        private set
    var profileReloadRequest by mutableIntStateOf(0)
        private set
    private val followStates = mutableStateMapOf<String, String>()
    private val followRevisions = mutableMapOf<String, Int>()
    private val pendingFollows = mutableStateMapOf<String, Boolean>()
    val followBusy get() = profile.text("id") in pendingFollows
    val followResponses = mutableStateMapOf<String, String>()
    val followState: String? get() = followStates[profile.text("id")]
    var federatePost by mutableStateOf(false)
        private set
    val federationAvailable: Boolean
        get() = app.activityPubAvailable == true
    val federationPending: Boolean
        get() = federatePost && app.activityPubAvailable == null
    var query by mutableStateOf("")
    /** The `/search` field; the controller searches it after typing pauses. */
    var searchText by mutableStateOf(app.globalSearch.query)
    var postSelection by mutableStateOf<TextRange?>(null)
    var quoteDraft by mutableStateOf<TimelineItem?>(null)
    var postDraft by mutableStateOf("")
    var replyDraft by mutableStateOf("")
    val bubble = BubbleController(app)
    val joinedThreads = JoinedThreads { path -> app.api.request(path) }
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
        try {
            val profile = app.api.request("/api/activitypub/profile").jsonObject
            // 編集欄はチャンネルの作成・編集と共用なので、プロフィールの編集を開いている間だけ書き込む。
            if (overlay != "public-profile") return
            publicProfile = profile
            channelName = profile.text("display_name")
            channelDescription = profile.text("summary")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            publicProfileFailed = true
        }
    }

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

    suspend fun restorePostSettings() {
        if (postSettingsReady) return
        val saved = parseHomePostSettings(readHomePreference(app, postSettingsKey), defaultApub = false)
        postVisibility = if (quoteDraft?.postHeader?.audience == PostAudience.Unlisted &&
            saved.text("visibility") == "public") "unlisted" else saved.text("visibility")
        federatePost = saved.flag("apub")
        postChannelId = saved.text("channel_id").takeIf(String::isNotEmpty)
        savedPostSettings = saved
    }

    fun postChannelPending(channels: List<SelectionItem>, initialSyncSucceeded: Boolean): Boolean =
        !initialSyncSucceeded && postVisibility != "followers" &&
            postChannelId?.let { id -> channels.none { it.id == id } } == true

    /** Serializes notification-level PATCHes per channel so the last selection is saved last. */
    private val notificationLevelLocks = mutableMapOf<String, Mutex>()
    private val drafts = mutableStateMapOf<String, InputState>()

    /**
     * 会話とスレッドの下書き。本文だけを端末（アカウント単位の保存先）にも残し、アプリを閉じても戻せるようにする
     * （iOS と同じ）。まだ触っていない会話は、保存した本文から始める。送信すると消す。
     * 暗号化チャンネル・DM の下書きは平文で端末に残さず、メモリにだけ持つ（docs/e2ee.md の「平文を残さない」）。
     * DM は平文でも作れる（`createDm` の `encrypted` が false）ので、暗号化の有無によらずメモリだけにする。
     */
    private fun draft(key: String): InputState =
        drafts[key] ?: InputState(text = loadedDrafts.getOrPut(key) { platform.readDraft(key) })

    /**
     * 端末から読み込んだ下書き（まだ入力していない会話の分）。読み込んだ本文は、暗号化と分かって端末の保存値を消したあとも
     * メモリ上の下書きとして残す（未編集の復元本文を失わない）。状態ではなくキャッシュなので、描画中に書いてよい。
     */
    private val loadedDrafts = mutableMapOf<String, String>()

    /** 暗号化チャンネル・DM の、端末に保存した下書きと送信待ちの本文を消す。下書きの本文は先にメモリへ移して残す。 */
    private fun purgeChannelDrafts(channel: String) {
        platform.readChannelDrafts(channel).forEach { (key, text) -> loadedDrafts.putIfAbsent(key, text) }
        platform.clearChannelDrafts(channel)
    }

    /** `persist = false` は、端末への保存を呼び出し側が送信待ちの本文と一緒に書くとき。 */
    private fun putDraft(key: String, value: InputState, persist: Boolean = true) {
        val previous = draft(key).text
        drafts[key] = value
        val channel = key.substringBefore(':')
        if (memoryOnlyDraft(key)) { if (purgedDraftChannels.add(channel)) purgeChannelDrafts(channel) }
        else if (persist && value.text != previous) platform.writeDraft(key, value.text)
    }

    /** 送信待ちの本文を入力欄へ戻す。端末の記録は 1 回の書き込みで移す。 */
    private fun recoverPendingSend(id: String, key: String, text: String, persisted: Boolean) {
        if (persisted && !memoryOnlyDraft(key)) {
            putDraft(key, InputState(text), persist = false)
            platform.movePendingSendToDraft(id, key, text)
        } else {
            putDraft(key, InputState(text))
            if (persisted) platform.removePendingSend(id)
        }
    }

    /** 暗号化を確認したチャンネル（このセッションで端末の下書きを消し終えたもの）。 */
    private val purgedDraftChannels = mutableSetOf<String>()

    /**
     * 平文のときに端末へ保存した下書きを、暗号化に切り替わったと分かった時点で、チャンネル本体と配下の全スレッドの分まで消す。
     * 開いていないスレッドの下書きも残さない。チャンネル一覧が変わるたびに呼ぶ。
     */
    fun purgeEncryptedDrafts(channels: List<Row>) {
        // 暗号化の判定は一覧を 1 回だけ走査して求める（行ごとに isEncryptedChannel を呼ぶと一覧の長さの 2 乗になる）。
        val encrypted = app.encryptedChannelIds(channels)
        channels.forEach { row ->
            val id = row.text("id")
            if (id.isBlank()) return@forEach
            if (id in encrypted || row.flag("is_dm")) memoryOnlyDraftChannels.add(id)
            if (id in memoryOnlyDraftChannels && purgedDraftChannels.add(id)) purgeChannelDrafts(id)
        }
    }

    /** 下書きを端末に保存しないチャンネル（暗号化を確認したチャンネルと DM）。暗号化は解除されないので、一度入れたら外さない。 */
    private val memoryOnlyDraftChannels = mutableSetOf<String>()

    private fun memoryOnlyDraft(key: String): Boolean =
        key.substringBefore(':').let { it in memoryOnlyDraftChannels || pendingDm(it) != null || app.isEncryptedChannel(it) }

    fun collapseInput(channelId: String?, threadId: String?): Boolean {
        val key = channelId?.let { it + (threadId?.let { ":$it" } ?: "") } ?: return false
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
        val post = row.nested("post")
        val data = post.takeIf { it.isNotEmpty() } ?: row
        val display = row.nested("display")
        val isPost = post.isNotEmpty() || data.present("visibility")
        val id = data.text("id").ifBlank { data.text("user_id") }
        val name = data.text("display_name").ifBlank {
            users[data.text("user_id")]?.let(::author) ?: data.text("user_name").ifBlank { data.text("user_id") }
        }
        val quoteRow = data.nested("quote")
        val original = quoteRow.nested("post")
        val quoteUri = publicUrl(quoteRow.text("uri"))?.toString()
        val quote = quoteUri?.let { uri ->
            TimelineQuote(
                uri, original.text("id").takeIf { it.isNotBlank() && !original.flag("remote") },
                original.text("display_name").ifBlank { original.text("user_name") },
                original.text("content"), distinctTimelineMedia(original.array("media").rows().mapNotNull(::postMedia)),
                displayEmoji(original, original, original.text("content"), isPost = true),
                avatar = timelineAvatarUrl(app.config.apiBaseUrl, original, users[original.text("user_id")]),
                postAuthor = postAuthor(original),
                local = quoteRow.flag("local"),
                handle = quoteHandle(original.text("user_name"), if (original.flag("remote")) original.text("user_id") else uri),
                remotePostAvailable = original.flag("remote") && original.text("id").isNotBlank(),
            )
        }
        val body = data.text("content").let { content ->
            val rawQuoteUrl = quoteRow.text("uri")
            if (quote == null || !data.flag("remote")) content
            else content.trimEnd().removeSuffix("\n\nRE: <$rawQuoteUrl>").removeSuffix("<$rawQuoteUrl>").removeSuffix(rawQuoteUrl).trimEnd()
        }
        val richContent = if (!isPost && !data.present("ciphertext")) messageRichContent(data) else EntryRichContent()
        val metadata = display.ifEmpty { data }
        val emojiBodies = richContent.blocks.asSequence().flatMap { it.displayedText() }.toList()
        val visibleBody = if (richContent.hidesBody) "" else body
        val emoji = if (allowPreview && !data.present("ciphertext")) displayEmoji(data, metadata, visibleBody, isPost, emojiBodies) else emptyMap()
        val reactionEmoji = if (allowPreview && !data.present("ciphertext")) {
            val values = if (isPost) metadata.array("reactions").rows().map { it.text("reaction") }
            else reactions.map { it.text("emoji") }
            values.associateWith { emoji[it]?.url ?: workspaceEmojiIndex[it] }
        } else emptyMap()
        val badges = if (isPost) metadata.array("reactions").rows().map {
            val value = it.text("reaction")
            val icon = it.nested("emoji")
            val (label, fallback) = timelineReactionEmoji(app.config.apiBaseUrl, value, reactionEmoji)
            TimelineReaction(value, label, it.text("count"), it.flag("selected"),
                timelineEmojiUrl(app.config.apiBaseUrl, icon) ?: fallback, imageId(icon.text("image_id")),
                canToggle = timelineReactionCanToggle(value, it.flag("selected"), it.text("can_react") != "false", post = true))
        } else reactions.groupBy { it.text("emoji") }.map { (value, rows) ->
            val (label, image) = timelineReactionEmoji(app.config.apiBaseUrl, value, reactionEmoji)
            val accountName = accountEmojiName(value)
            val reactionImage = if (accountName == null) image else {
                val account = users.values.firstOrNull { it.text("user_name") == accountName }
                account?.let { timelineAvatarUrl(app.config.apiBaseUrl, it) }
            }
            TimelineReaction(value, label, rows.size.toString(), rows.any { it.text("user_id") == app.config.userId },
                reactionImage, canToggle = timelineReactionCanToggle(value, selected = false, canReact = true, post = false))
        }
        val fileRows = (attachments + metadata.array("attachments").rows()).distinctBy { it.text("id") }
        val attachmentMedia = if (allowPreview && !data.present("ciphertext")) fileRows.mapNotNull(::timelineAttachmentMedia)
        else emptyList()
        val previewIds = attachmentMedia.mapNotNull { it.attachmentId }.toSet()
        val files = fileRows.filterNot { it.text("id") in previewIds }.map { it.text("id") to it.text("file_name") }
        val pdfFiles = fileRows.filter { it.text("content_type").substringBefore(';').trim().equals("application/pdf", true) }
            .mapTo(mutableSetOf()) { it.text("id") }
        val postMedia = data.array("media").rows().mapNotNull(::postMedia)
        // A channel-linked post exposes its attachments through both representations.
        val media = selectTimelineMedia(postMedia, attachmentMedia, isPost && fileRows.isNotEmpty())
        val mediaUrls = timelineImageIdentities(postMedia + quote?.media.orEmpty())
        // このアプリのリンクは自分のデータから埋め込み、外へ送らないので、暗号化チャンネルでも出す。
        // 外部の URL のカードだけを Summaly で取得する。添付として出す画像の URL は、カードにしない。
        val links = if (!richContent.hidesBody) messageLinks(body, app.config.apiBaseUrl, quoteUri, mediaUrls)
            else MessageLinks(emptyList(), null)
        val url = links.external.takeIf { allowPreview && !data.present("ciphertext") }
        if (!isPost) searchPreviewLinks.remember(data, url.takeUnless { data.present("deleted_at") })

        val createdAt = data.text("created_at")
        val time = platform.time(createdAt)
        val postHeader = if (isPost) {
            val username = data.text("user_name").ifBlank { users[data.text("user_id")]?.text("user_name").orEmpty() }
            val handle = username.trimStart('@').substringBefore('@').takeIf { it.isNotBlank() }?.let { "@$it" }
            val channelName = data.text("channel_name").trimStart('#').ifBlank { null }
            val remote = data.flag("remote")
            val server = if (remote) {
                publicUrl(data.text("user_id"))?.host ?: publicUrl(data.text("url"))?.host
            } else publicUrl(app.config.apiBaseUrl)?.host
            PostHeaderData(handle, listOf(platform.day(createdAt).substringAfter('/'), time).filter { it.isNotBlank() }.joinToString(" "),
                PostAudience.fromApi(data.text("visibility")), channelName, server,
                remoteServer = remote, serverRgb = if (remote && server != null) instanceColors[server] else null)
        } else null
        return withLinkCard(TimelineItem(id, name, body, time,
            editable = (writable || isPost) && data.text("user_id") == app.config.userId && !data.flag("remote"),
            canReact = writable || isPost,
            canQuoteRenote = isPost && (data.flag("apub") || data.flag("remote")) && data.text("visibility") in setOf("public", "unlisted"),
            canRepost = isPost && data.text("visibility") in setOf("public", "local", "unlisted"),
            reposted = metadata.flag("reposted"), reactions = badges, attachments = files, pdfAttachments = pdfFiles, link = url,
            attachmentTypes = fileRows.associate { it.text("id") to it.text("content_type") },
            attachmentSizes = fileRows.associate { it.text("id") to it.text("file_size") },
            richContent = richContent, postLinks = links.posts, channelLinks = links.channels.map { it.first },
            needsWorkspaceEmoji = allowPreview && !data.present("ciphertext") && (
                ((!isPost || !data.flag("remote")) && (
                    hasMissingWorkspaceEmoji(visibleBody, emoji) || emojiBodies.any { hasMissingWorkspaceEmoji(it, emoji) } ||
                        badges.any { it.image == null && isWorkspaceEmojiCandidate(it.value) }
                )) || (quote != null && !original.flag("remote") && hasMissingWorkspaceEmoji(quote.body, quote.emoji))
            ),
            emoji = emoji, attachedImageUrls = mediaUrls, avatar = timelineAvatarUrl(app.config.apiBaseUrl, data, users[data.text("user_id")]),
            entryKey = HomeTimeline.key(row).ifBlank { id }, media = media, postHeader = postHeader, quote = quote,
            postAuthor = if (isPost) postAuthor(data, name) else null,
            reposterAvatar = timelineAvatarUrl(app.config.apiBaseUrl, obj("avatar_url" to data["reposter_avatar_url"],
                "avatar" to data["reposter_avatar"]), users[data.text("reposter_actor").removePrefix("local:")]),
            repostedBy = data.text("reposted_by").ifBlank { data.text("reposter_actor") }.ifBlank { null },
            authorId = data.text("user_id"), createdAt = createdAt, edited = !isPost && data.present("updated_at"),
        ))
    }

    private fun postAuthor(post: Row, name: String = post.text("display_name")): Row? =
        post.text("user_id").takeIf { it.isNotBlank() }?.let { id ->
            obj("id" to id, "display_name" to name, "user_name" to post.text("user_name"),
                "remote" to post.flag("remote"), "avatar" to post["avatar"], "avatar_url" to post["avatar_url"])
        }

    private val operationStates = mutableStateMapOf<Pair<String, EntryOperation>, EntryOperationStatus>()

    fun operationStatus(action: AndroidUiAction.ActOnEntry) = operationStates[action.item.id to action.operation]

    fun withLinkCard(entry: TimelineItem): TimelineItem {
        val status = buildMap {
            for (operation in listOf(EntryOperation.React, EntryOperation.Repost, EntryOperation.Delete)) {
                operationStates[entry.id to operation]?.let { put(operation, it) }
            }
        }
        return entry.copy(operationStatus = status, linkCard = entry.link?.let {
            summalyCard(it, entry.attachedImageUrls)
        })
    }

    private fun changeEntry(action: AndroidUiAction.ActOnEntry, change: suspend () -> Unit) {
        val key = action.item.id to action.operation
        if (operationStates[key] == EntryOperationStatus.Sending) return
        if (!platform.env.online) {
            operationStates[key] = EntryOperationStatus.Offline
            return
        }
        operationStates[key] = EntryOperationStatus.Sending
        app.scope.launch {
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
        val image = publicUrlString(preview.image)?.takeUnless { it in attachedImages }
            ?.let { TimelineMedia(it, "", TimelineMediaKind.Image, url = it) }
        return EntryCard(preview.title, preview.description, url, preview.site, image = image,
            formatted = false, summaly = true)
    }

    private fun displayEmoji(
        data: Row, metadata: Row, body: String, isPost: Boolean, displayedBlocks: List<String> = emptyList(),
    ): Map<String, TimelineMedia> =
        timelineBodyEmojis(app.config.apiBaseUrl, data, metadata, body, isPost, workspaceEmojiIndex, displayedBlocks)

    private fun postMedia(row: Row): TimelineMedia? = timelinePostMedia(app.config.apiBaseUrl, row)

    private fun runEntryAction(action: AndroidUiAction.ActOnEntry, post: Boolean, encrypted: Boolean) {
        val id = action.item.id.encodeURLParameter()
        val path = if (post) "/api/home/$id" else "/api/messages/$id"
        when (action.operation) {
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
                if (action.value.isBlank()) {
                    confirmingEntry = action
                } else changeEntry(action) {
                    val selectedReaction = action.item.reactions.firstOrNull {
                        it.selected && it.value == action.value &&
                            (action.reactionImageId == null || it.imageId == action.reactionImageId)
                    }
                    val selected = selectedReaction != null
                    if (post) app.api.request("/api/activitypub/reactions", if (selected) "DELETE" else "POST",
                        obj("post_id" to action.item.id, "reaction" to action.value,
                            "emoji_id" to (action.reactionImageId ?: selectedReaction?.imageId)))
                    else if (selected) app.api.request("$path/reactions?emoji=${action.value.encodeURLParameter()}", "DELETE")
                    else app.api.request("$path/reactions", "POST", obj("emoji" to action.value))
                    confirmingEntry = null
                    if (post) refreshPost()
                }
            }
            EntryOperation.QuoteRenote -> if (post && action.item.canQuoteRenote) {
                quoteDraft = action.item
                if (action.item.postHeader?.audience == PostAudience.Unlisted && postVisibility in setOf("public", "local")) postVisibility = "unlisted"
                overlay = "new-post"
            }
            EntryOperation.Repost -> if (post && action.item.canRepost) changeEntry(action) {
                app.api.request("/api/activitypub/reposts", if (action.item.reposted) "DELETE" else "POST",
                    obj("post_id" to action.item.id))
                refreshPost()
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
                if (postId != null) openPost(postId)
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
        // PDF はアプリ内のビューアーで開く（iOS と同じ。名前か content_type で判定する）。ほかは Android の対応ビューアーに渡す。
        if (preview && (isPdfAttachment(name) || action.value in action.item.pdfAttachments)) {
            documentPreview = DocumentSource.Signed(action.value, name)
            return
        }
        app.scope.launch {
            try {
                val bytes = app.api.getBytes(app.attachmentLinks.get(action.value))
                val declared = action.item.attachmentTypes[action.value].orEmpty()
                if (preview) {
                    platform.previewFile(bytes, name, attachmentViewerType(name, declared))
                } else {
                    platform.saveFile(bytes, name, attachmentType(name, declared) ?: "application/octet-stream")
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
        val deletedChannelId = app.channelId
        changeEntry(action) {
            val endpoint = if (post) "home" else "messages"
            app.api.request("/api/$endpoint/${action.item.id.encodeURLParameter()}", "DELETE")
            if (confirmingEntry == action) confirmingEntry = null
            if (!post) {
                searchPreviewLinks.removeMessage(action.item.id)
                deletedChannelId?.let { app.globalSearch.removeDeletedMessage(it, action.item.id) }
            }
            if (post) {
                val deletedId = action.item.id
                discardPost(deletedId)
                if (openedPostId == deletedId) {
                    if (overlay == "post") closePost() else clearPost()
                }
                refreshPost()
            } else if (app.thread == action.item.id) app.thread = null
        }
    }

    private fun discardPost(id: String) {
        postRevision++
        mediaPreview = null
        home.remove(id)
        feedBackStack.removeAll { it is FeedOrigin.Post && it.id == id }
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

    private suspend fun refreshOpenPost(id: String) {
        val revision = postRevision
        val screen = feedScreenRevision
        fun isCurrent() = overlay == "post" && openedPostId == id &&
            postRevision == revision && feedScreenRevision == screen
        val detail = try {
            app.api.request("/api/home/${id.encodeURLParameter()}/thread").rows()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (isCurrent()) {
                if (failure is ApiException && failure.status in setOf(403, 404)) {
                    closeUnavailablePost(id, failure.status)
                    return
                }
            }
            throw failure
        }
        if (isCurrent()) {
            if (detail.isEmpty()) {
                closeUnavailablePost(id)
            } else {
                postDetail = detail
                app.cacheHomeDetail("post:$id", detail)
                postDetailRevision = revision
            }
        }
    }

    private fun closeUnavailablePost(id: String, status: Int? = null) {
        app.toast = app.t(when (status) {
            403 -> "common.errors.forbidden"
            404 -> "common.errors.notFound"
            else -> "home.postUnavailable"
        })
        discardPost(id)
        closePost()
        home.refresh(retain = true)
    }

    suspend fun reloadActivePost() {
        val id = openedPostId ?: return
        if (overlay != "post" || postDetailRevision == postRevision) return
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

    private fun revalidateAfterUnfollow() {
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

    suspend fun reloadProfileAccount() {
        if (overlay != "profile") return
        val person = profile
        val id = person.text("id")
        val screen = feedScreenRevision
        val followRevision = followRevisions[id]
        fun isCurrent() = overlay == "profile" && feedScreenRevision == screen && profile.text("id") == id
        profileAccountLoadFailed = false
        val account = try {
            app.api.request("/api/activitypub/accounts?actor=${id.encodeURLParameter()}").jsonObject
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: Exception) {
            if (failure is ApiException && failure.status in setOf(403, 404)) {
                followStates.remove(id)
                feedBackStack.removeAll { it is FeedOrigin.Profile && it.account.text("id") == id }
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
        if (id !in pendingFollows && followRevisions[id] == followRevision) {
            if (!profile.flag("remote") || id == app.config.userId) followStates.remove(id)
            else followStates[id] = when {
                !account.present("following") -> "フォロー"
                account.flag("following") -> "フォローを解除"
                else -> "申請を取り消す"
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
                if (state == "フォロー") {
                    app.api.request("/api/activitypub/follows", "POST", obj("actor" to actor))
                    followStates[id] = updateFollowState(actor)
                } else {
                    app.api.request("/api/activitypub/follows", "DELETE", obj("actor" to actor))
                    followStates[id] = "フォロー"
                    revalidateAfterUnfollow()
                }
            } finally {
                pendingFollows.remove(id)
                followRevisions[id] = revision + 1
            }
        }
    }

    private suspend fun updateFollowState(actor: String): String {
        val follows = app.api.request("/api/activitypub/follows").rows()
        val followed = follows.firstOrNull { it.text("actor_id") == actor && it.text("direction") == "outgoing" }
        return when {
            followed == null -> "フォロー"
            followed.flag("accepted") -> "フォローを解除"
            else -> "申請を取り消す"
        }
    }

    fun input(key: String, canPost: Boolean, people: List<Row> = emptyList(), sensitiveChannel: Boolean = false): InputState {
        val draft = draft(key)
        val files = channelFiles[key]
        val mention = mentionRange(draft)
        return draft.copy(
            mentions = zoo.completionOptions(mention, people, people.map { it.text("id") }.toSet()),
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

    private fun mentionRange(draft: InputState): zoo.CompletionRange? {
        val selection = draft.selection
        if (selection != null && !selection.collapsed) return null
        return zoo.completionAt(draft.text, selection?.end ?: draft.text.length)?.takeIf { it.kind == "mention" }
    }

    suspend fun refreshPins() {
        pins = app.api.request("/api/channel-pins").jsonObject.array("pins").rows()
            .filterNot { it.flag("archived") }.map { it.text("channel_id") }
    }

    suspend fun loadThread(id: String, operation: String? = null) {
        val path = "/api/threads/${id.encodeURLParameter()}"
        val result = if (operation == null) app.api.request(path)
            else app.api.request("$path/$operation", "POST")
        if (app.thread == id) threadDetails = result.jsonObject.nested("data")
        if (operation != null) joinedThreads.refresh()
    }

    fun threadSettings(threadId: String, canManage: Boolean, member: Boolean): List<SettingsGroup> {
        val detail = threadDetails.takeIf { it.text("id") == threadId } ?: return emptyList()
        val joined = detail.text("membership") == "joined"
        val archived = detail.present("thread_archive_at")
        return listOf(SettingsGroup("スレッド", buildList {
            if (archived && canManage) add(SettingsEntry.Destination("thread-unarchive", "再開"))
            else if (!archived && member)
                add(SettingsEntry.Destination(if (joined) "thread-leave" else "thread-join", if (joined) "退出" else "参加"))
            add(SettingsEntry.Destination("thread-members", "参加者", detail.text("participant_count").ifBlank { null }))
        }))
    }

    fun channelSections(channels: List<Row>, users: Map<String, Row>, members: List<Row>): List<ChannelSection> {
        val threads = joinedThreads.byChannel()
        return channelSections(channels, users, members, app.config.userId, app.env.locale, pins,
            hasUnread = { app.channelReadPositions[it]?.hasUnread == true },
            threads = { id ->
                threads[id].orEmpty().map {
                    ChannelThreadItem(it.id, it.content.lineSequence().firstOrNull { line -> line.isNotBlank() }?.trim()
                        ?: app.t("threads.untitled"), it.replies)
                }
            })
    }

    private val searchPreviewLinks = SearchPreviewLinks()

    fun forgetSearchPreviews(rows: List<Row>) {
        rows.forEach { row ->
            if (row.present("deleted_at") || row.present("ciphertext")) {
                searchPreviewLinks.remove(row.text("channel_id"), row.text("id"))
                if (row.present("deleted_at")) app.globalSearch.removeDeletedMessage(row.text("channel_id"), row.text("id"))
            }
        }
    }

    fun searchScreen(
        users: Map<String, Row>, channels: List<Row>, members: List<Row>,
    ): AndroidScreen.Search {
        val search = app.globalSearch
        val channelsById = channels.associateBy { it.text("id") }
        val memberChannels = searchMemberChannels(members)
        val guest = isSearchGuest(users[app.config.userId])
        val messagesByChannel = mutableMapOf<String, Map<String, Row>>()
        val year = platform.day(platform.now()).substringBefore('/')
        return AndroidScreen.Search(SearchScreenState(
            searchText, search.query, search.type,
            search.items.mapNotNull { row ->
                val channelId = row.text("channel_id")
                val channel = channelsById[channelId]?.takeIf {
                    canViewSearchChannel(it, channelId in memberChannels, guest)
                } ?: return@mapNotNull null
                val file = isGlobalSearchFile(row, search.type)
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
                // Like Web, keep the first hit within the three lines of a narrow screen.
                val body = if (file) row.text("file_name") else focusSnippet(row.text("snippet"), searchTerms(search.query))
                val emoji = if (file) emptyMap() else displayEmoji(row, row, body, isPost = false)
                SearchResultItem(
                    key = globalSearchKey(row, search.type),
                    author = author(user).ifBlank { row.text("user_id") },
                    body = body,
                    time = listOf(day, platform.time(createdAt)).filter { it.isNotBlank() }.joinToString(" "),
                    destination = searchDestination(row, channel, users, members),
                    dm = isDm(row, channel),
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
            filters = searchFilters(users, channels),
        ))
    }

    private fun searchMemberChannels(members: List<Row>): Set<String> =
        members.asSequence().filter { it.text("user_id") == app.config.userId && !it.present("deleted_at") }
            .map { it.text("channel_id") }.toSet()

    private fun isSearchGuest(user: Row?): Boolean = user == null || user.flag("is_guest")

    private fun canViewSearchChannel(channel: Row, member: Boolean, guest: Boolean): Boolean =
        searchChannelVisible(channel, member, guest, app.isEncryptedChannel(channel.text("id")))

    private fun currentSearchChannel(id: String): Row? {
        val members = searchMemberChannels(app.repo.members.rows.value)
        val guest = isSearchGuest(app.repo.users.rows.value.firstOrNull { it.text("id") == app.config.userId })
        return app.repo.channels.rows.value.firstOrNull { it.text("id") == id }
            ?.takeIf { canViewSearchChannel(it, id in members, guest) }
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
            target.messageId?.let { app.globalSearch.removeDeletedMessage(target.channelId, it) }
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
        val search = app.globalSearch
        val row = search.items.firstOrNull {
            isGlobalSearchFile(it, search.type) && globalSearchKey(it, search.type) == action.key
        } ?: return
        val id = row.text("channel_id")
        val parent = row.text("message_id").takeIf { it.isNotBlank() } ?: return
        val media = currentSearchChannel(id)?.let { searchImage(row, it) } ?: return
        if (media.sensitive && !action.revealedSensitive) return
        val selection = TimelineMediaSelection(listOf(media), 0, ChannelLinkTarget(id, parent))
        if (canKeepMediaPreview(selection)) mediaPreview = selection
    }

    private fun searchImage(row: Row, channel: Row): TimelineMedia? =
        timelineAttachmentMedia(row)?.takeIf { it.kind == TimelineMediaKind.Image }
            ?.let { it.copy(sensitive = it.sensitive || channel.flag("is_nsfw")) }

    /** Web's picker choices: the user first, then names in order; channels that search can reach (no DMs or encrypted ones). */
    private fun searchFilters(users: Map<String, Row>, channels: List<Row>): SearchFilterState {
        val filters = app.globalSearch.filters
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
            .filter { !it.flag("is_dm") && !it.flag("encrypted") }
            .map {
                SearchFilterOption(it.text("id"), it.text("channel_name"),
                    mark = if (it.flag("is_private")) SearchFilterMark.PrivateChannel else SearchFilterMark.Channel)
            }
        val today = searchToday()
        return SearchFilterState(people, reachable, filters.from, filters.channels, filters.mine, filters.noBots,
            searchPeriodOf(filters, today), filters.after, filters.before?.let { shiftSearchDay(it, -1) }, today)
    }

    private fun isDm(row: Row, channel: Row?) = row.flag("is_dm") || channel?.flag("is_dm") == true

    /** The channel name (the row shows `#` as an icon); for DMs the other members, as in the channel list. */
    private fun searchDestination(row: Row, channel: Row?, users: Map<String, Row>, members: List<Row>): String {
        if (!isDm(row, channel)) return row.text("channel_name")
        val id = row.text("channel_id")
        val peers = members.filter { it.text("channel_id") == id && it.text("user_id") != app.config.userId }
            .mapNotNull { users[it.text("user_id")]?.let(::author)?.ifBlank { null } }
        return peers.joinToString(", ").ifBlank { channel?.text("channel_name") ?: row.text("channel_name") }
    }

    fun canEditMembers(channel: Row): Boolean = !channel.flag("is_dm") &&
        !channel.present("archive_at") && canManage(channel, app.config.userId, app.config.isAdmin)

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

    fun channelSettings(channel: Row, member: Boolean, encrypted: Boolean, notificationLevel: String?): List<SettingsGroup> {
        val archived = channel.present("archive_at")
        val entries = buildList {
            if (channel.text("description").isNotBlank()) add(SettingsEntry.Information("description", channel.text("description")))
            if (encrypted) add(SettingsEntry.Information("encrypted", "暗号化チャンネル"))
            add(SettingsEntry.Destination("members", "メンバー"))
            if (member && !archived) {
                val pinned = channel.text("id") in pins
                add(SettingsEntry.Destination(if (pinned) "unpin" else "pin", if (pinned) "ピン留めを解除" else "ピン留め"))
            }
            if (canEditMembers(channel)) add(SettingsEntry.Destination("add-member", "メンバーを追加"))
            if (canManage(channel, app.config.userId, app.config.isAdmin) && !channel.flag("is_dm")) {
                add(SettingsEntry.Destination(if (archived) "unarchive" else "archive",
                    if (archived) "アーカイブを解除" else "アーカイブ"))
            }
            if (canManage(channel, app.config.userId, app.config.isAdmin) &&
                !archived && !channel.flag("is_dm")) {
                add(SettingsEntry.Destination("rename", "名前と説明を編集"))
            }
            if (!channel.flag("is_dm") && !archived) {
                if (member) add(SettingsEntry.Destination("leave", "退出"))
                else if (!channel.flag("is_private")) add(SettingsEntry.Destination("join", "参加"))
            }
        }
        val groups = mutableListOf(SettingsGroup("チャンネル", entries))
        // 参加中だけ設定できる。値は channel_notification_settings の Shape の行から渡され、
        // 書き込み後も同じ行の更新で選択状態が変わる（設定ごとの REST 取得は増やさない）。
        // 行が届く前は現在値が分からないので、誤って「メンション」が選択済みに見えないよう
        // 選択肢を出さず「読み込み中」を示す（Web と同じ）。
        if (member && !archived) {
            val notificationEntries = notificationLevel?.let { level ->
                listOf(
                    SettingsEntry.Choice("notification:all", "すべての投稿", level == "all", "通常のチャンネル投稿も届きます"),
                    SettingsEntry.Choice("notification:mentions", "メンション", level == "mentions", "自分への返信やリアクションも届きます"),
                    SettingsEntry.Choice("notification:mute", "メンション以外を通知しない", level == "mute", "自分への明示的なメンションだけ届きます"),
                )
            } ?: listOf(
                SettingsEntry.Information(
                    "notification:loading",
                    app.t("notifications.levelLoading")
                )
            )
            groups += SettingsGroup("通知", notificationEntries)
        }
        return groups
    }

    fun settings(env: Environment, fullScreenAllowed: Boolean?): List<SettingsGroup> = listOf(
        // 自分のプロフィール（iOS のプロフィールタブ）。名前とアイコンは認証基盤の設定で変える。
        SettingsGroup("プロフィール", buildList {
            add(SettingsEntry.Destination("public-profile", app.t("activitypubSettings.editProfile")))
            if (platform.issuer != null) add(SettingsEntry.Destination("account-profile", "名前・アイコンを編集"))
            add(SettingsEntry.Destination("public-page", "公開ページを見る"))
        }),
        SettingsGroup("外観", listOf(SettingsEntry.Destination("theme", "テーマ", env.theme),
            SettingsEntry.Destination("language", "言語", env.locale))),
        SettingsGroup("操作", listOf(SettingsEntry.Toggle("swipe", "スワイプで返信", env.swipeReply),
            SettingsEntry.Toggle("haptics", "触覚フィードバック", env.operationHaptics))),
        SettingsGroup("Zoo", listOf(SettingsEntry.Destination("search-engine", "検索エンジン", app.searchEngine),
            SettingsEntry.Destination("notifications", "通知"),
            SettingsEntry.Destination("navigation-cache", app.t("androidNavigationCache.title"), cacheLimitLabel(platform.navigationCacheLimit)),
            SettingsEntry.Destination("attachment-cache", app.t("androidAttachmentCache.title"),
                attachmentCacheSizeLabel(platform.attachmentCacheSizeMiB)),
            SettingsEntry.Destination("app-update", "アプリの更新"),
            SettingsEntry.Destination("encryption", "エンドツーエンド暗号化"),
            SettingsEntry.Destination("logout", "ログアウト"))),
        SettingsGroup("通話", buildList {
            add(SettingsEntry.Destination("sip", app.t("sip.title")))
            if (fullScreenAllowed != null) {
                add(SettingsEntry.Destination("incoming-screen", app.t("androidPhone.incomingScreenSettings"), if (fullScreenAllowed) "許可" else "許可が必要"))
            }
        }),
    )

    private fun cacheLimitLabel(limit: Int) = if (limit == 0) app.t("androidNavigationCache.off")
        else app.t("androidNavigationCache.entries", "count" to limit.toString())

    private fun attachmentCacheSizeLabel(sizeMiB: Int) =
        when {
            sizeMiB == 0 -> app.t("androidNavigationCache.off")
            sizeMiB >= 1024 -> "${sizeMiB / 1024} GiB"
            else -> "$sizeMiB MiB"
        }

    fun settingsDetail(env: Environment, notificationOptions: List<SettingsEntry>): AndroidScreen {
        val (title, entries) = when (overlay) {
            "theme" -> "テーマ" to listOf("system" to "端末に従う", "light" to "ライト", "dark" to "ダーク")
                .map { SettingsEntry.Destination("theme:${it.first}", it.second, if (env.theme == it.first) "選択中" else null) }
            "language" -> "言語" to listOf("ja" to "日本語", "en" to "English", "ko-KR" to "한국어", "ko-KP" to "조선말",
                "zh-Hans" to "简体中文", "zh-Hant" to "繁體中文", "yue" to "粵語").map {
                SettingsEntry.Destination("locale:${it.first}", it.second, if (env.locale == it.first) "選択中" else null)
            }
            "navigation-cache" -> app.t("androidNavigationCache.title") to buildList<SettingsEntry> {
                add(SettingsEntry.Information("navigation-cache-info", app.t("androidNavigationCache.description") + " 件数を減らすと、古い画面に戻った際に再読み込みします。"))
                add(SettingsEntry.Destination("clear-navigation-cache", "画面キャッシュを消去", "ホームと過去に開いた画面の保存内容"))
                navigationCacheLimits.forEach { limit ->
                    add(SettingsEntry.Choice("navigation-cache:$limit", cacheLimitLabel(limit),
                        platform.navigationCacheLimit == limit))
                }
            }
            "attachment-cache" -> app.t("androidAttachmentCache.title") to buildList<SettingsEntry> {
                add(SettingsEntry.Information("attachment-cache-info", app.t("androidAttachmentCache.description")))
                attachmentCacheSizesMiB.forEach { sizeMiB ->
                    add(SettingsEntry.Choice("attachment-cache:$sizeMiB", attachmentCacheSizeLabel(sizeMiB),
                        platform.attachmentCacheSizeMiB == sizeMiB))
                }
            }
            "search-engine" -> "検索エンジン" to searchEngines.map {
                SettingsEntry.Destination("engine:${it.key}", it.value, if (app.searchEngine == it.key) "選択中" else null)
            }
            else -> "通知" to notificationOptions
        }
        val groupTitle = if (overlay in setOf("navigation-cache", "attachment-cache")) "" else title
        return AndroidScreen.SettingsDetail(title, listOf(SettingsGroup(groupTitle, entries)))
    }

    /** 下部のナビゲーションやレールのタブへ移る（設定の子画面のレールからも使う）。 */
    fun navigateTab(page: TopPage) {
        overlay = null
        if (page == TopPage.Search) searchText = app.globalSearch.query
        // The search tab reopens the last words and kind; returning keeps the loaded results.
        platform.navigate(page.path(app.globalSearch))
    }

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen, channel: Row?, rows: List<Row>, callPeerId: String?, callPeerName: String?, enableNotifications: () -> Unit) {
        val channelId = channel?.text("id").orEmpty()
        val draftKey = channelId + (app.thread?.let { ":$it" } ?: "")
        when (action) {
            is AndroidUiAction.ActOnEntry -> runEntryAction(action,
                screen is AndroidScreen.Home || screen is AndroidScreen.Post || screen is AndroidScreen.Profile,
                channelId.isNotBlank() && app.isEncryptedChannel(channelId))
            is AndroidUiAction.Navigate -> navigateTab(action.page)
            is AndroidUiAction.OpenChannel -> {
                overlay = null
                platform.navigate("/channels/${action.id.encodeURLParameter()}")
                // 分割表示で開いているスレッドの親を選んだときは、パスが変わらないのでスレッドを明示的に閉じる。
                if (action.id == channelId) app.thread = null
            }
            is AndroidUiAction.OpenChannelSettings -> if (action.id == channelId) overlay = "channel-settings"
            is AndroidUiAction.OpenThread -> if (channel != null) app.thread = action.id
            is AndroidUiAction.OpenNotification -> {
                if (action.path.startsWith("post:")) openPost(action.path.removePrefix("post:"))
                else platform.navigate(action.path)
            }
            is AndroidUiAction.RespondFollow -> if (followResponses[action.activity] in listOf(null, "再試行できます")) request {
                if (followResponses[action.activity] !in listOf(null, "再試行できます")) return@request
                followResponses[action.activity] = "処理中"
                try {
                    app.api.request("/api/activitypub/follows/respond", "POST",
                        obj("actor" to action.actor, "activity_id" to action.activity, "accept" to action.accept))
                    followResponses[action.activity] = if (action.accept) "承認済み" else "拒否済み"
                    app.activityPubNotifications.refresh()
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { followResponses[action.activity] = "再試行できます" }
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
                if (app.channelId == action.channelId) app.thread = action.threadId
                app.navigate(channelLinkDestination(ChannelLinkTarget(action.channelId), action.threadId,
                    kotlin.time.Clock.System.now().toEpochMilliseconds()))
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
            is AndroidUiAction.Mention -> {
                val draft = draft(draftKey)
                mentionRange(draft)?.let { range ->
                    val (text, caret) = zoo.insertCompletion(draft.text, range, action.name)
                    putDraft(draftKey, draft.copy(text = text, selection = TextRange(caret)))
                }
            }
            AndroidUiAction.RetryNotifications -> app.activityPubNotifications.refresh()
            AndroidUiAction.LoadMoreNotifications -> app.activityPubNotifications.loadMore()
            is AndroidUiAction.ViewedNotification -> inbox.dispatch(action)
            is AndroidUiAction.Toggle -> interaction.dispatch(action)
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
            AndroidUiAction.RetryProfile -> profileReloadRequest++
            AndroidUiAction.RetryProfileViewport -> refreshActiveProfile(includeHead = false)
            AndroidUiAction.RetryProfileAccount -> profileAccountRetry++
            AndroidUiAction.RetryTimeline -> if (home.olderError) home.older()
                else home.refresh(retain = home.posts.isNotEmpty())
            is AndroidUiAction.OpenProfile -> openProfile(action.author)
            is AndroidUiAction.ReplyToPost -> openPost(action.id, focusReply = true)
            is AndroidUiAction.Search -> query = action.query
            is AndroidUiAction.SearchMessages -> searchText = action.text
            AndroidUiAction.SubmitSearch -> {
                // The IME search key: search the typed words now, or the same words again for new messages.
                val search = app.globalSearch
                if (searchText.trim() == search.query) search.refresh() else search.search(searchText)
            }
            is AndroidUiAction.SelectSearchType -> app.globalSearch.search(searchText, action.type)
            is AndroidUiAction.SelectSearchFilter -> {
                val search = app.globalSearch
                search.search(searchText, filter = when (action.field) {
                    SearchFilterField.From -> search.filters.copy(from = action.ids)
                    SearchFilterField.In -> search.filters.copy(channels = action.ids)
                    SearchFilterField.Period -> search.filters
                })
            }
            is AndroidUiAction.SelectSearchPeriod -> {
                val search = app.globalSearch
                search.search(searchText, filter = search.filters.copy(after = action.after, before = action.before))
            }
            AndroidUiAction.ResetSearchFilters -> app.globalSearch.search(searchText, filter = GlobalSearchFilters())
            is AndroidUiAction.ToggleSearchFilter -> {
                val search = app.globalSearch
                search.search(searchText, filter = when (action.flag) {
                    SearchFilterFlag.Mine -> search.filters.copy(mine = !search.filters.mine)
                    SearchFilterFlag.NoBots -> search.filters.copy(noBots = !search.filters.noBots)
                })
            }
            is AndroidUiAction.OpenSearchResult -> {
                val search = app.globalSearch
                search.items.firstOrNull { globalSearchKey(it, search.type) == action.key }
                    // `open` makes each tap a new request: the conversation keeps the last opened target and
                    // would otherwise stay where it was scrolled when the same result is opened again.
                    ?.let { platform.navigate(globalSearchDestination(it, search.type) + "&open=${kotlin.time.Clock.System.now().toEpochMilliseconds()}") }
            }
            is AndroidUiAction.OpenSearchMedia -> openSearchMedia(action)
            AndroidUiAction.LoadOlderResults -> app.globalSearch.loadOlder()
            AndroidUiAction.RetrySearch -> app.globalSearch.retry()
            is AndroidUiAction.SelectResult -> when (overlay) {
                "people" -> people.firstOrNull { it.text("id") == action.id }?.let(::openProfile)
                "add-member" -> if (channel != null) addMember(channel, action.id)
                "browse" -> { overlay = null; platform.navigate("/channels/${action.id.encodeURLParameter()}") }
                "dm" -> {
                    if (action.id in dmTargets) dmTargets -= action.id
                    else if (dmTargets.size < 9) dmTargets += action.id
                }
                else -> Unit
            }
            is AndroidUiAction.OpenSetting -> when {
                action.id == "toggle-federation" -> if (postSettingsReady && (federationAvailable || federationPending)) federatePost = !federatePost else Unit
                action.id == "profile-original" -> {
                    val url = profile.text("url")
                    if (publicUrl(url) != null) platform.action("open:$url")
                }
                action.id == "profile-follow" -> toggleProfileFollow()
                action.id == "submit-dm" && dmTargets.isNotEmpty() && !saving -> request {
                    saving = true
                    try {
                        clearSyncedDms(app.repo.channels.rows.value, app.repo.members.rows.value)
                        val selection = DmSelection(dmTargets, encryptedDm)
                        val channel = pendingDms[selection] ?: app.createDm(selection.members, selection.encrypted).also {
                            // 一覧に届く前に開いた DM でも、下書きを端末に保存しない（開く前に登録する）。
                            it.text("id").takeIf(String::isNotBlank)?.let(memoryOnlyDraftChannels::add)
                            pendingDms[selection] = it
                        }
                        overlay = null
                        platform.navigate("/channels/${channel.text("id").encodeURLParameter()}")
                    } finally { saving = false }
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
                action.id == "thread-leave" && channel != null && app.thread != null -> leaveTarget = channelId to app.thread
                action.id in setOf("thread-join", "thread-unarchive") ->
                    app.thread?.let { id -> request { loadThread(id, action.id.removePrefix("thread-")) } }
                action.id in setOf("pin", "unpin") && channel != null -> request {
                    if (action.id == "pin") app.api.request("/api/channel-pins", "POST", obj("channel_id" to channelId))
                    else app.api.request("/api/channel-pins/${channelId.encodeURLParameter()}", "DELETE")
                    refreshPins()
                }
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
                    app.toast = "画面キャッシュを消去しました"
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
                action.id == "rename" && channel != null -> {
                    channelSaveError = null
                    channelName = channel.text("channel_name")
                    channelDescription = channel.text("description")
                    channelPrivate = channel.flag("is_private")
                    channelSensitive = channel.flag("is_nsfw")
                    channelEncrypted = app.isEncryptedChannel(channelId)
                    overlay = "rename"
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
                    try {
                        val sentName = channelName
                        val sentSummary = channelDescription
                        val saved = app.api.request("/api/activitypub/profile", "PUT",
                            obj("display_name" to sentName, "summary" to sentSummary)).jsonObject
                        // 応答を待つ間に別の編集画面へ移ったら、共用の編集欄には書き込まない。
                        if (overlay != "public-profile") return@request
                        publicProfile = saved
                        // 応答を待つ間に書き足した欄は、そのまま残す（保存済みとは出さない）。
                        val unchanged = channelName == sentName && channelDescription == sentSummary
                        if (channelName == sentName) channelName = saved.text("display_name")
                        if (channelDescription == sentSummary) channelDescription = saved.text("summary")
                        publicProfileSaved = unchanged
                    } catch (failure: Exception) {
                        if (failure is CancellationException) throw failure
                        publicProfileFailed = true
                    } finally { saving = false }
                }
            } else if (!saving) request {
                channelSaveError = null
                saving = true
                try {
                    val payload = obj("channel_name" to channelName.trim(), "description" to channelDescription,
                        "is_private" to channelPrivate, "is_nsfw" to channelSensitive)
                    if (overlay == "rename" && channel != null) {
                        app.repo.channels.write(app.api, "/api/channels/${channelId.encodeURLParameter()}", "PATCH", payload)
                    } else app.createChannel(kotlinx.serialization.json.JsonObject(payload + ("encrypted" to JsonPrimitive(channelEncrypted))))
                    overlay = null
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { channelSaveError = "保存できませんでした。接続を確認して、もう一度保存してください。" }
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
            AndroidUiAction.CreateDm -> { query = ""; dmTargets = emptySet(); encryptedDm = false; overlay = "dm" }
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
                app.repo.messages(channelId).loadOlder(app.thread?.let(PageScope::Replies) ?: PageScope.Main)
            }
            is AndroidUiAction.SelectPostVisibility -> if (postSettingsReady &&
                (quoteDraft?.postHeader?.audience != PostAudience.Unlisted || action.id !in setOf("public", "local"))) {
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
            is AndroidUiAction.InviteToCall -> phone.inviteToChannelCall(action.userId)
            is AndroidUiAction.CancelCallInvite -> phone.cancelChannelInvite(action.id)
            AndroidUiAction.StartCall -> if (channel != null && !channel.present("archive_at") && app.env.online) {
                val name = channel.text("channel_name")
                if (channel.flag("is_dm")) phone.callDm(channelId, callPeerName.orEmpty().ifBlank { name }, callPeerId)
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
                app.api.request("/api/channels/${target.first.encodeURLParameter()}/leave", "POST")
                overlay = null
                platform.navigate("/")
            } else {
                loadThread(thread, "leave")
            }
        }
    }

    fun archiveChannel(channel: Row, operation: String) {
        if (channel.flag("is_dm") || !canManage(channel, app.config.userId, app.config.isAdmin)) return
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/$operation", "POST")
            overlay = "channel-settings"
        }
    }

    fun insertText(screen: AndroidScreen, channelId: String, value: String) {
        val key = channelId + (app.thread?.let { ":$it" } ?: "")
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
            value == "**太字**" -> "**$selection**"
            value == "*斜体*" -> "*$selection*"
            value == "`コード`" -> "`$selection`"
            value == "\n> 引用" -> "\n" + selection.lineSequence().joinToString("\n") { "> $it" }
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
    private val outgoing = mutableStateListOf<Outgoing>()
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
    private val unconfirmedSends = mutableMapOf<String, UnconfirmedSend>()

    /** 前回のアプリから引き継いだ、届いたかをまだ決めていない送信。`command` は登録済みスラッシュコマンドとして送ったもの。 */
    private data class UnconfirmedSend(val key: String, val text: String, val command: Boolean)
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
            val authorId = app.config.userId
            platform.readPendingSends().forEach { (id, saved) ->
                val key = saved.text("key")
                val text = saved.text("text")
                if (key.isBlank() || text.isBlank() || memoryOnlyDraft(key)) { platform.removePendingSend(id); return@forEach }
                val row = obj("id" to id, "user_id" to authorId, "content" to text, "created_at" to saved.text("created_at"))
                val entry = entry(row, mapOf(authorId to obj("display_name" to app.t("members.you"))), emptyList(), allowPreview = false)
                unconfirmedSends[id] = UnconfirmedSend(key, text, command = saved.flag("command"))
                outgoing.add(Outgoing(key, entry.copy(delivery = EntryDelivery.Sending, editable = false, canReact = false, canRepost = false)))
            }
        }
        confirmPendingSends()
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
                    ids.forEach { id -> settleRestoredSend(id, statuses[id]) }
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

    private fun settleRestoredSend(id: String, status: String?) {
        val (key, text, command) = unconfirmedSends[id] ?: return
        when (restoredSendOutcome(status, member = membershipSynced && key.substringBefore(':') in joinedChannelIds, command)) {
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
                            app.toast = "編集中の下書きを先に送信してください"
                        } else {
                            outgoing.removeAll { it.entry.id == id }
                            recoverPendingSend(id, key, text, persisted = true)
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

    private fun queueSend(homePost: Boolean, channelId: String, key: String, sensitiveChannel: Boolean) {
        if (!platform.env.online) return
        val destination = if (homePost) "/home" else key
        val files = if (homePost) postFiles else channelFiles[key]
        val text = if (homePost) postDraft else draft(key).text
        if (files?.canSend(text) == false || (text.isBlank() && files?.items.isNullOrEmpty())) return
        val sent = files?.items.orEmpty().toList()
        val uploaded = sent.map { requireNotNull(it.uploaded) }
        val parent = app.thread
        val quoted = quoteDraft.takeIf { homePost }
        val visibility = postVisibility
        val federationPreference = federatePost
        val federate = federationPreference && federationAvailable
        val linkedChannel = if (homePost) {
            if (!postSettingsReady || federationPending) return
            val syncedChannels = app.repo.channels.synchronizedRows.value
            val syncedMembers = app.repo.members.synchronizedRows.value
            val channelRows = syncedChannels ?: app.repo.channels.rows.value
            val channels = homePostChannels(
                channelRows, syncedMembers ?: app.repo.members.rows.value,
                app.config.userId, app.config.isAdmin,
            )
            if (postChannelPending(channels, syncedChannels != null && syncedMembers != null)) return
            postChannelId?.takeIf { selected -> visibility != "followers" && channels.any { it.id == selected } }
                ?.let { id -> channelRows.firstOrNull { it.text("id") == id } }
        } else null
        val linkedChannelId = linkedChannel?.text("id")
        val sensitivePreview = sensitiveChannel || linkedChannel?.flag("is_nsfw") == true
        val id = platform.uuid()
        val authorId = app.config.userId
        val author = app.repo.users.rows.value.firstOrNull { it.text("id") == authorId }
        val encrypted = !homePost && app.isEncryptedChannel(channelId)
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
            quote = quoted?.let {
                TimelineQuote("", it.id, it.author, it.body, it.media, it.emoji, avatar = it.avatar,
                    local = true, handle = it.postHeader?.handle)
            },
        )
        val releaseSubmission = files?.takeIf { sent.isNotEmpty() }?.retainForSubmission()
        // 平文チャンネルの本文は、サーバーが受け付けるまで送信 ID ごとに端末へ残す（失敗のあとにアプリを閉じても戻せる）。
        val persisted = !homePost && text.isNotBlank() && !memoryOnlyDraft(key)
        // 登録済みスラッシュコマンドとして送るもの（`Session.send` と同じ条件）。元の ID では実行を確かめられないので、印を付けて残す。
        val command = !homePost && sent.isEmpty() && slashCommand(text) != null
        val pendingRecord = obj("key" to key, "text" to text, "created_at" to row.text("created_at"))
        val pending = Outgoing(destination, entry)
        outgoing.add(pending)
        files?.items?.clear()
        if (homePost) {
            postChannelId = linkedChannelId
            quoteDraft = null
            postDraft = ""
            postSelection = null
            overlay = null
        } else if (persisted) {
            // 下書きを消すのと送信待ちの本文を残すのは 1 回で書く（途中で終了しても本文を失わず、両方にも残らない）。
            putDraft(key, InputState(lastSend = id), persist = false)
            platform.moveDraftToPendingSend(key, id, if (command) JsonObject(pendingRecord + ("command" to JsonPrimitive(true))) else pendingRecord)
        } else putDraft(key, InputState(lastSend = id))
        val lock = sendLocks.getOrPut(destination) { Mutex() }
        app.scope.launch {
            var serverAccepted = false
            try {
                lock.withLock {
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
                        attachmentIds = uploaded.filter { it["encrypted"] == null }.map { it.text("id") },
                        sensitiveAttachmentIds = sent.zip(uploaded).filter { (draft, upload) -> draft.sensitive && upload["encrypted"] == null }
                            .map { (_, upload) -> upload.text("id") },
                        encryptedAttachments = uploaded.mapNotNull { it["encrypted"] as? JsonObject }, messageId = id, onAccepted = { serverAccepted = true },
                        // コマンドが無く、通常の投稿として元の ID で送り直す。以後は通常の投稿と同じく元の ID で確かめられる。
                        onCommandFallback = { if (persisted && command) platform.writePendingSend(id, pendingRecord) }))
                }
                if (persisted) platform.removePendingSend(id)
                files?.release(sent)
                val index = outgoing.indexOf(pending)
                if (serverAccepted && index >= 0) outgoing[index] = pending.copy(entry = entry.copy(delivery = EntryDelivery.AwaitingSync))
                else outgoing.remove(pending)
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                val index = outgoing.indexOf(pending)
                if (index < 0) files?.release(sent)
                else outgoing[index] = pending.copy(onConfirmed = { files?.release(sent) }, entry = entry.copy(delivery = EntryDelivery.Failed,
                    recoverDraft = {
                        val current = if (homePost) postDraft else draft(key).text
                        if (current.isNotEmpty() || (homePost && quoteDraft != null) || !files?.items.isNullOrEmpty()) app.toast = "編集中の下書きを先に送信してください"
                        else {
                            if (homePost) {
                                quoteDraft = quoted
                                postDraft = text
                                postVisibility = visibility
                                federatePost = federationPreference
                                postChannelId = linkedChannelId
                                overlay = "new-post"
                            } else recoverPendingSend(id, key, text, persisted)
                            files?.items?.addAll(sent)
                            outgoing.removeAll { it.entry.id == id }
                        }
                    }))
            } finally {
                releaseSubmission?.invoke()
                if (outgoing.none { it.destination == destination && it.entry.delivery == EntryDelivery.Sending }) sendLocks.remove(destination)
            }
        }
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
            InputTool.Format, InputTool.Emoji -> inputMenu = tool
        }
    }

    /** 本文のリンクと埋め込みカードから、アプリ内でチャンネル・メッセージへ移動する。 */
    fun openChannelLink(target: ChannelLinkTarget, parentId: String?) {
        overlay = null
        app.openChannelLink(target, parentId)
    }

    fun replyOptions(id: String): HomeReplyOptions? {
        val saved = savedPostSettings ?: return null
        val parent = postDetail.asSequence().map { it.nested("post").ifEmpty { it } }
            .firstOrNull { it.text("id") == id } ?: return null
        return homeReplyOptions(saved, parent, app.activityPubAvailable)
    }

    private fun updateSavedPost(id: String, update: (FeedOrigin.Post) -> FeedOrigin.Post) {
        for (index in feedBackStack.indices) {
            val saved = feedBackStack[index]
            if (saved is FeedOrigin.Post && saved.id == id) feedBackStack[index] = update(saved)
        }
    }

    private fun rememberFeedOrigin(source: String?) {
        val previous = when (source) {
            "post" -> openedPostId?.let { FeedOrigin.Post(it, replyDraft, replySelection, replyFocusRequest, replyLastSend) }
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
                postDetail = app.cachedHomeDetail("post:${previous.id}")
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

    private fun openPost(id: String, focusReply: Boolean = false) {
        val source = overlay
        if (source == "post" && openedPostId == id) {
            if (focusReply) replyFocusRequest++
            return
        }
        val known = sequenceOf(postDetail, profileTimeline?.posts.orEmpty(), home.posts).flatten()
            .map { it.nested("post").ifEmpty { it } }
            .flatMap { sequenceOf(it, it.nested("parent"), it.nested("quote").nested("post")) }
            .firstOrNull { it.text("id") == id }
        rememberFeedOrigin(source)
        setProfileTimeline(null)
        clearPost()
        openedPostId = id
        val cached = app.cachedHomeDetail("post:$id")
        val cachedRoot = cached.firstOrNull { it.nested("post").ifEmpty { it }.text("id") == id }
        postDetail = if (known == null) cached else {
            val root = cachedRoot?.let { row -> JsonObject(row.nested("post").ifEmpty { row } + known) } ?: known
            listOf(root) + cached.filterNot { it === cachedRoot }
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
    val inferred = if (extension == "log") "text/plain" else attachmentType(name, "")
    val unknown = "application/octet-stream"
    if (inferred != unknown) return inferred ?: unknown
    val validated = attachmentType(name, declared) ?: return unknown
    return validated.takeIf { it in extensionlessViewerTypes } ?: unknown
}

private val extensionlessViewerTypes = setOf(
    "text/plain", "text/csv", "application/pdf",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif",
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
            it.text("id") in joined && !it.flag("is_private") && !it.flag("is_dm") &&
                !it.present("archive_at") && !it.present("deleted_at") &&
                (it.text("posting_policy") != "managers" || canManage(it, userId, isAdmin))
        }
        .map { SelectionItem(it.text("id"), it.text("channel_name")) }
        .sortedBy { it.title }
        .toList()
}
