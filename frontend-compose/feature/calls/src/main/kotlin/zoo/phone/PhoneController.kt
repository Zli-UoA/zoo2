package zoo.phone

import androidx.compose.runtime.*
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import zoo.*

const val SFU_AUDIO_READY = "sfu_audio_ready"
private val SFU_OPS = setOf("join", "cf/publish", "cf/pull", "cf/answer")
/** 永続化禁止の回線情報。許可、回線一覧、機能の有効状態を一度に差し替える。 */
internal class SipLines(val enabled: Boolean, val rows: List<Row>)

class PhoneController(
    parent: CoroutineScope,
    private val request: suspend (String, String, Row?) -> JsonElement,
    private val stream: suspend (String, String, suspend (String, Row) -> Unit) -> Unit,
    private val media: (String, (String, Row) -> Unit) -> PhoneMedia,
    private val phoneStream: suspend (String, suspend (String, Row) -> Unit) -> Unit = { _, _ -> error("Phone stream unavailable") },
    private val telecom: PhoneTelecom,
    private val prepare: suspend () -> Unit,
    private val waiting: (Boolean) -> Unit,
    private val uuid: () -> String,
    private val heartbeatClock: TimeSource = TimeSource.Monotonic,
    initialAudioProcessing: CallAudioProcessing = CallAudioProcessing(),
    private val saveAudioProcessing: (CallAudioProcessing) -> Unit = {},
    /** 高品質の AI ノイズ除去の取得元。null なら高品質は使えず、選んでも軽量で代わりをする。 */
    val deepFilter: DeepFilterSource? = null,
    /**
     * 入室から最初の相手とつながるまでの計測（`call_connect`）を送る。送信は呼び出し側で行い、通話の処理を待たせない。
     * 送る値に IP・ユーザー ID・session ID は入れない。
     */
    private val reportCallConnect: (CallConnectReport) -> Unit = {},
    /**
     * 通話の映像（docs/calls.md「ビデオと画面共有」）を受けられる端末か。通話の申告（`video=1`）と、
     * エンジンへの `rtc.start` の `video` に同じ値を使う（stream も同じ値で申告すること）。
     */
    val videoSupported: Boolean = false,
    /** カメラを送れる端末か（カメラがある）。 */
    val cameraSupported: Boolean = false,
    /** カメラを使う前の準備（権限の要求）。拒否されたら例外にする。 */
    private val prepareCamera: suspend () -> Unit = {},
    /** 映像タイルの文言（WebView には翻訳がない）。キーは `video.ts` の `parseVideoLabels`。 */
    private val videoLabels: () -> Row = { obj() },
    private val requestMicrophone: suspend () -> Unit = prepare,
    private val connection: () -> Int = { 0 },
    private val dataDispatcher: CoroutineDispatcher? = null,
) {
    private val lifetime = SupervisorJob(parent.coroutineContext[Job])
    val isOpen: Boolean get() = lifetime.isActive
    private val scope = CoroutineScope(parent.coroutineContext + lifetime)
    var call by mutableStateOf<PhoneCall?>(null); private set
    var remoteAudioLevel by mutableFloatStateOf(0f); private set
    var registration by mutableStateOf(SipRegistration()); private set
    private val directory = DisplayHistory<SipLines>(null)
    internal val lineSources by derivedStateOf { directory.sources(connection()) }
    val lines get() = directory.value?.rows.orEmpty()
    val enabled get() = directory.value?.enabled == true
    var loading by mutableStateOf(false); private set
    val loaded get() = directory.value != null
    var loadError by mutableStateOf(false); private set
    var error by mutableStateOf(false); private set
    var sipConnectionError by mutableStateOf<String?>(null); private set
    var writeError by mutableStateOf(false); private set
    var writing by mutableStateOf(false); private set
    var busy by mutableStateOf(false); private set
    var roomConnected by mutableStateOf(false); private set
    var participants by mutableStateOf<List<Row>>(emptyList()); private set
    var peerStates by mutableStateOf<Map<String, String>>(emptyMap()); private set
    suspend fun prepareMicTest() {
        check(lifetime.isActive && call == null)
        requestMicrophone()
        check(lifetime.isActive && call == null)
    }
    private val qualityLock = Mutex()
    fun changeVideoQuality(mode: String) {
        if (mode !in setOf("auto", "save", "voice") || !videoAvailable || sfuRoom) return
        val engine = dm ?: return
        val epoch = callEpoch
        // 映像設定だけを直列化する。WebView の応答待ちでもミュートを妨げない。
        scope.launch {
            qualityLock.withLock {
                if (epoch != callEpoch || dm !== engine || !videoAvailable || sfuRoom || mode == videoQuality) return@withLock
                try {
                    engine.command("video.quality", obj("mode" to mode))
                    if (epoch == callEpoch && dm === engine && !sfuRoom) videoQuality = mode
                } catch (failure: Exception) {
                    if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                    if (epoch == callEpoch && dm === engine && !sfuRoom) error = true
                }
            }
        }
    }
    /** 通信状況のシートを開いている間だけ届く（[watchDiagnostics]）。キーは session ID、SFU は `sfu-0` など。 */
    var peerStats by mutableStateOf<Map<String, CallPeerStats>>(emptyMap()); private set
    var micTrackState by mutableStateOf<String?>(null); private set
    var iceServerKinds by mutableStateOf<List<String>>(emptyList()); private set
    /** 最後に heartbeat が成功した時刻と、失敗した回数（再試行を含む）。 */
    var heartbeatOkAt by mutableStateOf<TimeMark?>(null); private set
    var heartbeatFailures by mutableStateOf(0); private set
    /** 最後に heartbeat が成功してからの秒数。通信状況を開いている間は 1 秒ごとに進める。 */
    var heartbeatAgeSeconds by mutableStateOf<Long?>(null); private set
    private var diagnosticsWatched = false
    private val diagnosticsOwners = mutableSetOf<Any>()
    private var diagnosticsClock: Job? = null
    var outgoingInvites by mutableStateOf<List<Row>>(emptyList()); private set
    var inviteBusy by mutableStateOf(false); private set
    var inviteError by mutableStateOf(false); private set
    var roomFull by mutableStateOf(false); private set
    /** この通話で映像を送受信できる（エンジンの検査が通った）。 */
    var videoQuality by mutableStateOf("auto"); private set
    var videoAvailable by mutableStateOf(false); private set
    /** SFU の部屋（映像を送れない。docs/calls-sfu.md）。 */
    var sfuRoom by mutableStateOf(false); private set
    var cameraOn by mutableStateOf(false); private set
    /** 使うカメラ。"user"（前面）か "environment"（背面）。 */
    var cameraFacing by mutableStateOf("user"); private set
    /** 前面・背面を切り替えられるか（エンジンが数えたカメラが 2 台以上で、切り替えに失敗していない）。分からないうちは true。 */
    var cameraSwitchable by mutableStateOf(true); private set
    /** 直前のカメラの操作でエンジンが報告した向き（`camera_facing`）。 */
    private var reportedFacing: String? = null
    var cameraBusy by mutableStateOf(false); private set
    /** カメラを開始・切り替えできなかった（権限の拒否を含む）。 */
    var cameraError by mutableStateOf(false); private set
    /** 表示している相手の映像の数（エンジンが描いている映像タイル）。 */
    var remoteVideoTiles by mutableStateOf(0); private set
    /** 映像の面（エンジンの WebView）を通話画面に出すか。 */
    val videoVisible: Boolean get() = remoteVideoTiles > 0 || cameraOn
    /**
     * 映像タイルを横向きの全画面で出している（エンジンの WebView のタイルのボタンで開き、`video_fullscreen` で届く）。
     * 通話画面はこの間だけ横向きにして映像だけを出す。閉じるのは WebView のボタン・[exitVideoFullscreen]・通話の終了。
     */
    var videoFullscreen by mutableStateOf(false); private set
    private val cameraLock = Mutex()
    private var cameraPending = 0
    /** 利用者がカメラを止めるたびに進める。取り消した開始・切り替えの応答で、状態をオンに戻さない。 */
    private var cameraStops = 0
    private var cameraStopJob: Job? = null
    /** 止めたことを確かめられずにオンの表示にした。サーバーの is_video_on はまだ送っていない（false のまま）。 */
    private var cameraOnUnsent = false
    private var callStateJob: Job? = null
    private var callStateSending = false
    /** 通話のマイクにかける音声処理。変更は保存し、通話中ならエンジンへ送って反映する。 */
    var audioProcessing by mutableStateOf(initialAudioProcessing); private set
    /**
     * 使っているマイクの AI ノイズ除去の状態（Web の `DenoiseStatus`）。"unavailable" は使えなかった
     * （WebView が AudioWorklet などに非対応）、"fallback"・"overloaded" は高品質を読み込めない・重すぎるので軽量で代わりをしている。
     */
    var denoiseStatus by mutableStateOf("off"); private set
    /** 直近のマイク取得で AI ノイズ除去を使えなかったか。 */
    val denoiseUnavailable: Boolean get() = denoiseStatus == "unavailable"
    /** 通話中の音声処理の変更を反映できなかった（エンジンは変更前の設定のマイクで続けている）。 */
    var audioProcessingFailed by mutableStateOf(false); private set
    /** 反映の失敗が、待ち時間を過ぎただけで結果が分からないもの（エンジンでは後から反映できることがある）。 */
    var audioProcessingUnconfirmed by mutableStateOf(false); private set
    private val audioProcessingLock = Mutex()
    // 高品質の取得が終わった（または使えなくなった）ら、通話中のエンジンへ設定を送り直して切り替える
    private val deepFilterWatch = deepFilter?.let { source ->
        if (audioProcessing.denoise == "deepfilter") source.ensure()
        scope.launch {
            snapshotFlow { source.state.status == DeepFilterStatus.Ready }.drop(1).collect {
                if (audioProcessing.denoise == "deepfilter" && call != null) sendAudioProcessing(audioProcessing)
            }
        }
    }
    private var roomCapacity by mutableIntStateOf(0)
    private val outgoingDeadlines = mutableMapOf<String, TimeMark>()
    private var outgoingExpiry: Job? = null
    var dmWaiting by mutableStateOf(false); private set
    private var read: Job? = null
    private var readAgain = false
    private var readConnection = 0
    private var screenReaders = 0
    private var sessionRead = false
    private var sipEpoch = 0
    private var callEpoch = 0
    private var sip: PhoneMedia? = null
    private var dm: PhoneMedia? = null
    private var muteLock = Mutex()
    private var muteMediaReady = false
    private var sipRevision = ""
    private var sipJob: Job? = null
    private var callJob: Job? = null
    private var heartbeat: Job? = null
    private var sessionId by mutableStateOf<String?>(null)
    private var invite: Row? = null
    private var answeringInvite: String? = null
    private var setupExpiry: Job? = null
    private var inviteExpiry: Job? = null
    private var inviteDeadline: TimeMark? = null
    private val seenInvites = linkedSetOf<String>()
    private val connectClock = heartbeatClock.markNow()
    /** 入室から最初の相手とつながるまでの計測。1 入室につき 1 回だけ送る（Web の `connect-timing.ts` と同じ決まり）。 */
    private val connectTimer = CallConnectTimer { connectClock.elapsedNow().inWholeMilliseconds }
    /** 音声エンジンが知らせた、相手ごとの最初の経路の candidate の種類。キーは session ID。 */
    private val peerCandidates = mutableMapOf<String, CompletableDeferred<String>>()
    private fun data(value: JsonElement) = value.jsonObject["data"]?.jsonObject ?: error("Invalid phone response")
    private suspend fun api(path: String, method: String = "GET", body: Row? = null) = withTimeout(15_000) { request(path, method, body) }
    private fun path(id: String) = "/api/sip/lines/${id.encodeURLPathPart()}"

    /** Visible settings windows share one read. An accepted write owns its follow-up read until completion. */
    fun refresh(force: Boolean = false) = refreshLines(force, session = true)

    suspend fun readLinesForScreen() {
        screenReaders++
        try {
            refreshLines(force = false, session = false)
            read?.join()
        } finally {
            if (--screenReaders == 0 && !sessionRead) {
                val last = read
                read = null
                last?.cancel()
                loading = false
            }
        }
    }

    private fun refreshLines(force: Boolean, session: Boolean) {
        if (!lifetime.isActive) return
        val network = connection()
        if (readConnection != network) {
            readConnection = network
            read?.cancel()
            read = null
        }
        if (read?.isActive == true) {
            if (session) sessionRead = true
            if (force) readAgain = true
            return
        }
        sessionRead = session
        loading = true; loadError = false
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val owner = coroutineContext.job
            try {
                do {
                    readAgain = false
                    fun current() = read === owner && !readAgain && connection() == network && lifetime.isActive
                    try {
                        DisplayRead {
                            val result = api("/api/sip/lines").jsonObject
                            withContext(dataDispatcher ?: EmptyCoroutineContext) {
                                val enabled = result.getValue("enabled").jsonPrimitive.boolean
                                val lines = result.getValue("lines").confirmedRows()
                                require(lines.all { it.text("id").isNotBlank() && "password" !in it })
                                SipLines(enabled, if (enabled) lines else emptyList())
                            }
                        }.collect(::current, onDenied = {
                            directory.clear()
                            disconnectSip()
                        }) { current, _ ->
                            directory.confirm(current, network)
                            loadError = false
                            registration.lineId?.let { id ->
                                if (lines.none { it.text("id") == id && it.flag("can_connect") }) disconnectSip()
                            }
                        }
                    } catch (_: TimeoutCancellationException) {
                        if (current()) loadError = true
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (_: Exception) {
                        if (current()) loadError = true
                    }
                } while (readAgain && read === owner && network == connection())
            } finally {
                if (read === owner) { loading = false; read = null; sessionRead = false }
            }
        }
        read = job
        job.start()
    }
    fun save(id: String?, body: Row, done: () -> Unit) {
        if (writing || !lifetime.isActive) return
        writing = true; writeError = false
        scope.launch {
            try {
                api(id?.let(::path) ?: "/api/sip/lines", "POST", body); ensureActive()
                if (registration.lineId == id) disconnectSip()
                done(); refresh(true)
            } catch (_: TimeoutCancellationException) { writeError = true }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { writeError = true }
            finally { writing = false }
        }
    }
    fun remove(id: String, done: () -> Unit) {
        if (writing || !lifetime.isActive) return
        writing = true; writeError = false
        scope.launch {
            try {
                api(path(id), "DELETE")
                ensureActive()
                directory.remove { list -> SipLines(list.enabled, list.rows.filterNot { it.text("id") == id }) }
                if (registration.lineId == id) disconnectSip()
                done()
                refresh(true)
            }
            catch (_: TimeoutCancellationException) { writeError = true }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { writeError = true }
            finally { writing = false }
        }
    }
    fun connectSip(id: String) {
        if (!lifetime.isActive || registration.status != "offline" || lines.none { it.text("id") == id && it.flag("can_connect") }) return
        sipConnectionError = null; registration = SipRegistration(id, "connecting")
        val generation = ++sipEpoch
        sipJob = scope.launch {
            try {
                prepare(); ensureActive()
                val credentials = data(api("${path(id)}/connect", "POST"))
                if (generation != sipEpoch) return@launch
                val ready = CompletableDeferred<Unit>()
                val engine = GatewayPhone(scope, request = { path, method, body -> api(path, method, body) }, stream = phoneStream, media = { events -> media("sip", events) },
                    audioProcessing = { engineAudioProcessing().toRow() },
                    muted = ::initialMute) { event, payload ->
                    if (generation == sipEpoch && lifetime.isActive) when (event) {
                        "registered" -> { registration = SipRegistration(id, "ready"); ready.complete(Unit) }
                        "incoming" -> incomingSip(id)
                        "ending" -> { registration = SipRegistration(id, "connecting") }
                        "connected" -> if (call?.kind == "sip") markActive()
                        "mute_state" -> if (call?.kind == "sip") confirmMute(payload)
                        "remote_audio_level" -> updateRemoteAudio("sip", payload)
                        "denoise_status" -> if (call?.kind == "sip") denoiseStatus(payload)
                        "audio_processing_failed" -> if (call?.kind == "sip") audioProcessingFailedNow()
                        "ended" -> if (call?.kind == "sip") finishCall()
                        "failed" -> sipConnectionFailed(id)
                    }
                }
                sip = engine; sipRevision = credentials.text("revision")
                withTimeout(15_000) { engine.command("phone.register", credentials); ready.await() }
            } catch (timeout: TimeoutCancellationException) { if (generation == sipEpoch) sipConnectionFailed(id) }
            catch (cancel: CancellationException) { if (generation == sipEpoch) disconnectSip(); throw cancel }
            catch (_: Exception) { if (generation == sipEpoch) sipConnectionFailed(id) }
        }
    }
    private fun sipConnectionFailed(id: String) {
        val wasInCall = call?.kind == "sip"
        disconnectSip()
        if (wasInCall) error = true else sipConnectionError = id
    }

    fun disconnectSip() {
        sipEpoch++; sipJob?.cancel(); sipJob = null
        if (call?.kind == "sip") finishCall()
        val previous = sip; sip = null; previous?.close(); sipRevision = ""; registration = SipRegistration()
    }
    private suspend fun authorizeSip() {
        val id = registration.lineId ?: error("Not registered")
        val current = data(api("${path(id)}/authorize", "POST"))
        if (current.text("revision") != sipRevision) error("Line changed")
    }
    fun dialSip(number: String) {
        if (!Regex("\\+?[0-9]{1,32}").matches(number) || registration.status != "ready" || call != null || busy) return
        val line = lines.find { it.text("id") == registration.lineId } ?: return
        val next = PhoneCall(uuid(), "sip", line.text("id"), line.text("name"), "dialing", number)
        call = next; val epoch = ++callEpoch
        operation(epoch) {
            authorizeSip(); if (epoch != callEpoch) return@operation
            telecom.outgoing(next); telecom.startAudio(next.id)
            if (epoch == callEpoch) sip?.command("phone.call", obj("number" to number))
        }
    }
    private fun incomingSip(id: String) {
        if (call != null) { scope.launch { runCatching { sip?.command("phone.end") } }; return }
        val line = lines.find { it.text("id") == id }
        val next = PhoneCall(uuid(), "sip", id, line?.text("name").orEmpty(), "incoming")
        ++callEpoch; call = next
        try { telecom.incoming(next) } catch (_: Exception) { hangup(); error = true }
    }
    fun startDmWaiting() {
        if (!lifetime.isActive || dmWaiting) return
        dmWaiting = true
        waiting(true)
    }

    val ringingInviteId: String? get() = invite?.text("id")

    /** Only the session-wide network subscription supplies committed, private invite rows. */
    fun invites(rows: List<Row>, userId: String, now: Long, preferredInviteId: String? = null) {
        if (!lifetime.isActive) return
        val room = call
        if (room?.kind == "channel") {
            updateOutgoingInvites(rows.filter {
                it.text("channel_id") == room.target && it.text("inviter_id") == userId && it.text("status") == "pending"
            }, now)
        }
        if (!dmWaiting) return
        val current = invite
        if (current != null && call?.status == "incoming" && answeringInvite != current.text("id") && rows.none { it.text("id") == current.text("id") && it.text("status") == "pending" }) finishCall()
        if (preferredInviteId != null && call != null) return
        val pending = rows.firstOrNull { (preferredInviteId == null || it.text("id") == preferredInviteId) && it.text("invitee_id") == userId && it.text("status") == "pending" && it.text("id") !in seenInvites && (timestampMillis(it.text("expires_at")) ?: 0L) > now } ?: return
        seenInvites.add(pending.text("id")); if (seenInvites.size > 1000) seenInvites.remove(seenInvites.first())
        // Being busy on this device does not reject the invitation for the account.
        if (call != null) return
        val next = PhoneCall(uuid(), pending.text("call_kind").ifBlank { "dm" }, pending.text("channel_id"), pending.text("inviter_name").ifBlank { "Zoo" }, "incoming",
            peerUserId = pending.text("inviter_id").ifBlank { null }, channelLabel = pending.text("channel_label"))
        ++callEpoch; call = next; invite = pending
        try {
            telecom.incoming(next)
        } catch (_: Exception) {
            nativeFailed(next.id)
            return
        }
        if (call?.id != next.id) return
        val epoch = callEpoch
        val remaining = ((timestampMillis(pending.text("expires_at")) ?: now) - now).coerceIn(0, 30_000)
        inviteDeadline = heartbeatClock.markNow() + remaining.milliseconds
        inviteExpiry = scope.launch {
            delay(remaining)
            if (epoch == callEpoch && call?.status == "incoming" && answeringInvite == null) finishCall()
        }
    }
    fun callDm(channelId: String, label: String, peerUserId: String? = null) =
        startRoom(channelId, label, "dm", peerUserId)

    fun callChannel(channelId: String, label: String) = startRoom(channelId, label, "channel", null)

    private fun startRoom(channelId: String, label: String, kind: String, peerUserId: String?) {
        if (!lifetime.isActive || call != null || busy) return
        val next = PhoneCall(uuid(), kind, channelId, label, if (kind == "dm") "dialing" else "connecting", peerUserId = peerUserId)
        call = next; val epoch = ++callEpoch
        connectTimer.start()
        operation(epoch) {
            prepare(); if (epoch != callEpoch) return@operation
            telecom.outgoing(next); telecom.startAudio(next.id)
            if (epoch == callEpoch) joinRoom(next, epoch)
        }
    }
    fun answer() {
        val next = call?.takeIf { it.status == "incoming" } ?: return
        if (busy) return
        val pendingId = invite?.text("id")
        if (next.kind != "sip") connectTimer.start()
        val epoch = callEpoch
        fun stillRinging(): Boolean {
            if (epoch != callEpoch || call?.id != next.id || call?.status != "incoming") return false
            if (next.kind == "sip") return true
            if (pendingId != null && pendingId == invite?.text("id") && inviteDeadline?.hasPassedNow() == false) return true
            finishCall()
            return false
        }
        operation(epoch) {
            prepare()
            if (!stillRinging()) return@operation
            if (next.kind == "sip") authorizeSip()
            if (!stillRinging()) return@operation
            telecom.startAudio(next.id)
            if (!stillRinging()) return@operation
            if (next.kind == "sip") {
                call = call?.copy(status = "connecting")
                sip?.command("phone.answer")
            } else {
                val pending = invite ?: error("Invite ended")
                // 自分の応答によって Shape から招待が消えるのは accept を送った後だけ。
                answeringInvite = pendingId
                val accepted = api("/api/call-invites/${pending.text("id").encodeURLPathPart()}/accept", "POST").jsonObject
                if (!accepted.flag("ok") || accepted.text("channel_id") != next.target) error("Invalid invitation")
                val latest = call?.takeIf { it.id == next.id }
                if (epoch == callEpoch && latest != null) {
                    inviteExpiry?.cancel(); inviteDeadline = null; invite = null; answeringInvite = null
                    val room = latest.copy(
                        status = "connecting",
                        label = next.channelLabel.ifBlank { next.label },
                    )
                    call = room
                    joinRoom(room, epoch)
                }
            }
        }
    }
    private fun joinRoom(next: PhoneCall, epoch: Int) {
        val session = uuid(); sessionId = session
        setupExpiry = scope.launch {
            delay(45_000)
            if (epoch == callEpoch && call?.status != "active") {
                connectFailed()
                hangup()
                if (next.kind == "channel") error = true
            }
        }
        callJob = scope.launch {
            val early = mutableListOf<Pair<String, Row>>()
            try {
                stream(next.target, session) { event, value ->
                    if (epoch != callEpoch) return@stream
                    if (event != "room_state" && dm == null) {
                        check(early.size < 128) { "Too many early call events" }
                        early.add(event to value); return@stream
                    }
                    val starting = event == "room_state" && dm == null
                    if (starting) {
                        connectTimer.roomState(
                            value["participants"]?.rows().orEmpty().count { it.text("session_id") != session },
                            if (value.text("mode") == "sfu") "sfu" else "mesh",
                        )
                        roomConnected = true
                        val presenceStarted = heartbeatClock.markNow()
                        val engine = media(next.kind) { type, payload ->
                            if (epoch == callEpoch) when (type) {
                                "mute_state" -> confirmMute(payload)
                                "connected" -> { setupExpiry?.cancel(); markActive() }
                                "remote_audio_level" -> updateRemoteAudio(next.kind, payload)
                                "denoise_status" -> denoiseStatus(payload)
                                // 接続待ちに受けた設定を、マイクの取得後に反映できなかった（audio.processing は成功を返している）
                                "audio_processing_failed" -> audioProcessingFailedNow()
                                "ended" -> hangup()
                                "failed" -> { connectFailed(); hangup(); error = true }
                                "media_ready" -> connectTimer.media()
                                "peer_candidate" -> peerCandidate(payload.text("session_id")).complete(callCandidateType(payload.text("candidate_type")))
                                "peer_state" -> {
                                    val id = payload.text("session_id")
                                    if (participants.any { it.text("session_id") == id }) {
                                        val state = payload.text("state")
                                        peerStates = peerStates + (id to state)
                                        // 相手 1 人の失敗では計測を終えない（ほかの相手とつながれば、その時間を送る）
                                        if (state == "connected") peerConnected(id)
                                    }
                                }
                                "peer_stats" -> updatePeerStats(payload)
                                "video_available" -> videoAvailable = payload.flag("available")
                                "video_fullscreen" -> videoFullscreen = payload.flag("on")
                                "video_tiles" -> remoteVideoTiles = (payload["remote"] as? JsonPrimitive)?.intOrNull?.coerceAtLeast(0) ?: 0
                                // 権限の取り消し・SFU への切り替えなどで、エンジンがカメラを止めた
                                "camera_ended" -> cameraStopped(next.target, session, epoch)
                                // 実際に開いたカメラの向き（要求と違うことがある。次の切り替えはこの反対を要求する）
                                "camera_switchable" -> cameraSwitchable = payload.flag("switchable")
                                // 自分の映像の右上の切り替えボタン（エンジンの WebView が描く）。操作中は受け付けない
                                "camera_switch_request" -> if (!cameraBusy) switchCamera()
                                "camera_facing" -> payload.text("facing").takeIf { it == "user" || it == "environment" }?.let { reportedFacing = it; cameraFacing = it }
                                "signal" -> signal(next.target, session, epoch, payload)
                                "sfu_request" -> sfuRequest(next.target, session, epoch, payload)
                            }
                        }
                        dm = engine
                        engine.command("rtc.start", obj("session_id" to session, "ice_servers" to (value["ice_servers"] ?: JsonArray(emptyList())),
                            "peer_user_id" to next.peerUserId, "keep_room_open" to (next.kind == "channel"), "ice_recovery" to true,
                            "audio_processing" to engineAudioProcessing().toRow(),
                            "muted" to initialMute(),
                            "video" to videoSupported, "video_labels" to videoLabels()))
                        if (epoch != callEpoch) return@stream
                        if (diagnosticsWatched) sendDiagnosticsWatch(engine, true)
                        if (next.kind == "channel") {
                            setupExpiry?.cancel()
                            markActive()
                        }
                        heartbeat = scope.launch { maintainDmPresence(next.target, session, epoch, presenceStarted) }
                    }
                    roomEvent(event, value)
                    if (starting && call?.muted == true) updateMutePresence(next.target, session, epoch)
                    for ((name, pending) in early) {
                        if (epoch != callEpoch) return@stream
                        roomEvent(name, pending)
                    }
                    early.clear()
                }
                if (epoch == callEpoch) { connectFailed(); hangup(); error = true }
            } catch (timeout: TimeoutCancellationException) { if (epoch == callEpoch) { connectFailed(); hangup(); error = true } }
            catch (cancel: CancellationException) { throw cancel }
            catch (failure: Exception) {
                if (epoch == callEpoch) {
                    connectFailed()
                    roomFull = next.kind == "channel" && !roomConnected && failure is ApiException && failure.status == 409
                    hangup()
                    error = true
                }
            }
        }
    }

    private suspend fun roomEvent(event: String, value: Row) {
        when (event) {
            "room_state" -> {
                participants = value["participants"]?.rows().orEmpty()
                roomCapacity = value["max_participants"]?.jsonPrimitive?.intOrNull ?: 6
                sfuRoom = value.text("mode") == "sfu"
            }
            "mode_changed" -> {
                // SFU の部屋では映像を送らない。サーバーは切り替えと同時に映像の状態を false にする
                sfuRoom = value.text("mode") == "sfu"
                if (sfuRoom && cameraOn) cameraOn = false
                // つながる前に SFU へ切り替わった入室は送らない（つながった後なら、送り済みなので何もしない）
                if (value.text("mode") == "sfu") connectTimer.cancel()
                value["max_participants"]?.jsonPrimitive?.intOrNull?.let { roomCapacity = it }
            }
            "participant_joined", "participant_updated" -> (value["participant"] as? JsonObject)?.let { participant ->
                participants = participants.filterNot { it.text("session_id") == participant.text("session_id") } + participant
            }
            "participant_left" -> {
                val id = value.text("session_id")
                participants = participants.filterNot { it.text("session_id") == id }
                peerStates = peerStates - id
            }
        }
        dm?.command("rtc.event", obj("event" to event, "data" to value))
    }

    val remoteParticipants get() = participants.filterNot { it.text("session_id") == sessionId }
    val inviteSlots: Int get() {
        val present = participants.map { it.text("user_id") }.toSet()
        val reserved = outgoingInvites.map { it.text("invitee_id") }.toSet() - present
        return (roomCapacity - participants.size - reserved.size).coerceAtLeast(0)
    }

    private fun updateOutgoingInvites(rows: List<Row>, now: Long) {
        // Like Web, use the server's invite duration and the local monotonic receipt time.
        val ids = rows.map { it.text("id") }.toSet()
        outgoingDeadlines.keys.retainAll(ids)
        for (row in rows) {
            outgoingDeadlines.getOrPut(row.text("id")) {
                val expires = timestampMillis(row.text("expires_at")) ?: now
                val created = timestampMillis(row.text("created_at")) ?: now
                heartbeatClock.markNow() + (expires - created).coerceIn(0, 30_000).milliseconds
            }
        }
        outgoingExpiry?.cancel()
        val pending = rows.filter { outgoingDeadlines.getValue(it.text("id")).hasNotPassedNow() }
        outgoingInvites = pending
        if (pending.isNotEmpty()) {
            outgoingExpiry = scope.launch {
                for (row in pending.sortedByDescending { outgoingDeadlines.getValue(it.text("id")).elapsedNow() }) {
                    delay((-outgoingDeadlines.getValue(row.text("id")).elapsedNow()).inWholeMilliseconds.coerceAtLeast(1))
                    outgoingInvites = outgoingInvites.filterNot { it.text("id") == row.text("id") }
                }
            }
        }
    }

    fun inviteToChannelCall(userId: String) {
        val room = call?.takeIf { it.kind == "channel" && it.status == "active" } ?: return
        if (inviteSlots == 0 || participants.any { it.text("user_id") == userId } ||
            outgoingInvites.any { it.text("invitee_id") == userId }) return
        manageInvite {
            val result = api("/api/channels/${room.target.encodeURLPathPart()}/call/invites", "POST",
                obj("user_ids" to JsonArray(listOf(JsonPrimitive(userId)))))
            check(result.jsonObject["invites"]?.rows().orEmpty().isNotEmpty())
        }
    }

    fun cancelChannelInvite(id: String) {
        if (outgoingInvites.none { it.text("id") == id }) return
        manageInvite { api("/api/call-invites/${id.encodeURLPathPart()}/cancel", "POST") }
    }

    private fun manageInvite(block: suspend () -> Unit) {
        if (inviteBusy || !lifetime.isActive) return
        val epoch = callEpoch
        inviteBusy = true
        inviteError = false
        scope.launch {
            try { block() }
            catch (_: TimeoutCancellationException) { if (epoch == callEpoch) inviteError = true }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { if (epoch == callEpoch) inviteError = true }
            finally { if (epoch == callEpoch) inviteBusy = false }
        }
    }

    private suspend fun maintainDmPresence(channel: String, session: String, epoch: Int, presenceStarted: TimeMark) {
        val path = "/api/channels/${channel.encodeURLPathPart()}/call/heartbeat"
        val body = obj("session_id" to session)
        var lastRenewal = presenceStarted
        try {
            while (epoch == callEpoch) {
                val elapsed = lastRenewal.elapsedNow().inWholeMilliseconds
                // Count response latency against the 30-second lease and reserve one second for delivery.
                withTimeout(29_000 - elapsed) {
                    delay(10_000 - elapsed)
                    for (attempt in 1..3) {
                        val sent = heartbeatClock.markNow()
                        try {
                            withTimeout(if (attempt == 1) 15_000 else 5_000) { request(path, "POST", body) }
                            lastRenewal = sent
                            if (epoch == callEpoch) {
                                // Web・iOS と同じく、失敗回数は連続した失敗の数（成功したら 0 に戻す）。
                                heartbeatOkAt = heartbeatClock.markNow(); heartbeatFailures = 0
                                updateHeartbeatAge()
                            }
                            break
                        } catch (timeout: TimeoutCancellationException) {
                            if (epoch == callEpoch) heartbeatFailures++
                            if (attempt == 3) throw timeout
                        } catch (cancel: CancellationException) {
                            throw cancel
                        } catch (failure: Exception) {
                            if (epoch == callEpoch) heartbeatFailures++
                            val status = (failure as? ApiException)?.status
                            val permanent = status != null && status < 500 && status != 408 && status != 429
                            if (permanent || attempt == 3) throw failure
                        }
                        delay(1_000)
                    }
                }
            }
        } catch (_: TimeoutCancellationException) {
            if (epoch == callEpoch) { connectFailed(); hangup(); error = true }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            if (epoch == callEpoch) { connectFailed(); hangup(); error = true }
        }
    }
    private fun signal(channel: String, session: String, epoch: Int, payload: Row) {
        val advisory = payload["advisory"] == JsonPrimitive(true) ||
            (payload["signal"] as? JsonObject)?.text("type") == SFU_AUDIO_READY
        scope.launch {
            try {
                var attempt = 0
                while (epoch == callEpoch) {
                    try { api("/api/channels/${channel.encodeURLPathPart()}/call/signal", "POST", obj("session_id" to session, "target_session_id" to payload.text("target_session_id"), "signal" to payload["signal"])); return@launch }
                    catch (timeout: TimeoutCancellationException) { if (++attempt >= 3) throw timeout; delay(200L * attempt) }
                    catch (cancel: CancellationException) { throw cancel }
                    catch (failure: Exception) {
                        if (failure is ApiException && failure.status == 404 && call?.kind == "channel") return@launch
                        if (++attempt >= 3 || failure is ApiException && failure.status < 500) throw failure
                        delay(200L * attempt)
                    }
                }
            } catch (timeout: TimeoutCancellationException) { if (!advisory && epoch == callEpoch) { connectFailed(); hangup(); error = true } }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { if (!advisory && epoch == callEpoch) { connectFailed(); hangup(); error = true } }
        }
    }
    /** The media engine delegates authenticated SFU requests here (docs/calls-sfu.md). */
    private fun sfuRequest(channel: String, session: String, epoch: Int, payload: Row) {
        val id = payload["id"] as? JsonPrimitive ?: return
        val op = payload.text("op")
        scope.launch {
            val reply = try {
                check(op in SFU_OPS) { "Unknown SFU request" }
                val body = buildJsonObject {
                    (payload["body"] as? JsonObject)?.forEach { (key, value) -> if (key != "session_id") put(key, value) }
                    put("session_id", session)
                }
                obj("id" to id, "ok" to true, "data" to api("/api/channels/${channel.encodeURLPathPart()}/call/sfu/$op", "POST", body))
            }
            // api() の 15 秒の制限は CancellationException の派生なので、先に失敗の返信にする（エンジンの待機を終わらせる）。
            catch (_: TimeoutCancellationException) { obj("id" to id, "ok" to false) }
            catch (cancel: CancellationException) { throw cancel }
            catch (failure: ApiException) { obj("id" to id, "ok" to false, "status" to failure.status) }
            catch (_: Exception) { obj("id" to id, "ok" to false) }
            if (epoch == callEpoch) runCatching { dm?.command("rtc.sfu.reply", reply) }
        }
    }
    private fun operation(epoch: Int, fatal: Boolean = true, block: suspend () -> Unit) {
        if (busy || !lifetime.isActive) return
        busy = true; clearError()
        scope.launch {
            try { if (epoch == callEpoch) block() }
            catch (timeout: TimeoutCancellationException) { if (epoch == callEpoch) { if (fatal) { connectFailed(); finishFailedCall() }; error = true } }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { if (epoch == callEpoch) { val sipCall = call?.kind == "sip"; if (fatal) { connectFailed(); finishFailedCall(); if (sipCall) disconnectSip() }; error = true } }
            finally { if (epoch == callEpoch) busy = false }
        }
    }
    fun hangup() {
        val previous = call ?: return
        val pending = invite; val session = sessionId
        if (previous.kind == "sip") { val engine = sip; scope.launch { runCatching { engine?.command("phone.end") } } }
        else scope.launch {
            runCatching {
                if (pending != null) api("/api/call-invites/${pending.text("id").encodeURLPathPart()}/decline", "POST")
                else if (session != null) api("/api/channels/${previous.target.encodeURLPathPart()}/call/leave", "POST", obj("session_id" to session))
            }
        }
        finishCall()
    }
    /**
     * カメラのオン・オフと切り替え（docs/calls.md「ビデオと画面共有」）。1 本の直列の処理で順に行い、
     * エンジンが送信を切り替えたあとで `POST /call/state` の `is_video_on` を送る。mesh の部屋だけ。
     */
    fun setCamera(on: Boolean, facing: String = cameraFacing) {
        // オフは直列の処理を待たずに止める（初回を含めて 2 回まで試す）
        if (!on) { stopCamera(); return }
        val current = call?.takeIf { it.kind != "sip" && it.status == "active" } ?: return
        val engine = dm ?: return
        val session = sessionId ?: return
        if (on && (!videoAvailable || !cameraSupported || sfuRoom)) return
        val face = if (facing == "environment") "environment" else "user"
        val epoch = callEpoch
        val stops = cameraStops
        cameraError = false
        cameraPending++; cameraBusy = true
        scope.launch {
            try {
                cameraLock.withLock {
                    if (epoch != callEpoch || stops != cameraStops) return@withLock
                    var sent = false
                    try {
                        if (on) prepareCamera()
                        if (epoch != callEpoch || stops != cameraStops) return@withLock
                        sent = true
                        reportedFacing = null
                        engine.command("video.camera", obj("on" to on, "facing" to face))
                        // 待つ間に利用者が止めた（stopCamera）。エンジンは開きかけの要求も取り消している
                        if (epoch != callEpoch || stops != cameraStops) return@withLock
                        if (on && reportedFacing == null) cameraFacing = face
                        // 止めたか確かめられずにオンの表示にしていたら、開けた時点で is_video_on = true を送る
                        if (cameraOn != on || cameraOnUnsent) { cameraOn = on; cameraOnUnsent = false; sendVideoState(current.target, session, epoch) }
                    } catch (cancel: CancellationException) {
                        // 応答の 15 秒の制限（PhoneWebView）は CancellationException の派生。エンジンの処理は続いているので、失敗として扱う
                        if (cancel !is TimeoutCancellationException) throw cancel
                        if (stops == cameraStops) cameraFailed(engine, on, sent, current.target, session, epoch)
                    } catch (_: Exception) { if (stops == cameraStops) cameraFailed(engine, on, sent, current.target, session, epoch) }
                }
            } finally {
                if (epoch == callEpoch && --cameraPending == 0) cameraBusy = false
            }
        }
    }
    /**
     * カメラの操作が失敗・タイムアウトしたとき。エンジンは前のカメラも止めている。タイムアウトでは
     * エンジンがまだカメラを開いている途中のことがあるので、オフの指示で開きかけの要求も無効にする
     * （オフはエンジンのキューを待たずに返る）。
     */
    private suspend fun cameraFailed(engine: PhoneMedia, on: Boolean, sent: Boolean, channel: String, session: String, epoch: Int) {
        if (epoch != callEpoch) return
        // 権限の拒否などでエンジンへ送る前に失敗したときは、取り消すものがない
        val stopped = !sent || stopEngineCamera(engine)
        if (epoch != callEpoch) return
        // オフにできたか確かめられないときは、オンの表示にする（撮影が続いているかもしれないので、もう一度押して
        // オフにできる。エンジンが止めれば camera_ended でオフになる）。初回の開始では is_video_on は送らない
        if (!stopped) {
            if (!cameraOn) { cameraOn = true; cameraOnUnsent = true }
            return
        }
        // SFU へ移ったために無効になった要求は、失敗として表示しない
        if (on && !sfuRoom) cameraError = true
        if (cameraOn) { cameraOn = false; sendVideoState(channel, session, epoch) }
    }
    /** エンジンのカメラを止める（開きかけの要求も無効にする）。2 回まで試し、止めた応答を受けたら true。 */
    private suspend fun stopEngineCamera(engine: PhoneMedia): Boolean {
        repeat(2) {
            try { engine.command("video.camera", obj("on" to false)); return true }
            catch (cancel: CancellationException) { if (cancel !is TimeoutCancellationException) throw cancel }
            catch (_: Exception) {}
        }
        return false
    }
    /** オン、または開始・切り替えの途中ならすぐに止める。止まっていればオンにする。 */
    fun toggleCamera() { if (cameraOn || cameraBusy) stopCamera() else setCamera(true) }
    /**
     * カメラをすぐに止める（docs/calls.md「止まる条件」）。開始・切り替えの途中でも、直列の処理を待たずに
     * エンジンへオフを送る（エンジンのオフはキューを待たず、開きかけの要求も取り消す）。止める要求は 1 件に
     * まとめ、応答を待つ間は操作中（cameraBusy）にして切り替えを受け付けない。止めた応答を受けられなければ、
     * オンの表示にする（撮影が続いているかもしれないので、もう一度押して止められる。エンジンが止めれば
     * camera_ended でオフになる）。
     */
    fun stopCamera() {
        val current = call?.takeIf { it.kind != "sip" && it.status == "active" } ?: return
        val engine = dm ?: return
        val session = sessionId ?: return
        if (cameraStopJob?.isActive == true) return
        val epoch = callEpoch
        cameraStops++
        cameraError = false
        cameraPending++; cameraBusy = true
        cameraStopJob = scope.launch {
            try {
                val stopped = stopEngineCamera(engine)
                if (epoch != callEpoch) return@launch
                if (!stopped) {
                    // 撮影が続いているかもしれないので、オンの表示にしてもう一度止められるようにする
                    if (!cameraOn) { cameraOn = true; cameraOnUnsent = true }
                    return@launch
                }
                cameraOnUnsent = false
                if (cameraOn) { cameraOn = false; sendVideoState(current.target, session, epoch) }
            } finally {
                if (epoch == callEpoch && --cameraPending == 0) cameraBusy = false
            }
        }
    }
    /** アプリがバックグラウンドに移った。Android がカメラを止めるのを待たず、こちらから止める。 */
    fun stopCameraInBackground() { if (cameraOn || cameraBusy) stopCamera() }
    /** 全画面の映像を閉じる（戻る操作・通話画面を離れたとき）。拡大はエンジンが 100% に戻す。 */
    fun exitVideoFullscreen() {
        if (!videoFullscreen) return
        videoFullscreen = false
        val engine = dm ?: return
        scope.launch {
            try { engine.command("video.fullscreen", obj("on" to false)) }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { }
        }
    }
    fun switchCamera() { if (cameraOn) setCamera(true, if (cameraFacing == "user") "environment" else "user") }
    fun clearCameraError() { cameraError = false }
    private fun cameraStopped(channel: String, session: String, epoch: Int) {
        if (epoch != callEpoch || !cameraOn) return
        cameraOnUnsent = false
        cameraOn = false
        sendVideoState(channel, session, epoch)
    }
    /**
     * 自分のミュートと映像の状態をサーバーへ送る（`POST /call/state`）。ミュートとカメラで 1 本の経路を使い、
     * 送るたびに最新の値を読む。送っている間に値が変わったら、送り終えてから最新の値を送り直す
     * （古い値の要求が新しい値を上書きしないよう、要求は重ねない）。失敗・タイムアウトでは 10 秒ごとに送り直す
     * （Web は次の heartbeat で送り直す。成功するか退出するまで続ける）。
     */
    private fun sendCallState(channel: String, session: String, epoch: Int) {
        if (callStateSending && callStateJob?.isActive == true) return
        callStateJob?.cancel()
        callStateJob = scope.launch {
            while (epoch == callEpoch) {
                val muted = call?.muted ?: false
                val video = sentVideo()
                try {
                    callStateSending = true
                    api("/api/channels/${channel.encodeURLPathPart()}/call/state", "POST",
                        obj("session_id" to session, "is_muted" to muted, "is_video_on" to video))
                } catch (cancel: CancellationException) {
                    // api() の 15 秒の制限は送り直す。通話の終了によるキャンセルはここで止める
                    if (cancel !is TimeoutCancellationException) throw cancel
                    callStateSending = false; delay(10_000); continue
                } catch (_: Exception) {
                    callStateSending = false; delay(10_000); continue
                } finally { callStateSending = false }
                if (muted == (call?.muted ?: false) && video == sentVideo()) return@launch
            }
        }
    }
    /** サーバーと相手に知らせる映像の状態。止めたか確かめられずにオンの表示にしただけなら、送らない（オフのまま）。 */
    private fun sentVideo() = cameraOn && !cameraOnUnsent
    private fun sendVideoState(channel: String, session: String, epoch: Int) {
        val value = sentVideo()
        participants = participants.map { participant ->
            if (participant.text("session_id") == session) JsonObject(participant + obj("is_video_on" to value)) else participant
        }
        sendCallState(channel, session, epoch)
    }
    /** 通信状況のシートを開いたら true、閉じたら false。開いている間だけ、音声エンジンが 2 秒ごとに統計を送る。 */
    fun watchDiagnostics(enabled: Boolean, owner: Any = this) {
        if (enabled && lifetime.isActive) diagnosticsOwners += owner else diagnosticsOwners -= owner
        val on = diagnosticsOwners.isNotEmpty()
        if (diagnosticsWatched == on) return
        diagnosticsWatched = on
        diagnosticsClock?.cancel(); diagnosticsClock = null
        if (!on) { peerStats = emptyMap(); micTrackState = null }
        else diagnosticsClock = scope.launch {
            // 統計が変わらなくても（一人で待機中など）、経過秒数は進める。
            while (true) { updateHeartbeatAge(); delay(1_000) }
        }
        dm?.let { sendDiagnosticsWatch(it, on) }
    }
    private fun updateHeartbeatAge() {
        heartbeatAgeSeconds = heartbeatOkAt?.elapsedNow()?.inWholeSeconds
    }
    private fun sendDiagnosticsWatch(engine: PhoneMedia, on: Boolean) {
        val epoch = callEpoch
        scope.launch {
            // 通信状況は補助の表示なので、送れなくても通話は続ける。
            try { if (epoch == callEpoch) engine.command("diag.watch", obj("on" to on)) }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) {}
        }
    }
    private fun updatePeerStats(payload: Row) {
        if (!diagnosticsWatched) return
        fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() }
        fun JsonObject.textOrNull(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
        val present = participants.map { it.text("session_id") }.toSet()
        peerStats = (payload["peers"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.mapNotNull { peer ->
            val id = peer.text("session_id")
            // 在室中の相手と SFU の接続だけを出す（閉じかけの接続は出さない）。
            if (id !in present && !id.startsWith("sfu-")) return@mapNotNull null
            id to CallPeerStats(
                peer.text("connection_state"), peer.text("ice_state"), peer.textOrNull("candidate_type"),
                peer.number("rtt_ms"), peer.number("loss_ratio"), peer.number("jitter_ms"),
                peer.number("inbound_kbps"), peer.number("outbound_kbps"), peer.number("outbound_loss_ratio"),
            )
        }.toMap()
        micTrackState = payload.textOrNull("mic_track_state")
        iceServerKinds = (payload["ice_server_kinds"] as? JsonArray).orEmpty()
            .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.filter { it in setOf("stun", "turn", "turns") }
    }
    private fun updateRemoteAudio(kind: String, payload: Row) {
        if (call?.let { it.kind == kind && it.status == "active" } != true) return
        val value = (payload["level"] as? JsonPrimitive)?.floatOrNull ?: return
        if (value.isFinite()) remoteAudioLevel = value.coerceIn(0f, 1f)
    }
    private fun peerCandidate(id: String) = peerCandidates.getOrPut(id) { CompletableDeferred() }
    /** 最初の相手と `connected` になった。経路の種類はエンジンの `peer_candidate` を少し待ってから足す（来なければ `unknown`）。 */
    private fun peerConnected(id: String) {
        val report = connectTimer.connected() ?: return
        val candidate = peerCandidate(id)
        scope.launch {
            val type = withTimeoutOrNull(5_000) { candidate.await() } ?: "unknown"
            sendCallConnect(report.copy(candidateType = type))
        }
    }
    /** 通話全体が、つながる前に失敗して終わる（hangup の前に呼ぶ。つながった後や送らない入室では何もしない）。 */
    private fun connectFailed() { connectTimer.failed()?.let(::sendCallConnect) }
    private fun sendCallConnect(report: CallConnectReport) {
        // 計測の送信は補助なので、失敗しても通話は続ける。
        try { reportCallConnect(report) } catch (_: Exception) {}
    }
    private fun finishCall() {
        val previous = call
        diagnosticsOwners.clear()
        diagnosticsWatched = false
        diagnosticsClock?.cancel()
        diagnosticsClock = null
        // つながる前に抜けた。失敗を先に送っていれば何もしない。
        connectTimer.abandon()?.let(::sendCallConnect)
        peerCandidates.clear()
        remoteAudioLevel = 0f
        ++callEpoch; inviteExpiry?.cancel(); inviteExpiry = null; inviteDeadline = null; invite = null; answeringInvite = null; setupExpiry?.cancel(); setupExpiry = null
        callJob?.cancel(); callJob = null; heartbeat?.cancel(); heartbeat = null
        roomConnected = false; participants = emptyList(); peerStates = emptyMap()
        peerStats = emptyMap(); micTrackState = null; iceServerKinds = emptyList(); heartbeatOkAt = null; heartbeatFailures = 0; heartbeatAgeSeconds = null
        outgoingExpiry?.cancel(); outgoingExpiry = null; outgoingDeadlines.clear()
        outgoingInvites = emptyList(); roomCapacity = 0; inviteBusy = false; inviteError = false
        callStateJob?.cancel(); callStateJob = null; callStateSending = false; cameraStopJob?.cancel(); cameraStopJob = null; cameraOnUnsent = false; cameraPending = 0
        videoQuality = "auto"
        videoAvailable = false; sfuRoom = false; cameraOn = false; cameraFacing = "user"; cameraSwitchable = true; cameraBusy = false; cameraError = false; remoteVideoTiles = 0
        videoFullscreen = false
        muteLock = Mutex(); muteMediaReady = false
        dm?.close(); dm = null; sessionId = null; call = null; busy = false; audioProcessingFailed = false; audioProcessingUnconfirmed = false
        if (previous != null) telecom.ended(previous.id)
    }
    private fun markActive() {
        val current = call?.takeUnless { it.status == "active" } ?: return
        call = current.copy(status = "active", connectedAt = heartbeatClock.markNow())
    }

    private fun initialMute(): Boolean = call?.muteRequested == true

    private fun confirmMute(payload: Row) {
        val current = call ?: return
        val muted = payload.flag("muted")
        val firstTrack = !muteMediaReady
        muteMediaReady = true
        call = current.copy(muted = muted, muteUnconfirmed = false,
            muteRequested = current.muteRequested.takeUnless { firstTrack && it == muted })
        if (!firstTrack && current.kind != "sip" && (current.muted != muted || current.muteUnconfirmed)) {
            sessionId?.let { updateMutePresence(current.target, it, callEpoch) }
        }
        if (firstTrack) call?.muteRequested?.let(::sendMute)
    }

    fun mute(value: Boolean = call?.let { it.muteUnconfirmed || !(it.muteRequested ?: it.muted) } ?: true) {
        val current = call ?: return
        if (current.muteRequested == value || (current.muteRequested == null && !current.muteUnconfirmed && current.muted == value)) return
        call = current.copy(muteRequested = value, muteFailed = false)
        if (muteMediaReady) sendMute(value)
    }

    private fun sendMute(value: Boolean) {
        val current = call ?: return
        val engine = (if (current.kind == "sip") sip else dm) ?: return
        val epoch = callEpoch
        val lock = muteLock
        scope.launch {
            lock.withLock {
                if (epoch != callEpoch || call?.muteRequested != value) return@withLock
                val acknowledged = try {
                    engine.command("mute", obj("muted" to value))
                    true
                } catch (cancel: CancellationException) {
                    if (cancel !is TimeoutCancellationException) throw cancel
                    false
                } catch (_: Exception) {
                    false
                }
                if (epoch != callEpoch) return@withLock
                if (!acknowledged) {
                    call = call?.copy(muteUnconfirmed = true)
                    try { engine.command("mute.status") }
                    catch (cancel: CancellationException) { if (cancel !is TimeoutCancellationException) throw cancel }
                    catch (_: Exception) { }
                }
                if (epoch != callEpoch) return@withLock
                val latest = call ?: return@withLock
                if (latest.muteRequested == value) {
                    call = latest.copy(muteRequested = null, muteFailed = !latest.muteUnconfirmed && latest.muted != value)
                }
            }
        }
    }

    private fun updateMutePresence(channel: String, session: String, epoch: Int) {
        val muted = call?.muted ?: return
        participants = participants.map { participant ->
            if (participant.text("session_id") == session) JsonObject(participant + obj("is_muted" to muted))
            else participant
        }
        sendCallState(channel, session, epoch)
    }
    /**
     * 音声処理の設定を変える。通話中ならマイクを取り直して反映する（busy の操作とは別に、最新の設定を順に送る）。
     * 送れなかった場合も保存した設定は残し、次の通話から使う。
     */
    fun updateAudioProcessing(next: CallAudioProcessing) {
        if (next == audioProcessing || !lifetime.isActive) return
        audioProcessing = next
        saveAudioProcessing(next)
        if (next.denoise == "deepfilter") deepFilter?.ensure()
        sendAudioProcessing(next)
    }
    /**
     * エンジンへ渡す設定。高品質は配信物を取得し終えるまで軽量で代わりをする（エンジンは取得済みのものしか読めない）。
     * 取得が終わったら、通話中なら送り直して高品質に切り替える（init の deepFilterReady の監視）。
     */
    private fun engineAudioProcessing(value: CallAudioProcessing = audioProcessing): CallAudioProcessing =
        if (value.denoise == "deepfilter" && deepFilter?.state?.status != DeepFilterStatus.Ready) value.copy(denoise = "rnnoise")
        else value
    /** 反映に失敗した設定を、もう一度エンジンへ送る。 */
    fun retryAudioProcessing() {
        if (!audioProcessingFailed || !lifetime.isActive) return
        sendAudioProcessing(audioProcessing)
    }
    private fun sendAudioProcessing(next: CallAudioProcessing) {
        // 応答前・接続待ちの変更も送る（エンジンは受けた設定を覚え、マイクの取得後に照合して取り直す）
        val current = call ?: return
        val epoch = callEpoch
        scope.launch {
            audioProcessingLock.lock()
            try {
                // 待っている間に新しい変更があれば、最新の設定だけを送る
                if (epoch != callEpoch || audioProcessing != next) return@launch
                // エンジンがまだなければ、その後の rtc.start に最新の設定が載る
                val engine = (if (current.kind == "sip") sip else dm) ?: return@launch
                var timedOut = false
                val applied = try { withTimeout(15_000) { engine.command("audio.processing", engineAudioProcessing(next).toRow()) }; true }
                catch (cancel: CancellationException) { if (cancel !is TimeoutCancellationException) throw cancel; timedOut = true; false }
                catch (_: Exception) { false }
                // 失敗しても保存した設定は残す。画面に失敗を出し、もう一度反映できるようにする。
                // 待ち時間を過ぎただけで後から反映できたときは、エンジンの denoise_status で失敗の表示を消す
                if (epoch == callEpoch && audioProcessing == next) {
                    audioProcessingFailed = !applied
                    // 待ち時間を過ぎただけなら、反映できたかは分からない（「変更前の設定で通話しています」とは言えない）
                    audioProcessingUnconfirmed = timedOut
                }
            } finally { audioProcessingLock.unlock() }
        }
    }
    private fun denoiseStatus(payload: Row) {
        denoiseStatus = payload.text("status").ifEmpty { "off" }
        // audio.processing が待ち時間を過ぎて失敗の扱いになっても、エンジンでは取り直しが続いていて、後から反映できることがある。
        // 送っているマイクが今の設定（エンジンへ送った形）で取得したものなら、失敗の表示を消す
        val used = payload["processing"] as? JsonObject ?: return
        if (CallAudioProcessing.parse(used) == engineAudioProcessing()) { audioProcessingFailed = false; audioProcessingUnconfirmed = false }
    }
    /** エンジンが反映に失敗したと知らせた（結果は分かっている）。 */
    private fun audioProcessingFailedNow() { audioProcessingFailed = true; audioProcessingUnconfirmed = false }
    fun speaker() {
        val current = call?.takeIf { it.speakerRequested == null } ?: return
        call = current.copy(speakerRequested = !current.speaker, speakerFailed = false)
        telecom.speaker(current.id, !current.speaker)
    }
    fun audioRoute(speaker: Boolean) {
        val current = call ?: return
        call = current.copy(speaker = speaker, speakerRequested = current.speakerRequested.takeUnless { it == speaker },
            speakerFailed = current.speakerFailed && current.speaker == speaker)
    }
    fun speakerRequestFailed() { call = call?.copy(speakerRequested = null, speakerFailed = true) }
    fun dtmf(tone: String) { if (call?.kind != "sip" || call?.status != "active" || !Regex("[0-9*#]").matches(tone)) return; operation(callEpoch, fatal = false) { sip?.command("phone.dtmf", obj("tone" to tone)) } }
    fun clearError() { error = false; roomFull = false }
    private fun finishFailedCall() {
        if (invite != null) finishCall() else hangup()
    }
    fun nativeFailed(id: String) {
        if (call?.id != id) return
        finishFailedCall()
        error = true
    }
    fun close() {
        finishFailedCall()
        disconnectSip()
        dmWaiting = false
        waiting(false)
        read?.cancel()
        lifetime.cancel()
        directory.clear()
    }
}
