package zoo.phone

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*
import zoo.*

@OptIn(ExperimentalCoroutinesApi::class)
class PhoneControllerTest {
    private class FakeDeepFilter : DeepFilterSource {
        override var state by mutableStateOf(DeepFilterState())
        var ensured = 0
        override fun ensure() { ensured++ }
    }
    private class Fixture(val scope: CoroutineScope, val deepFilter: DeepFilterSource? = null, val video: Boolean = false) {
        var cameraPermission = true
        private val scheduler = checkNotNull(scope.coroutineContext[TestCoroutineScheduler])
        val heartbeatSentAt = mutableListOf<Long>()
        val requests = mutableListOf<String>()
        val commands = mutableListOf<String>()
        var muteGate: CompletableDeferred<Unit>? = null
        var muteTimeout = false
        var muteStatusGate: CompletableDeferred<Unit>? = null
        val failingCommands = mutableSetOf<String>()
        /** 応答しないまま残るコマンド（待ち時間を過ぎる）。 */
        val hangingCommands = mutableSetOf<String>()
        val payloads = mutableListOf<Row>()
        val bodies = mutableMapOf<String, Row?>()
        val events = mutableMapOf<String, (String, Row) -> Unit>()
        val closed = mutableListOf<String>()
        val native = mutableListOf<String>()
        var number = 0
        var revision = "v1"
        var authorize = true
        var permissionGate: CompletableDeferred<Unit>? = null
        var audioStarts = 0
        var permission = true
        var heartbeatTimeouts = 0
        var heartbeatStatus: Int? = null
        var heartbeatDelay = 0L
        var signalTimeouts = 0
        var stateTimeouts = 0
        /** `POST /call/state` をこれが完了するまで止める。 */
        var stateGate: CompletableDeferred<Unit>? = null
        /** カメラの起動が PhoneWebView の 15 秒の制限を超える。 */
        var cameraTimeout = false
        /** true なら、カメラを止める指示（`{on: false}`）が失敗する。 */
        var cameraStopFails = false
        /** カメラの開始をこれが完了するまで止め、完了したら取り消された開始として失敗させる（エンジンと同じ）。 */
        var cameraStartGate: CompletableDeferred<Unit>? = null
        /** true なら、ゲートを開けたあとの開始は失敗せずに成功を返す（止める指示より先に開き終えた場合）。 */
        var cameraStartLateSuccess = false
        /** カメラのオフをこれが完了するまで止める。 */
        var cameraStopGate: CompletableDeferred<Unit>? = null
        var sfuTimeout = false
        var streamTimeout = false
        var phoneStreamTimeout = false
        var pendingAccept: CompletableDeferred<JsonElement>? = null
        var beforeRead: CompletableDeferred<Unit>? = null
        var directoryReply: (() -> Row)? = null
        var streamEvent: (suspend (String, Row) -> Unit)? = null
        var phoneEvent: (suspend (String, Row) -> Unit)? = null
        var pendingInviteRequest: CompletableDeferred<Unit>? = null
        var pendingAudio: CompletableDeferred<Unit>? = null
        var pendingPhoneCall: CompletableDeferred<Unit>? = null
        val phoneActions = mutableListOf<String>()
        val savedAudio = mutableListOf<CallAudioProcessing>()
        val connectReports = mutableListOf<CallConnectReport>()
        val line = obj("id" to "home", "name" to "Home", "can_connect" to true, "can_manage" to true)
        val controller = PhoneController(scope, request = { path, method, body ->
            requests.add("$method $path")
            bodies[path] = body
            when {
                path == "/api/sip/lines" -> { beforeRead?.await(); directoryReply?.invoke() ?: obj("enabled" to true, "lines" to JsonArray(listOf(line))) }
                path.endsWith("/connect") -> obj("data" to obj("revision" to revision, "session_id" to "phone-session", "peer_id" to "gateway-peer", "ice_servers" to JsonArray(emptyList())))
                path.endsWith("/authorize") -> { check(authorize); obj("data" to obj("revision" to revision)) }
                path.endsWith("/accept") -> pendingAccept?.await() ?: obj("ok" to true, "channel_id" to "dm")
                path.endsWith("/call/invites") -> {
                    pendingInviteRequest?.await()
                    obj("invites" to JsonArray(listOf(obj("id" to "invite"))))
                }
                path.endsWith("/call/heartbeat") -> {
                    heartbeatSentAt.add(scheduler.currentTime)
                    heartbeatStatus?.let { throw ApiException(it) }
                    if (heartbeatTimeouts > 0) { heartbeatTimeouts--; delay(20_000) }
                    delay(heartbeatDelay)
                    obj()
                }
                path.contains("/call/sfu/") && sfuTimeout -> { delay(20_000); obj() }
                path.endsWith("/call/signal") && signalTimeouts > 0 -> { signalTimeouts--; delay(20_000); obj() }
                path.endsWith("/call/state") && stateTimeouts > 0 -> { stateTimeouts--; delay(20_000); obj() }
                path.endsWith("/call/state") && stateGate != null -> { stateGate?.await(); obj() }
                path.endsWith("/command") -> {
                    val action = body?.text("action").orEmpty(); phoneActions.add(action)
                    if (action == "call") pendingPhoneCall?.await()
                    if (action in listOf("call", "accept")) phoneEvent?.invoke("accepted", obj())
                    if (action in listOf("hangup", "decline")) phoneEvent?.invoke("ended", obj())
                    obj("data" to obj())
                }
                else -> obj("data" to obj())
            }
        }, stream = { _, _, callback -> streamEvent = callback; if (streamTimeout) withTimeout(1) { awaitCancellation() } else awaitCancellation() }, phoneStream = { _, callback -> phoneEvent = callback; callback("registered", obj()); if (phoneStreamTimeout) withTimeout(1) { awaitCancellation() } else awaitCancellation() }, media = { kind, callback ->
            events[kind] = callback
            object : PhoneMedia {
                private var muted = false
                override suspend fun command(method: String, payload: Row) {
                    commands.add(method); payloads.add(payload)
                    if (method in failingCommands) error("$method failed")
                    if (method in hangingCommands) awaitCancellation()
                    if (method == "video.camera" && cameraTimeout && payload.flag("on")) withTimeout(15_000) { awaitCancellation() }
                    if (method == "video.camera" && payload.flag("on")) cameraStartGate?.let { it.await(); if (!cameraStartLateSuccess) error("camera request cancelled") }
                    if (method == "video.camera" && !payload.flag("on")) cameraStopGate?.await()
                    if (method == "video.camera" && !payload.flag("on") && cameraStopFails) error("camera stop failed")
                    if (method == "mute") {
                        muteGate?.await()
                        muted = payload.flag("muted")
                        if (muteTimeout) withTimeout(15_000) { awaitCancellation() }
                    }
                    if (method == "mute.status") muteStatusGate?.await()
                    if (method == "rtc.start") muted = payload.flag("muted")
                    if (method in listOf("rtc.start", "mute", "mute.status")) callback("mute_state", obj("muted" to muted))
                    if (kind == "sip" && method == "rtc.start" && payload["room_state"]?.jsonObject?.text("offerer_session_id") == payload.text("session_id")) callback("signal", obj("signal" to obj("type" to "offer", "sdp" to "v=0")))
                    if (kind == "sip" && method == "rtc.event" && payload["data"]?.jsonObject?.get("signal")?.jsonObject?.text("type") == "offer") callback("signal", obj("signal" to obj("type" to "answer", "sdp" to "v=0")))
                }
                override fun close() { closed.add(kind) }
            }
        }, telecom = object : PhoneTelecom {
            override suspend fun outgoing(call: PhoneCall) { native.add("outgoing:${call.kind}") }
            override suspend fun startAudio(id: String) { audioStarts++; pendingAudio?.await() }
            override fun incoming(call: PhoneCall) { native.add("incoming:${call.kind}") }
            override fun ended(id: String) { native.add("end:$id") }
            override fun speaker(id: String, enabled: Boolean) { native.add("speaker:$enabled") }
        }, prepare = { permissionGate?.await(); check(permission) }, waiting = { native.add("waiting:$it") }, uuid = { "id-${++number}" }, heartbeatClock = scheduler.timeSource,
            saveAudioProcessing = { savedAudio.add(it) }, deepFilter = deepFilter, reportCallConnect = { connectReports.add(it) },
            videoSupported = video, cameraSupported = video, prepareCamera = { check(cameraPermission) },
            videoLabels = { obj("you" to "自分") })
        fun invitation() = obj("id" to "invite", "channel_id" to "dm", "invitee_id" to "alice", "inviter_name" to "Bob", "status" to "pending", "expires_at" to "2030-01-01T00:00:30Z")
    }
    private fun roomWith(vararg sessions: String, mode: String = "mesh") = obj(
        "participants" to JsonArray(sessions.map { obj("session_id" to it, "user_id" to "user-$it") }),
        "max_participants" to 6, "mode" to mode)
    @Test fun callConnectReportsTheFirstPeerConnection() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        advanceTimeBy(300); runCurrent()
        // 自分（id-2）と相手 2 人
        f.streamEvent!!("room_state", roomWith("id-2", "bob", "carol"))
        runCurrent()
        advanceTimeBy(100); runCurrent()
        f.events.getValue("channel")("media_ready", obj())
        advanceTimeBy(1_400); runCurrent()
        f.events.getValue("channel")("peer_state", obj("session_id" to "bob", "state" to "connected"))
        f.events.getValue("channel")("peer_candidate", obj("session_id" to "bob", "candidate_type" to "relay"))
        // 2 人目の接続や失敗、退室は送らない（1 入室で 1 回だけ）
        f.events.getValue("channel")("peer_state", obj("session_id" to "carol", "state" to "failed"))
        runCurrent()
        f.controller.hangup()
        runCurrent()
        assertEquals(listOf(CallConnectReport("mesh", "connected", mediaMs = 400, roomStateMs = 300, connectedMs = 1_500, peers = 2, candidateType = "relay")), f.connectReports)
        assertEquals("""{"events":[{"kind":"call_connect","platform":"android","mode":"mesh","outcome":"connected","media_ms":400,"room_state_ms":300,"connected_ms":1500,"peers":2,"candidate_type":"relay"}]}""",
            f.connectReports.single().toTelemetryBody().toString())
    }
    @Test fun callConnectWithoutCandidateFallsBackToUnknown() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob"))
        runCurrent()
        f.events.getValue("channel")("peer_state", obj("session_id" to "bob", "state" to "connected"))
        runCurrent()
        assertTrue(f.connectReports.isEmpty())
        advanceTimeBy(5_001); runCurrent()
        assertEquals("unknown", f.connectReports.single().candidateType)
        assertNull(f.connectReports.single().mediaMs)
    }
    @Test fun callConnectReportsFailureAndAbandon() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob"))
        runCurrent()
        // 通話全体の失敗（エンジンの failed）で終わったら failed
        f.events.getValue("channel")("failed", obj())
        runCurrent()
        assertEquals(listOf("failed"), f.connectReports.map { it.outcome })
        assertNull(f.connectReports.single().connectedMs)
        // 次の入室で、つながる前に抜けたら abandoned
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-4", "bob"))
        runCurrent()
        f.controller.hangup()
        runCurrent()
        assertEquals(listOf("failed", "abandoned"), f.connectReports.map { it.outcome })
    }
    @Test fun callConnectIgnoresOnePeerFailure() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob", "carol"))
        runCurrent()
        // 相手 1 人の失敗では終えず、ほかの相手とつながった時間を送る
        f.events.getValue("channel")("peer_state", obj("session_id" to "bob", "state" to "failed"))
        advanceTimeBy(700); runCurrent()
        f.events.getValue("channel")("peer_state", obj("session_id" to "carol", "state" to "connected"))
        f.events.getValue("channel")("peer_candidate", obj("session_id" to "carol", "candidate_type" to "srflx"))
        runCurrent()
        val report = f.connectReports.single()
        assertEquals("connected", report.outcome)
        assertEquals(700, report.connectedMs)
        assertEquals("srflx", report.candidateType)
    }
    @Test fun callConnectSkipsAloneSfuAndEarlyLeave() = runTest {
        val f = Fixture(backgroundScope)
        // room_state の前に抜けた
        f.controller.callChannel("general", "General")
        runCurrent()
        f.controller.hangup()
        runCurrent()
        // 自分しかいない
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-4"))
        runCurrent()
        f.controller.hangup()
        runCurrent()
        // SFU の部屋
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-6", "bob", mode = "sfu"))
        runCurrent()
        f.events.getValue("channel")("peer_state", obj("session_id" to "bob", "state" to "connected"))
        advanceTimeBy(6_000); runCurrent()
        f.controller.hangup()
        runCurrent()
        assertTrue(f.connectReports.isEmpty())
        // つながる前に mode_changed で SFU へ切り替わった
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", roomWith("id-8", "bob"))
        runCurrent()
        f.streamEvent!!("mode_changed", obj("mode" to "sfu", "max_participants" to 12))
        runCurrent()
        f.events.getValue("channel")("peer_state", obj("session_id" to "bob", "state" to "connected"))
        advanceTimeBy(6_000); runCurrent()
        f.controller.hangup()
        runCurrent()
        assertTrue(f.connectReports.isEmpty())
    }
    @Test fun audioProcessingFailureIsShownAndCanBeAppliedAgain() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        // エンジンが取り直しに失敗したら、保存した設定は残して失敗を出す
        f.failingCommands += "audio.processing"
        f.controller.updateAudioProcessing(CallAudioProcessing(echoCancellation = false))
        runCurrent()
        assertTrue(f.controller.audioProcessingFailed)
        assertEquals(listOf(CallAudioProcessing(echoCancellation = false)), f.savedAudio)
        // 同じ設定をもう一度送れて、成功したら失敗の表示を消す
        f.failingCommands.clear()
        val sent = f.commands.count { it == "audio.processing" }
        f.controller.retryAudioProcessing()
        runCurrent()
        assertEquals(sent + 1, f.commands.count { it == "audio.processing" })
        assertEquals(CallAudioProcessing(echoCancellation = false), CallAudioProcessing.parse(f.payloads.last()))
        assertFalse(f.controller.audioProcessingFailed)
    }
    @Test fun audioProcessingFailureAfterMicrophoneAcquisitionCanBeAppliedAgain() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        // マイクの取得中に受けた変更は、audio.processing が先に成功を返す。取得後の取り直しの失敗はイベントで届く
        f.controller.updateAudioProcessing(CallAudioProcessing(echoCancellation = false))
        runCurrent()
        assertFalse(f.controller.audioProcessingFailed)
        f.events.getValue("channel")("audio_processing_failed", obj())
        assertTrue(f.controller.audioProcessingFailed)
        val sent = f.commands.count { it == "audio.processing" }
        f.controller.retryAudioProcessing()
        runCurrent()
        assertEquals(sent + 1, f.commands.count { it == "audio.processing" })
        assertFalse(f.controller.audioProcessingFailed)
    }
    @Test fun audioProcessingTimeoutIsUnconfirmedAndClearedWhenAppliedLater() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        f.hangingCommands += "audio.processing"
        val next = CallAudioProcessing(echoCancellation = false)
        f.controller.updateAudioProcessing(next)
        runCurrent()
        assertFalse(f.controller.audioProcessingFailed)
        // audio.processing が 15 秒以内に応答しない。反映できたかは分からない
        advanceTimeBy(15_001)
        runCurrent()
        assertTrue(f.controller.audioProcessingFailed)
        assertTrue(f.controller.audioProcessingUnconfirmed)
        // エンジンが後から今の設定で取り直せたと知らせたら、表示を消す
        f.events.getValue("channel")("denoise_status", obj("status" to "active", "processing" to next.toRow()))
        assertFalse(f.controller.audioProcessingFailed)
        assertFalse(f.controller.audioProcessingUnconfirmed)
        // エンジンが失敗を知らせたときは、結果が分かっている失敗
        f.events.getValue("channel")("audio_processing_failed", obj())
        assertTrue(f.controller.audioProcessingFailed)
        assertFalse(f.controller.audioProcessingUnconfirmed)
    }
    @Test fun lateAppliedAudioProcessingClearsTheFailure() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        val next = CallAudioProcessing(echoCancellation = false)
        f.controller.updateAudioProcessing(next)
        runCurrent()
        // audio.processing が待ち時間を過ぎて失敗の扱いになった
        f.events.getValue("channel")("audio_processing_failed", obj())
        assertTrue(f.controller.audioProcessingFailed)
        // 前の設定で取得したマイクの状態では、失敗の表示を消さない
        f.events.getValue("channel")("denoise_status", obj("status" to "active", "processing" to CallAudioProcessing().toRow()))
        assertTrue(f.controller.audioProcessingFailed)
        // 後から今の設定で取り直せたら、失敗の表示を消す
        f.events.getValue("channel")("denoise_status", obj("status" to "active", "processing" to next.toRow()))
        assertFalse(f.controller.audioProcessingFailed)
    }
    @Test fun audioProcessingChangedWhileConnectingIsUsedForTheCall() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        // 接続待ち（active になる前）に変えた設定は、その通話の rtc.start に載せる
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "off"))
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        assertEquals("rtc.start", f.commands.first())
        assertEquals(CallAudioProcessing(denoise = "off"), CallAudioProcessing.parse(f.payloads.first()["audio_processing"]?.jsonObject))
    }
    @Test fun deepFilterUsesLightUntilDownloadedThenSwitchesDuringCall() = runTest {
        val download = FakeDeepFilter()
        val f = Fixture(backgroundScope, download)
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "deepfilter"))
        // 選んだら取得を始める。保存するのは選んだ設定そのもの
        assertEquals(1, download.ensured)
        assertEquals(listOf(CallAudioProcessing(denoise = "deepfilter")), f.savedAudio)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        // 取得し終えるまでは、エンジンには軽量を渡す（エンジンは取得済みのものしか読めない）
        assertEquals("rtc.start", f.commands.first())
        assertEquals("rnnoise", CallAudioProcessing.parse(f.payloads.first()["audio_processing"]?.jsonObject).denoise)
        // 取得し終えたら、通話中のエンジンへ送り直して高品質に切り替える
        download.state = DeepFilterState(DeepFilterStatus.Ready, 1f)
        Snapshot.sendApplyNotifications()
        runCurrent()
        assertEquals("audio.processing", f.commands.last())
        assertEquals("deepfilter", CallAudioProcessing.parse(f.payloads.last()).denoise)
        // エンジンが軽量で代わりをしている理由は、状態として受け取る
        f.events.getValue("channel")("denoise_status", obj("status" to "overloaded"))
        assertEquals("overloaded", f.controller.denoiseStatus)
        f.controller.close()
    }
    @Test fun deepFilterWithoutSourceAlwaysUsesLight() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "deepfilter"))
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        assertEquals("rnnoise", CallAudioProcessing.parse(f.payloads.first()["audio_processing"]?.jsonObject).denoise)
        f.controller.close()
    }
    @Test fun audioProcessingIsSavedSentAtStartAndAppliedDuringCall() = runTest {
        val f = Fixture(backgroundScope)
        assertEquals(CallAudioProcessing(), f.controller.audioProcessing)
        // 通話の外で変えても、保存して次の通話で使う
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "off"))
        assertEquals(listOf(CallAudioProcessing(denoise = "off")), f.savedAudio)
        assertTrue(f.commands.isEmpty())
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2", "user_id" to "alice"))), "max_participants" to 6))
        runCurrent()
        assertEquals("rtc.start", f.commands.first())
        assertEquals(CallAudioProcessing(denoise = "off"), CallAudioProcessing.parse(f.payloads.first()["audio_processing"]?.jsonObject))
        // 通話中に変えると、エンジンへ送ってマイクを取り直させる
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "off", echoCancellation = false))
        runCurrent()
        assertEquals("audio.processing", f.commands.last())
        assertEquals(CallAudioProcessing(denoise = "off", echoCancellation = false), CallAudioProcessing.parse(f.payloads.last()))
        // 同じ設定なら送らない
        val sent = f.commands.size
        f.controller.updateAudioProcessing(CallAudioProcessing(denoise = "off", echoCancellation = false))
        runCurrent()
        assertEquals(sent, f.commands.size)
        f.events.getValue("channel")("denoise_status", obj("status" to "unavailable"))
        assertTrue(f.controller.denoiseUnavailable)
        f.events.getValue("channel")("denoise_status", obj("status" to "active"))
        assertFalse(f.controller.denoiseUnavailable)
        f.controller.close()
    }

    @Test fun audioProcessingParseKeepsValidFieldsAndDefaultsTheRest() {
        assertEquals(CallAudioProcessing(), CallAudioProcessing.parse(null))
        assertEquals(
            CallAudioProcessing(denoise = "rnnoise", echoCancellation = false, noiseSuppression = false, autoGainControl = false),
            CallAudioProcessing.parse(obj("denoise" to "deepfilternet", "echoCancellation" to false, "noiseSuppression" to "yes", "autoGainControl" to false)),
        )
        val value = CallAudioProcessing(denoise = "off", noiseSuppression = true)
        assertEquals(value, CallAudioProcessing.parse(value.toRow()))
    }

    @Test fun channelRoomRemainsActiveWhileAloneAndUpdatesParticipantConnection() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        assertEquals(listOf("outgoing:channel"), f.native)
        val local = obj("session_id" to "id-2", "user_id" to "alice")
        val remote = obj("session_id" to "other", "user_id" to "bob")
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(local, remote)), "max_participants" to 6))
        assertTrue(f.payloads.first().flag("keep_room_open"))
        assertTrue(f.controller.roomConnected)
        assertEquals("active", f.controller.call?.status)
        assertEquals(listOf(remote), f.controller.remoteParticipants)
        f.events.getValue("channel")("peer_state", obj("session_id" to "other", "state" to "connected"))
        assertEquals("connected", f.controller.peerStates["other"])
        f.streamEvent!!("mode_changed", obj("mode" to "sfu", "max_participants" to 50))
        assertEquals(48, f.controller.inviteSlots)
        f.events.getValue("channel")("peer_state", obj("session_id" to "other", "state" to "disconnected"))
        assertEquals("disconnected", f.controller.peerStates["other"])
        f.streamEvent!!("participant_left", obj("session_id" to "other"))
        advanceTimeBy(46_000); runCurrent()
        assertTrue(f.controller.remoteParticipants.isEmpty())
        assertTrue(f.controller.peerStates.isEmpty())
        assertEquals("active", f.controller.call?.status)
        assertEquals(49, f.controller.inviteSlots)
        f.controller.hangup()
        runCurrent()
        assertTrue("POST /api/channels/general/call/leave" in f.requests)
        assertFalse(f.controller.roomConnected)
        f.controller.close()
    }

    @Test fun cameraIsSentThroughTheEngineThenTheStateAndStopsInSfuRooms() = runTest {
        val f = Fixture(backgroundScope, video = true)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2"), obj("session_id" to "other"))), "max_participants" to 6, "mode" to "mesh"))
        runCurrent()
        // 申告と同じ値をエンジンに渡す
        assertTrue(f.payloads.first().flag("video"))
        assertEquals("自分", f.payloads.first()["video_labels"]?.jsonObject?.text("you"))
        // エンジンの検査が通るまでは、カメラを使わない
        f.controller.toggleCamera(); runCurrent()
        assertFalse("video.camera" in f.commands)
        f.events.getValue("channel")("video_available", obj("available" to true))
        f.controller.toggleCamera(); runCurrent()
        assertEquals(obj("on" to true, "facing" to "user"), f.payloads[f.commands.lastIndexOf("video.camera")])
        assertTrue(f.controller.cameraOn)
        assertTrue(f.controller.videoVisible)
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to true), f.bodies["/api/channels/general/call/state"])
        f.controller.switchCamera(); runCurrent()
        assertEquals(obj("on" to true, "facing" to "environment"), f.payloads[f.commands.lastIndexOf("video.camera")])
        assertEquals("environment", f.controller.cameraFacing)
        // エンジンが実際の向きを報告したら、次の切り替えはその反対を要求する（背面だけの端末など）
        f.events.getValue("channel")("camera_facing", obj("facing" to "user"))
        assertEquals("user", f.controller.cameraFacing)
        f.controller.switchCamera(); runCurrent()
        assertEquals(obj("on" to true, "facing" to "environment"), f.payloads[f.commands.lastIndexOf("video.camera")])
        f.events.getValue("channel")("video_tiles", obj("remote" to 1, "local" to true))
        assertEquals(1, f.controller.remoteVideoTiles)
        // タイルの全画面はエンジンが知らせ、戻る操作ではエンジンに閉じるよう頼む
        f.events.getValue("channel")("video_fullscreen", obj("on" to true))
        assertTrue(f.controller.videoFullscreen)
        f.controller.exitVideoFullscreen(); runCurrent()
        assertFalse(f.controller.videoFullscreen)
        assertEquals(obj("on" to false), f.payloads[f.commands.lastIndexOf("video.fullscreen")])
        f.events.getValue("channel")("video_fullscreen", obj("on" to true))
        f.controller.changeVideoQuality("voice"); runCurrent()
        assertEquals(obj("mode" to "voice"), f.payloads[f.commands.lastIndexOf("video.quality")])
        assertEquals("voice", f.controller.videoQuality)
        // SFU の部屋では映像を送らない
        f.streamEvent!!("mode_changed", obj("mode" to "sfu", "max_participants" to 50)); runCurrent()
        assertFalse(f.controller.cameraOn)
        assertTrue(f.controller.sfuRoom)
        val sent = f.commands.count { it == "video.camera" }
        f.controller.toggleCamera(); runCurrent()
        assertEquals(sent, f.commands.count { it == "video.camera" })
        f.controller.hangup(); runCurrent()
        assertFalse(f.controller.videoAvailable)
        assertEquals("auto", f.controller.videoQuality)
        assertEquals(0, f.controller.remoteVideoTiles)
        f.controller.close()
    }

    @Test fun cameraFailureIsShownAndTheStateIsTurnedOffWhenTheEngineStopsIt() = runTest {
        val f = Fixture(backgroundScope, video = true)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2"))), "max_participants" to 6))
        runCurrent()
        f.events.getValue("channel")("video_available", obj("available" to true))
        // 権限を拒否した
        f.cameraPermission = false
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraError)
        assertFalse(f.controller.cameraOn)
        assertFalse("video.camera" in f.commands)
        assertFalse(f.controller.cameraBusy)
        f.controller.clearCameraError()
        f.cameraPermission = true
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraOn)
        // 自分の映像の右上の切り替えボタン（エンジンが描く）から頼まれたら、反対の向きで開き直す
        val facing = f.controller.cameraFacing
        val requested = if (facing == "user") "environment" else "user"
        f.events.getValue("channel")("camera_switch_request", obj()); runCurrent()
        // 切り替えに失敗して前のカメラに戻したら、エンジンが知らせる（通話のメニューの切り替えを消す）
        assertTrue(f.controller.cameraSwitchable)
        f.events.getValue("channel")("camera_switchable", obj("switchable" to false))
        assertFalse(f.controller.cameraSwitchable)
        assertEquals(obj("on" to true, "facing" to requested), f.payloads[f.commands.lastIndexOf("video.camera")])
        assertEquals(requested, f.controller.cameraFacing)
        // オフにできたか確かめられないときは、オンの表示のまま（もう一度押せる）
        f.failingCommands.add("video.camera")
        val stops = f.commands.count { it == "video.camera" }
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraOn)
        assertFalse(f.controller.cameraError)
        assertEquals(stops + 2, f.commands.count { it == "video.camera" })
        f.failingCommands.remove("video.camera")
        // 権限の取り消しなどで、エンジンがカメラを止めた
        f.events.getValue("channel")("camera_ended", obj()); runCurrent()
        assertFalse(f.controller.cameraOn)
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to false), f.bodies["/api/channels/general/call/state"])
        // 映像に対応しない端末では、申告しない値をエンジンに渡す
        f.controller.hangup(); runCurrent()
        f.controller.close()
        val plain = Fixture(backgroundScope)
        plain.controller.callChannel("general", "General"); runCurrent()
        plain.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2"))), "max_participants" to 6)); runCurrent()
        assertFalse(plain.payloads.first().flag("video"))
        plain.controller.close()
    }

    @Test fun cameraTimeoutStopsTheEngineRequestAndStateTimeoutsAreRetried() = runTest {
        val f = Fixture(backgroundScope, video = true)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2"))), "max_participants" to 6))
        runCurrent()
        f.events.getValue("channel")("video_available", obj("available" to true))
        // 応答がタイムアウトしても、エンジンは開きかけのカメラを続けているので、オフの指示で無効にする
        f.cameraTimeout = true
        f.controller.toggleCamera(); advanceTimeBy(16_000); runCurrent()
        assertEquals(obj("on" to false), f.payloads[f.commands.lastIndexOf("video.camera")])
        assertFalse(f.controller.cameraOn)
        assertTrue(f.controller.cameraError)
        assertFalse(f.controller.cameraBusy)
        // 状態の送信がタイムアウトしたら、ミュートの状態を含めて送り直す
        f.cameraTimeout = false
        f.controller.clearCameraError()
        f.stateTimeouts = 1
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraOn)
        advanceTimeBy(15_500); runCurrent()
        val before = f.requests.count { it == "POST /api/channels/general/call/state" }
        advanceTimeBy(10_500); runCurrent()
        assertEquals(before + 1, f.requests.count { it == "POST /api/channels/general/call/state" })
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to true), f.bodies["/api/channels/general/call/state"])
        // カメラの状態を送っている間にミュートしても、要求を重ねず、送り終えてから最新の値を送る
        val gate = CompletableDeferred<Unit>()
        f.stateGate = gate
        f.controller.toggleCamera(); runCurrent()
        val sending = f.requests.count { it == "POST /api/channels/general/call/state" }
        f.controller.mute(true); runCurrent()
        assertEquals(sending, f.requests.count { it == "POST /api/channels/general/call/state" })
        f.stateGate = null; gate.complete(Unit); runCurrent()
        assertEquals(sending + 1, f.requests.count { it == "POST /api/channels/general/call/state" })
        assertEquals(obj("session_id" to "id-2", "is_muted" to true, "is_video_on" to false), f.bodies["/api/channels/general/call/state"])
        // 初回の開始がタイムアウトし、止めたことも確かめられなければ、オンの表示にしてもう一度止められるようにする
        f.cameraTimeout = true; f.cameraStopFails = true
        val posts = f.requests.count { it == "POST /api/channels/general/call/state" }
        f.controller.toggleCamera(); advanceTimeBy(16_000); runCurrent()
        assertTrue(f.controller.cameraOn)
        assertFalse(f.controller.cameraBusy)
        assertEquals(posts, f.requests.count { it == "POST /api/channels/general/call/state" })
        // ミュートの送信でも、確かめていない is_video_on = true は送らない
        f.controller.mute(false); runCurrent()
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to false), f.bodies["/api/channels/general/call/state"])
        // 次に押すと、開始ではなく停止をもう一度試す
        f.cameraTimeout = false; f.cameraStopFails = false
        f.controller.toggleCamera(); runCurrent()
        assertEquals(obj("on" to false), f.payloads[f.commands.lastIndexOf("video.camera")])
        assertFalse(f.controller.cameraOn)
        f.controller.hangup(); runCurrent()
        f.controller.close()
    }

    @Test fun cameraCanBeStoppedWhileStartingAndInTheBackground() = runTest {
        val f = Fixture(backgroundScope, video = true)
        f.controller.callChannel("general", "General")
        runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(obj("session_id" to "id-2"))), "max_participants" to 6))
        runCurrent()
        f.events.getValue("channel")("video_available", obj("available" to true))
        // 開始の途中で止めると、オフをすぐ送り、取り消した開始の応答でオンに戻さない
        val gate = CompletableDeferred<Unit>()
        f.cameraStartGate = gate
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraBusy)
        f.controller.toggleCamera(); runCurrent()
        assertEquals(obj("on" to false), f.payloads[f.commands.lastIndexOf("video.camera")])
        f.cameraStartGate = null; gate.complete(Unit); runCurrent()
        assertFalse(f.controller.cameraOn)
        assertFalse(f.controller.cameraError)
        assertFalse(f.controller.cameraBusy)
        // 取り消した開始の応答が遅れて成功しても、オンに戻さず、is_video_on=true も送らない
        val late = CompletableDeferred<Unit>()
        f.cameraStartGate = late; f.cameraStartLateSuccess = true
        f.controller.toggleCamera(); runCurrent()
        f.controller.toggleCamera(); runCurrent()
        val posts = f.requests.count { it == "POST /api/channels/general/call/state" }
        f.cameraStartGate = null; late.complete(Unit); runCurrent()
        f.cameraStartLateSuccess = false
        assertFalse(f.controller.cameraOn)
        assertEquals(posts, f.requests.count { it == "POST /api/channels/general/call/state" })
        // 開始の途中で止めた要求が届かなければ、撮影が続いているかもしれないのでオンの表示にする（もう一度押せる）
        val gate2 = CompletableDeferred<Unit>()
        f.cameraStartGate = gate2
        f.controller.toggleCamera(); runCurrent()
        f.failingCommands.add("video.camera")
        f.controller.toggleCamera(); runCurrent()
        f.failingCommands.remove("video.camera")
        f.cameraStartGate = null; gate2.complete(Unit); runCurrent()
        assertTrue(f.controller.cameraOn)
        assertFalse(f.controller.cameraBusy)
        // そのあと切り替えて開けたら、まだ送っていない is_video_on = true を送る
        f.controller.switchCamera(); runCurrent()
        assertTrue(f.controller.cameraOn)
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to true), f.bodies["/api/channels/general/call/state"])
        // 止める応答を待つ間は操作中（切り替えを受け付けない）で、重ねて押しても要求は 1 件
        val stopGate = CompletableDeferred<Unit>()
        f.cameraStopGate = stopGate
        val before = f.commands.count { it == "video.camera" }
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraBusy)
        f.controller.toggleCamera(); runCurrent()
        assertEquals(before + 1, f.commands.count { it == "video.camera" })
        f.cameraStopGate = null; stopGate.complete(Unit); runCurrent()
        assertFalse(f.controller.cameraOn)
        assertFalse(f.controller.cameraBusy)
        // バックグラウンドに移ったら止める
        f.controller.toggleCamera(); runCurrent()
        assertTrue(f.controller.cameraOn)
        f.controller.stopCameraInBackground(); runCurrent()
        assertFalse(f.controller.cameraOn)
        assertEquals(obj("session_id" to "id-2", "is_muted" to false, "is_video_on" to false), f.bodies["/api/channels/general/call/state"])
        f.controller.hangup(); runCurrent()
        f.controller.close()
    }

    @Test fun diagnosticsAreCollectedOnlyWhileWatchedAndKeepOnlyPresentPeers() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        val local = obj("session_id" to "id-2", "user_id" to "alice")
        val remote = obj("session_id" to "other", "user_id" to "bob")
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(local, remote))))
        runCurrent()
        fun peer(id: String) = obj("session_id" to id, "connection_state" to "connected", "ice_state" to "connected",
            "candidate_type" to "relay", "rtt_ms" to 182.0, "loss_ratio" to .012, "jitter_ms" to 9.4,
            "inbound_kbps" to 32.0, "outbound_kbps" to JsonNull)
        val stats = obj("peers" to JsonArray(listOf(peer("other"), peer("left"), peer("sfu-0"))),
            "mic_track_state" to "live", "ice_server_kinds" to JsonArray(listOf(JsonPrimitive("stun"), JsonPrimitive("turn"), JsonPrimitive("bogus"))))
        // 開いていないときに届いた統計は捨てる。
        f.events.getValue("channel")("peer_stats", stats)
        assertTrue(f.controller.peerStats.isEmpty())
        f.controller.watchDiagnostics(true)
        runCurrent()
        assertEquals(obj("on" to true), f.payloads[f.commands.lastIndexOf("diag.watch")])
        f.events.getValue("channel")("peer_stats", stats)
        assertEquals(setOf("other", "sfu-0"), f.controller.peerStats.keys)
        assertEquals(CallPeerStats("connected", "connected", "relay", 182.0, .012, 9.4, 32.0, null), f.controller.peerStats["other"])
        assertEquals("live", f.controller.micTrackState)
        assertEquals(listOf("stun", "turn"), f.controller.iceServerKinds)
        f.controller.watchDiagnostics(false)
        runCurrent()
        assertEquals(obj("on" to false), f.payloads[f.commands.lastIndexOf("diag.watch")])
        assertTrue(f.controller.peerStats.isEmpty())
        // heartbeat の失敗を数え、再試行で成功したら 0 に戻す（Web・iOS と同じ連続の失敗回数）。
        assertEquals(null, f.controller.heartbeatOkAt)
        f.heartbeatTimeouts = 1
        advanceTimeBy(10_001 + 15_000); runCurrent()
        assertEquals(null, f.controller.heartbeatOkAt)
        assertEquals(1, f.controller.heartbeatFailures)
        advanceTimeBy(1_001); runCurrent()
        assertTrue(f.controller.heartbeatOkAt != null)
        assertEquals(0, f.controller.heartbeatFailures)
        assertEquals(0L, f.controller.heartbeatAgeSeconds)
        // 開いている間は、統計が届かなくても経過秒数を進める。
        f.controller.watchDiagnostics(true)
        advanceTimeBy(3_001); runCurrent()
        assertEquals(3L, f.controller.heartbeatAgeSeconds)
        f.controller.watchDiagnostics(false)
        advanceTimeBy(2_000); runCurrent()
        assertEquals(3L, f.controller.heartbeatAgeSeconds)
        f.controller.hangup()
        runCurrent()
        assertEquals(null, f.controller.heartbeatOkAt)
        assertEquals(null, f.controller.heartbeatAgeSeconds)
        f.controller.close()
    }

    @Test fun outgoingInvitesUseReceiptTimeAndDoNotBlockMicrophoneControls() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callChannel("general", "General")
        runCurrent()
        val self = obj("session_id" to "id-2", "user_id" to "alice", "is_muted" to false)
        f.streamEvent!!("room_state", obj("participants" to JsonArray(listOf(self))))
        val request = CompletableDeferred<Unit>()
        f.pendingInviteRequest = request
        f.controller.inviteToChannelCall("bob")
        f.controller.inviteToChannelCall("carol")
        runCurrent()
        assertTrue(f.controller.inviteBusy)
        assertEquals(1, f.requests.count { it.endsWith("/call/invites") })
        f.controller.mute(true)
        runCurrent()
        assertTrue(f.controller.call?.muted == true)
        assertTrue(f.controller.participants.single().flag("is_muted"))
        assertTrue(f.controller.inviteBusy)
        request.complete(Unit)
        runCurrent()

        val invite = JsonObject(f.invitation() + obj(
            "inviter_id" to "alice", "invitee_id" to "bob", "channel_id" to "general",
            "created_at" to "2030-01-01T00:00:00Z",
        ))
        val clockAhead = 1893456060000L
        f.controller.invites(listOf(invite), "alice", clockAhead)
        assertEquals(listOf(invite), f.controller.outgoingInvites)
        f.controller.cancelChannelInvite("invite")
        runCurrent()
        assertTrue("POST /api/call-invites/invite/cancel" in f.requests)
        advanceTimeBy(20_000)
        f.controller.invites(listOf(invite), "alice", clockAhead + 20_000)
        advanceTimeBy(10_001)
        runCurrent()
        assertTrue(f.controller.outgoingInvites.isEmpty())
        f.controller.close()
    }

    @Test fun channelInvitationIsAnsweredThroughTheExistingTelecomAndAcceptFlow() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.startDmWaiting()
        f.controller.invites(listOf(JsonObject(f.invitation() + obj(
            "call_kind" to "channel", "channel_id" to "general", "channel_label" to "General",
        ))), "alice", 1893456000000)
        assertEquals("incoming:channel", f.native.last())
        assertEquals("Bob · #General", f.controller.call?.presentationLabel)
        assertNull(f.streamEvent)
        f.pendingAccept = CompletableDeferred()
        f.controller.answer()
        runCurrent()
        assertTrue("POST /api/call-invites/invite/accept" in f.requests)
        f.controller.mute(true)
        f.pendingAccept!!.complete(obj("ok" to true, "channel_id" to "general")); runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2")); runCurrent()
        assertEquals(true, f.controller.call?.muted)
        assertEquals("General", f.controller.call?.label)
        f.controller.close()
    }

    @Test fun registrationDoesNotPlaceANativeCallAndExplicitDialRechecksMembership() = runTest {
        val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        assertEquals("ready", f.controller.registration.status); assertFalse(f.controller.lines.toString().contains("dummy"))
        assertTrue(f.native.isEmpty()); assertTrue(f.events.isEmpty()); f.controller.dialSip("101"); runCurrent()
        assertEquals(listOf("outgoing:sip"), f.native); assertTrue(f.requests.any { it.endsWith("/authorize") }); assertEquals("rtc.start", f.commands.last())
        f.events.getValue("sip")("connected", obj()); assertEquals("active", f.controller.call?.status)
        f.controller.hangup(); runCurrent(); assertNull(f.controller.call); assertEquals("ready", f.controller.registration.status)
        f.controller.close()
    }
    @Test fun sipIncomingWaitsForExplicitAnswerAndChecksAuthorizationAgain() = runTest {
        for (allowed in listOf(true, false)) {
            val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
            f.phoneEvent!!("incoming", obj("signal" to obj("type" to "offer", "sdp" to "v=0"))); runCurrent()
            assertEquals("incoming:sip", f.native.last()); assertEquals("incoming", f.controller.call?.status)
            assertFalse("accept" in f.phoneActions)
            f.authorize = allowed; f.controller.answer(); runCurrent()
            if (allowed) { assertTrue("accept" in f.phoneActions); assertEquals("connecting", f.controller.call?.status) }
            else { assertFalse("accept" in f.phoneActions); assertNull(f.controller.call); assertTrue(f.controller.error) }
            f.controller.close()
        }
    }
    @Test fun rejectedAuthorizationOrChangedSettingsNeverReachTelecom() = runTest {
        for (changed in listOf(false, true)) {
            val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
            if (changed) f.revision = "v2" else f.authorize = false
            f.controller.dialSip("101"); runCurrent()
            assertFalse("outgoing:sip" in f.native); assertFalse("call" in f.phoneActions); assertTrue(f.controller.error); assertNull(f.controller.call)
            f.controller.close()
        }
    }
    @Test fun permissionsAreRequiredBeforeCreatingAMediaEngine() = runTest {
        val f = Fixture(backgroundScope); f.permission = false; f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        assertTrue(f.events.isEmpty()); assertEquals("offline", f.controller.registration.status); assertEquals("home", f.controller.sipConnectionError)
        f.controller.close()
    }
    @Test fun nativeIncomingFailureDoesNotDeclineTheInviteForOtherDevices() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.startDmWaiting()
        f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
        val call = assertNotNull(f.controller.call)
        f.controller.nativeFailed(call.id)
        runCurrent()

        assertNull(f.controller.call)
        assertTrue(f.controller.error)
        assertTrue(f.requests.none { it.endsWith("/decline") })
        assertEquals(listOf("waiting:true", "incoming:dm", "end:${call.id}"), f.native)
    }

    @Test fun aBusyDeviceDoesNotDeclineTheInviteForOtherDevices() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.startDmWaiting()
        f.controller.callDm("other-dm", "Carol")
        f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
        runCurrent()

        assertEquals("other-dm", f.controller.call?.target)
        assertTrue(f.requests.none { it.endsWith("/decline") })
    }

    @Test fun inviteRemovalDuringAcceptDoesNotCancelTheAcceptedCall() = runTest {
        val f = Fixture(backgroundScope)
        f.permission = false
        f.controller.startDmWaiting()
        f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
        assertEquals("incoming:dm", f.native.last()); assertTrue(f.commands.isEmpty())
        f.permission = true
        f.pendingAccept = CompletableDeferred(); f.controller.answer(); runCurrent()
        f.controller.invites(emptyList(), "alice", 1893456000100)
        f.controller.mute(true)
        assertNotNull(f.controller.call)
        f.pendingAccept!!.complete(obj("ok" to true, "channel_id" to "dm")); runCurrent()
        assertEquals("connecting", f.controller.call?.status); assertNotNull(f.streamEvent)
        f.streamEvent!!("room_state", obj("ice_servers" to JsonArray(emptyList()))); runCurrent()
        assertTrue(f.payloads[f.commands.indexOf("rtc.start")].flag("muted"))
        f.events.getValue("dm")("connected", obj()); assertEquals("active", f.controller.call?.status)
        f.controller.close(); runCurrent(); assertNull(f.controller.call); assertTrue("dm" in f.closed)
    }
    @Test fun unsuccessfulOrMismatchedInviteAcceptanceDoesNotJoinDm() = runTest {
        val responses = listOf(
            Result.success(obj("data" to obj("channel_id" to "dm"))),
            Result.success(obj("ok" to false, "channel_id" to "dm")),
            Result.success(obj("ok" to true, "channel_id" to "other-dm")),
            Result.success(obj("ok" to true)),
            Result.failure(ApiException(404)),
            Result.failure(ApiException(409)),
        )
        for (response in responses) {
            val f = Fixture(backgroundScope)
            f.controller.startDmWaiting()
            f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
            val accept = CompletableDeferred<JsonElement>()
            response.fold({ accept.complete(it) }, { accept.completeExceptionally(it) })
            f.pendingAccept = accept

            f.controller.answer()
            runCurrent()

            assertTrue(f.requests.contains("POST /api/call-invites/invite/accept"))
            assertNull(f.streamEvent)
            assertNull(f.controller.call)
            assertTrue(f.controller.error)
            f.controller.close()
        }
    }

    @Test fun preferredInviteWaitsWhileAnUnrelatedInviteSyncsFirst() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.startDmWaiting()
        val first = f.invitation()
        val selected = obj("id" to "selected", "channel_id" to "selected-dm",
            "invitee_id" to "alice", "inviter_name" to "Carol", "status" to "pending",
            "expires_at" to "2030-01-01T00:00:30Z")
        f.controller.invites(listOf(first), "alice", 1893456000000, preferredInviteId = "selected")
        assertNull(f.controller.call)
        f.controller.invites(listOf(first, selected), "alice", 1893456000000, preferredInviteId = "selected")
        assertEquals("selected-dm", f.controller.call?.target)
        f.controller.close()
    }

    @Test fun expiredForeignAndDuplicateInvitesNeverCreateAdditionalNativeCalls() = runTest {
        val f = Fixture(backgroundScope); f.controller.startDmWaiting(); runCurrent()
        f.controller.invites(listOf(f.invitation()), "bob", 1893456000000); assertNull(f.controller.call)
        f.controller.invites(listOf(f.invitation()), "alice", 1893456040000); assertNull(f.controller.call)
        repeat(2) { f.controller.invites(listOf(f.invitation()), "alice", 1893456000000) }
        assertEquals(1, f.native.count { it == "incoming:dm" })
        advanceTimeBy(30_001); runCurrent(); assertNull(f.controller.call)
        f.controller.close()
    }
    @Test fun endingTheSessionDropsLateDirectoryAndMediaCallbacks() = runTest {
        val f = Fixture(backgroundScope); f.beforeRead = CompletableDeferred(); f.controller.refresh(); runCurrent()
        f.controller.close(); f.beforeRead!!.complete(Unit); runCurrent()
        assertTrue(f.controller.lines.isEmpty()); assertFalse(f.controller.loaded)
        f.controller.connectSip("home"); runCurrent(); assertTrue(f.events.isEmpty())
    }
    @Test fun dmOutgoingReservesTelecomBeforeJoiningAndTimesOutWhenUnanswered() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        assertEquals(listOf("outgoing:dm"), f.native); assertNotNull(f.streamEvent); assertTrue(f.commands.isEmpty())
        advanceTimeBy(45_001); runCurrent(); assertNull(f.controller.call)
        assertTrue(f.requests.any { it.endsWith("/call/leave") }); f.controller.close()
    }
    @Test fun outgoingDmDoesNotJoinUntilNativeAudioIsReady() = runTest {
        val f = Fixture(backgroundScope)
        val ready = CompletableDeferred<Unit>()
        f.pendingAudio = ready
        f.controller.callDm("dm", "Bob"); runCurrent()
        assertEquals(listOf("outgoing:dm"), f.native)
        assertNull(f.streamEvent)
        ready.complete(Unit); runCurrent()
        assertNotNull(f.streamEvent)
    }

    @Test fun cancelledOrExpiredInviteDuringPermissionCannotStartAudioOrAnswerNextInvite() = runTest {
        for (expired in listOf(false, true)) {
            val f = Fixture(backgroundScope)
            val gate = CompletableDeferred<Unit>()
            f.permissionGate = gate
            f.controller.startDmWaiting()
            f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
            f.controller.answer(); runCurrent()
            if (expired) advanceTimeBy(30_001) else f.controller.invites(emptyList(), "alice", 1893456001000)
            runCurrent()
            assertNull(f.controller.call)
            val second = JsonObject(f.invitation() + ("id" to JsonPrimitive("next")))
            f.controller.invites(listOf(second), "alice", 1893456000000)
            gate.complete(Unit); runCurrent()
            assertEquals("next", f.controller.ringingInviteId)
            assertEquals(0, f.audioStarts)
            assertFalse(f.requests.any { it.endsWith("/accept") })
            f.controller.close()
        }
    }

    @Test fun outgoingDmKeepsAudioControlsFromBeforeMediaStartsThroughConnect() = runTest {
        val f = Fixture(backgroundScope)
        f.pendingAudio = CompletableDeferred()
        f.controller.callDm("dm", "Bob"); runCurrent()
        assertEquals("dialing", f.controller.call?.status)
        f.controller.mute()
        f.controller.speaker()
        assertEquals("speaker:true", f.native.last())
        f.controller.audioRoute(true) // Telecom confirms the new route.
        f.pendingAudio!!.complete(Unit); runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob")); runCurrent()
        assertTrue(f.payloads[f.commands.indexOf("rtc.start")].flag("muted"))
        assertEquals(true, f.bodies["/api/channels/dm/call/state"]?.flag("is_muted"))
        f.events.getValue("dm")("connected", obj())
        val call = assertNotNull(f.controller.call)
        assertEquals("active", call.status)
        assertTrue(call.muted)
        assertTrue(call.speaker)
        assertNotNull(call.connectedAt)
        f.controller.close()
    }

    @Test fun outgoingSipChangesMuteOnTheMediaBeforeTheCalleeAnswers() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.refresh(); runCurrent()
        f.controller.connectSip("home"); runCurrent()
        val ringing = CompletableDeferred<Unit>()
        f.pendingPhoneCall = ringing
        f.controller.dialSip("123"); runCurrent()
        assertEquals("dialing", f.controller.call?.status)
        f.controller.mute(); runCurrent()
        assertTrue(f.payloads[f.commands.lastIndexOf("mute")].flag("muted"))
        f.events.getValue("sip")("connected", obj())
        assertEquals("dialing", f.controller.call?.status)
        ringing.complete(Unit); runCurrent()
        assertEquals("active", f.controller.call?.status)
        assertEquals(true, f.controller.call?.muted)
        f.controller.close()
    }

    @Test fun delayedMuteStaysPendingAndTimeoutQueriesTheActualTrack() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob")); runCurrent()
        val apply = CompletableDeferred<Unit>()
        val query = CompletableDeferred<Unit>()
        f.muteGate = apply
        f.muteStatusGate = query
        f.muteTimeout = true
        f.controller.mute(true); runCurrent()
        assertEquals(true, f.controller.call?.muteRequested)
        assertEquals(false, f.controller.call?.muted)
        apply.complete(Unit); runCurrent()
        advanceTimeBy(15_001); runCurrent()
        assertEquals("mute.status", f.commands.last())
        assertEquals(true, f.controller.call?.muteUnconfirmed)
        query.complete(Unit); runCurrent()
        assertEquals(true, f.controller.call?.muted)
        assertNull(f.controller.call?.muteRequested)
        assertEquals(false, f.controller.call?.muteUnconfirmed)
        f.controller.close()
    }

    @Test fun failedUnmuteAfterLeavingFullscreenKeepsTheConfirmedMute() = runTest {
        val f = Fixture(backgroundScope)
        f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", roomWith("id-2", "bob")); runCurrent()
        f.controller.mute(true); runCurrent()
        f.events.getValue("dm")("video_fullscreen", obj("on" to true))
        f.controller.exitVideoFullscreen(); runCurrent()
        f.failingCommands += "mute"
        f.controller.mute(false); runCurrent()
        assertFalse(f.controller.videoFullscreen)
        assertEquals(true, f.controller.call?.muted)
        assertEquals(true, f.controller.call?.muteFailed)
        f.controller.hangup(); runCurrent()
        f.controller.callDm("dm", "Bob"); runCurrent()
        assertEquals(false, f.controller.call?.muted)
        assertNull(f.controller.call?.muteRequested)
        f.controller.close()
    }

    @Test fun waitingForVideoQualityDoesNotBlockMute() = runTest {
        val f = Fixture(backgroundScope, video = true)
        f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); runCurrent()
        f.events.getValue("dm")("connected", obj())
        f.events.getValue("dm")("video_available", obj("available" to true))
        f.hangingCommands.add("video.quality")
        f.controller.changeVideoQuality("voice"); runCurrent()
        assertTrue("video.quality" in f.commands)
        f.controller.mute(true); runCurrent()
        assertTrue("mute" in f.commands)
        assertEquals(true, f.controller.call?.muted)
        f.controller.close()
    }

    @Test fun failedAudioStartupDoesNotAcceptIncomingInvite() = runTest {
        val f = Fixture(backgroundScope)
        val ready = CompletableDeferred<Unit>()
        f.pendingAudio = ready
        f.controller.startDmWaiting(); runCurrent()
        f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
        f.controller.answer(); runCurrent()
        assertFalse(f.requests.any { it.endsWith("/accept") })
        ready.completeExceptionally(IllegalStateException("Foreground microphone unavailable")); runCurrent()
        assertFalse(f.requests.any { it.endsWith("/accept") })
        assertTrue(f.requests.none { it.endsWith("/decline") })
        assertNull(f.controller.call)
        assertTrue(f.controller.error)
    }

    @Test fun sfuRequestsAreRelayedOnlyForAllowedOperationsWithTheCallSession() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(emptyList()))); runCurrent()
        // The engine cannot pick another session or call an arbitrary API.
        f.events["dm"]!!("sfu_request", obj("id" to 1, "op" to "join", "body" to obj("cloudflare_only" to true, "session_id" to "someone-else"))); runCurrent()
        val joinBody = f.bodies["/api/channels/dm/call/sfu/join"]
        // The call id takes id-1; the call session is id-2.
        assertEquals("id-2", joinBody?.text("session_id"))
        assertEquals(true, joinBody?.flag("cloudflare_only"))
        assertEquals("rtc.sfu.reply", f.commands.last())
        assertEquals(true, f.payloads.last().flag("ok"))
        f.events["dm"]!!("sfu_request", obj("id" to 2, "op" to "../../admin", "body" to obj())); runCurrent()
        assertFalse(f.requests.any { it.contains("admin") })
        assertEquals(false, f.payloads.last().flag("ok"))
        f.controller.close()
    }
    @Test fun timedOutSfuRequestsAreRepliedAsFailures() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj("participants" to JsonArray(emptyList()))); runCurrent()
        f.sfuTimeout = true
        f.events["dm"]!!("sfu_request", obj("id" to 3, "op" to "cf/pull", "body" to obj("track_ids" to JsonArray(emptyList())))); runCurrent()
        assertNotEquals("rtc.sfu.reply", f.commands.last())
        advanceTimeBy(15_001); runCurrent()
        assertEquals("rtc.sfu.reply", f.commands.last())
        assertEquals(false, f.payloads.last().flag("ok"))
        // 要求の失敗だけで、通話は続く。
        assertNotNull(f.controller.call)
        f.controller.close()
    }
    @Test fun earlySignalsAreBufferedUntilTheInitialRoomState() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("signal", obj("from_session_id" to "remote", "signal" to obj("type" to "offer"))); runCurrent()
        assertTrue(f.commands.isEmpty())
        f.streamEvent!!("room_state", obj("participants" to JsonArray(emptyList()))); runCurrent()
        assertEquals(listOf("rtc.start", "rtc.event", "rtc.event"), f.commands)
        f.controller.close()
    }
    @Test fun unconfirmedSipDirectoryPreservesLinesButRevocationOrConfirmedEmptyDisconnects() = runTest {
        for (deny in listOf(true, false)) {
            val f = Fixture(backgroundScope)
            val phone = f.controller
            phone.refresh()
            runCurrent()
            phone.connectSip("home")
            runCurrent()
            assertEquals("ready", phone.registration.status)
            f.directoryReply = { obj("enabled" to true) }
            phone.refresh()
            runCurrent()
            assertEquals(listOf(f.line), phone.lines)
            assertTrue(phone.loadError)
            assertEquals("ready", phone.registration.status)
            f.directoryReply = {
                if (deny) throw ApiException(403)
                obj("enabled" to true, "lines" to JsonArray(emptyList()))
            }
            phone.refresh()
            runCurrent()
            assertTrue(phone.lines.isEmpty())
            assertEquals(!deny, phone.loaded)
            assertEquals(deny, phone.loadError)
            assertEquals("offline", phone.registration.status)
            phone.close()
        }
    }

    @Test fun directoryTimeoutIsVisibleAndCanBeRetried() = runTest {
        val f = Fixture(backgroundScope); f.beforeRead = CompletableDeferred(); f.controller.refresh(); runCurrent()
        advanceTimeBy(15_001); runCurrent(); assertTrue(f.controller.loadError); assertFalse(f.controller.loading)
        f.beforeRead = null; f.controller.refresh(); runCurrent()
        assertFalse(f.controller.loadError); assertTrue(f.controller.loaded); f.controller.close()
    }
    @Test fun oldQueuedHangupCompletesBeforeAnotherTelephoneCallCanStart() = runTest {
        val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        f.pendingPhoneCall = CompletableDeferred(); f.controller.dialSip("101"); runCurrent()
        f.controller.hangup(); runCurrent(); assertEquals("connecting", f.controller.registration.status)
        f.controller.dialSip("102"); runCurrent(); assertEquals(1, f.native.count { it == "outgoing:sip" })
        f.pendingPhoneCall!!.complete(Unit); runCurrent(); assertEquals("ready", f.controller.registration.status)
        f.controller.dialSip("102"); runCurrent(); assertEquals(listOf("call", "hangup", "call"), f.phoneActions)
        f.controller.close()
    }
    @Test fun telephoneCandidatesReceivedBeforeAnswerAreRetainedWithoutCapture() = runTest {
        val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        f.phoneEvent!!("incoming", obj("signal" to obj("type" to "offer", "sdp" to "v=0")))
        f.phoneEvent!!("signal", obj("from_session_id" to "gateway-peer", "signal" to obj("type" to "candidate", "candidate" to obj("candidate" to "dummy"))))
        assertTrue(f.commands.isEmpty()); f.controller.answer(); runCurrent()
        assertEquals(listOf("rtc.start", "rtc.event", "rtc.event"), f.commands)
        f.controller.close()
    }
    @Test fun simultaneousSipAndDmCallsAreNotCreated() = runTest {
        val f = Fixture(backgroundScope); f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        f.controller.callDm("dm", "Bob"); runCurrent(); f.controller.dialSip("101"); runCurrent()
        assertEquals(1, f.native.count { it.startsWith("outgoing:") }); assertFalse("call" in f.phoneActions)
        f.controller.close()
    }
    @Test fun lateAcceptCannotEraseTheNextDmInvitation() = runTest {
        val f=Fixture(backgroundScope); f.controller.startDmWaiting(); runCurrent()
        f.controller.invites(listOf(f.invitation()),"alice",1893456000000)
        val first=CompletableDeferred<JsonElement>(); f.pendingAccept=first
        f.controller.answer(); runCurrent(); f.controller.hangup(); runCurrent()
        val second=JsonObject(f.invitation() + ("id" to JsonPrimitive("next-invite")))
        f.controller.invites(listOf(second),"alice",1893456000000)
        first.complete(obj("ok" to true, "channel_id" to "dm")); runCurrent()
        assertEquals("incoming",f.controller.call?.status)
        f.pendingAccept=null; f.controller.answer(); runCurrent()
        assertTrue(f.requests.any {it.endsWith("/next-invite/accept")})
        assertEquals("connecting",f.controller.call?.status); f.controller.close()
    }
    @Test fun queuedMuteDoesNotSendStateAfterHangup() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); f.events.getValue("dm")("connected", obj())

        f.controller.mute(true)
        f.controller.hangup()
        runCurrent()

        assertTrue(f.requests.any { it.endsWith("/call/leave") })
        assertFalse(f.requests.any { it.endsWith("/call/state") })
        f.controller.close()
    }
    @Test fun acceptedDmThatNeverConnectsStillTimesOut() = runTest {
        val f = Fixture(backgroundScope); f.controller.startDmWaiting(); runCurrent()
        f.controller.invites(listOf(f.invitation()), "alice", 1893456000000)
        f.controller.answer(); runCurrent()
        assertEquals("connecting", f.controller.call?.status)
        advanceTimeBy(45_001); runCurrent()
        assertNull(f.controller.call)
        assertTrue(f.requests.any { it.endsWith("/call/leave") })
        f.controller.close()
    }
    @Test fun heartbeatResponsesTakingSixSecondsKeepTheCallActive() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); f.events.getValue("dm")("connected", obj())
        f.heartbeatDelay = 6_000
        advanceTimeBy(48_001); runCurrent()
        assertEquals(listOf(10_000L, 20_000L, 30_000L, 40_000L), f.heartbeatSentAt)
        assertEquals("active", f.controller.call?.status)
        assertFalse(f.controller.error)
        f.controller.close()
    }
    @Test fun delayedHeartbeatResponseDoesNotPushRetryPastTheLease() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); f.events.getValue("dm")("connected", obj())
        f.heartbeatDelay = 4_500
        advanceTimeBy(14_501); runCurrent()
        assertEquals(listOf(10_000L), f.heartbeatSentAt)

        f.heartbeatDelay = 0
        f.heartbeatTimeouts = 1
        advanceTimeBy(21_500); runCurrent()
        assertEquals(listOf(10_000L, 20_000L, 36_000L), f.heartbeatSentAt)
        assertEquals("active", f.controller.call?.status)
        assertFalse(f.controller.error)
        f.controller.close()
    }
    @Test fun transientHeartbeatTimeoutKeepsMediaAndResumesNormalCadence() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); f.events.getValue("dm")("connected", obj())
        f.heartbeatTimeouts = 1
        advanceTimeBy(26_001); runCurrent()
        assertEquals(2, f.requests.count { it.endsWith("/call/heartbeat") })
        assertEquals("active", f.controller.call?.status)
        assertFalse(f.controller.error)
        assertFalse("dm" in f.closed)
        advanceTimeBy(9_998); runCurrent()
        assertEquals(2, f.requests.count { it.endsWith("/call/heartbeat") })
        advanceTimeBy(2); runCurrent()
        assertEquals(3, f.requests.count { it.endsWith("/call/heartbeat") })
        f.controller.close()
    }
    @Test fun missingCallSessionEndsWithoutRetryingHeartbeat() = runTest {
        val f = Fixture(backgroundScope); f.controller.callDm("dm", "Bob"); runCurrent()
        f.streamEvent!!("room_state", obj()); f.events.getValue("dm")("connected", obj())
        f.heartbeatStatus = 404
        advanceTimeBy(12_001); runCurrent()
        assertEquals(1, f.requests.count { it.endsWith("/call/heartbeat") })
        assertNull(f.controller.call)
        assertTrue(f.controller.error)
        f.controller.close()
    }
    @Test fun heartbeatDeadlineClosesMediaAndShowsAnError() = runTest {
        val f=Fixture(backgroundScope); f.controller.callDm("dm","Bob"); runCurrent()
        f.streamEvent!!("room_state",obj()); f.events.getValue("dm")("connected",obj())
        f.heartbeatTimeouts = 3; advanceTimeBy(29_001); runCurrent()
        assertEquals(2, f.requests.count { it.endsWith("/call/heartbeat") })
        assertNull(f.controller.call); assertTrue(f.controller.error); assertTrue("dm" in f.closed)
        f.controller.close()
    }
    @Test fun streamTimeoutEndsTheCallInsteadOfLeavingADialingCall() = runTest {
        val f=Fixture(backgroundScope); f.streamTimeout=true; f.controller.callDm("dm","Bob"); runCurrent()
        advanceTimeBy(2); runCurrent(); assertNull(f.controller.call); assertTrue(f.controller.error)
        f.controller.close()
    }
    @Test fun timedOutSignalsAreRetriedWithoutEndingTheActiveCall() = runTest {
        val f=Fixture(backgroundScope); f.controller.callDm("dm","Bob"); runCurrent()
        f.streamEvent!!("room_state",obj()); f.events.getValue("dm")("connected",obj())
        f.signalTimeouts=1
        f.events.getValue("dm")("signal",obj("target_session_id" to "other","signal" to obj("type" to "offer","sdp" to "v=0")))
        runCurrent(); advanceTimeBy(15_201); runCurrent()
        assertEquals(2,f.requests.count {it.endsWith("/call/signal")})
        assertEquals("active",f.controller.call?.status); assertFalse(f.controller.error)
        f.controller.close()
    }

    @Test fun failedSfuReadyNotificationDoesNotEndTheCall() = runTest {
        val fixture = Fixture(backgroundScope)
        fixture.controller.callDm("dm", "Bob")
        runCurrent()
        fixture.streamEvent!!("room_state", obj())
        fixture.events.getValue("dm")("connected", obj())
        fixture.signalTimeouts = 3

        fixture.events.getValue("dm")("signal", obj(
            "target_session_id" to "other",
            "signal" to obj("type" to SFU_AUDIO_READY),
        ))
        runCurrent()
        advanceTimeBy(46_000)
        runCurrent()

        assertEquals(3, fixture.requests.count { it.endsWith("/call/signal") })
        assertEquals("active", fixture.controller.call?.status)
        assertFalse(fixture.controller.error)
        fixture.controller.close()
    }

    @Test fun failedMeshCandidateDuringSfuHandoffDoesNotEndTheCall() = runTest {
        val fixture = Fixture(backgroundScope)
        fixture.controller.callDm("dm", "Bob")
        runCurrent()
        fixture.streamEvent!!("room_state", obj())
        fixture.events.getValue("dm")("connected", obj())
        fixture.signalTimeouts = 3

        fixture.events.getValue("dm")("signal", obj(
            "target_session_id" to "other",
            "advisory" to true,
            "signal" to obj("type" to "candidate", "candidate" to obj("candidate" to "dummy")),
        ))
        runCurrent()
        advanceTimeBy(46_000)
        runCurrent()

        assertEquals(3, fixture.requests.count { it.endsWith("/call/signal") })
        assertEquals("active", fixture.controller.call?.status)
        assertFalse(fixture.controller.error)
        fixture.controller.close()
    }

    @Test fun telephoneStreamTimeoutDisconnectsRegistrationAndShowsAnError() = runTest {
        val f=Fixture(backgroundScope); f.phoneStreamTimeout=true
        f.controller.refresh(); runCurrent(); f.controller.connectSip("home"); runCurrent()
        advanceTimeBy(2); runCurrent()
        assertEquals("offline",f.controller.registration.status); assertEquals("home",f.controller.sipConnectionError)
        f.controller.close()
    }

}
