export const MESH_CALL_PAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Zoo call</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
  #stage { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; height: 100%; padding: 4px; box-sizing: border-box; align-content: center; justify-content: center; }
  .tile { position: relative; flex: 1 1 45%; min-width: 0; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; border-radius: 8px; background: #111; }
  .tile.screen { flex-basis: 100%; height: 78%; }
  video { display: block; width: 100%; height: 100%; object-fit: contain; background: #000; }
  .tile.local video { transform: scaleX(-1); }
</style>
</head>
<body>
<div id="stage"></div>
<script>
(function () {
  "use strict";
  var MAX_SIGNAL_BYTES = 6500;
  var peers = new Map();
  var earlySignals = new Map();
  var micStream = null;
  var micPromise = null;
  var started = false;
  var stopped = true;
  var muted = false;
  var iceServers = [];
  var videoCapable = false;
  var videoCodecs = null;
  var cameraTrack = null;
  var cameraRequest = 0;
  var cameraFacing = "user";
  var audioProcessing = { denoise: "rnnoise", echoCancellation: true, noiseSuppression: false, autoGainControl: true };
  var denoiseRnnoiseAssets = null;
  var denoiseDeepFilterAssets = null;
  var denoiseRnnoiseWaiters = [];
  var denoiseDeepFilterWaiters = [];
  var denoiseOverloaded = false;
  var sfu = null;
  var sfuRequestSerial = 0;
  var sfuPending = new Map();
  var audioInputId = "";
  var appliedAudioInputId = "";
  var audioOutputId = "";
  var micRequestSeq = 0;
  var micQueue = Promise.resolve();
  var screenTrack = null;
  var screenRequest = 0;
  var videoQuality = "auto";
  var remoteVideoPaused = false;
  var pauseSeq = 0;
  var qualityTimer = null;
  var qualityInFlight = false;
  var cpuLimitedUntil = 0;
  var lastCpuLimited = false;
  var lastCrowd = false;
  var lastSendQuality = { camera: null, screen: null };
  var lastStageKey = "";
  var lastVideoActive = false;

  function post(message) {
    try {
      message.source = "zoo-mesh-call";
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(JSON.stringify(message));
      }
    } catch (error) {}
  }

  function errorText(error) {
    if (!error) return "call failed";
    if (typeof error.message === "string") return error.message;
    return String(error);
  }

  function micErrorCode(error) {
    var name = error && error.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      return "micPermission";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
      return "micNotFound";
    }
    return "failed";
  }

  function cameraErrorCode(error) {
    var name = error && error.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      return "permission";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
      return "notFound";
    }
    return "failed";
  }

  function normalizeAudioProcessing(value) {
    var v = value && typeof value === "object" ? value : {};
    return {
      denoise: v.denoise === "off" || v.denoise === "rnnoise" || v.denoise === "deepfilter" ? v.denoise : "rnnoise",
      echoCancellation: typeof v.echoCancellation === "boolean" ? v.echoCancellation : true,
      noiseSuppression: typeof v.noiseSuppression === "boolean" ? v.noiseSuppression : false,
      autoGainControl: typeof v.autoGainControl === "boolean" ? v.autoGainControl : true
    };
  }

  function audioConstraints() {
    return {
      echoCancellation: audioProcessing.echoCancellation,
      noiseSuppression: audioProcessing.noiseSuppression,
      autoGainControl: audioProcessing.autoGainControl
    };
  }

  function supportsSinkSelection() {
    try {
      return typeof HTMLMediaElement !== "undefined" &&
        typeof HTMLMediaElement.prototype.setSinkId === "function";
    } catch (error) {
      return false;
    }
  }

  function listAudioDevices() {
    var media = navigator.mediaDevices;
    var outputSupported = supportsSinkSelection();
    if (!media || typeof media.enumerateDevices !== "function") {
      post({ type: "audio-devices", inputs: [], outputs: [], outputSupported: outputSupported });
      return;
    }
    Promise.resolve(media.enumerateDevices()).then(function (devices) {
      var inputs = [];
      var outputs = [];
      for (var i = 0; i < devices.length; i++) {
        var device = devices[i];
        if (!device || typeof device.deviceId !== "string" || !device.deviceId) continue;
        if (device.deviceId === "default" || device.deviceId === "communications") continue;
        if (device.kind === "audioinput") {
          inputs.push({ deviceId: device.deviceId, label: typeof device.label === "string" ? device.label : "" });
        } else if (device.kind === "audiooutput") {
          outputs.push({ deviceId: device.deviceId, label: typeof device.label === "string" ? device.label : "" });
        }
      }
      post({ type: "audio-devices", inputs: inputs, outputs: outputs, outputSupported: outputSupported });
    }).catch(function () {
      post({ type: "audio-devices", inputs: [], outputs: [], outputSupported: outputSupported });
    });
  }

  function applyAudioOutput(audio) {
    if (!audio || !audioOutputId) return;
    if (typeof audio.setSinkId !== "function") return;
    try {
      var result = audio.setSinkId(audioOutputId);
      if (result && typeof result.catch === "function") {
        result.catch(function () { post({ type: "audio-output-failed", deviceId: audioOutputId }); });
      }
    } catch (error) {
      post({ type: "audio-output-failed", deviceId: audioOutputId });
    }
  }

  function setAudioOutput(deviceId) {
    audioOutputId = typeof deviceId === "string" ? deviceId : "";
    if (audioOutputId && !supportsSinkSelection()) {
      post({ type: "audio-output-failed", deviceId: audioOutputId });
      return;
    }
    var audios = [];
    peers.forEach(function (peer) { if (peer && peer.audio) audios.push(peer.audio); });
    if (sfu && sfu.audios) {
      sfu.audios.forEach(function (audio) { if (audio) audios.push(audio); });
    }
    var chain = Promise.resolve();
    audios.forEach(function (audio) {
      chain = chain.then(function () {
        if (typeof audio.setSinkId !== "function") return;
        return audio.setSinkId(audioOutputId);
      });
    });
    chain.then(function () {
      post({ type: "audio-output-applied", deviceId: audioOutputId });
    }, function () {
      post({ type: "audio-output-failed", deviceId: audioOutputId });
    });
  }

  function acquireMicStream(deviceId, allowFallback) {
    var media = navigator.mediaDevices;
    if (!media || typeof media.getUserMedia !== "function") {
      return Promise.reject(new Error("microphone is not available"));
    }
    if (!deviceId) {
      return media.getUserMedia({ audio: audioConstraints(), video: false }).then(function (stream) {
        return { stream: stream, inputId: "", fellBack: false };
      });
    }
    var withDevice = audioConstraints();
    withDevice.deviceId = { exact: deviceId };
    return media.getUserMedia({ audio: withDevice, video: false }).then(function (stream) {
      return { stream: stream, inputId: deviceId, fellBack: false };
    }, function (error) {
      var name = error && error.name;
      if (!allowFallback || !(name === "OverconstrainedError" || name === "NotFoundError")) {
        return Promise.reject(error);
      }
      return media.getUserMedia({ audio: audioConstraints(), video: false }).then(function (stream) {
        return { stream: stream, inputId: "", fellBack: true };
      });
    });
  }

  function cameraSwitchable(track) {
    var facing = "";
    try {
      if (track && typeof track.getSettings === "function") {
        var settings = track.getSettings();
        if (settings && (settings.facingMode === "user" || settings.facingMode === "environment")) {
          facing = settings.facingMode;
        }
      }
    } catch (error) {}
    var media = navigator.mediaDevices;
    if (media && typeof media.enumerateDevices === "function") {
      return Promise.resolve(media.enumerateDevices()).then(function (devices) {
        var count = 0;
        for (var i = 0; i < devices.length; i++) {
          if (devices[i] && devices[i].kind === "videoinput") count += 1;
        }
        return count > 0 ? count > 1 : facing !== "";
      }).catch(function () { return facing !== ""; });
    }
    return Promise.resolve(facing !== "");
  }

  function attachCameraEnded(track) {
    track.onended = function () {
      if (cameraTrack !== track) return;
      cameraTrack = null;
      stopCameraSending();
      renderStage();
      post({ type: "camera-state", on: false });
    };
  }

  function postCameraState(track, request) {
    return cameraSwitchable(track).then(function (switchable) {
      if (stopped || request !== cameraRequest || cameraTrack !== track) return;
      post({ type: "camera-state", on: true, switchable: switchable });
    });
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

  function bytesToBase64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function base64ToBytes(text) {
    var s = atob(text);
    var bytes = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  }

  function pipeBytes(bytes, stream) {
    return new Response(new Blob([bytes]).stream().pipeThrough(stream))
      .arrayBuffer()
      .then(function (buffer) { return new Uint8Array(buffer); });
  }

  function packSdp(sdp) {
    return pipeBytes(
      new TextEncoder().encode(sdp),
      new CompressionStream("deflate-raw")
    ).then(bytesToBase64);
  }

  function unpackSdp(z) {
    return pipeBytes(
      base64ToBytes(z),
      new DecompressionStream("deflate-raw")
    ).then(function (bytes) { return new TextDecoder().decode(bytes); });
  }

  function signalBytes(signal) {
    return new TextEncoder().encode(JSON.stringify(signal)).length;
  }

  function pickVideoCodecs() {
    try {
      if (typeof RTCRtpSender === "undefined" || typeof RTCRtpSender.getCapabilities !== "function") return null;
      var codecs = RTCRtpSender.getCapabilities("video");
      var list = codecs && Array.isArray(codecs.codecs) ? codecs.codecs : [];
      var picked = [];
      var hasVp8 = false;
      for (var i = 0; i < list.length; i++) {
        var mime = String(list[i].mimeType || "").toLowerCase();
        if (mime === "video/vp8") { hasVp8 = true; picked.push(list[i]); }
        else if (mime === "video/rtx") { picked.push(list[i]); }
      }
      return hasVp8 ? picked : null;
    } catch (error) {
      return null;
    }
  }

  function probeVideo() {
    return new Promise(function (resolve) {
      try {
        if (
          typeof RTCPeerConnection === "undefined" ||
          typeof RTCRtpTransceiver === "undefined" ||
          typeof RTCRtpSender === "undefined" ||
          typeof CompressionStream === "undefined" ||
          typeof DecompressionStream === "undefined" ||
          typeof RTCRtpTransceiver.prototype.setCodecPreferences !== "function" ||
          typeof RTCRtpSender.prototype.setParameters !== "function"
        ) {
          resolve(false);
          return;
        }
        var codecs = pickVideoCodecs();
        if (!codecs) { resolve(false); return; }
        videoCodecs = codecs;
        var sample = "v=0\\r\\n";
        packSdp(sample)
          .then(unpackSdp)
          .then(function (text) { resolve(text === sample); })
          .catch(function () { resolve(false); });
      } catch (error) {
        resolve(false);
      }
    });
  }

  function preferVp8(transceiver) {
    if (!videoCodecs || !transceiver || typeof transceiver.setCodecPreferences !== "function") return;
    try {
      transceiver.setCodecPreferences(videoCodecs);
    } catch (error) {}
  }

  function getStage() {
    return document.getElementById("stage");
  }

  function updateVideoActive(active) {
    if (active === lastVideoActive) return;
    lastVideoActive = active;
    post({ type: "video-active", active: active });
  }

  function renderStage() {
    var entries = [];
    if (cameraTrack && cameraTrack.readyState === "live") {
      entries.push({ key: "local:camera", track: cameraTrack, local: true, screen: false });
    }
    if (screenTrack && screenTrack.readyState === "live") {
      entries.push({ key: "local:screen", track: screenTrack, local: false, screen: true });
    }
    peers.forEach(function (peer) {
      if (!remoteVideoPaused && !peer.autoPauseCamera && peer.remote.camera && !peer.remote.camera.muted) {
        entries.push({ key: peer.id + ":camera", track: peer.remote.camera, local: false, screen: false });
      }
      if (!remoteVideoPaused && peer.remote.screen && !peer.remote.screen.muted) {
        entries.push({ key: peer.id + ":screen", track: peer.remote.screen, local: false, screen: true });
      }
    });
    updateVideoActive(entries.length > 0);
    var key = entries.map(function (entry) { return entry.key; }).join("|");
    if (key === lastStageKey) return;
    lastStageKey = key;
    var stage = getStage();
    if (!stage) return;
    while (stage.firstChild) stage.removeChild(stage.firstChild);
    entries.forEach(function (entry) {
      var tile = document.createElement("div");
      tile.className = entry.screen ? "tile screen" : entry.local ? "tile local" : "tile";
      var video = document.createElement("video");
      video.autoplay = true;
      video.muted = true;
      video.setAttribute("playsinline", "");
      video.srcObject = new MediaStream([entry.track]);
      tile.appendChild(video);
      stage.appendChild(tile);
      var playing = video.play();
      if (playing && typeof playing.catch === "function") playing.catch(function () {});
    });
  }

  function stopPeer(peer) {
    if (!peer || peer.closed) return;
    peer.closed = true;
    try {
      if (peer.pc) {
        peer.pc.onicecandidate = null;
        peer.pc.ontrack = null;
        peer.pc.onconnectionstatechange = null;
        peer.pc.close();
      }
    } catch (error) {}
    try {
      if (peer.audio) {
        peer.audio.pause();
        peer.audio.srcObject = null;
        if (peer.audio.parentNode) peer.audio.parentNode.removeChild(peer.audio);
      }
    } catch (error) {}
    peer.audio = null;
    peer.remote.camera = null;
    peer.remote.screen = null;
    peer.pending = [];
  }

  function closePeer(peerId) {
    var peer = peers.get(peerId);
    if (peer) {
      stopPeer(peer);
      peers.delete(peerId);
    }
    earlySignals.delete(peerId);
    renderStage();
  }

  function stopCameraSending() {
    peers.forEach(function (peer) {
      if (peer.video && peer.video.camera && peer.video.camera.sender && typeof peer.video.camera.sender.replaceTrack === "function") {
        try { peer.video.camera.sender.replaceTrack(null).catch(function () {}); } catch (error) {}
      }
    });
  }

  function stopCameraTrack() {
    var track = cameraTrack;
    cameraTrack = null;
    if (track) {
      try { track.onended = null; track.stop(); } catch (error) {}
    }
    stopCameraSending();
  }

  function stopScreenSending() {
    peers.forEach(function (peer) {
      if (peer.video && peer.video.screen && peer.video.screen.sender && typeof peer.video.screen.sender.replaceTrack === "function") {
        try { peer.video.screen.sender.replaceTrack(null).catch(function () {}); } catch (error) {}
      }
    });
  }

  function stopScreenTrack() {
    var track = screenTrack;
    screenTrack = null;
    if (track) {
      try { track.onended = null; track.stop(); } catch (error) {}
    }
    stopScreenSending();
  }

  function stopAll() {
    stopped = true;
    started = false;
    stopSfuPage();
    cameraRequest += 1;
    screenRequest += 1;
    micRequestSeq += 1;
    micQueue = Promise.resolve();
    appliedAudioInputId = "";
    var hadCamera = cameraTrack !== null;
    var hadScreen = screenTrack !== null;
    stopCameraTrack();
    stopScreenTrack();
    if (qualityTimer !== null) {
      clearInterval(qualityTimer);
      qualityTimer = null;
    }
    qualityInFlight = false;
    cpuLimitedUntil = 0;
    lastCpuLimited = false;
    lastCrowd = false;
    lastSendQuality = { camera: null, screen: null };
    videoQuality = "auto";
    remoteVideoPaused = false;
    pauseSeq = 0;
    peers.forEach(function (peer) { stopPeer(peer); });
    peers.clear();
    earlySignals.clear();
    if (micStream) {
      try {
        micStream.getTracks().forEach(function (track) { track.stop(); });
      } catch (error) {}
      micStream = null;
    }
    micPromise = null;
    lastStageKey = "";
    var stage = getStage();
    if (stage) {
      while (stage.firstChild) stage.removeChild(stage.firstChild);
    }
    if (hadCamera) post({ type: "camera-state", on: false });
    if (hadScreen) post({ type: "screen-state", on: false });
    updateVideoActive(false);
  }

  var ADAPTIVE_LEVELS = ["high", "medium", "low", "paused", "audio"];
  var ADAPTIVE_ENCODINGS = {
    camera: {
      high: { active: true, bitrate: 400000, fps: 15, scale: 1 },
      medium: { active: true, bitrate: 200000, fps: 12, scale: 2 },
      low: { active: true, bitrate: 100000, fps: 8, scale: 4 },
      paused: { active: false, bitrate: 100000, fps: 8, scale: 4 },
      audio: { active: false, bitrate: 100000, fps: 8, scale: 4 }
    },
    screen: {
      high: { active: true, bitrate: 1500000, fps: 15, scale: 1 },
      medium: { active: true, bitrate: 800000, fps: 5, scale: 1.5 },
      low: { active: true, bitrate: 400000, fps: 2, scale: 1.5 },
      paused: { active: true, bitrate: 200000, fps: 1, scale: 2 },
      audio: { active: false, bitrate: 200000, fps: 1, scale: 2 }
    }
  };
  var Q_MAX_DT = 2000;
  function qPolls(n) { return n * 2000 - 1000; }
  var Q_DOWN_MS = qPolls(2);
  var Q_UP_POLLS = 5;
  var Q_MAX_UP_POLLS = 40;
  var Q_FAILED_UP_MS = qPolls(3) + 2000;
  var Q_GUARD_MS = qPolls(3);
  var Q_RELEASE_POLLS = 5;
  var Q_MAX_RELEASE_POLLS = 40;
  var Q_FAILED_RELEASE_MS = qPolls(15) + 2000;

  function lowerLevel(a, b) {
    return ADAPTIVE_LEVELS.indexOf(a) >= ADAPTIVE_LEVELS.indexOf(b) ? a : b;
  }

  function stepLevel(level, by, floor) {
    var current = ADAPTIVE_LEVELS.indexOf(level);
    var i = Math.min(ADAPTIVE_LEVELS.length - 1, Math.max(0, current + by));
    if (by === 1 && i > ADAPTIVE_LEVELS.indexOf(floor)) {
      return ADAPTIVE_LEVELS[Math.max(current, ADAPTIVE_LEVELS.indexOf(floor))];
    }
    return ADAPTIVE_LEVELS[i];
  }

  function preferenceLevel(mode) {
    if (mode === "save") return "medium";
    if (mode === "voice") return "low";
    return "high";
  }

  function effectiveLevel(level, preference, peerCount, cpuLimited) {
    var effective = lowerLevel(level, preferenceLevel(preference));
    if (peerCount >= 3) effective = lowerLevel(effective, "medium");
    if (cpuLimited) effective = lowerLevel(effective, peerCount >= 3 ? "low" : "medium");
    return effective;
  }

  function encodingForLevel(slot, level, preference, peerCount, cpuLimited, paused) {
    var effective = effectiveLevel(level, preference, peerCount, cpuLimited);
    var base = ADAPTIVE_ENCODINGS[slot][effective];
    return {
      level: effective,
      encoding: {
        active: base.active && !paused,
        bitrate: base.bitrate,
        fps: base.fps,
        scale: base.scale
      }
    };
  }

  function videoPeerCount() {
    var count = 0;
    peers.forEach(function (peer) {
      if (!peer.closed && peer.video) count += 1;
    });
    return count;
  }

  function cpuLimitedNow() {
    return Date.now() < cpuLimitedUntil;
  }

  function audioBitrateForLevel(level) {
    return level === "audio" ? 16384 : null;
  }

  function createLinkQuality() {
    return {
      level: "high",
      audioOnly: false,
      reading: null,
      prev: null,
      rttWindow: [],
      pathId: null,
      badRun: 0,
      goodRun: 0,
      upPolls: Q_UP_POLLS,
      upAt: -Infinity,
      severeRun: 0,
      calmRun: 0,
      releasePolls: Q_RELEASE_POLLS,
      releaseAt: -Infinity
    };
  }

  function linkSendLevel(state) {
    return state.audioOnly ? "audio" : state.level;
  }

  function statNum(value) {
    return typeof value === "number" && isFinite(value) ? value : null;
  }

  function statsItems(report) {
    var items = [];
    function push(value) {
      if (value && typeof value === "object" && !Array.isArray(value)) items.push(value);
    }
    if (Array.isArray(report)) {
      report.forEach(push);
      return items;
    }
    if (report && typeof report.forEach === "function") {
      report.forEach(push);
      return items;
    }
    if (report && typeof report.values === "function") {
      report.values().forEach(push);
      return items;
    }
    if (report && typeof report === "object") {
      Object.keys(report).forEach(function (key) { push(report[key]); });
    }
    return items;
  }

  function selectedPairId(items) {
    var i;
    for (i = 0; i < items.length; i++) {
      if (items[i].type === "transport" && typeof items[i].selectedCandidatePairId === "string") {
        return items[i].selectedCandidatePairId;
      }
    }
    var fallback = null;
    for (i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.type !== "candidate-pair" || typeof item.id !== "string") continue;
      if (item.selected === true) return item.id;
      if (item.state === "succeeded" && item.nominated === true) fallback = item.id;
    }
    return fallback;
  }

  function sampleLinkItems(items, at) {
    var packetsSent = 0;
    var bytesSent = 0;
    var remoteRttMs = null;
    var pairRttMs = null;
    var pairSeq = null;
    var available = null;
    var limitation = null;
    var bandwidthLimited = false;
    var reports = {};
    var rtts = {};
    var byId = new Map();
    var i;
    for (i = 0; i < items.length; i++) {
      if (typeof items[i].id === "string") byId.set(items[i].id, items[i]);
    }
    for (i = 0; i < items.length; i++) {
      var s = items[i];
      if (s.type === "remote-inbound-rtp") {
        var local = typeof s.localId === "string" ? byId.get(s.localId) : null;
        var sent = local ? statNum(local.packetsSent) : null;
        if (sent !== null) packetsSent += sent;
        if (typeof s.id === "string" && typeof s.fractionLost === "number") {
          var seq = statNum(s.reportsReceived);
          if (seq === null) seq = statNum(s.timestamp);
          if (seq !== null) reports[s.id] = { seq: seq, fractionLost: s.fractionLost };
        }
        if (typeof s.roundTripTime === "number") {
          var ms = s.roundTripTime * 1000;
          remoteRttMs = remoteRttMs === null ? ms : Math.max(remoteRttMs, ms);
          var rseq = statNum(s.roundTripTimeMeasurements);
          if (rseq === null) rseq = statNum(s.reportsReceived);
          if (rseq === null) rseq = statNum(s.timestamp);
          if (typeof s.id === "string" && rseq !== null) rtts[s.id] = { seq: rseq, rttMs: ms };
        }
      } else if (s.type === "outbound-rtp") {
        if (typeof s.bytesSent === "number") bytesSent += s.bytesSent;
        if (s.kind !== "video" || s.active === false) continue;
        var reason = s.qualityLimitationReason;
        if (reason === "bandwidth") bandwidthLimited = true;
        if (reason === "cpu" || (reason === "bandwidth" && limitation !== "cpu")) limitation = reason;
        else if (limitation === null && typeof reason === "string") limitation = reason === "none" ? "none" : "other";
      }
    }
    var pathId = selectedPairId(items);
    var pair = pathId !== null ? byId.get(pathId) : null;
    if (pair) {
      available = statNum(pair.availableOutgoingBitrate);
      var prtt = statNum(pair.currentRoundTripTime);
      if (prtt !== null) {
        pairRttMs = prtt * 1000;
        pairSeq = statNum(pair.responsesReceived);
      }
    }
    if (Object.keys(rtts).length === 0 && pairRttMs !== null) {
      rtts["candidate-pair"] = pairSeq !== null
        ? { seq: pairSeq, rttMs: pairRttMs }
        : { seq: 0, rttMs: pairRttMs, byValue: true };
    }
    return {
      at: at,
      packetsSent: packetsSent,
      rttMs: remoteRttMs !== null ? remoteRttMs : pairRttMs,
      availableOutgoingBitrate: available,
      pathId: pathId,
      bytesSent: bytesSent,
      reports: reports,
      rtts: Object.keys(rtts).length > 0 ? rtts : undefined,
      limitation: limitation,
      bandwidthLimited: bandwidthLimited
    };
  }

  function freshRtt(prev, next) {
    if (!next.rtts) return next.rttMs;
    var rtt = null;
    var ids = Object.keys(next.rtts);
    for (var i = 0; i < ids.length; i++) {
      var r = next.rtts[ids[i]];
      var before = prev && prev.rtts ? prev.rtts[ids[i]] : undefined;
      if (before !== undefined && (r.byValue ? r.rttMs === before.rttMs : r.seq <= before.seq)) continue;
      rtt = rtt === null ? r.rttMs : Math.max(rtt, r.rttMs);
    }
    return rtt;
  }

  function reportedLoss(prev, next) {
    var ids = Object.keys(next.reports);
    if (ids.length === 0) return undefined;
    var fresh = ids.filter(function (id) {
      var before = prev.reports[id];
      return before !== undefined && next.reports[id].seq > before.seq;
    });
    if (fresh.length === 0) return null;
    var sum = 0;
    fresh.forEach(function (id) { sum += next.reports[id].fractionLost; });
    return sum / fresh.length;
  }

  function gradeLinkSample(prev, next, minRttMs) {
    var sent = next.packetsSent - prev.packetsSent;
    var fromReports = reportedLoss(prev, next);
    var lossRatio = sent < 20 ? null : (fromReports === undefined ? null : fromReports);
    var rtt = freshRtt(prev, next);
    var rttRiseMs = rtt !== null && minRttMs !== null ? Math.max(0, rtt - minRttMs) : null;
    var seconds = (next.at - prev.at) / 1000;
    var sendingBps = seconds > 0 ? ((next.bytesSent - prev.bytesSent) * 8) / seconds : 0;
    var bandwidth = next.bandwidthLimited || next.limitation === "bandwidth";
    var starved = (bandwidth || (next.limitation !== null && next.limitation !== "none" && next.limitation !== "cpu")) &&
      next.availableOutgoingBitrate !== null && sendingBps > 0 &&
      next.availableOutgoingBitrate < sendingBps * 0.8;
    var loss = lossRatio || 0;
    var rise = rttRiseMs || 0;
    var grade;
    if (loss >= 0.1 || rise >= 400) grade = "severe";
    else if (loss >= 0.03 || rise >= 150 || bandwidth || starved) grade = "bad";
    else if (loss < 0.015 && rise < 75) grade = "good";
    else grade = "ok";
    var lossPending = sent >= 20 && fromReports === null;
    var lossFresh = sent >= 20 && typeof fromReports === "number";
    var rttPending = next.rtts !== undefined && rtt === null;
    return {
      grade: grade,
      lossRatio: lossRatio,
      pending: (grade === "good" || grade === "ok") && (lossPending || (rttPending && !lossFresh)),
      observed: lossFresh || rtt !== null,
      severeEvidence: (lossRatio || 0) >= 0.1 || (next.rtts !== undefined && rise >= 400),
      rttRiseMs: rttRiseMs,
      cpuLimited: next.limitation === "cpu",
      congested: loss >= 0.03 || rise >= 150 || starved
    };
  }

  function guardLinkQuality(state, reading, at, dt) {
    if (reading.grade === "severe" && !reading.severeEvidence) {
      state.calmRun = 0;
    } else if (reading.grade === "severe") {
      state.calmRun = 0;
      state.severeRun += dt;
      if (!state.audioOnly && state.severeRun >= Q_GUARD_MS) {
        state.audioOnly = true;
        state.severeRun = 0;
        state.level = "paused";
        state.goodRun = 0;
        if (at - state.releaseAt <= Q_FAILED_RELEASE_MS) {
          state.releasePolls = Math.min(Q_MAX_RELEASE_POLLS, state.releasePolls * 2);
          state.releaseAt = -Infinity;
        }
      }
    } else if (reading.pending) {
    } else {
      if (reading.grade !== "bad" || reading.observed) state.severeRun = 0;
      state.calmRun = reading.grade === "good" ? state.calmRun + dt : 0;
      if (state.audioOnly && state.calmRun >= qPolls(state.releasePolls)) {
        state.audioOnly = false;
        state.calmRun = 0;
        state.releaseAt = at;
      } else if (!state.audioOnly && state.calmRun >= qPolls(Q_MAX_RELEASE_POLLS)) {
        state.releasePolls = Q_RELEASE_POLLS;
      }
    }
  }

  function pushLinkQuality(state, sample) {
    if (state.prev && sample.at <= state.prev.at) return null;
    var prev = state.prev;
    state.prev = sample;
    var switched = false;
    if (sample.pathId !== null && sample.pathId !== undefined) {
      switched = state.pathId !== null && state.pathId !== sample.pathId;
      if (switched) state.rttWindow = [];
      state.pathId = sample.pathId;
    }
    var rtt = freshRtt(prev, sample);
    if (rtt !== null && !switched) state.rttWindow.push({ at: sample.at, rttMs: rtt });
    while (state.rttWindow.length > 0 && state.rttWindow[0].at < sample.at - 180000) state.rttWindow.shift();
    var minRttMs = null;
    if (state.rttWindow.length > 0) {
      minRttMs = state.rttWindow[0].rttMs;
      for (var i = 1; i < state.rttWindow.length; i++) minRttMs = Math.min(minRttMs, state.rttWindow[i].rttMs);
    }
    if (!prev) return null;
    var reading = gradeLinkSample(prev, sample, minRttMs);
    state.reading = reading;
    var dt = Math.min(sample.at - prev.at, Q_MAX_DT);
    var before = linkSendLevel(state);
    guardLinkQuality(state, reading, sample.at, dt);
    if (reading.grade === "bad" || reading.grade === "severe") {
      state.goodRun = 0;
      state.badRun += dt;
      if (state.badRun >= Q_DOWN_MS) {
        state.badRun = 0;
        state.level = stepLevel(state.level, 1, reading.grade === "severe" ? "paused" : "low");
        if (state.level !== before && sample.at - state.upAt <= Q_FAILED_UP_MS) {
          state.upPolls = Math.min(Q_MAX_UP_POLLS, state.upPolls * 2);
          state.upAt = -Infinity;
        }
      }
    } else if (reading.pending) {
    } else {
      state.badRun = 0;
      state.goodRun = reading.grade === "good" ? state.goodRun + dt : 0;
      if (state.audioOnly) {
        state.goodRun = 0;
      } else if (state.goodRun >= qPolls(state.upPolls) && state.level !== "high") {
        state.goodRun = 0;
        state.level = stepLevel(state.level, -1);
        state.upAt = sample.at;
      } else if (state.goodRun >= qPolls(Q_MAX_UP_POLLS)) {
        state.upPolls = Q_UP_POLLS;
      }
    }
    return linkSendLevel(state) === before ? null : linkSendLevel(state);
  }

  function sampleReceiveItems(items, cameraMid, trackId) {
    var out = { packetsReceived: 0, packetsLost: 0, framesDecoded: 0, framesDropped: 0 };
    function num(value) { return typeof value === "number" && isFinite(value) ? value : 0; }
    for (var i = 0; i < items.length; i++) {
      var s = items[i];
      if (s.type !== "inbound-rtp") continue;
      out.packetsReceived += num(s.packetsReceived);
      out.packetsLost += Math.max(0, num(s.packetsLost));
      var isCamera = s.kind === "video" &&
        ((!!cameraMid && s.mid === cameraMid) || (!!trackId && s.trackIdentifier === trackId));
      if (isCamera) {
        out.framesDecoded += num(s.framesDecoded);
        out.framesDropped += num(s.framesDropped);
      }
    }
    return out;
  }

  function createReceiveHealth() {
    return { paused: false, prev: null, bad: 0, good: 0, resumeSamples: 5, sinceResume: Infinity };
  }

  function pushReceiveHealth(state, sample) {
    var prev = state.prev;
    state.prev = sample;
    if (!prev) return null;
    state.sinceResume += 1;
    var received = sample.packetsReceived - prev.packetsReceived;
    var lost = sample.packetsLost - prev.packetsLost;
    var decoded = sample.framesDecoded - prev.framesDecoded;
    var dropped = sample.framesDropped - prev.framesDropped;
    if (received < 0 || lost < 0 || decoded < 0 || dropped < 0) return null;
    if (received + lost < 20) return null;
    var loss = lost / (received + lost);
    var frames = decoded + dropped;
    var dropRatio = frames >= 10 ? dropped / frames : 0;
    if (!state.paused) {
      if (loss >= 0.1 || dropRatio >= 0.3) state.bad += 1;
      else state.bad = 0;
      if (state.bad < 2) return null;
      state.bad = 0;
      state.good = 0;
      if (state.sinceResume <= 3) state.resumeSamples = Math.min(state.resumeSamples * 2, 40);
      state.paused = true;
      return true;
    }
    if (loss < 0.03) state.good += 1;
    else state.good = 0;
    if (state.good < state.resumeSamples) return null;
    state.good = 0;
    state.sinceResume = 0;
    state.paused = false;
    return false;
  }

  function applyPeerAudioEncoding(peer, bitrate) {
    if (!peer || peer.closed || !peer.pc || typeof peer.pc.getSenders !== "function") return;
    if (peer.audioBitrate === bitrate) return;
    try {
      var applied = false;
      var senders = peer.pc.getSenders();
      for (var i = 0; i < senders.length; i++) {
        var sender = senders[i];
        if (!sender || !sender.track || sender.track.kind !== "audio") continue;
        if (typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") continue;
        var params = sender.getParameters();
        if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) continue;
        for (var j = 0; j < params.encodings.length; j++) {
          if (bitrate === null) delete params.encodings[j].maxBitrate;
          else params.encodings[j].maxBitrate = bitrate;
        }
        var result = sender.setParameters(params);
        if (result && typeof result.catch === "function") result.catch(function () {});
        applied = true;
      }
      if (applied) peer.audioBitrate = bitrate;
    } catch (error) {}
  }

  function applySenderEncoding(sender, plan) {
    if (!sender || typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") return;
    try {
      var params = sender.getParameters();
      if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) return;
      var limit = plan;
      for (var i = 0; i < params.encodings.length; i++) {
        var encoding = params.encodings[i];
        encoding.active = limit.active;
        encoding.maxBitrate = limit.bitrate;
        encoding.maxFramerate = limit.fps;
        encoding.scaleResolutionDownBy = limit.scale;
      }
      var result = sender.setParameters(params);
      if (result && typeof result.catch === "function") result.catch(function () {});
    } catch (error) {}
  }

  function applyPeerEncoding(peer) {
    if (!peer || peer.closed) return;
    var level = peer.link ? linkSendLevel(peer.link) : "high";
    var count = videoPeerCount();
    var cpu = cpuLimitedNow();
    if (peer.video) {
      var pause = peer.pause || { camera: false, screen: false };
      var camera = encodingForLevel("camera", level, videoQuality, count, cpu, pause.camera === true);
      var screen = encodingForLevel("screen", level, videoQuality, count, cpu, pause.screen === true);
      applySenderEncoding(peer.video.camera && peer.video.camera.sender, camera.encoding);
      applySenderEncoding(peer.video.screen && peer.video.screen.sender, screen.encoding);
    }
    applyPeerAudioEncoding(peer, audioBitrateForLevel(level));
  }

  function syncSendQuality() {
    var count = videoPeerCount();
    var cpu = cpuLimitedNow();
    var cameraLevels = [];
    var screenLevels = [];
    peers.forEach(function (peer) {
      if (peer.closed || !peer.video) return;
      var level = linkSendLevel(peer.link);
      var pause = peer.pause || { camera: false, screen: false };
      var camera = encodingForLevel("camera", level, videoQuality, count, cpu, pause.camera === true);
      var screen = encodingForLevel("screen", level, videoQuality, count, cpu, pause.screen === true);
      var cameraTrack = peer.video.camera && peer.video.camera.sender && peer.video.camera.sender.track;
      var screenTrack = peer.video.screen && peer.video.screen.sender && peer.video.screen.sender.track;
      if (cameraTrack && !pause.camera) cameraLevels.push(camera.level);
      if (screenTrack && !pause.screen) screenLevels.push(screen.level);
    });
    function worst(levels) {
      if (levels.length === 0) return null;
      var out = levels[0];
      for (var i = 1; i < levels.length; i++) out = lowerLevel(out, levels[i]);
      return out === "high" ? null : out;
    }
    var next = { camera: worst(cameraLevels), screen: worst(screenLevels) };
    if (next.camera === lastSendQuality.camera && next.screen === lastSendQuality.screen) return;
    lastSendQuality = next;
    post({ type: "send-quality", camera: next.camera, screen: next.screen });
  }

  function pollQuality() {
    if (stopped || !started || qualityInFlight) return;
    var entries = [];
    peers.forEach(function (peer) {
      if (!peer.closed && peer.pc && peer.pc.connectionState === "connected" && typeof peer.pc.getStats === "function") {
        entries.push(peer);
      }
    });
    if (entries.length === 0) return;
    qualityInFlight = true;
    var now = Date.now();
    var anyCpu = false;
    var changed = [];
    var work = entries.map(function (peer) {
      return Promise.resolve().then(function () { return peer.pc.getStats(); }).then(function (report) {
        if (stopped || peer.closed) return;
        var items = statsItems(report);
        var before = linkSendLevel(peer.link);
        pushLinkQuality(peer.link, sampleLinkItems(items, now));
        if (peer.link.reading && peer.link.reading.cpuLimited) anyCpu = true;
        if (peer.video) {
          var cameraMid = peer.video.camera && peer.video.camera.mid;
          if (!cameraMid && peer.videoMids) cameraMid = peer.videoMids.camera;
          var trackId = peer.video.camera && peer.video.camera.receiver && peer.video.camera.receiver.track && peer.video.camera.receiver.track.id;
          var paused = pushReceiveHealth(peer.receive, sampleReceiveItems(items, cameraMid, trackId));
          if (paused !== null) {
            peer.autoPauseCamera = paused;
            sendPauseToPeer(peer, true);
            renderStage();
            changed.push(peer);
          }
        }
        if (linkSendLevel(peer.link) !== before) changed.push(peer);
      }).catch(function () {});
    });
    Promise.all(work).then(function () {
      if (stopped) return;
      if (anyCpu) cpuLimitedUntil = now + 30000;
      var cpu = cpuLimitedNow();
      var crowd = videoPeerCount() >= 3;
      lastCpuLimited = cpu;
      lastCrowd = crowd;
      entries.forEach(function (peer) {
        if (peer.closed) return;
        applyPeerEncoding(peer);
      });
      syncSendQuality();
    }).catch(function () {}).then(function () { qualityInFlight = false; });
  }

  function sendPauseToPeer(peer, advanceSeq) {
    if (!peer || peer.closed || !(peer.video || peer.videoMids)) return;
    if (advanceSeq === true) pauseSeq += 1;
    post({
      type: "signal",
      peerId: peer.id,
      signal: {
        type: "video_pause",
        seq: pauseSeq,
        camera: remoteVideoPaused || peer.autoPauseCamera === true,
        screen: remoteVideoPaused
      }
    });
  }

  function sendPauseSignals() {
    pauseSeq += 1;
    peers.forEach(function (peer) { sendPauseToPeer(peer, false); });
  }

  function flushCandidates(peer) {
    if (!peer.pc || !peer.pc.remoteDescription) return Promise.resolve();
    var pending = peer.pending.splice(0);
    return pending.reduce(function (chain, candidate) {
      return chain.then(function () {
        return peer.pc.addIceCandidate(candidate).catch(function () {});
      });
    }, Promise.resolve());
  }

  function addVideoTransceivers(pc) {
    var camera = pc.addTransceiver("video", { direction: "sendrecv" });
    preferVp8(camera);
    var screen = pc.addTransceiver("video", { direction: "sendrecv" });
    preferVp8(screen);
    return { camera: camera, screen: screen };
  }

  function videoMidsOf(peer) {
    if (!peer.video) return null;
    var camera = peer.video.camera && peer.video.camera.mid;
    var screen = peer.video.screen && peer.video.screen.mid;
    if (!camera || !screen || camera === screen) return null;
    return { camera: camera, screen: screen };
  }

  function attachLocalCamera(peer) {
    if (!peer.video || !cameraTrack || cameraTrack.readyState !== "live") return;
    var sender = peer.video.camera && peer.video.camera.sender;
    if (!sender || typeof sender.replaceTrack !== "function") return;
    try { sender.replaceTrack(cameraTrack).catch(function () {}); } catch (error) {}
  }

  function attachLocalScreen(peer) {
    if (!peer.video || !screenTrack || screenTrack.readyState !== "live") return;
    var sender = peer.video.screen && peer.video.screen.sender;
    if (!sender || typeof sender.replaceTrack !== "function") return;
    try { sender.replaceTrack(screenTrack).catch(function () {}); } catch (error) {}
  }

  function findTransceiver(pc, mids, kind) {
    var mid = mids[kind];
    var list = typeof pc.getTransceivers === "function" ? pc.getTransceivers() : [];
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      var receiverKind = t.receiver && t.receiver.track && t.receiver.track.kind;
      if (t.mid === mid && receiverKind === "video") return t;
    }
    return null;
  }

  function adoptVideoTransceivers(pc, mids) {
    var camera = findTransceiver(pc, mids, "camera");
    var screen = findTransceiver(pc, mids, "screen");
    if (!camera || !screen) return null;
    camera.direction = "sendrecv";
    screen.direction = "sendrecv";
    preferVp8(camera);
    preferVp8(screen);
    return { camera: camera, screen: screen };
  }

  function postVideoDeclined(peerId) {
    post({ type: "signal", peerId: peerId, signal: { type: "video_declined" } });
  }

  function handleSignal(peer, signal) {
    if (peer.closed || !signal) return Promise.resolve();
    if (signal.type === "video_declined") {
      if (peer.offerer && peer.video) {
        closePeer(peer.id);
        ensurePeer(peer.id, true, false);
      }
      return Promise.resolve();
    }
    if (signal.type === "video_pause") {
      if (typeof signal.seq === "number" && signal.seq > (peer.pauseSeq || -1)) {
        peer.pauseSeq = signal.seq;
        peer.pause = { camera: signal.camera === true, screen: signal.screen === true };
        applyPeerEncoding(peer);
      }
      return Promise.resolve();
    }
    if (signal.type === "offer") {
      var compressed = typeof signal.z === "string";
      var sdpPromise = compressed
        ? (!videoCapable || !signal.mids
            ? Promise.resolve(null)
            : unpackSdp(signal.z).catch(function () { return null; }))
        : Promise.resolve(signal.sdp);
      return sdpPromise.then(function (sdp) {
        if (peer.closed) return;
        if (!sdp) {
          postVideoDeclined(peer.id);
          if (compressed) closePeer(peer.id);
          return;
        }
        if (compressed) peer.videoMids = signal.mids;
        return peer.pc.setRemoteDescription({ type: "offer", sdp: sdp })
          .then(function () {
            if (peer.closed) return null;
            if (compressed) {
              var video = adoptVideoTransceivers(peer.pc, signal.mids);
              if (!video) {
                postVideoDeclined(peer.id);
                closePeer(peer.id);
                return null;
              }
              peer.video = video;
              attachLocalCamera(peer);
              attachLocalScreen(peer);
              applyPeerEncoding(peer);
            }
            return flushCandidates(peer)
              .then(function () { return peer.pc.createAnswer(); })
              .then(function (answer) { return peer.pc.setLocalDescription(answer); })
              .then(function () {
                if (peer.closed) return;
                if (!compressed) {
                  post({
                    type: "signal",
                    peerId: peer.id,
                    signal: { type: "answer", sdp: peer.pc.localDescription.sdp }
                  });
                  return;
                }
                return packSdp(peer.pc.localDescription.sdp).then(function (z) {
                  var answer = { type: "answer", z: z };
                  if (signalBytes(answer) + 64 > MAX_SIGNAL_BYTES) throw new Error("answer too large");
                  if (peer.closed) return;
                  post({ type: "signal", peerId: peer.id, signal: answer });
                  if (remoteVideoPaused || peer.autoPauseCamera) sendPauseToPeer(peer, false);
                }).catch(function () {
                  if (peer.closed) return;
                  postVideoDeclined(peer.id);
                  closePeer(peer.id);
                });
              });
          });
      });
    }
    if (signal.type === "answer") {
      if (typeof signal.z === "string") {
        if (!videoCapable) {
          if (peer.offerer && peer.video) {
            closePeer(peer.id);
            ensurePeer(peer.id, true, false);
          }
          return Promise.resolve();
        }
        return unpackSdp(signal.z)
          .then(function (sdp) {
            if (peer.closed) return;
            return peer.pc.setRemoteDescription({ type: "answer", sdp: sdp })
              .then(function () {
                applyPeerEncoding(peer);
                if (remoteVideoPaused || peer.autoPauseCamera) sendPauseToPeer(peer, false);
                return flushCandidates(peer);
              });
          })
          .catch(function () {
            if (peer.closed) return;
            if (peer.offerer && peer.video) {
              closePeer(peer.id);
              ensurePeer(peer.id, true, false);
            }
          });
      }
      return peer.pc.setRemoteDescription({ type: "answer", sdp: signal.sdp })
        .then(function () { return flushCandidates(peer); });
    }
    if (signal.type === "candidate") {
      if (peer.pc.remoteDescription) {
        return peer.pc.addIceCandidate(signal.candidate).catch(function () {});
      }
      if (peer.pending.length < 128) peer.pending.push(signal.candidate);
    }
    return Promise.resolve();
  }

  function enqueue(peer, task) {
    peer.chain = peer.chain
      .then(function () {
        if (peer.closed) return;
        return task();
      })
      .catch(function (error) {
        if (peer.closed) return;
        post({ type: "failed", peerId: peer.id, message: errorText(error) });
        closePeer(peer.id);
      });
  }

  function sendOffer(peer) {
    if (peer.closed) return Promise.resolve();
    if (!peer.video) {
      post({
        type: "signal",
        peerId: peer.id,
        signal: { type: "offer", sdp: peer.pc.localDescription.sdp }
      });
      return Promise.resolve();
    }
    var mids = videoMidsOf(peer);
    if (!mids) {
      closePeer(peer.id);
      ensurePeer(peer.id, true, false);
      return Promise.resolve();
    }
    return packSdp(peer.pc.localDescription.sdp).then(function (z) {
      var signal = { type: "offer", z: z, mids: mids };
      if (signalBytes(signal) + 64 > MAX_SIGNAL_BYTES) throw new Error("offer too large");
      if (peer.closed) return;
      post({ type: "signal", peerId: peer.id, signal: signal });
      if (remoteVideoPaused || peer.autoPauseCamera) sendPauseToPeer(peer, false);
    }).catch(function () {
      if (peer.closed) return;
      closePeer(peer.id);
      ensurePeer(peer.id, true, false);
    });
  }

  function createPeer(peerId, offerer, video, stream) {
    var pc = new RTCPeerConnection({ iceServers: iceServers });
    var peer = {
      id: peerId,
      pc: pc,
      offerer: offerer,
      pending: [],
      chain: Promise.resolve(),
      closed: false,
      audio: null,
      video: null,
      videoMids: null,
      pause: { camera: false, screen: false },
      pauseSeq: -1,
      remote: { camera: null, screen: null },
      link: createLinkQuality(),
      receive: createReceiveHealth(),
      autoPauseCamera: false,
      audioBitrate: undefined
    };
    pc.onicecandidate = function (event) {
      if (peer.closed || !event.candidate) return;
      post({
        type: "signal",
        peerId: peer.id,
        signal: { type: "candidate", candidate: candidateJson(event.candidate) }
      });
    };
    pc.ontrack = function (event) {
      if (peer.closed) return;
      var track = event.track;
      if (!track) return;
      if (track.kind === "audio") {
        try {
          var audio = document.createElement("audio");
          audio.autoplay = true;
          audio.setAttribute("playsinline", "");
          audio.srcObject = (event.streams && event.streams[0]) || new MediaStream([track]);
          peer.audio = audio;
          applyAudioOutput(audio);
          document.body.appendChild(audio);
          var playing = audio.play();
          if (playing && typeof playing.catch === "function") playing.catch(function () {});
        } catch (error) {}
        return;
      }
      if (track.kind === "video") {
        var mid = event.transceiver && event.transceiver.mid;
        var slot = null;
        var mids = peer.videoMids;
        if (mids && mid === mids.camera) slot = "camera";
        else if (mids && mid === mids.screen) slot = "screen";
        else if (peer.video && event.transceiver === peer.video.camera) slot = "camera";
        else if (peer.video && event.transceiver === peer.video.screen) slot = "screen";
        if (!slot) return;
        peer.remote[slot] = track;
        track.onmute = function () { if (!peer.closed) renderStage(); };
        track.onunmute = function () { if (!peer.closed) renderStage(); };
        track.onended = function () {
          if (peer.closed) return;
          if (peer.remote[slot] === track) peer.remote[slot] = null;
          renderStage();
        };
        renderStage();
      }
    };
    pc.onconnectionstatechange = function () {
      if (peer.closed) return;
      if (pc.connectionState === "connected") {
        applyPeerEncoding(peer);
        syncSendQuality();
        post({ type: "connected", peerId: peer.id });
      } else if (pc.connectionState === "failed") {
        post({ type: "failed", peerId: peer.id, message: "WebRTC connection failed" });
      }
    };
    stream.getAudioTracks().forEach(function (track) { pc.addTrack(track, stream); });
    if (offerer && video) {
      peer.video = addVideoTransceivers(pc);
      attachLocalCamera(peer);
      attachLocalScreen(peer);
      applyPeerEncoding(peer);
    }
    peers.set(peerId, peer);
    syncSendQuality();
    var early = earlySignals.get(peerId) || [];
    earlySignals.delete(peerId);
    early.forEach(function (signal) {
      enqueue(peer, function () { return handleSignal(peer, signal); });
    });
    if (offerer) {
      enqueue(peer, function () {
        return pc.createOffer()
          .then(function (offer) { return pc.setLocalDescription(offer); })
          .then(function () { return sendOffer(peer); });
      });
    }
    return peer;
  }

  function ensurePeer(peerId, offerer, video) {
    return Promise.resolve(micPromise).then(function (stream) {
      if (stopped || !started || !stream) return null;
      if (peers.has(peerId)) return peers.get(peerId);
      try {
        return createPeer(peerId, offerer, video === true, stream);
      } catch (error) {
        post({ type: "failed", peerId: peerId, message: errorText(error) });
        return null;
      }
    });
  }

  function dispatchSignal(peerId, signal) {
    if (!signal || typeof signal !== "object") return;
    if (signal.type === "offer") {
      var existing = peers.get(peerId);
      if (existing) {
        enqueue(existing, function () { return handleSignal(existing, signal); });
        return;
      }
      ensurePeer(peerId, false, false).then(function (peer) {
        if (peer) enqueue(peer, function () { return handleSignal(peer, signal); });
      });
      return;
    }
    var peer = peers.get(peerId);
    if (!peer) {
      var list = earlySignals.get(peerId) || [];
      if (list.length < 128) list.push(signal);
      earlySignals.set(peerId, list);
      return;
    }
    enqueue(peer, function () { return handleSignal(peer, signal); });
  }

  function setCamera(on) {
    var request = ++cameraRequest;
    if (!on) {
      stopCameraTrack();
      renderStage();
      post({ type: "camera-state", on: false });
      return;
    }
    if (stopped || !started) return;
    if (cameraTrack && cameraTrack.readyState === "live") {
      renderStage();
      postCameraState(cameraTrack, request);
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      post({ type: "camera-failed", code: "failed", message: "camera is not available" });
      return;
    }
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 640 },
        height: { ideal: 360 },
        frameRate: { ideal: 15, max: 30 },
        facingMode: { ideal: cameraFacing }
      }
    }).then(function (stream) {
      if (stopped || request !== cameraRequest) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      var track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        post({ type: "camera-failed", code: "notFound", message: "no camera track" });
        return;
      }
      cameraTrack = track;
      try { track.contentHint = "motion"; } catch (error) {}
      attachCameraEnded(track);
      peers.forEach(function (peer) {
        if (peer.video && peer.video.camera && peer.video.camera.sender && typeof peer.video.camera.sender.replaceTrack === "function") {
          try { peer.video.camera.sender.replaceTrack(track).catch(function () {}); } catch (error) {}
        }
        applyPeerEncoding(peer);
      });
      renderStage();
      postCameraState(track, request);
    }).catch(function (error) {
      if (stopped || request !== cameraRequest) return;
      post({ type: "camera-failed", code: cameraErrorCode(error), message: errorText(error) });
      post({ type: "camera-state", on: false });
    });
  }

  function switchCamera() {
    var next = cameraFacing === "user" ? "environment" : "user";
    if (stopped || !started) {
      cameraFacing = next;
      return;
    }
    if (!cameraTrack || cameraTrack.readyState !== "live") {
      cameraFacing = next;
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      post({ type: "camera-switch-failed", code: "failed", message: "camera is not available" });
      return;
    }
    var request = ++cameraRequest;
    var previous = cameraTrack;
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 640 },
        height: { ideal: 360 },
        frameRate: { ideal: 15, max: 30 },
        facingMode: { exact: next }
      }
    }).then(function (stream) {
      if (stopped || request !== cameraRequest) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      var track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        post({ type: "camera-switch-failed", code: "notFound", message: "no camera track" });
        return;
      }
      if (previous) {
        try { previous.onended = null; previous.stop(); } catch (error) {}
      }
      cameraFacing = next;
      cameraTrack = track;
      try { track.contentHint = "motion"; } catch (error) {}
      attachCameraEnded(track);
      peers.forEach(function (peer) {
        if (peer.video && peer.video.camera && peer.video.camera.sender && typeof peer.video.camera.sender.replaceTrack === "function") {
          try { peer.video.camera.sender.replaceTrack(track).catch(function () {}); } catch (error) {}
        }
        applyPeerEncoding(peer);
      });
      renderStage();
      postCameraState(track, request);
    }).catch(function (error) {
      if (stopped || request !== cameraRequest) return;
      post({ type: "camera-switch-failed", code: cameraErrorCode(error), message: errorText(error) });
    });
  }

  function onDenoiseAssets(message) {
    if (message.rnnoise !== undefined) {
      denoiseRnnoiseAssets = message.rnnoise;
      denoiseRnnoiseWaiters.splice(0).forEach(function (resolve) { resolve(denoiseRnnoiseAssets); });
    }
    if (message.deepfilter !== undefined) {
      denoiseDeepFilterAssets = message.deepfilter;
      denoiseDeepFilterWaiters.splice(0).forEach(function (resolve) { resolve(denoiseDeepFilterAssets); });
    }
  }

  function waitForRnnoiseAssets() {
    if (denoiseRnnoiseAssets) return Promise.resolve(denoiseRnnoiseAssets);
    return new Promise(function (resolve) { denoiseRnnoiseWaiters.push(resolve); });
  }

  function waitForDeepFilterAssets() {
    if (denoiseDeepFilterAssets) return Promise.resolve(denoiseDeepFilterAssets);
    return new Promise(function (resolve) { denoiseDeepFilterWaiters.push(resolve); });
  }

  function pageTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        var error = new Error("timed out");
        error.isTimeout = true;
        reject(error);
      }, ms);
      Promise.resolve(promise).then(function (value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      }, function (error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  function base64Bytes(text) {
    var binary = atob(text);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function pageSimdSupported() {
    try {
      return typeof WebAssembly !== "undefined" && WebAssembly.validate(new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0,
        65, 0, 253, 15, 253, 98, 11
      ]));
    } catch (error) { return false; }
  }

  function supportsDenoisePage() {
    return typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined";
  }

  function ensureRunningPage(ctx) {
    if (ctx.state === "running") return Promise.resolve(true);
    if (typeof ctx.resume !== "function") return Promise.resolve(false);
    return Promise.race([
      Promise.resolve(ctx.resume()).catch(function () {}),
      new Promise(function (resolve) { setTimeout(resolve, 1500); })
    ]).then(function () { return ctx.state === "running"; });
  }

  function createBypassPage(ctx) {
    var node = typeof ctx.createGain === "function"
      ? ctx.createGain()
      : { connect: function () {}, disconnect: function () {} };
    return { input: node, node: node, destroy: function () { try { node.disconnect(); } catch (error) {} } };
  }

  function createRnnoisePage(ctx) {
    return pageTimeout(waitForRnnoiseAssets().then(function (assets) {
      if (!assets || !ctx.audioWorklet) throw new Error("RNNoise assets are not available");
      var workletUrl = URL.createObjectURL(new Blob([assets.workletSource], { type: "text/javascript" }));
      return Promise.resolve(ctx.audioWorklet.addModule(workletUrl)).then(function () {
        try { URL.revokeObjectURL(workletUrl); } catch (error) {}
        var bytes = base64Bytes(pageSimdSupported() ? assets.simdWasmBase64 : assets.wasmBase64);
        if (typeof WebAssembly !== "undefined" && WebAssembly.validate && !WebAssembly.validate(bytes)) {
          throw new Error("invalid RNNoise wasm");
        }
        var node = new AudioWorkletNode(ctx, "@sapphi-red/web-noise-suppressor/rnnoise", {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
          processorOptions: { maxChannels: 1, wasmBinary: bytes.buffer }
        });
        return { input: node, node: node, destroy: function () {
          try { node.disconnect(); if (node.port) node.port.postMessage("destroy"); } catch (error) {}
        } };
      });
    }), 5000);
  }

  function createDeepFilterPage(primary, rawStream, events, cancelled) {
    return waitForDeepFilterAssets().then(function (assets) {
      if (!assets) throw new Error("DeepFilter assets are not available");
      if (cancelled()) throw new Error("DeepFilter cancelled");
      var own = new AudioContext({ sampleRate: 48000 });
      if (own.sampleRate !== 48000) throw new Error("unsupported sample rate");
      var workletUrl = URL.createObjectURL(new Blob([assets.workletSource], { type: "text/javascript" }));
      var wasmBytes = base64Bytes(assets.wasmBase64);
      var modelBytes = base64Bytes(assets.modelBase64);
      return Promise.resolve(WebAssembly.compile(wasmBytes.buffer)).then(function (module) {
        return pageTimeout(own.audioWorklet.addModule(workletUrl), 10000).then(function () {
          try { URL.revokeObjectURL(workletUrl); } catch (error) {}
          if (cancelled()) throw new Error("DeepFilter cancelled");
          var node = new AudioWorkletNode(own, "zoo-deepfilter", {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
            processorOptions: { module: module, model: modelBytes.buffer }
          });
          return pageTimeout(new Promise(function (resolve, reject) {
            node.onprocessorerror = function () { reject(new Error("DeepFilter processor error")); };
            node.port.onmessage = function (event) {
              var data = event.data;
              if (data && data.type === "ready") resolve();
              else if (data && data.type === "error") reject(new Error(data.message || "error"));
            };
          }), 10000).then(function () {
            if (cancelled()) throw new Error("DeepFilter cancelled");
            node.onprocessorerror = function () { events.onError(); };
            node.port.onmessage = function (event) {
              var data = event.data;
              if (data && data.type === "overload") events.onOverload();
              else if (data && data.type === "error") events.onError();
            };
            var input = own.createMediaStreamSource(rawStream);
            var output = own.createMediaStreamDestination();
            input.connect(node);
            node.connect(output);
            var bridge = primary.createMediaStreamSource(output.stream);
            return { input: null, node: bridge, destroy: function () {
              try { bridge.disconnect(); input.disconnect(); } catch (error) {}
              try {
                node.onprocessorerror = null;
                if (node.port) node.port.onmessage = null;
                node.disconnect();
                if (node.port) node.port.postMessage({ type: "stop" });
              } catch (error) {}
              try { own.close(); } catch (error) {}
            } };
          });
        });
      });
    });
  }

  function postDenoiseStatus(status) {
    post({ type: "denoise-status", status: status });
  }

  function denoiseMicrophonePage(rawStream, mode) {
    if (mode === "off") {
      postDenoiseStatus("off");
      return Promise.resolve(rawStream);
    }
    var rawTrack = rawStream && rawStream.getAudioTracks ? rawStream.getAudioTracks()[0] : null;
    if (!rawTrack || !supportsDenoisePage()) {
      postDenoiseStatus("unavailable");
      return Promise.resolve(rawStream);
    }
    var ctx = null;
    var source = null;
    var destination = null;
    var current = null;
    var released = false;
    var status = "active";
    var setStatus = function (next) {
      status = next;
      postDenoiseStatus(next);
    };
    var use = function (engine) {
      if (released) { engine.destroy(); return; }
      var previous = current;
      current = engine;
      if (source && destination) {
        try { source.disconnect(); } catch (error) {}
        if (engine.input) source.connect(engine.input);
        engine.node.connect(destination);
      }
      if (previous) previous.destroy();
    };
    var fallBack = function (reason) {
      if (released || !ctx) return;
      var context = ctx;
      createRnnoisePage(context).then(function (engine) {
        use(engine);
        setStatus(reason);
      }, function () {
        if (released) return;
        use(createBypassPage(context));
        setStatus("unavailable");
      });
    };
    var events = {
      onOverload: function () { denoiseOverloaded = true; fallBack("overloaded"); },
      onError: function () { fallBack("fallback"); }
    };
    try {
      ctx = new AudioContext({ sampleRate: 48000 });
      if (ctx.sampleRate !== 48000) throw new Error("unsupported sample rate");
    } catch (error) {
      postDenoiseStatus("unavailable");
      return Promise.resolve(rawStream);
    }
    var context = ctx;
    var prepare;
    if (mode === "deepfilter" && denoiseOverloaded) {
      prepare = createRnnoisePage(context).then(function (engine) {
        current = engine;
        status = "overloaded";
      });
    } else if (mode === "deepfilter") {
      var deep = createDeepFilterPage(context, rawStream, events, function () { return released; });
      prepare = pageTimeout(deep, 5000).then(function (engine) {
        current = engine;
      }, function (error) {
        var timedOut = error && error.isTimeout;
        return createRnnoisePage(context).then(function (engine) {
          current = engine;
          status = timedOut ? "loading" : "fallback";
        }, function (rnError) {
          if (!timedOut) return Promise.reject(rnError);
          current = createBypassPage(context);
          status = "unavailable";
        }).then(function () {
          if (!timedOut) return;
          var waiting = status;
          deep.then(function (engine) {
            use(engine);
            if (!released) setStatus("active");
          }, function () {
            if (!released && waiting === "loading") setStatus("fallback");
          });
        });
      });
    } else {
      prepare = createRnnoisePage(context).then(function (engine) { current = engine; });
    }
    return prepare.then(function () {
      return ensureRunningPage(context).then(function (running) {
        if (!running) throw new Error("AudioContext is not running");
        source = context.createMediaStreamSource(rawStream);
        destination = context.createMediaStreamDestination();
        if (current.input) source.connect(current.input);
        current.node.connect(destination);
        var track = destination.stream.getAudioTracks()[0];
        if (!track) throw new Error("no processed track");
        var inputNode = source;
        var release = function () {
          if (released) return;
          released = true;
          try { inputNode.disconnect(); } catch (error) {}
          if (current) current.destroy();
          try { rawTrack.stop(); } catch (error) {}
          try { context.close(); } catch (error) {}
        };
        var stop = track.stop.bind(track);
        track.stop = function () { stop(); release(); };
        if (typeof rawTrack.addEventListener === "function") {
          rawTrack.addEventListener("ended", function () { track.stop(); }, { once: true });
        }
        postDenoiseStatus(status);
        return { getTracks: function () { return destination.stream.getTracks(); }, getAudioTracks: function () { return destination.stream.getAudioTracks(); }, rawStream: rawStream };
      });
    }).catch(function () {
      released = true;
      if (current) current.destroy();
      try { if (context.close) context.close(); } catch (error) {}
      postDenoiseStatus("unavailable");
      return rawStream;
    });
  }

  function reacquireAudioInput(kind, deviceId) {
    if (stopped || !started) return;
    var seq = ++micRequestSeq;
    var requestedDevice = typeof deviceId === "string" ? deviceId : "";
    micQueue = micQueue.then(function () {
      if (stopped || seq !== micRequestSeq) return;
      return Promise.resolve(micPromise).then(function (stream) {
        if (stopped || seq !== micRequestSeq || !stream || stream !== micStream) return;
        return acquireMicStream(requestedDevice, false).then(function (acquired) {
          if (stopped || seq !== micRequestSeq) {
            acquired.stream.getTracks().forEach(function (track) { track.stop(); });
            return;
          }
          return denoiseMicrophonePage(acquired.stream, audioProcessing.denoise).then(function (processed) {
            if (stopped || seq !== micRequestSeq) {
              processed.getTracks().forEach(function (track) { track.stop(); });
              if (processed !== acquired.stream) acquired.stream.getTracks().forEach(function (track) { track.stop(); });
              return;
            }
          var next = processed;
          var oldTrack = stream.getAudioTracks()[0] || null;
          var newTrack = next.getAudioTracks()[0] || null;
          if (!newTrack) {
            next.getTracks().forEach(function (track) { track.stop(); });
            if (kind === "input") post({ type: "audio-input-failed", deviceId: requestedDevice });
            else post({ type: "audio-processing-failed" });
            return;
          }
          newTrack.enabled = !muted;
          var applied = [];
          var chain = Promise.resolve();
          peers.forEach(function (peer) {
            if (!peer || peer.closed || !peer.pc || typeof peer.pc.getSenders !== "function") return;
            peer.pc.getSenders().forEach(function (sender) {
              if (!sender || typeof sender.replaceTrack !== "function") return;
              if (oldTrack ? sender.track !== oldTrack : !(sender.track && sender.track.kind === "audio")) return;
              chain = chain.then(function () {
                return Promise.resolve(sender.replaceTrack(newTrack)).then(function () { applied.push(sender); });
              });
            });
          });
          function revert() {
            applied.forEach(function (sender) {
              try { Promise.resolve(sender.replaceTrack(oldTrack)).catch(function () {}); } catch (error) {}
            });
            next.getTracks().forEach(function (track) { try { track.stop(); } catch (error) {} });
          }
          return chain.then(function () {
            if (stopped || seq !== micRequestSeq) {
              revert();
              return;
            }
            micStream = next;
            micPromise = Promise.resolve(next);
            if (sfu && sfu.sender && typeof sfu.sender.replaceTrack === "function") {
              try {
                Promise.resolve(sfu.sender.replaceTrack(newTrack)).catch(function () {});
              } catch (error) {}
            }
            stream.getTracks().forEach(function (track) { try { track.stop(); } catch (error) {} });
            if (kind === "input") {
              appliedAudioInputId = requestedDevice;
              audioInputId = requestedDevice;
              post({ type: "audio-input-applied", deviceId: requestedDevice });
            } else {
              post({ type: "audio-processing-applied" });
            }
          }, function () {
            revert();
            if (!stopped && seq === micRequestSeq) {
              if (kind === "input") post({ type: "audio-input-failed", deviceId: requestedDevice });
              else post({ type: "audio-processing-failed" });
            }
          });
          });
        }).catch(function () {
          if (!stopped && seq === micRequestSeq) {
            if (kind === "input") post({ type: "audio-input-failed", deviceId: requestedDevice });
            else post({ type: "audio-processing-failed" });
          }
        });
      });
    }).catch(function () {});
  }

  function setAudioProcessing(value) {
    audioProcessing = normalizeAudioProcessing(value);
    reacquireAudioInput("processing", appliedAudioInputId);
  }

  function setAudioInput(deviceId) {
    var next = typeof deviceId === "string" ? deviceId : "";
    audioInputId = next;
    reacquireAudioInput("input", next);
  }

  function enableOpusDtxPage(sdp) {
    var opus = /a=rtpmap:(\\d+) opus\\/48000/i.exec(sdp);
    if (!opus) return sdp;
    var pt = opus[1];
    var fmtp = new RegExp("(a=fmtp:" + pt + " [^\\r\\n]*)");
    if (!fmtp.test(sdp)) return sdp;
    return sdp.replace(fmtp, function (line) { return /usedtx=/.test(line) ? line : line + ";usedtx=1"; });
  }

  function sfuRequestPage(op, body) {
    var id = ++sfuRequestSerial;
    return new Promise(function (resolve, reject) {
      sfuPending.set(id, { resolve: resolve, reject: reject });
      post({ type: "sfu-request", id: id, op: op, body: body });
    });
  }

  function handleSfuReplyPage(message) {
    var id = typeof message.id === "number" ? message.id : -1;
    var pending = sfuPending.get(id);
    if (!pending) return;
    sfuPending.delete(id);
    if (message.ok === true) {
      pending.resolve(message.data === undefined ? null : message.data);
    } else {
      var error = new Error(typeof message.message === "string" ? message.message : "SFU request failed");
      if (typeof message.status === "number") error.status = message.status;
      pending.reject(error);
    }
  }

  function closeMeshForSfuPage() {
    cameraRequest += 1;
    screenRequest += 1;
    var hadCamera = cameraTrack !== null;
    var hadScreen = screenTrack !== null;
    stopCameraTrack();
    stopScreenTrack();
    peers.forEach(function (peer) { stopPeer(peer); });
    peers.clear();
    earlySignals.clear();
    if (qualityTimer !== null) {
      clearInterval(qualityTimer);
      qualityTimer = null;
    }
    qualityInFlight = false;
    lastStageKey = "";
    renderStage();
    if (hadCamera) post({ type: "camera-state", on: false });
    if (hadScreen) post({ type: "screen-state", on: false });
    updateVideoActive(false);
  }

  function stopSfuPage() {
    var state = sfu;
    sfu = null;
    if (!state) return;
    state.closed = true;
    if (state.retryTimer !== null) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (state.cancelWait) {
      try { state.cancelWait(new Error("Closed")); } catch (error) {}
      state.cancelWait = null;
    }
    try { if (state.pc) state.pc.close(); } catch (error) {}
    state.subscriptions.clear();
    state.audios.forEach(function (audio) {
      try {
        audio.pause();
        audio.srcObject = null;
        if (audio.parentNode) audio.parentNode.removeChild(audio);
      } catch (error) {}
    });
    state.audios.clear();
    sfuPending.forEach(function (pending) { pending.reject(new Error("Closed")); });
    sfuPending.clear();
  }

  function failSfuPage(state, reason) {
    if (!state || state.closed || state.failed) return;
    state.failed = true;
    if (state.retryTimer !== null) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    post({ type: "sfu-failed", message: reason });
  }

  function waitForIceGatheringPage(pc) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        pc.removeEventListener("icegatheringstatechange", check);
        reject(new Error("Cloudflare ICE gathering timed out"));
      }, 10000);
      function check() {
        if (done) return;
        if (pc.iceGatheringState === "complete") {
          done = true;
          clearTimeout(timer);
          pc.removeEventListener("icegatheringstatechange", check);
          var sdp = pc.localDescription && pc.localDescription.sdp;
          if (sdp) resolve(sdp);
          else reject(new Error("No local description"));
        }
      }
      pc.addEventListener("icegatheringstatechange", check);
      check();
    });
  }

  function waitSfuConnectedPage(state) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        finish(new Error("Cloudflare connection timed out"));
      }, 15000);
      function finish(error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        state.pc.removeEventListener("connectionstatechange", check);
        if (state.cancelWait === cancel) state.cancelWait = null;
        if (error) reject(error);
        else resolve();
      }
      function cancel(error) { finish(error); }
      function check() {
        var value = state.pc.connectionState;
        if (value === "connected") finish();
        else if (value === "failed" || value === "closed") finish(new Error("Cloudflare connection " + value));
      }
      state.cancelWait = cancel;
      state.pc.addEventListener("connectionstatechange", check);
      check();
    });
  }

  function detachSfuAudioPage(state, key) {
    var audio = state.audios.get(key);
    if (!audio) return;
    state.audios.delete(key);
    try {
      audio.pause();
      audio.srcObject = null;
      if (audio.parentNode) audio.parentNode.removeChild(audio);
    } catch (error) {}
  }

  function attachSfuAudioPage(state, key, stream) {
    detachSfuAudioPage(state, key);
    try {
      var audio = document.createElement("audio");
      audio.autoplay = true;
      audio.setAttribute("playsinline", "");
      audio.srcObject = stream;
      state.audios.set(key, audio);
      applyAudioOutput(audio);
      document.body.appendChild(audio);
      var playing = audio.play();
      if (playing && typeof playing.catch === "function") playing.catch(function () {});
    } catch (error) {}
  }

  function deliverSfuAudioPage(state) {
    if (!state || state.closed || state.failed || !state.connected) return;
    if (!state.pc || state.pc.connectionState !== "connected") return;
    state.subscriptions.forEach(function (subscription) {
      if (!subscription.ready || !subscription.stream) return;
      var stream = subscription.stream;
      subscription.stream = null;
      attachSfuAudioPage(state, subscription.speaker, stream);
    });
  }

  function scheduleSfuRetryPage(state) {
    if (state.retryTimer !== null) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (state.closed || state.failed) return;
    var next = Infinity;
    state.retries.forEach(function (retry, id) {
      if (!state.pulled.has(id)) next = Math.min(next, retry.nextAt);
    });
    if (!isFinite(next)) return;
    state.retryTimer = setTimeout(function () {
      state.retryTimer = null;
      if (sfu !== state || state.closed || state.failed) return;
      reconcileSfuPage(state);
    }, Math.max(0, next - Date.now()));
  }

  function releaseSfuIdsPage(state, ids, generation) {
    var released = false;
    ids.forEach(function (id) {
      var entry = state.pulled.get(id);
      if (!entry || entry.generation !== generation) return;
      state.pulled.delete(id);
      var previous = state.retries.get(id);
      var attempts = (previous && previous.rev === entry.rev ? previous.attempts : 0) + 1;
      state.retries.set(id, {
        rev: entry.rev,
        attempts: attempts,
        nextAt: attempts > 4 ? Infinity : Date.now() + 1000 * Math.pow(2, attempts - 1)
      });
      released = true;
    });
    if (released) scheduleSfuRetryPage(state);
  }

  function reconcileSfuPage(state) {
    if (!state || state.closed || state.failed || !state.published) return;
    var wanted = new Map();
    state.latestTracks.forEach(function (track) {
      if (track && track.session_id !== state.sessionId) wanted.set(track.id, track);
    });
    state.pulled.forEach(function (entry, id) {
      var want = wanted.get(id);
      if (!want || (want.rev || "") !== entry.rev) {
        state.pulled.delete(id);
        state.subscriptions.forEach(function (subscription, mid) {
          if (subscription.id === id) state.subscriptions.delete(mid);
        });
        detachSfuAudioPage(state, entry.speaker);
      }
    });
    state.retries.forEach(function (retry, id) {
      var track = wanted.get(id);
      if (!track || (track.rev || "") !== retry.rev) state.retries.delete(id);
    });
    var now = Date.now();
    var toPull = [];
    wanted.forEach(function (track, id) {
      var retry = state.retries.get(id);
      if (!state.pulled.has(id) && (!retry || retry.nextAt <= now)) toPull.push(track);
    });
    if (toPull.length === 0) {
      scheduleSfuRetryPage(state);
      return;
    }
    var generation = ++state.generation;
    toPull.forEach(function (track) {
      state.pulled.set(track.id, {
        speaker: track.session_id,
        trackName: track.source === "bridge" ? track.session_id + "-bridge" : track.session_id,
        rev: track.rev || "",
        generation: generation
      });
    });
    scheduleSfuRetryPage(state);
    var ids = toPull.map(function (track) { return track.id; });
    function isMine(id) {
      var entry = state.pulled.get(id);
      return !!entry && entry.generation === generation;
    }
    var activeIds = ids.filter(isMine);
    if (activeIds.length === 0) return;
    sfuRequestPage("pull", { track_ids: activeIds }).then(function (response) {
      if (sfu !== state || state.closed) return;
      var requested = new Map();
      activeIds.forEach(function (id) {
        var entry = state.pulled.get(id);
        if (entry) requested.set(entry.trackName, id);
      });
      var subscriptions = [];
      var tracks = response && Array.isArray(response.tracks) ? response.tracks : [];
      tracks.forEach(function (track) {
        var id = track && track.trackName ? requested.get(track.trackName) : null;
        if (!id || !isMine(id) || !track.mid || !track.trackName || track.errorCode) return;
        var subscription = {
          id: id,
          speaker: track.trackName.slice(-7) === "-bridge" ? track.trackName.slice(0, -7) : track.trackName,
          ready: false,
          stream: null
        };
        state.subscriptions.set(track.mid, subscription);
        subscriptions.push(id);
      });
      releaseSfuIdsPage(state, activeIds.filter(function (id) { return subscriptions.indexOf(id) === -1; }), generation);
      var chain = Promise.resolve();
      if (response && response.requiresImmediateRenegotiation) {
        chain = chain.then(function () {
          if (!response.sessionDescription) throw new Error("Cloudflare returned no offer");
          return state.pc.setRemoteDescription(response.sessionDescription);
        }).then(function () {
          return state.pc.createAnswer();
        }).then(function (answer) {
          return state.pc.setLocalDescription({ type: "answer", sdp: answer.sdp || "" });
        }).then(function () {
          return waitForIceGatheringPage(state.pc);
        }).then(function (sdp) {
          if (state.closed) return;
          return sfuRequestPage("answer", { answer: { type: "answer", sdp: sdp } });
        });
      }
      return chain.then(function () {
        if (sfu !== state || state.closed || state.failed) return;
        subscriptions.forEach(function (id) {
          var entry = state.pulled.get(id);
          if (!entry || entry.generation !== generation) return;
          state.retries.delete(id);
        });
        state.subscriptions.forEach(function (subscription) {
          if (subscription.id && subscriptions.indexOf(subscription.id) !== -1) subscription.ready = true;
        });
        deliverSfuAudioPage(state);
      });
    }).catch(function (error) {
      if (sfu !== state || state.closed || state.failed) return;
      var status = error && error.status;
      if (status === 400 || status === 403 || status === 404) {
        releaseSfuIdsPage(state, activeIds, generation);
        return;
      }
      failSfuPage(state, errorText(error));
    });
  }

  function updateSfuTracksPage(tracks, version) {
    var state = sfu;
    if (!state || state.closed) return;
    if (typeof version !== "number" || !isFinite(version) || version < state.version) return;
    if (version > state.version) {
      state.retries.forEach(function (retry, id) {
        if (retry.nextAt === Infinity) state.retries.delete(id);
      });
    }
    state.version = version;
    state.latestTracks = Array.isArray(tracks) ? tracks : [];
    reconcileSfuPage(state);
  }

  function startSfuPage(message) {
    stopSfuPage();
    Promise.resolve(micPromise).then(function (stream) {
      if (stopped || !started || !stream) throw new Error("microphone is not ready");
      var track = stream.getAudioTracks()[0];
      if (!track) throw new Error("no microphone track");
      closeMeshForSfuPage();
      var state = {
        pc: null,
        sender: null,
        closed: false,
        connected: false,
        failed: false,
        published: false,
        muted: message.muted === true,
        version: -1,
        latestTracks: [],
        pulled: new Map(),
        retries: new Map(),
        subscriptions: new Map(),
        audios: new Map(),
        generation: 0,
        retryTimer: null,
        cancelWait: null,
        sessionId: typeof message.sessionId === "string" ? message.sessionId : ""
      };
      sfu = state;
      track.enabled = !state.muted;
      var pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
        bundlePolicy: "max-bundle"
      });
      state.pc = pc;
      pc.addEventListener("track", function (event) {
        if (state.closed || state.failed) return;
        var mid = event.transceiver && event.transceiver.mid;
        var subscription = mid ? state.subscriptions.get(mid) : null;
        if (!subscription) return;
        subscription.stream = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([event.track]);
        deliverSfuAudioPage(state);
      });
      pc.addEventListener("connectionstatechange", function () {
        deliverSfuAudioPage(state);
        if (state.closed || !state.connected) return;
        if (pc.connectionState === "failed") failSfuPage(state, "cloudflare_failed");
      });
      var transceiver;
      try {
        transceiver = pc.addTransceiver(track, {
          direction: "sendonly",
          sendEncodings: [{ priority: "high", networkPriority: "high" }]
        });
      } catch (error) {
        transceiver = pc.addTransceiver(track, { direction: "sendonly" });
      }
      state.sender = transceiver && transceiver.sender ? transceiver.sender : null;
      if (typeof message.version === "number" && isFinite(message.version)) {
        state.version = message.version;
        state.latestTracks = Array.isArray(message.tracks) ? message.tracks : [];
      }
      return pc.createOffer().then(function (offer) {
        return pc.setLocalDescription({ type: "offer", sdp: enableOpusDtxPage(offer.sdp || "") });
      }).then(function () {
        return waitForIceGatheringPage(pc);
      }).then(function (sdp) {
        if (state.closed) throw new Error("Closed");
        return sfuRequestPage("publish", { offer: { type: "offer", sdp: sdp } });
      }).then(function (response) {
        if (!response || !response.sessionDescription) throw new Error("Cloudflare returned no answer");
        return pc.setRemoteDescription(response.sessionDescription);
      }).then(function () {
        if (sfu !== state || state.closed) throw new Error("Closed");
        state.published = true;
        reconcileSfuPage(state);
        return waitSfuConnectedPage(state);
      }).then(function () {
        if (sfu !== state || state.closed) throw new Error("Closed");
        state.connected = true;
        deliverSfuAudioPage(state);
        post({ type: "sfu-connected" });
      });
    }).catch(function (error) {
      if (sfu && sfu.closed) return;
      failSfuPage(sfu, errorText(error));
    });
  }

  function setScreenShare(on) {
    var request = ++screenRequest;
    if (!on) {
      stopScreenTrack();
      renderStage();
      post({ type: "screen-state", on: false });
      return;
    }
    if (stopped || !started) return;
    if (!videoCapable || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") {
      post({ type: "screen-failed", code: "failed", message: "screen sharing is not available" });
      return;
    }
    if (screenTrack && screenTrack.readyState === "live") {
      post({ type: "screen-state", on: true });
      renderStage();
      return;
    }
    navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).then(function (stream) {
      if (stopped || request !== screenRequest) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      var track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        post({ type: "screen-failed", code: "failed", message: "no screen track" });
        return;
      }
      screenTrack = track;
      try { track.contentHint = "detail"; } catch (error) {}
      track.onended = function () {
        if (screenTrack !== track) return;
        screenTrack = null;
        stopScreenSending();
        renderStage();
        post({ type: "screen-state", on: false });
      };
      peers.forEach(function (peer) {
        if (peer.video && peer.video.screen && peer.video.screen.sender && typeof peer.video.screen.sender.replaceTrack === "function") {
          try { peer.video.screen.sender.replaceTrack(track).catch(function () {}); } catch (error) {}
        }
        applyPeerEncoding(peer);
      });
      renderStage();
      post({ type: "screen-state", on: true });
    }).catch(function (error) {
      if (stopped || request !== screenRequest) return;
      var name = error && error.name;
      var code = name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError"
        ? "permission"
        : "failed";
      post({ type: "screen-failed", code: code, message: errorText(error) });
      post({ type: "screen-state", on: false });
    });
  }

  function setVideoQuality(quality) {
    videoQuality = quality === "save" || quality === "voice" ? quality : "auto";
    peers.forEach(function (peer) { applyPeerEncoding(peer); });
    syncSendQuality();
  }

  function setRemoteVideoPaused(paused) {
    var next = paused === true;
    if (next === remoteVideoPaused) return;
    remoteVideoPaused = next;
    sendPauseSignals();
    renderStage();
  }

  function start(message) {
    stopAll();
    stopped = false;
    started = true;
    lastCpuLimited = false;
    lastCrowd = false;
    cpuLimitedUntil = 0;
    lastSendQuality = { camera: null, screen: null };
    muted = message.muted === true;
    iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
    if (message.audioProcessing) {
      audioProcessing = normalizeAudioProcessing(message.audioProcessing);
    }
    if (typeof message.audioInputId === "string") audioInputId = message.audioInputId;
    if (typeof message.audioOutputId === "string") audioOutputId = message.audioOutputId;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      post({ type: "failed", code: "failed", message: "microphone is not available" });
      stopped = true;
      started = false;
      return;
    }
    if (qualityTimer !== null) clearInterval(qualityTimer);
    qualityTimer = setInterval(pollQuality, 2000);
    micPromise = acquireMicStream(audioInputId, true).then(function (acquired) {
      var rawStream = acquired.stream;
      if (stopped) {
        rawStream.getTracks().forEach(function (track) { track.stop(); });
        return null;
      }
      return denoiseMicrophonePage(rawStream, audioProcessing.denoise).then(function (stream) {
        if (stopped) {
          stream.getTracks().forEach(function (track) { track.stop(); });
          if (stream !== rawStream) rawStream.getTracks().forEach(function (track) { track.stop(); });
          return null;
        }
        micStream = stream;
        appliedAudioInputId = acquired.inputId;
        if (acquired.fellBack) {
          audioInputId = "";
          post({ type: "audio-input-fallback" });
        } else {
          post({ type: "audio-input-applied", deviceId: appliedAudioInputId });
        }
        stream.getAudioTracks().forEach(function (track) { track.enabled = !muted; });
        post({ type: "started" });
        return stream;
      });
    }).catch(function (error) {
      if (stopped) return null;
      post({ type: "failed", code: micErrorCode(error), message: errorText(error) });
      stopped = true;
      started = false;
      return null;
    });
  }

  window.addEventListener("message", function (event) {
    if (typeof event.data !== "string") return;
    var message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (!message || message.source !== "zoo-app") return;
    var type = message.type;
    if (type === "start") {
      start(message);
    } else if (type === "stop" || type === "leave") {
      stopAll();
    } else if (type === "mute") {
      muted = message.muted === true;
      if (micStream) {
        micStream.getAudioTracks().forEach(function (track) { track.enabled = !muted; });
      }
    } else if (type === "ice-servers") {
      iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
    } else if (type === "peer") {
      if (typeof message.peerId === "string" && message.peerId) {
        ensurePeer(message.peerId, message.offerer === true, message.video === true);
      }
    } else if (type === "signal") {
      if (typeof message.peerId === "string" && message.peerId) {
        dispatchSignal(message.peerId, message.signal);
      }
    } else if (type === "camera") {
      setCamera(message.on === true);
    } else if (type === "switch-camera") {
      switchCamera();
    } else if (type === "audio-processing") {
      setAudioProcessing(message.audioProcessing);
    } else if (type === "audio-input") {
      setAudioInput(message.deviceId);
    } else if (type === "audio-output") {
      setAudioOutput(message.deviceId);
    } else if (type === "list-audio-devices") {
      listAudioDevices();
    } else if (type === "denoise-assets") {
      onDenoiseAssets(message);
    } else if (type === "sfu-start") {
      startSfuPage(message);
    } else if (type === "sfu-tracks") {
      updateSfuTracksPage(message.tracks, message.version);
    } else if (type === "sfu-reply") {
      handleSfuReplyPage(message);
    } else if (type === "screen") {
      setScreenShare(message.on === true);
    } else if (type === "video-quality") {
      setVideoQuality(message.quality);
    } else if (type === "video-pause") {
      setRemoteVideoPaused(message.paused === true);
    } else if (type === "close-peer") {
      if (typeof message.peerId === "string" && message.peerId) closePeer(message.peerId);
    }
  });
  window.addEventListener("pagehide", stopAll);
  window.addEventListener("beforeunload", stopAll);
  try {
    if (
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === "function"
    ) {
      navigator.mediaDevices.addEventListener("devicechange", function () {
        if (started && !stopped) listAudioDevices();
      });
    }
  } catch (error) {}
  post({ type: "ready" });
  probeVideo().then(function (supported) {
    videoCapable = supported;
    var screenSupported = supported && navigator.mediaDevices &&
      typeof navigator.mediaDevices.getDisplayMedia === "function";
    post({ type: "capability", video: supported, screen: !!screenSupported });
  });
})();
</script>
</body>
</html>`;
