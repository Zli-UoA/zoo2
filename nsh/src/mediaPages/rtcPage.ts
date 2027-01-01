/**
 * The media engine page loaded in an NSH WebView. Only WebRTC audio is
 * captured and played here; the signaling and session control stay in the
 * app. It runs in a secure context (baseUrl https://localhost) with the
 * webview.media capability granting microphone capture.
 */
export const RTC_PAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zoo call media</title>
</head>
<body>
<audio id="remote" autoplay playsinline></audio>
<script>
(function () {
  "use strict";
  var active = null;

  function post(message) {
    try {
      message.source = "zoo-rtc";
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(JSON.stringify(message));
      }
    } catch (error) {
      // The host may be gone during teardown.
    }
  }

  function stopActive(notify) {
    var call = active;
    if (!call) return;
    active = null;
    call.closed = true;
    try {
      if (call.unsubscribe) call.unsubscribe();
    } catch (error) {}
    try {
      if (call.pc) {
        call.pc.onicecandidate = null;
        call.pc.ontrack = null;
        call.pc.onconnectionstatechange = null;
        call.pc.close();
      }
    } catch (error) {}
    try {
      if (call.stream) {
        call.stream.getTracks().forEach(function (track) { track.stop(); });
      }
    } catch (error) {}
    try {
      var audio = document.getElementById("remote");
      if (audio) {
        audio.pause();
        audio.srcObject = null;
      }
    } catch (error) {}
    if (notify) post({ type: "stopped", callId: call.id });
  }

  function candidateJson(candidate) {
    if (candidate && typeof candidate.toJSON === "function") return candidate.toJSON();
    return {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment
    };
  }

  function errorText(error) {
    if (!error) return "call failed";
    if (typeof error.message === "string") return error.message;
    return String(error);
  }

  function flushCandidates(call) {
    if (!call.pc || !call.pc.remoteDescription) return Promise.resolve();
    var pending = call.pending.splice(0);
    return pending.reduce(function (chain, candidate) {
      return chain.then(function () {
        return call.pc.addIceCandidate(candidate).catch(function () {});
      });
    }, Promise.resolve());
  }

  function handleSignal(call, signal) {
    if (call.closed || !signal) return Promise.resolve();
    if (signal.type === "offer") {
      return call.pc.setRemoteDescription({ type: "offer", sdp: signal.sdp })
        .then(function () { return flushCandidates(call); })
        .then(function () { return call.pc.createAnswer(); })
        .then(function (answer) {
          return call.pc.setLocalDescription(answer).then(function () {
            if (call.closed) return;
            post({
              type: "signal",
              callId: call.id,
              signal: { type: "answer", sdp: call.pc.localDescription.sdp }
            });
          });
        });
    }
    if (signal.type === "answer") {
      return call.pc.setRemoteDescription({ type: "answer", sdp: signal.sdp })
        .then(function () { return flushCandidates(call); });
    }
    if (signal.type === "candidate") {
      if (call.pc.remoteDescription) {
        return call.pc.addIceCandidate(signal.candidate).catch(function () {});
      }
      if (call.pending.length < 128) call.pending.push(signal.candidate);
      return Promise.resolve();
    }
    return Promise.resolve();
  }

  function startCall(message) {
    stopActive(true);
    var callId = String(message.callId || "");
    if (!callId) return;
    var call = {
      id: callId,
      pc: null,
      stream: null,
      pending: [],
      closed: false,
      chain: Promise.resolve(),
      unsubscribe: null
    };
    active = call;
    try {
      var config = { iceServers: Array.isArray(message.iceServers) ? message.iceServers : [] };
      if (message.relayOnly) config.iceTransportPolicy = "relay";
      call.pc = new RTCPeerConnection(config);
    } catch (error) {
      post({ type: "failed", callId: callId, message: errorText(error) });
      stopActive(false);
      return;
    }
    call.pc.onicecandidate = function (event) {
      if (call.closed || !event.candidate) return;
      post({
        type: "signal",
        callId: call.id,
        signal: { type: "candidate", candidate: candidateJson(event.candidate) }
      });
    };
    call.pc.ontrack = function (event) {
      if (call.closed) return;
      try {
        var audio = document.getElementById("remote");
        if (!audio) return;
        audio.srcObject = (event.streams && event.streams[0]) || new MediaStream([event.track]);
        audio.autoplay = true;
        var playing = audio.play();
        if (playing && typeof playing.catch === "function") playing.catch(function () {});
      } catch (error) {}
    };
    call.pc.onconnectionstatechange = function () {
      if (call.closed || active !== call) return;
      var state = call.pc.connectionState;
      if (state === "connected") {
        post({ type: "connected", callId: call.id });
      } else if (state === "failed") {
        post({ type: "failed", callId: call.id, message: "WebRTC connection failed" });
      }
    };
    call.chain = navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      })
      .then(function (stream) {
        if (call.closed || active !== call) {
          stream.getTracks().forEach(function (track) { track.stop(); });
          return;
        }
        call.stream = stream;
        stream.getAudioTracks().forEach(function (track) {
          call.pc.addTrack(track, stream);
        });
        if (!message.offerer) return;
        return call.pc.createOffer({ offerToReceiveAudio: true }).then(function (offer) {
          return call.pc.setLocalDescription(offer).then(function () {
            if (call.closed) return;
            post({
              type: "signal",
              callId: call.id,
              signal: { type: "offer", sdp: call.pc.localDescription.sdp }
            });
          });
        });
      })
      .catch(function (error) {
        if (call.closed) return;
        post({ type: "failed", callId: call.id, message: errorText(error) });
        stopActive(false);
      });
  }

  window.addEventListener("message", function (event) {
    if (typeof event.data !== "string") return;
    var message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (!message || message.source !== "zoo-app") return;
    var callId = typeof message.callId === "string" ? message.callId : "";
    if (message.type === "start") {
      if (callId.length > 128) return;
      startCall(message);
      return;
    }
    var call = active;
    if (!call || call.id !== callId || call.closed) return;
    if (message.type === "signal") {
      var signal = message.signal;
      call.chain = call.chain
        .then(function () { return handleSignal(call, signal); })
        .catch(function (error) {
          if (call.closed) return;
          post({ type: "failed", callId: call.id, message: errorText(error) });
          stopActive(false);
        });
    } else if (message.type === "mute") {
      if (call.stream) {
        call.stream.getAudioTracks().forEach(function (track) {
          track.enabled = message.muted !== true;
        });
      }
    } else if (message.type === "stop") {
      stopActive(true);
    }
  });

  post({ type: "ready" });
})();
</script>
</body>
</html>`;
