package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import zoo.*
import zoo.android.ui.*
import kotlinx.coroutines.launch

interface ChannelHost : ListWindow {
    var saving: Boolean
    fun request(block: suspend () -> Unit)
    fun markPrivate(channelId: String)
}

/** チャンネル一覧・メンバー編集と、そのウィンドウで選んだ DM やスレッドの操作を扱う。 */
class ChannelController(
    override val app: Session,
    private val platform: ScreenPlatform,
    private val host: ChannelHost,
) : ChannelWindow, ListWindow by host {
    override fun request(block: suspend () -> Unit) = host.request(block)
    override var saving: Boolean
        get() = host.saving
        private set(value) { host.saving = value }

    fun clearConfirmations() {
        confirmingEncryptDm = null
        memberToRemove = null
        userDetail = null
        leaveTarget = null
    }

    val pendingDmRows get() = pendingDms.values
    fun pendingMembers() = pendingDms.entries.associate { it.value.text("id") to it.key.members }
    fun pinSnapshot() = channelPins.snapshot()

    var memberReturnOverlay: String? = "channel-settings"
        private set
    override var memberToRemove by mutableStateOf<SelectionItem?>(null)
    override var userDetail by mutableStateOf<UserDetailRequest?>(null)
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
                it.text("id").takeIf(String::isNotBlank)?.let(host::markPrivate)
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
    private val joinedThreads get() = app.joinedThreads
    override var leaveTarget by mutableStateOf<Pair<String, String?>?>(null)
    override var channelSaveError by mutableStateOf<String?>(null)
    override var channelName by mutableStateOf("")
        private set
    override var channelDescription by mutableStateOf("")
        private set
    override var channelPrivate by mutableStateOf(false)
        private set
    override var channelSensitive by mutableStateOf(false)
        private set
    override var channelEncrypted by mutableStateOf(false)
        private set

    /** Serializes notification-level PATCHes per channel so the last selection is saved last. */
    private val notificationLevelLocks = mutableMapOf<String, Mutex>()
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

    fun dmTitle(channel: Row, users: Map<String, Row>, members: List<Row>): String {
        val name = channel.text("channel_name")
        val id = channel.text("id")
        return dmDisplay(name, app.config.userId, users, app.env.locale, { app.t(it) }) {
            pendingDms.entries.firstOrNull { it.value.text("id") == id }?.key?.members
                ?: members.filter { it.text("channel_id") == id }.map { it.text("user_id") }
        }.title
    }

    fun dispatch(action: AndroidUiAction, screen: AndroidScreen, channel: Row?) {
        val channelId = channel?.text("id").orEmpty()
        when (action) {
            is AndroidUiAction.OpenChannelThread -> {
                overlay = null
                // スレッドだけを指定する（`message` を付けると、親の投稿日時までチャンネルの履歴をさかのぼって取得する）。
                // 親と返信は、スレッドの表示の取得に任せる。
                navigation.openChannelThread(action.channelId, action.threadId)
            }
            AndroidUiAction.LoadMoreThreads -> app.scope.launch { joinedThreads.loadMore() }
            AndroidUiAction.RetryThreads -> app.scope.launch { joinedThreads.retry() }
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
            is AndroidUiAction.SelectResult -> when (overlay) {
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
            else -> Unit
        }
    }
}
