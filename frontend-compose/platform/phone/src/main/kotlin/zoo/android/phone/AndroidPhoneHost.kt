package zoo.android.phone

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.*
import android.telecom.*
import android.view.View
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.encodeURLPathPart
import io.ktor.http.isSuccess
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.jsonObject
import java.io.File
import java.util.UUID
import zoo.*
import zoo.android.PushBinding
import zoo.android.AndroidEntry
import zoo.android.phoneDisplayDispatcher
import zoo.phone.*

private const val CALL_AUDIO_PROCESSING_KEY = "call-audio-processing"

/** 通話の音声処理の設定。端末ごとに保存する（Web の localStorage と同じ扱い）。 */
internal fun readCallAudioProcessing(preferences: SharedPreferences): CallAudioProcessing =
    CallAudioProcessing.parse(runCatching {
        preferences.getString(CALL_AUDIO_PROCESSING_KEY, null)?.let { json.parseToJsonElement(it).jsonObject }
    }.getOrNull())

internal fun saveCallAudioProcessing(preferences: SharedPreferences, value: CallAudioProcessing) {
    preferences.edit().putString(CALL_AUDIO_PROCESSING_KEY, value.toRow().toString()).apply()
}

/**
 * 通話の映像に使う API（`setCodecPreferences`・`deflate-raw` の `CompressionStream`）がある WebView か。
 * `deflate-raw` は Chromium 103 から。エンジンも実行時に検査し、通らなければ映像付きのオファーを断る。
 */
internal fun callVideoSupported(context: Context): Boolean {
    if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O) return false
    val version = runCatching { android.webkit.WebView.getCurrentWebViewPackage()?.versionName }.getOrNull() ?: return false
    return (version.substringBefore('.').toIntOrNull() ?: 0) >= 103
}

/** One owner per authenticated session, shared by all screens, notifications and Telecom. */
class AndroidPhoneHost(
    private val context: Context,
    val app: Session,
    private val http: HttpClient,
    private val inviteDispatcher: CoroutineDispatcher = phoneDisplayDispatcher,
    prepare: suspend () -> Unit,
) : PhoneTelecom, ConnectionActions {
    val token = UUID.randomUUID().toString()
    private val manager = context.getSystemService(TelecomManager::class.java)
    private val handle = PhoneAccountHandle(AndroidEntry.Connection.component(context), "zoo.calls")
    private var available = false
    val telecomAvailable: Boolean get() = available
    private var connection: ZooConnection? = null
    private var connectionReady: CompletableDeferred<Unit>? = null
    private var inviteTable: SyncedTable? = null
    private var invites: Job? = null
    private val pushBinding = PushBinding(context)
    private var incomingTag: String? = null
    private var currentInviteRows = emptyList<Row>()
    private val inviteEvaluation = MutableStateFlow(0L)
    private data class PushedInvite(val invite: DmCallPushAnswer, val answer: Boolean, val navigate: (String) -> Unit)
    private val pushedInvite = MutableStateFlow<PushedInvite?>(null)

    private var pushedInviteExpiry: Job? = null
    private var audioReady: CompletableDeferred<Unit>? = null
    private var audioCallId: String? = null
    private var ringback: ToneGenerator? = null
    private var ringbackTimeout: Job? = null
    private var ringbackInviteSeen = false
    private var service: CallAudioService? = null
    private var speakerRequestTimeout: Job? = null
    private var speakerRequestSent = false
    private var audioRouteReady = false
    private val preferences = context.getSharedPreferences("preferences", Context.MODE_PRIVATE)
    // 高品質の AI ノイズ除去の配信物の取得用。認証を付けず、大きなファイルなので全体の時間制限も置かない
    private val downloadHttp = HttpClient(OkHttp) { followRedirects = false }
    val deepFilter = DeepFilterDownload(File(context.filesDir, "deepfilter"), app.config.apiBaseUrl, downloadHttp, app.scope)
    /** 通話の映像を受けられるか（WebView の版。docs/calls.md「ビデオと画面共有」）。申告と rtc.start に同じ値を使う。 */
    private val videoSupported = callVideoSupported(context)
    /** カメラの権限を要求する（画面を持つ Activity が設定する）。拒否されたら例外にする。 */
    var prepareCamera: suspend () -> Unit = { error("Camera permission unavailable") }
    /** 通話中のエンジンの WebView。映像の面に埋め込む。 */
    var videoView by mutableStateOf<View?>(null); private set
    // Telecom can answer while all Activities are stopped. Only a permission prompt needs a window.
    private val ensureMicrophone: suspend () -> Unit = {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) prepare()
    }

    val controller: PhoneController = PhoneController(
        app.scope,
        request = { path, method, body ->
            if (method == "GET") app.readDisplay(path) else app.api.request(path, method, body)
        },
        connection = { app.networkRevision },
        dataDispatcher = phoneDisplayDispatcher,
        stream = { channel, session, event -> app.api.streamCall(channel, session, event, video = videoSupported) },
        phoneStream = app.api::streamPhone,
        media = { kind, events ->
            val engine = PhoneWebView(context, { mayCapture(kind) }, events, deepFilter::asset) { mayCaptureVideo(kind) }
            if (kind != "sip") videoView = engine.surface
            object : PhoneMedia by engine {
                override fun close() {
                    if (videoView === engine.surface) videoView = null
                    engine.close()
                }
            }
        },
        telecom = this,
        prepare = { check(available); ensureMicrophone() },
        requestMicrophone = ensureMicrophone,
        waiting = ::waiting,
        uuid = { UUID.randomUUID().toString() },
        initialAudioProcessing = readCallAudioProcessing(preferences),
        saveAudioProcessing = { saveCallAudioProcessing(preferences, it) },
        deepFilter = deepFilter,
        reportCallConnect = ::sendCallConnect,
        videoSupported = videoSupported,
        cameraSupported = videoSupported && context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY),
        prepareCamera = {
            if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) prepareCamera()
            check(context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
        },
        videoLabels = {
            obj(
                "you" to app.t("call.diagMe"),
                "screen_of" to app.t("call.screenOf"),
                "quality_medium" to app.t("call.qualityMedium"),
                "quality_low" to app.t("call.qualityLow"),
                "quality_paused" to app.t("call.qualityPaused"),
                "quality_paused_all" to app.t("call.cameraPausedAll"),
                "quality_audio_only" to app.t("call.qualityAudioOnly"),
                "quality_audio_some" to app.t("call.qualityAudioSome"),
                "switch_camera" to app.t("call.cameraSwitchDescription"),
                "fullscreen" to app.t("call.videoFullscreen"),
                "exit_fullscreen" to app.t("call.videoExitFullscreen"),
                "zoom_in" to app.t("call.videoZoomIn"),
                "zoom_out" to app.t("call.videoZoomOut"),
                "zoom" to app.t("call.videoZoom"),
            )
        },
    )
    /**
     * 入室から最初の相手とつながるまでの計測を送る（`POST /api/telemetry`）。認証の要らない口なので、利用者の認証は付けない
     * （トークンの更新を待たせず、その失敗でも落とさない）。失敗はログだけにして、通話は待たせない。
     */
    private fun sendCallConnect(report: CallConnectReport) {
        app.scope.launch {
            try {
                val response = http.post(endpoint(app.config.apiBaseUrl, "/api/telemetry")) {
                    contentType(ContentType.Application.Json)
                    setBody(report.toTelemetryBody().toString())
                }
                check(response.status.isSuccess()) { "HTTP ${response.status.value}" }
            }
            catch (cancel: CancellationException) { throw cancel }
            catch (failure: Exception) { android.util.Log.w("ZooTelemetry", "call_connect の送信に失敗しました: ${failure::class.simpleName}") }
        }
    }
    private val state: Job
    init {
        current?.close(); current = this
        available = runCatching { manager.registerPhoneAccount(PhoneAccount.builder(handle, "Zoo").setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED).setSupportedUriSchemes(listOf(PhoneAccount.SCHEME_TEL, PhoneAccount.SCHEME_SIP)).build()) }.isSuccess
        state = app.scope.launch {
            snapshotFlow { controller.call?.let { Triple(it.id, it.status, controller.busy) } }.collect {
                val call = controller.call
                if (call?.status != "dialing") stopRingback()
                if (call != null && call.status == "active" && connection?.id == call.id && !controller.busy) {
                    connection?.setActive()
                }
                updateInviteSubscription()
                service?.refresh()
            }
        }
        if (available) controller.startDmWaiting()
    }
    /** カメラは、利用者がカメラの操作をしている DM・チャンネルの通話の間だけ渡す。 */
    private fun mayCaptureVideo(kind: String) =
        mayCapture(kind) && kind != "sip" && controller.cameraBusy &&
            context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    private fun mayCapture(kind: String) =
        service != null && audioCallId == controller.call?.id && controller.call?.kind == kind &&
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    override fun valid(id: String) = matches(token, id)
    override fun answer(id: String) {
        if (!valid(id)) return
        // Telecom may answer before we have microphone permission. Use the notification's
        // activity path so MainActivity can request permission and recheck the call ID.
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            // OS が例外を出さず起動を抑止する場合も、同じ着信の通知から応答できるようにする。
            showIncoming(id, needsMicrophone = true)
            if (!valid(id)) return
            val answer = callActivity(context, this, id, "ANSWER")
            try {
                if (Build.VERSION.SDK_INT >= 34) {
                    val mode = if (Build.VERSION.SDK_INT >= 36) ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOW_ALWAYS
                        else ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
                    val options = ActivityOptions.makeBasic().setPendingIntentBackgroundActivityStartMode(mode)
                    answer.send(context, 0, null, null, null, null, options.toBundle())
                } else answer.send()
            } catch (_: PendingIntent.CanceledException) {
                // 終了した着信は再表示しない。
            } catch (_: SecurityException) {
                // 起動が拒否された場合は通知からの操作を待つ。
            }
            return
        }
        controller.answer()
    }
    override fun end(id: String) { if (valid(id)) controller.hangup() }
    override fun tone(id: String, tone: String) { if (valid(id)) controller.dtmf(tone) }
    override fun incomingUi(id: String) = showIncoming(id)
    override fun audio(id: String, speaker: Boolean, muted: Boolean?) {
        if (!valid(id)) return
        audioRouteReady = true
        controller.audioRoute(speaker)
        if (controller.call?.speakerRequested == null) clearSpeakerRequest()
        else applySpeakerRequest(id)
        muted?.let(controller::mute)
    }
    fun matches(session: String?, id: String?) = current === this && session == token && id != null && controller.call?.id == id
    private fun extras(call: PhoneCall) = Bundle().apply { putString(PHONE_SESSION, token); putString(PHONE_CALL, call.id) }
    override suspend fun outgoing(call: PhoneCall) {
        check(available)
        check(controller.call?.id == call.id)
        val ready = CompletableDeferred<Unit>(); connectionReady = ready
        val options = Bundle().apply { putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle); putBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS, extras(call)) }
        val address = if (call.kind == "sip") Uri.fromParts("tel", call.peer, null) else Uri.fromParts("sip", "dm@zoo.invalid", null)
        try { manager.placeCall(address, options); withTimeout(10_000) { ready.await() } }
        catch (_: SecurityException) { throw IllegalStateException("Telecom permission unavailable") }
        finally { if (connectionReady === ready) connectionReady = null }
    }
    override fun incoming(call: PhoneCall) {
        check(available)
        incomingTag = controller.ringingInviteId?.let { dmNotificationTag(app.config.userId, it) }
        manager.addNewIncomingCall(handle, extras(call))
    }
    fun connection(incoming: Boolean, address: Uri?): Connection {
        val call = controller.call ?: return Connection.createFailedConnection(DisconnectCause(DisconnectCause.CANCELED))
        if (connection != null || incoming != (call.status == "incoming")) {
            return Connection.createFailedConnection(DisconnectCause(DisconnectCause.CANCELED))
        }
        val native = ZooConnection(this, call.id, incoming)
        native.setCallerDisplayName(call.presentationLabel.ifBlank { "Zoo" }, TelecomManager.PRESENTATION_ALLOWED)
        address?.let { native.setAddress(it, TelecomManager.PRESENTATION_ALLOWED) }
        connection = native; connectionReady?.complete(Unit)
        if (incoming && pushedInvite.value?.answer == true) app.scope.launch {
            yield() // Telecom must receive the Connection before the call is answered.
            openPushedInviteIfReady()
        }
        return native
    }
    fun failed() { connectionReady?.completeExceptionally(IllegalStateException("Telecom rejected the call")); controller.call?.id?.let(controller::nativeFailed) }
    fun incomingCaller(id: String): Row? {
        if (!valid(id) || controller.call?.status != "incoming") return null
        val inviteId = controller.ringingInviteId ?: return null
        val callerId = currentInviteRows.firstOrNull { it.text("id") == inviteId }?.text("inviter_id") ?: return null
        return app.repo.users.displayRows.value.firstOrNull { it.text("id") == callerId }
    }

    private fun showIncoming(id: String, needsMicrophone: Boolean = false) {
        val call = controller.call?.takeIf { it.id == id && it.status == "incoming" } ?: return
        if (audioCallId == id) return
        try {
            showIncomingCall(context, this, call, incomingTag, needsMicrophone)
        } catch (_: RuntimeException) {
            if (!needsMicrophone) controller.nativeFailed(id)
        }
    }
    private fun clearIncomingNotification() {
        synchronized(PushBinding.lock) {
            incomingTag?.substringAfterLast(':')?.let { pushBinding.rememberEndedDmInvite(app.config.userId, it) }
            dismissIncomingCall(context, incomingTag)
            incomingTag = null
        }
    }

    override fun ended(id: String) {
        connection?.takeIf { it.id == id }?.let { it.setDisconnected(DisconnectCause(DisconnectCause.LOCAL)); it.destroy(); connection = null }
        connectionReady?.cancel(); connectionReady = null
        clearSpeakerRequest(); audioRouteReady = false
        clearIncomingNotification()
        if (audioCallId == id) {
            stopRingback()
            audioCallId = null
            audioReady?.cancel()
            audioReady = null
            // A queued foreground-service start must be acknowledged by onStartCommand.
            if (service != null) context.stopService(AndroidEntry.Audio.intent(context))
            service = null
        }
    }
    override fun speaker(id: String, enabled: Boolean) {
        if (!valid(id) || controller.call?.speakerRequested != enabled) return
        clearSpeakerRequest()
        speakerRequestTimeout = app.scope.launch {
            delay(12_000)
            if (valid(id) && controller.call?.speakerRequested == enabled) failSpeakerRequest()
        }
        applySpeakerRequest(id)
    }

    @Suppress("DEPRECATION")
    private fun applySpeakerRequest(id: String) {
        if (!audioRouteReady || speakerRequestSent) return
        val enabled = controller.call?.speakerRequested ?: return
        val native = connection?.takeIf { it.id == id } ?: return
        val supported = native.supportedAudioRoutes
        val route = when {
            enabled -> CallAudioState.ROUTE_SPEAKER
            supported and CallAudioState.ROUTE_BLUETOOTH != 0 -> CallAudioState.ROUTE_BLUETOOTH
            else -> CallAudioState.ROUTE_WIRED_OR_EARPIECE
        }
        if (supported and route == 0) { failSpeakerRequest(); return }
        speakerRequestSent = true
        try { native.setAudioRoute(route) }
        catch (_: RuntimeException) { failSpeakerRequest() }
    }

    private fun clearSpeakerRequest() {
        speakerRequestTimeout?.cancel()
        speakerRequestTimeout = null
        speakerRequestSent = false
    }

    private fun failSpeakerRequest() {
        clearSpeakerRequest()
        controller.speakerRequestFailed()
    }
    private fun waiting(enabled: Boolean) {
        if (!enabled) {
            clearPushedInvite()
            currentInviteRows = emptyList()
        }
        updateInviteSubscription()
        if (enabled) inviteEvaluation.update { it + 1 }
    }

    fun refreshInvites() {
        inviteTable?.refresh(reconnect = true)
    }

    private class InviteDisplay(val rows: List<Row>, val valid: () -> Boolean)

    private fun updateInviteSubscription() {
        if (!controller.dmWaiting && ringback == null && controller.call?.kind != "channel") {
            invites?.cancel(); invites = null; inviteTable?.close(); inviteTable = null
        } else if (inviteTable == null) {
            val table = ElectricTable("call_invites", app.config, app.platform, http, app.scope, persist = false)
            inviteTable = table
            invites = app.scope.launch {
                val inviteRows = table.displaySources.onEach { source ->
                    if (source.valid()) {
                        if (source.denied) updateRingbackInvites(emptyList())
                        else source.current?.let(::updateRingbackInvites)
                    }
                }
                val rooms = app.repo.conversationDirectory
                val blocked = app.repo.channelsWithoutAccess
                val callRows = combine(inviteRows, rooms, blocked) { source, directory, denied ->
                    // 未確認も combine に伝える。切断中の名簿変更やプッシュで以前の招待を再評価しない。
                    val rows = when {
                        source.denied || directory.denied -> emptyList()
                        source.current == null && controller.call?.target in denied -> emptyList()
                        else -> source.current ?: return@combine null
                    }
                    val display = if (rows.isEmpty()) emptyList() else withContext(inviteDispatcher) {
                        rows.mapNotNull { row ->
                            val id = row.text("channel_id")
                            if (id in denied) return@mapNotNull null
                            val channel = directory.byId[id] ?: return@mapNotNull null
                            val user = directory.usersById[row.text("inviter_id")]
                            val dm = channel.isDmChannel()
                            kotlinx.serialization.json.JsonObject(row + obj(
                                "inviter_name" to user?.text("display_name").orEmpty().ifBlank { user?.text("user_name").orEmpty() },
                                "call_kind" to if (dm) "dm" else "channel",
                                "channel_label" to if (dm) "" else channel.text("channel_name"),
                            ))
                        }
                    }
                    InviteDisplay(display) {
                        source.valid() && rooms.value === directory && blocked.value === denied
                    }
                }
                combine(callRows, pushedInvite, inviteEvaluation) { page, selection, _ -> page to selection }
                    .collect { (page, selection) ->
                        if (current !== this@AndroidPhoneHost || table !== inviteTable || page?.valid() != true) return@collect
                        val rows = page.rows
                        if (controller.dmWaiting) currentInviteRows = rows
                        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
                        val target = selection?.invite?.takeIf {
                            controller.dmWaiting && selection === pushedInvite.value &&
                                pushBinding.matches(it.binding, app.config.userId) && it.remainingMillis() > 0 &&
                                !pushBinding.dmInviteEnded(it.id)
                        }?.id
                        if (target != null && !selection.answer) {
                            val row = rows.firstOrNull {
                                it.text("id") == target && it.text("invitee_id") == app.config.userId &&
                                    it.text("status") == "pending" && (timestampMillis(it.text("expires_at")) ?: 0L) > now
                            }
                            if (row != null) {
                                clearPushedInvite()
                                selection.navigate("/channels/${row.text("channel_id").encodeURLPathPart()}")
                            }
                        }
                        controller.invites(rows, app.config.userId, now,
                            preferredInviteId = target?.takeIf { selection.answer })
                }
            }
        }
    }
    override suspend fun startAudio(id: String) {
        check(valid(id) && connection?.id == id && audioCallId == null)
        val ready = CompletableDeferred<Unit>()
        audioCallId = id
        audioReady = ready
        context.startForegroundService(AndroidEntry.Audio.intent(context)
            .putExtra(PHONE_SESSION, token).putExtra(PHONE_CALL, id))
        withTimeout(10_000) { ready.await() }
    }

    fun audioCall(id: String?) = controller.call?.takeIf { it.id == id && id == audioCallId }
    fun audioStarted(instance: CallAudioService, id: String) {
        val call = audioCall(id) ?: return
        service = instance
        if (call.kind == "dm" && call.status == "dialing" && audioReady?.isCompleted == false) {
            ringback = runCatching { ToneGenerator(AudioManager.STREAM_VOICE_CALL, 55) }
                .getOrNull()?.let { tone ->
                    if (runCatching { tone.startTone(ToneGenerator.TONE_SUP_RINGTONE) }.getOrDefault(false)) tone
                    else { tone.release(); null }
                }
            if (ringback != null) {
                ringbackInviteSeen = false
                ringbackTimeout = app.scope.launch {
                    delay(30_000)
                    stopRingback()
                }
                updateInviteSubscription()
            }
        }
        clearIncomingNotification()
        audioReady?.complete(Unit)
    }

    fun updateRingbackInvites(rows: List<Row>) {
        if (ringback == null) return
        val channel = controller.call?.target ?: return
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        val pending = rows.any {
            it.text("channel_id") == channel && it.text("inviter_id") == app.config.userId &&
                it.text("status") == "pending" && (timestampMillis(it.text("expires_at")) ?: 0L) > now
        }
        if (pending) ringbackInviteSeen = true
        else if (ringbackInviteSeen) stopRingback()
    }

    private fun stopRingback() {
        val tone = ringback ?: return
        ringback = null
        ringbackTimeout?.cancel()
        ringbackTimeout = null
        ringbackInviteSeen = false
        tone.release()
        updateInviteSubscription()
    }

    fun audioFailed(id: String) {
        if (audioCall(id) != null) controller.nativeFailed(id)
    }

    private fun clearPushedInvite() {
        pushedInviteExpiry?.cancel()
        pushedInviteExpiry = null
        pushedInvite.value = null
    }

    private fun openPushedInviteIfReady() {
        val selection = pushedInvite.value?.takeIf { it.answer } ?: return
        if (current !== this || !pushBinding.matches(selection.invite.binding, app.config.userId) ||
            selection.invite.remainingMillis() <= 0 || pushBinding.dmInviteEnded(selection.invite.id)) {
            clearPushedInvite()
            return
        }
        val call = controller.call ?: return
        if (call.status != "incoming" || controller.ringingInviteId != selection.invite.id || connection?.id != call.id) return
        clearPushedInvite()
        selection.navigate("/channels/${call.target.encodeURLPathPart()}")
        if (valid(call.id) && controller.ringingInviteId == selection.invite.id) controller.answer()
    }

    fun open(intent: Intent, navigate: (String) -> Unit = app::navigate, present: () -> Unit = {}): Boolean {
        if (intent.action == DM_PUSH_ANSWER_ACTION || intent.action == DM_PUSH_OPEN_ACTION) {
            if (current !== this) return true
            val invite = DmCallPushAnswer.fromIntent(intent) ?: return true
            val remaining = invite.remainingMillis()
            if (available && pushBinding.matches(invite.binding, app.config.userId) &&
                !pushBinding.dmInviteEnded(invite.id) &&
                remaining > 0
            ) {
                pushedInviteExpiry?.cancel()
                pushedInvite.value = PushedInvite(invite, intent.action == DM_PUSH_ANSWER_ACTION, navigate)
                pushedInviteExpiry = app.scope.launch {
                    delay(remaining)
                    pushedInvite.value = null
                    pushedInviteExpiry = null
                }
                present()
                openPushedInviteIfReady()
            }
            return true
        }
        if (intent.action != "zoo.phone.OPEN" && intent.action != "zoo.phone.ANSWER") return false
        if (!matches(intent.getStringExtra(PHONE_SESSION), intent.getStringExtra(PHONE_CALL))) return true
        val call = controller.call ?: return true
        present()
        if (!valid(call.id)) return true
        if (intent.action == "zoo.phone.ANSWER" && controller.call?.status == "incoming") controller.answer()
        navigate(if (call.kind != "sip") "/channels/${call.target.encodeURLPathPart()}" else "/settings?tab=sip")
        return true
    }
    fun serviceDestroyed(instance: CallAudioService) {
        if (service !== instance) return
        service = null
        audioCallId?.let(::audioFailed)
    }
    fun close() {
        if (current !== this) return
        current = null; state.cancel(); invites?.cancel(); inviteTable?.close(); controller.close(); downloadHttp.close()
        connection?.setDisconnected(DisconnectCause(DisconnectCause.LOCAL)); connection?.destroy(); connection = null
        runCatching { manager.unregisterPhoneAccount(handle) }
        clearIncomingNotification()
    }
    companion object { var current: AndroidPhoneHost? = null; private set }
}
