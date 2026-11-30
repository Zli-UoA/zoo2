package zoo.android.phone

import android.os.Handler
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.webrtc.AudioTrack
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SessionDescription
import zoo.Row
import zoo.flag
import zoo.obj
import zoo.text

/** Cloudflare uses one non-trickle peer for publishing the mic and receiving remote tracks. */
internal class NativeSfuMedia(
    factory: PeerConnectionFactory,
    microphone: AudioTrack,
    scope: CoroutineScope,
    main: Handler,
    private val session: String,
    private val event: (String, Row) -> Unit,
    private val ready: () -> Unit,
    private val remoteReady: (String) -> Unit,
    private val remoteLost: (String) -> Unit,
    private val nextRequestId: () -> Int,
    private val reconnectAfterPull: () -> Unit,
) {
    private data class Track(val id: String, val session: String, val name: String, val revision: String)
    private data class Subscription(val track: Track, val mid: String)
    private val changed = Channel<Unit>(Channel.CONFLATED)
    private val gatheringState = MutableStateFlow(PeerConnection.IceGatheringState.NEW)
    private val connected = CompletableDeferred<Unit>()
    private val subscriptions = mutableMapOf<String, Subscription>()
    private var version = -1L
    private var tracks = emptyMap<String, Track>()
    private var playableSessions = emptySet<String>()
    private val backoff = SfuPullBackoff<Track>(SystemClock::elapsedRealtime)
    private var pending: Pair<Int, CompletableDeferred<Row>>? = null
    private var closed = false
    var isActive = false
        private set
    private val job: Job

    val connection = checkNotNull(factory.createPeerConnection(
        PeerConnection.RTCConfiguration(listOf(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer())).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        },
        object : AudioPeerObserver() {
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                gatheringState.value = state
            }

            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                main.post {
                    if (closed) return@post
                    when (state) {
                        PeerConnection.PeerConnectionState.CONNECTED -> {
                            connected.complete(Unit)
                        }
                        PeerConnection.PeerConnectionState.FAILED -> {
                            if (isActive) event("failed", obj())
                            else connected.completeExceptionally(IllegalStateException("SFU connection failed"))
                        }
                        else -> Unit
                    }
                    if (isActive && !closed) selectRemoteTracks()
                }
            }
        },
    ))

    init {
        job = scope.launch {
            try {
                publish(microphone)
                coroutineScope {
                    // Negotiate the first subscriptions while the transport connects.
                    launch {
                        try {
                            collectTracks()
                        } catch (timeout: TimeoutCancellationException) {
                            // A child coroutine's cancellation does not fail its parent.
                            throw IllegalStateException("SFU subscription timed out", timeout)
                        }
                    }
                    withTimeout(15_000) { connected.await() }
                    isActive = true
                    ready()
                    selectRemoteTracks()
                }
            } catch (_: PullOutcomeUnknown) {
                if (!closed) reconnectAfterPull()
            } catch (_: TimeoutCancellationException) {
                if (!closed) event("failed", obj())
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                if (!closed) event("failed", obj())
            }
        }
    }

    fun isRemotePlayable(id: String) = id in playableSessions

    fun updateTracks(data: Row) {
        val nextVersion = (data["version"] as? JsonPrimitive)?.longOrNull ?: return
        if (nextVersion < version) return
        val next = (data["tracks"] as? JsonArray) ?: return
        val changedVersion = nextVersion > version
        version = nextVersion
        tracks = next.mapNotNull { value ->
            val row = value as? JsonObject ?: return@mapNotNull null
            val speaker = row.text("session_id")
            val id = row.text("id")
            val name = when (row.text("source")) {
                "direct" -> speaker
                "bridge" -> "$speaker-bridge"
                else -> return@mapNotNull null
            }
            if (speaker.isEmpty() || id.isEmpty() || speaker == session) return@mapNotNull null
            Track(id, speaker, name, row.text("rev"))
        }.associateBy(Track::id)
        if (isActive) selectRemoteTracks()
        subscriptions.keys.retainAll(tracks.keys)
        backoff.updateTracks(tracks.values.toSet(), changedVersion)
        changed.trySend(Unit)
    }

    fun reply(value: Row) {
        val waiting = pending ?: return
        if (value.text("id") == waiting.first.toString()) waiting.second.complete(value)
    }

    private suspend fun request(op: String, body: Row): Row {
        val id = nextRequestId()
        val response = CompletableDeferred<Row>()
        pending = id to response
        try {
            event("sfu_request", obj("id" to id, "op" to op, "body" to body))
            val result = withTimeout(20_000) { response.await() }
            if (!result.flag("ok")) throw RequestFailure(result.text("status").toIntOrNull())
            return result["data"] as? JsonObject ?: obj()
        } finally {
            pending = null
        }
    }

    private class PullOutcomeUnknown(cause: Exception) : Exception(cause)

    private class RequestFailure(val status: Int?) : Exception("SFU request failed")

    private suspend fun publish(microphone: AudioTrack) {
        val joined = request("join", obj("cloudflare_only" to true))
        check(joined.text("sfu") == "cloudflare")
        updateTracks(joined)

        checkNotNull(connection.addTransceiver(microphone, RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
        )))
        val offer = checkNotNull(awaitPhoneSdp { connection.createOffer(it, MediaConstraints()) })
        awaitPhoneSdp { connection.setLocalDescription(it, SessionDescription(offer.type, withOpusDtx(offer.description))) }
        val local = gatheredDescription("offer")
        val published = request("cf/publish", obj("offer" to local))
        applyDescription(published, SessionDescription.Type.ANSWER)
    }

    private suspend fun collectTracks() {
        while (true) {
            val missing = tracks.values.filter { subscriptions[it.id]?.track != it }
            val batch = backoff.nextBatch(missing)
            if (batch.isEmpty()) {
                val wait = backoff.nextDelay()
                if (wait == null) changed.receive()
                else withTimeoutOrNull(wait) { changed.receive() }
                continue
            }
            val response = try {
                request("cf/pull", obj("track_ids" to JsonArray(batch.map { JsonPrimitive(it.id) })))
            } catch (timeout: TimeoutCancellationException) {
                throw PullOutcomeUnknown(timeout)
            } catch (error: RequestFailure) {
                // An uncertain pull may already have changed the remote SDP.
                when (error.status) {
                    400, 403, 404 -> obj()
                    null, 409, in 500..599 -> throw PullOutcomeUnknown(error)
                    else -> throw error
                }
            }
            val subscribed = (response["tracks"] as? JsonArray).orEmpty().mapNotNull { value ->
                val result = value as? JsonObject ?: return@mapNotNull null
                val mid = result.text("mid")
                val name = result.text("trackName")
                if (mid.isEmpty() || name.isEmpty() || result.text("errorCode").isNotEmpty()) null else name to mid
            }.toMap()
            if (response.flag("requiresImmediateRenegotiation")) {
                applyDescription(response, SessionDescription.Type.OFFER)
                selectRemoteTracks()
                val answer = checkNotNull(awaitPhoneSdp { connection.createAnswer(it, MediaConstraints()) })
                awaitPhoneSdp { connection.setLocalDescription(it, answer) }
                request("cf/answer", obj("answer" to gatheredDescription("answer")))
            }
            for (track in batch) {
                if (tracks[track.id] != track) continue
                val mid = subscribed[track.name]
                if (mid != null) {
                    subscriptions[track.id] = Subscription(track, mid)
                    backoff.succeeded(track)
                } else {
                    backoff.failed(track)
                }
            }
            selectRemoteTracks()
        }
    }

    private fun selectRemoteTracks() {
        val byMid = subscriptions.values.filter { tracks[it.track.id] == it.track }.associateBy { it.mid }
        val transportReady = isActive && connection.connectionState() == PeerConnection.PeerConnectionState.CONNECTED
        val playableNow = mutableSetOf<String>()
        for (transceiver in connection.transceivers) {
            if (transceiver.direction == RtpTransceiver.RtpTransceiverDirection.SEND_ONLY) continue
            val audio = transceiver.receiver.track() as? AudioTrack ?: continue
            val subscription = byMid[transceiver.mid]
            val direction = transceiver.currentDirection
            val receiving = direction == RtpTransceiver.RtpTransceiverDirection.RECV_ONLY ||
                direction == RtpTransceiver.RtpTransceiverDirection.SEND_RECV
            val playable = subscription?.takeIf { transportReady && receiving }
            audio.setEnabled(playable != null)
            playable?.let { playableNow.add(it.track.session) }
        }
        val previous = playableSessions
        playableSessions = playableNow
        (previous - playableNow).forEach(remoteLost)
        (playableNow - previous).forEach(remoteReady)
    }

    private suspend fun gatheredDescription(type: String): Row {
        withTimeout(10_000) {
            if (connection.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) {
                gatheringState.first { it == PeerConnection.IceGatheringState.COMPLETE }
            }
        }
        return obj("type" to type, "sdp" to checkNotNull(connection.localDescription).description)
    }

    private suspend fun applyDescription(response: Row, type: SessionDescription.Type) {
        val remote = response["sessionDescription"] as? JsonObject ?: error("Missing SFU SDP")
        check(remote.text("type") == type.canonicalForm())
        awaitPhoneSdp { connection.setRemoteDescription(it, SessionDescription(type, remote.text("sdp"))) }
    }

    fun close() {
        closed = true
        job.cancel()
        connection.dispose()
    }
}

/** Tracks are keyed by publication revision so a fresh publication can be pulled immediately. */
internal class SfuPullBackoff<T>(private val now: () -> Long) {
    private data class Failure(val count: Int, val retryAt: Long?)
    private val failures = mutableMapOf<T, Failure>()

    fun nextBatch(missing: List<T>): List<T> {
        val time = now()
        return missing.asSequence().filter { track ->
            val failure = failures[track]
            failure == null || failure.retryAt?.let { it <= time } == true
        }.take(64).toList()
    }

    fun nextDelay(): Long? =
        failures.values.mapNotNull { it.retryAt }.minOrNull()?.let { (it - now()).coerceAtLeast(1) }

    fun succeeded(track: T) {
        failures.remove(track)
    }

    fun failed(track: T) {
        val count = (failures[track]?.count ?: 0) + 1
        val retryAt = if (count <= 4) now() + (1_000L shl (count - 1)) else null
        failures[track] = Failure(count, retryAt)
    }

    fun updateTracks(current: Set<T>, changedVersion: Boolean) {
        failures.entries.removeAll { (track, failure) ->
            track !in current || (changedVersion && failure.retryAt == null)
        }
    }
}

internal fun withOpusDtx(sdp: String): String {
    val payload = Regex("""(?im)^a=rtpmap:(\d+) opus/48000""").find(sdp)?.groupValues?.get(1) ?: return sdp
    val format = Regex("""(?m)^a=fmtp:$payload [^\r\n]*""").find(sdp) ?: return sdp
    if ("usedtx=" in format.value) return sdp
    val end = format.range.last + 1
    return sdp.replaceRange(end, end, ";usedtx=1")
}
