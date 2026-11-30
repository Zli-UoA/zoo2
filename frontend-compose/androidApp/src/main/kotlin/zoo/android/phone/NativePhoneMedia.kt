package zoo.android.phone

import android.content.Context
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpSender
import org.webrtc.RTCStats
import org.webrtc.RTCStatsCollectorCallback
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import zoo.Row
import zoo.flag
import zoo.obj
import zoo.phone.PhoneMedia
import zoo.phone.SFU_AUDIO_READY
import zoo.text
import kotlin.coroutines.resume
import kotlin.math.round

/** One audio track and a peer connection per remote session, shared by DM and gateway calls. */
internal class NativePhoneMedia(
    context: Context,
    private val mayCapture: () -> Boolean,
    private val event: (String, Row) -> Unit,
) : PhoneMedia {
    private class Peer(
        val connection: PeerConnection,
        val sender: RtpSender,
        val candidates: MutableList<IceCandidate>,
    ) {
        var sfuReceiveReady = false
        var remoteSfuReceiveReady = false
        var quality: Job? = null
        var answer: Pair<String, String>? = null
    }

    private val appContext = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val commands = Mutex()
    private var pendingSdp: CompletableDeferred<SessionDescription?>? = null
    private val peers = mutableMapOf<String, Peer>()
    private val early = mutableMapOf<String, MutableList<IceCandidate>>()
    private val left = mutableSetOf<String>()
    private val members = mutableMapOf<String, String>()
    private var closed = false
    private var connected = false
    private var hadRemote = false
    private var session = ""
    private var offerer = ""
    private var peerUserId = ""
    private var sfu: NativeSfuMedia? = null
    private var sfuRequestId = 0
    private var sfuReconnected = false
    private var latestSfuTracks: Row? = null
    private lateinit var configuration: PeerConnection.RTCConfiguration
    private var factory: PeerConnectionFactory? = null
    private var source: AudioSource? = null
    private var track: AudioTrack? = null

    override suspend fun command(method: String, payload: Row) = withContext(Dispatchers.Main.immediate) {
        check(!closed)
        when (method) {
            "mute" -> { track?.setEnabled(!payload.flag("muted")); Unit }
            "rtc.sfu.reply" -> sfu?.reply(payload) ?: Unit
            "rtc.start", "rtc.event" -> withTimeout(15_000) {
                commands.withLock {
                    check(!closed)
                    if (method == "rtc.start") start(payload)
                    else (payload["data"] as? JsonObject)?.let { handle(payload.text("event"), it) }
                    Unit
                }
            }
            else -> error("Unknown phone command")
        }
    }

    private var keepRoomOpen = false

    private suspend fun start(payload: Row) {
        check(factory == null && mayCapture())
        session = payload.text("session_id")
        keepRoomOpen = payload.flag("keep_room_open")
        peerUserId = payload.text("peer_user_id")
        require(session.isNotEmpty())
        configuration = PeerConnection.RTCConfiguration(phoneIceServers(payload["ice_servers"] as? JsonArray)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            if (payload.flag("relay")) iceTransportsType = PeerConnection.IceTransportsType.RELAY
        }
        try {
            if (!initialized) {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(appContext).createInitializationOptions(),
                )
                initialized = true
            }
            val rtc = createFactory()
            factory = rtc
            val microphone = rtc.createAudioSource(MediaConstraints())
            source = microphone
            track = rtc.createAudioTrack("zoo-audio", microphone)
            (payload["room_state"] as? JsonObject)?.let { handle("room_state", it) }
        } catch (failure: Exception) {
            close()
            throw failure
        } catch (failure: LinkageError) {
            close()
            throw IllegalStateException("Native WebRTC unavailable", failure)
        }
    }

    private fun createFactory(): PeerConnectionFactory {
        val audio = JavaAudioDeviceModule.builder(appContext)
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(message: String) = audioFailed()
                override fun onWebRtcAudioRecordError(message: String) = audioFailed()
                override fun onWebRtcAudioRecordStartError(
                    code: JavaAudioDeviceModule.AudioRecordStartErrorCode,
                    message: String,
                ) = audioFailed()
            })
            .setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
                override fun onWebRtcAudioTrackInitError(message: String) = audioFailed()
                override fun onWebRtcAudioTrackError(message: String) = audioFailed()
                override fun onWebRtcAudioTrackStartError(
                    code: JavaAudioDeviceModule.AudioTrackStartErrorCode,
                    message: String,
                ) = audioFailed()
            })
            .createAudioDeviceModule()
        return try {
            PeerConnectionFactory.builder().setAudioDeviceModule(audio).createPeerConnectionFactory()
        } finally {
            audio.release()
        }
    }

    private fun audioFailed() {
        main.post { if (!closed) event("failed", obj()) }
    }

    private fun peer(id: String): Peer = peers.getOrPut(id) {
        check(peers.size < 5 && id !in left)
        val audio = checkNotNull(track)
        val observer = object : AudioPeerObserver() {
            override fun onIceCandidate(candidate: IceCandidate) {
                main.post {
                    if (!closed && id in peers) signal(id, obj(
                        "type" to "candidate",
                        "candidate" to obj(
                            "candidate" to candidate.sdp,
                            "sdpMid" to candidate.sdpMid,
                            "sdpMLineIndex" to candidate.sdpMLineIndex,
                        ),
                    ))
                }
            }

            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                main.post {
                    if (closed) return@post
                    val peer = peers[id] ?: return@post
                    if (!peer.sfuReceiveReady) reportPeerState(id, state.name.lowercase())
                    when (state) {
                        PeerConnection.PeerConnectionState.CONNECTED -> {
                            if (peer.quality == null) peer.quality = monitorQuality(peer)
                            if (!connected) {
                                connected = true
                                event("connected", obj())
                                watchRemoteAudio()
                            }
                        }
                        PeerConnection.PeerConnectionState.FAILED -> if (sfu == null && !keepRoomOpen) event("failed", obj())
                        else -> Unit
                    }
                }
            }

        }
        val connection = checkNotNull(factory?.createPeerConnection(configuration, observer))
        val sender = try {
            checkNotNull(connection.addTrack(audio, listOf("zoo-audio")))
        } catch (failure: Exception) {
            connection.dispose()
            throw failure
        }
        hadRemote = true
        Peer(connection, sender, early.remove(id) ?: mutableListOf())
    }

    private fun signal(id: String, value: Row) {
        if (!closed) event("signal", obj("target_session_id" to id, "signal" to value))
    }

    private suspend fun join(participant: Row) {
        val id = participant.text("session_id")
        if (id.isEmpty() || id == session || id in left) return
        members[id] = participant.text("user_id")
        hadRemote = true
        sfu?.let {
            if (it.isRemotePlayable(id)) switchPeerPlaybackToSfu(id)
            return
        }
        if (id in peers) return
        if (if (offerer.isEmpty()) session < id else offerer == session) {
            val connection = peer(id).connection
            val offer = checkNotNull(sdp { connection.createOffer(it, MediaConstraints()) })
            sdp { connection.setLocalDescription(it, offer) }
            signal(id, obj("type" to "offer", "sdp" to offer.description))
        }
    }

    private suspend fun handle(name: String, data: Row) {
        when (name) {
            "room_state" -> {
                offerer = data.text("offerer_session_id")
                if (data.text("mode") == "sfu") switchToSfu()
                for (participant in data["participants"] as JsonArray) join(participant as JsonObject)
            }
            "mode_changed" -> if (data.text("mode") == "sfu") switchToSfu()
            "sfu_tracks" -> {
                latestSfuTracks = data
                sfu?.updateTracks(data)
            }
            "participant_joined" -> join(data["participant"] as JsonObject)
            "participant_left" -> {
                val id = data.text("session_id")
                left.add(id)
                members.remove(id)
                peers.remove(id)?.let(::closePeer)
                early.remove(id)
                if (!keepRoomOpen && hadRemote && members.isEmpty()) event("ended", obj())
            }
            "signal" -> {
                val id = data.text("from_session_id")
                if (id.isEmpty() || id == session || id in left) return
                val signal = data["signal"] as? JsonObject ?: return
                if (signal.text("type") == SFU_AUDIO_READY) {
                    val peer = peers[id] ?: return
                    peer.remoteSfuReceiveReady = true
                    finishMeshHandoff(id, peer)
                } else if (sfu == null) {
                    receiveSignal(id, signal)
                }
            }
        }
    }

    private fun switchToSfu() {
        if (sfu != null) return
        early.clear()
        startSfu()
    }

    private fun startSfu() {
        sfu = NativeSfuMedia(
            checkNotNull(factory), checkNotNull(track), scope, main, session, event,
            ready = {
                val needsAudioMonitor = !connected
                connected = true
                event("connected", obj())
                if (needsAudioMonitor) watchRemoteAudio()
            },
            remoteReady = ::switchPeerPlaybackToSfu,
            remoteLost = { reportPeerState(it, "disconnected") },
            nextRequestId = { ++sfuRequestId },
            reconnectAfterPull = ::reconnectSfu,
        )
        latestSfuTracks?.let { sfu?.updateTracks(it) }
    }

    private fun reconnectSfu() {
        sfu?.close()
        sfu = null
        if (sfuReconnected) {
            event("failed", obj())
            return
        }
        sfuReconnected = true
        for (id in members.keys) {
            reportPeerState(id, peers[id]?.connection?.connectionState()?.name?.lowercase() ?: "connecting")
        }
        // Mesh peers that have not completed the handoff can still provide audio.
        for (peer in peers.values) {
            if (!peer.sfuReceiveReady) continue
            peer.sfuReceiveReady = false
            for (receiver in peer.connection.receivers) {
                (receiver.track() as? AudioTrack)?.setEnabled(true)
            }
        }
        try {
            startSfu()
        } catch (_: Exception) {
            event("failed", obj())
        }
    }

    private fun reportPeerState(id: String, state: String) {
        if (id in members) event("peer_state", obj("session_id" to id, "state" to state))
    }

    private fun switchPeerPlaybackToSfu(id: String) {
        reportPeerState(id, "connected")
        val peer = peers[id] ?: return
        if (peer.sfuReceiveReady) return
        peer.sfuReceiveReady = true
        for (receiver in peer.connection.receivers) {
            (receiver.track() as? AudioTrack)?.setEnabled(false)
        }
        signal(id, obj("type" to SFU_AUDIO_READY))
        finishMeshHandoff(id, peer)
    }

    private fun finishMeshHandoff(id: String, peer: Peer) {
        if (!peer.sfuReceiveReady || !peer.remoteSfuReceiveReady) return
        peers.remove(id)
        closePeer(peer)
    }

    private fun watchRemoteAudio() = scope.launch {
        var lastLevel = 0.0
        while (isActive) {
            delay(100)
            val server = sfu?.takeIf { it.isActive }
            val sfuLevel = server?.connection?.remoteAudioLevel() ?: 0.0
            val meshLevel = peers.entries.toList().maxOfOrNull { (id, peer) ->
                if (peers[id] !== peer || peer.sfuReceiveReady || (peerUserId.isNotEmpty() && members[id] != peerUserId)) 0.0
                else peer.connection.remoteAudioLevel()
            } ?: 0.0
            val rounded = round(maxOf(sfuLevel, meshLevel) * 100) / 100
            if (rounded != lastLevel) {
                event("remote_audio_level", obj("level" to rounded))
                lastLevel = rounded
            }
        }
    }

    private fun monitorQuality(peer: Peer) = scope.launch {
        var applied = false
        var reduced = false
        var goodSamples = 0
        var lastReport = -1.0
        while (isActive) {
            if (peer.connection.connectionState() == PeerConnection.PeerConnectionState.CONNECTED) {
                val reports = withStats { peer.connection.getStats(peer.sender, it) }
                for (report in reports) {
                    if (report.type != "remote-inbound-rtp" || report.timestampUs == lastReport) continue
                    lastReport = report.timestampUs
                    val loss = (report.members["fractionLost"] as? Number)?.toDouble() ?: Double.NaN
                    val rtt = (report.members["roundTripTime"] as? Number)?.toDouble() ?: Double.NaN
                    if (loss >= 0.05 || rtt >= 0.45) {
                        reduced = true
                        goodSamples = 0
                    } else if (reduced && loss <= 0.02 && rtt < 0.25) {
                        goodSamples++
                        if (goodSamples == 3) reduced = false
                    } else {
                        goodSamples = 0
                    }
                }
                if (reduced != applied && peer.connection.connectionState() == PeerConnection.PeerConnectionState.CONNECTED) {
                    val parameters = peer.sender.parameters
                    parameters.encodings.forEach { it.maxBitrateBps = if (reduced) 16_384 else null }
                    if (parameters.encodings.isNotEmpty() && peer.sender.setParameters(parameters)) applied = reduced
                }
            } else {
                goodSamples = 0
            }
            delay(3_000)
        }
    }

    private fun closePeer(peer: Peer) {
        peer.quality?.cancel()
        peer.connection.dispose()
    }

    private suspend fun receiveSignal(id: String, value: Row) {
        val description = value.text("sdp")
        when (value.text("type")) {
            "offer" -> {
                if (description.isEmpty()) return
                val peer = peer(id)
                val cached = peer.answer
                if (cached?.first == description) {
                    signal(id, obj("type" to "answer", "sdp" to cached.second))
                    return
                }
                peer.applyRemote(SessionDescription.Type.OFFER, description)
                val answer = checkNotNull(sdp { peer.connection.createAnswer(it, MediaConstraints()) })
                sdp { peer.connection.setLocalDescription(it, answer) }
                peer.answer = description to answer.description
                signal(id, obj("type" to "answer", "sdp" to answer.description))
            }
            "answer" -> {
                val peer = peers[id] ?: return
                if (description.isNotEmpty() && peer.connection.signalingState() == PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
                    peer.applyRemote(SessionDescription.Type.ANSWER, description)
                }
            }
            "candidate" -> {
                val candidate = (value["candidate"] as? JsonObject)?.let(::phoneIceCandidate) ?: return
                val peer = peers[id]
                if (peer != null && peer.connection.remoteDescription != null) {
                    check(peer.connection.addIceCandidate(candidate))
                } else {
                    val queued = peer?.candidates ?: early[id]
                    if (queued != null) {
                        if (queued.size < 128) queued.add(candidate)
                    } else if (early.size < 6) {
                        early[id] = mutableListOf(candidate)
                    }
                }
            }
        }
    }

    private suspend fun Peer.applyRemote(type: SessionDescription.Type, description: String) {
        sdp { connection.setRemoteDescription(it, SessionDescription(type, description)) }
        for (candidate in candidates) check(connection.addIceCandidate(candidate))
        candidates.clear()
    }

    private suspend fun sdp(operation: (SdpObserver) -> Unit): SessionDescription? {
        val result = CompletableDeferred<SessionDescription?>()
        pendingSdp = result
        try {
            return awaitPhoneSdp(result, operation)
        } finally {
            pendingSdp = null
            result.cancel()
        }
    }

    override fun close() {
        check(Looper.myLooper() == Looper.getMainLooper())
        if (closed) return
        closed = true
        pendingSdp?.cancel()
        scope.cancel()
        track?.setEnabled(false)
        sfu?.close()
        sfu = null
        latestSfuTracks = null
        peers.values.forEach(::closePeer)
        peers.clear()
        early.clear()
        members.clear()
        left.clear()
        track?.dispose()
        source?.dispose()
        factory?.dispose()
        track = null
        source = null
        factory = null
    }

    private companion object {
        var initialized = false
    }
}

internal abstract class AudioPeerObserver : PeerConnection.Observer {
    override fun onIceCandidate(candidate: IceCandidate) = Unit
    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onDataChannel(channel: DataChannel) { channel.dispose() }
    override fun onRenegotiationNeeded() = Unit
}

internal suspend fun awaitPhoneSdp(
    result: CompletableDeferred<SessionDescription?> = CompletableDeferred(),
    operation: (SdpObserver) -> Unit,
): SessionDescription? = withTimeout(10_000) {
    try {
        operation(object : SdpObserver {
            override fun onCreateSuccess(description: SessionDescription) { result.complete(description) }
            override fun onSetSuccess() { result.complete(null) }
            override fun onCreateFailure(message: String) { result.completeExceptionally(IllegalStateException("Could not create phone SDP")) }
            override fun onSetFailure(message: String) { result.completeExceptionally(IllegalStateException("Could not apply phone SDP")) }
        })
        result.await()
    } finally {
        result.cancel()
    }
}

private suspend fun withStats(
    collect: (RTCStatsCollectorCallback) -> Unit,
): Collection<RTCStats> = withTimeoutOrNull(1_000) {
    suspendCancellableCoroutine { continuation ->
        try {
            collect { continuation.resume(it.statsMap.values) }
        } catch (_: IllegalStateException) {
            continuation.resume(emptyList())
        }
    }
} ?: emptyList()

private suspend fun PeerConnection.remoteAudioLevel(): Double {
    val reports = withStats { getStats(it) }
    return reports.asSequence()
        .filter { it.type == "inbound-rtp" && it.members["kind"] == "audio" }
        .mapNotNull { (it.members["audioLevel"] as? Number)?.toDouble()?.takeIf(Double::isFinite) }
        .maxOrNull()?.coerceIn(0.0, 1.0) ?: 0.0
}

internal fun phoneIceServers(servers: JsonArray?): List<PeerConnection.IceServer> =
    servers.orEmpty().map { entry ->
        val server = entry as JsonObject
        val urls = when (val value = server["urls"]) {
            is JsonArray -> value.map { (it as JsonPrimitive).content }
            is JsonPrimitive -> listOf(value.content)
            else -> error("Missing phone ICE server URLs")
        }
        PeerConnection.IceServer.builder(urls)
            .setUsername(server.text("username"))
            .setPassword(server.text("credential"))
            .createIceServer()
    }

internal fun phoneIceCandidate(value: Row): IceCandidate? {
    val candidate = value.text("candidate")
    if (candidate.isEmpty()) return null // End of candidates.
    val mid = value.text("sdpMid")
    val index = (value["sdpMLineIndex"] as? JsonPrimitive)?.intOrNull
    if (mid.isEmpty() && index == null) return null
    return IceCandidate(mid, index ?: -1, candidate)
}
