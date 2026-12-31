import { expect, test } from "nsh/test";
import {
  DEFAULT_MESH_AUDIO_PROCESSING,
  WebViewMeshMediaEngine,
  isMeshVideoMids,
  normalizeMeshAudioProcessing,
  normalizeMeshSignal,
  parseMeshMediaEvent,
  type MeshMediaEvent,
} from "./meshMedia";
import { MESH_CALL_PAGE_HTML } from "./mediaPages/meshCallPage";

test("parses mesh call media messages and validates audio/video signals", () => {
  expect(parseMeshMediaEvent('{"source":"zoo-mesh-call","type":"ready"}')).toEqual({
    type: "ready",
  });
  expect(parseMeshMediaEvent('{"source":"zoo-mesh-call","type":"started"}')).toEqual({
    type: "started",
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"capability","video":true,"screen":true}',
    ),
  ).toEqual({ type: "capability", video: true, screen: true });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"offer","sdp":"v=0"}}',
    ),
  ).toEqual({
    type: "signal",
    peerId: "p2",
    signal: { type: "offer", sdp: "v=0" },
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"offer","z":"AAAA","mids":{"camera":"0","screen":"1"}}}',
    ),
  ).toEqual({
    type: "signal",
    peerId: "p2",
    signal: { type: "offer", z: "AAAA", mids: { camera: "0", screen: "1" } },
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"answer","z":"BBBB"}}',
    ),
  ).toEqual({
    type: "signal",
    peerId: "p2",
    signal: { type: "answer", z: "BBBB" },
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"video_declined"}}',
    ),
  ).toEqual({
    type: "signal",
    peerId: "p2",
    signal: { type: "video_declined" },
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"connected","peerId":"p2"}',
    ),
  ).toEqual({ type: "connected", peerId: "p2" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"failed","code":"micPermission"}',
    ),
  ).toEqual({ type: "failed", code: "micPermission" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"camera-state","on":true}',
    ),
  ).toEqual({ type: "camera-state", on: true });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"camera-state","on":true,"switchable":true}',
    ),
  ).toEqual({ type: "camera-state", on: true, switchable: true });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"camera-failed","code":"permission","message":"denied"}',
    ),
  ).toEqual({ type: "camera-failed", code: "permission", message: "denied" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"camera-switch-failed","code":"notFound"}',
    ),
  ).toEqual({ type: "camera-switch-failed", code: "notFound" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-processing-applied"}',
    ),
  ).toEqual({ type: "audio-processing-applied" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-processing-failed"}',
    ),
  ).toEqual({ type: "audio-processing-failed" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-devices","inputs":[{"deviceId":"mic-1","label":"Mic"}],"outputs":[{"deviceId":"spk-1","label":"Speaker"}],"outputSupported":true}',
    ),
  ).toEqual({
    type: "audio-devices",
    inputs: [{ deviceId: "mic-1", label: "Mic" }],
    outputs: [{ deviceId: "spk-1", label: "Speaker" }],
    outputSupported: true,
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-devices","inputs":[{"deviceId":"","label":"bad"}],"outputs":[],"outputSupported":false}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-input-applied","deviceId":"mic-1"}',
    ),
  ).toEqual({ type: "audio-input-applied", deviceId: "mic-1" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-input-failed","deviceId":"mic-2"}',
    ),
  ).toEqual({ type: "audio-input-failed", deviceId: "mic-2" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-input-fallback"}',
    ),
  ).toEqual({ type: "audio-input-fallback" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-output-applied","deviceId":"spk-1"}',
    ),
  ).toEqual({ type: "audio-output-applied", deviceId: "spk-1" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-output-failed","deviceId":"spk-2"}',
    ),
  ).toEqual({ type: "audio-output-failed", deviceId: "spk-2" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"audio-input-applied"}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"send-quality","camera":"low","screen":null}',
    ),
  ).toEqual({ type: "send-quality", camera: "low", screen: null });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"send-quality","camera":null,"screen":"audio"}',
    ),
  ).toEqual({ type: "send-quality", camera: null, screen: "audio" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"send-quality","camera":"ultra","screen":null}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"send-quality","camera":null}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"denoise-status","status":"loading"}',
    ),
  ).toEqual({ type: "denoise-status", status: "loading" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"denoise-status","status":"overloaded"}',
    ),
  ).toEqual({ type: "denoise-status", status: "overloaded" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"denoise-status","status":"bogus"}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"video-active","active":true}',
    ),
  ).toEqual({ type: "video-active", active: true });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"screen-state","on":true}',
    ),
  ).toEqual({ type: "screen-state", on: true });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"screen-failed","code":"permission"}',
    ),
  ).toEqual({ type: "screen-failed", code: "permission" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"video_pause","seq":2,"camera":true,"screen":false}}',
    ),
  ).toEqual({
    type: "signal",
    peerId: "p2",
    signal: { type: "video_pause", seq: 2, camera: true, screen: false },
  });
  expect(
    parseMeshMediaEvent('{"source":"zoo-mesh-call","type":"sfu-connected"}'),
  ).toEqual({ type: "sfu-connected" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"sfu-failed","message":"cloudflare_failed"}',
    ),
  ).toEqual({ type: "sfu-failed", message: "cloudflare_failed" });
  expect(
    parseMeshMediaEvent('{"source":"zoo-mesh-call","type":"sfu-failed"}'),
  ).toEqual({ type: "sfu-failed" });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"sfu-request","id":7,"op":"pull","body":{"track_ids":["t1"]}}',
    ),
  ).toEqual({
    type: "sfu-request",
    id: 7,
    op: "pull",
    body: { track_ids: ["t1"] },
  });
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"sfu-request","id":8,"op":"delete","body":{}}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"sfu-request","id":"8","op":"pull","body":{}}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"sfu-request","id":9,"op":"pull","body":"bad"}',
    ),
  ).toBeNull();
  expect(parseMeshMediaEvent('{"source":"other","type":"ready"}')).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"","signal":{"type":"offer","sdp":"v=0"}}',
    ),
  ).toBeNull();
  expect(
    parseMeshMediaEvent(
      '{"source":"zoo-mesh-call","type":"signal","peerId":"p2","signal":{"type":"offer","sdp":""}}',
    ),
  ).toBeNull();
  expect(parseMeshMediaEvent("not json")).toBeNull();

  expect(isMeshVideoMids({ camera: "0", screen: "1" })).toBe(true);
  expect(isMeshVideoMids({ camera: "0", screen: "0" })).toBe(false);
  expect(isMeshVideoMids({ camera: "0" })).toBe(false);
  expect(normalizeMeshSignal({ type: "offer", z: "AAAA" })).toBeNull();
  expect(
    normalizeMeshSignal({
      type: "offer",
      z: "not-base64!",
      mids: { camera: "0", screen: "1" },
    }),
  ).toBeNull();
  expect(
    normalizeMeshSignal({
      type: "answer",
      sdp: "",
    }),
  ).toBeNull();
  expect(
    normalizeMeshSignal({
      type: "candidate",
      candidate: { candidate: "c1", sdpMid: "0" },
    }),
  ).not.toBeNull();
  expect(
    normalizeMeshSignal({
      type: "video_pause",
      seq: 1,
      camera: true,
      screen: false,
    }),
  ).toEqual({ type: "video_pause", seq: 1, camera: true, screen: false });
  expect(
    normalizeMeshSignal({ type: "video_pause", seq: "1", camera: true, screen: false }),
  ).toBeNull();

  expect(normalizeMeshAudioProcessing(null)).toEqual(DEFAULT_MESH_AUDIO_PROCESSING);
  expect(
    normalizeMeshAudioProcessing({
      echoCancellation: false,
      noiseSuppression: "yes",
    }),
  ).toEqual({
    denoise: "rnnoise",
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: true,
  });
  expect(
    normalizeMeshAudioProcessing({ denoise: "deepfilter", noiseSuppression: true }),
  ).toEqual({
    denoise: "deepfilter",
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  });
  expect(normalizeMeshAudioProcessing({ denoise: "bogus" }).denoise).toBe("rnnoise");
});

test("mesh call page negotiates VP8 video with deflate-raw SDP and renders video tiles", () => {
  expect(MESH_CALL_PAGE_HTML).toContain("navigator.mediaDevices.getUserMedia");
  expect(MESH_CALL_PAGE_HTML).toContain("var peers = new Map()");
  expect(MESH_CALL_PAGE_HTML).toContain('new CompressionStream("deflate-raw")');
  expect(MESH_CALL_PAGE_HTML).toContain('new DecompressionStream("deflate-raw")');
  expect(MESH_CALL_PAGE_HTML).toContain('mime === "video/vp8"');
  expect(MESH_CALL_PAGE_HTML).toContain("setCodecPreferences");
  expect(MESH_CALL_PAGE_HTML).toContain('pc.addTransceiver("video", { direction: "sendrecv" })');
  expect(MESH_CALL_PAGE_HTML).toContain("adoptVideoTransceivers(pc, mids)");
  expect(MESH_CALL_PAGE_HTML).toContain('type: "video_declined"');
  expect(MESH_CALL_PAGE_HTML).toContain("sender.replaceTrack(cameraTrack)");
  expect(MESH_CALL_PAGE_HTML).toContain('video: {\n        width: { ideal: 640 }');
  expect(MESH_CALL_PAGE_HTML).toContain('id="stage"');
  expect(MESH_CALL_PAGE_HTML).toContain("peer.remote.screen");
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "video-active", active: active })');
  expect(MESH_CALL_PAGE_HTML).toContain("getDisplayMedia({ video: true, audio: false })");
  expect(MESH_CALL_PAGE_HTML).toContain("attachLocalScreen(peer)");
  expect(MESH_CALL_PAGE_HTML).toContain('sender.replaceTrack(screenTrack)');
  expect(MESH_CALL_PAGE_HTML).toContain('type: "video_pause"');
  expect(MESH_CALL_PAGE_HTML).toContain("encoding.maxBitrate = limit.bitrate");
  expect(MESH_CALL_PAGE_HTML).toContain("encoding.maxFramerate = limit.fps");
  expect(MESH_CALL_PAGE_HTML).toContain("encoding.scaleResolutionDownBy = limit.scale");
  expect(MESH_CALL_PAGE_HTML).toContain("encoding.active = limit.active");
  expect(MESH_CALL_PAGE_HTML).toContain("remoteVideoPaused");
  expect(MESH_CALL_PAGE_HTML).toContain("track.stop()");
  expect(MESH_CALL_PAGE_HTML).toContain('type === "stop"');
  expect(MESH_CALL_PAGE_HTML).toContain('window.addEventListener("pagehide", stopAll)');
  expect(MESH_CALL_PAGE_HTML).toContain('facingMode: { ideal: cameraFacing }');
  expect(MESH_CALL_PAGE_HTML).toContain('facingMode: { exact: next }');
  expect(MESH_CALL_PAGE_HTML).toContain("function switchCamera()");
  expect(MESH_CALL_PAGE_HTML).toContain('type === "switch-camera"');
  expect(MESH_CALL_PAGE_HTML).toContain("function reacquireAudioInput(");
  expect(MESH_CALL_PAGE_HTML).toContain("micQueue");
  expect(MESH_CALL_PAGE_HTML).toContain('audio: audioConstraints()');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "audio-processing"');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-processing-applied" })');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-processing-failed" })');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "camera-switch-failed"');
  expect(MESH_CALL_PAGE_HTML).toContain("function acquireMicStream(deviceId, allowFallback)");
  expect(MESH_CALL_PAGE_HTML).toContain("withDevice.deviceId = { exact: deviceId }");
  expect(MESH_CALL_PAGE_HTML).toContain("function listAudioDevices()");
  expect(MESH_CALL_PAGE_HTML).toContain("media.enumerateDevices()");
  expect(MESH_CALL_PAGE_HTML).toContain("function setAudioOutput(deviceId)");
  expect(MESH_CALL_PAGE_HTML).toContain("audio.setSinkId(audioOutputId)");
  expect(MESH_CALL_PAGE_HTML).toContain('type === "list-audio-devices"');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "audio-input"');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "audio-output"');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-input-applied"');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-input-failed"');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-input-fallback" })');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-output-applied"');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "audio-output-failed"');
  expect(MESH_CALL_PAGE_HTML).toContain('navigator.mediaDevices.addEventListener("devicechange"');
  expect(MESH_CALL_PAGE_HTML).toContain("function createLinkQuality()");
  expect(MESH_CALL_PAGE_HTML).toContain("function pushLinkQuality(state, sample)");
  expect(MESH_CALL_PAGE_HTML).toContain("function pollQuality()");
  expect(MESH_CALL_PAGE_HTML).toContain("peer.pc.getStats()");
  expect(MESH_CALL_PAGE_HTML).toContain("qualityTimer = setInterval(pollQuality, 2000)");
  expect(MESH_CALL_PAGE_HTML).toContain("function createReceiveHealth()");
  expect(MESH_CALL_PAGE_HTML).toContain("function pushReceiveHealth(state, sample)");
  expect(MESH_CALL_PAGE_HTML).toContain("peer.autoPauseCamera");
  expect(MESH_CALL_PAGE_HTML).toContain('type: "send-quality"');
  expect(MESH_CALL_PAGE_HTML).toContain("audioBitrateForLevel(level)");
  expect(MESH_CALL_PAGE_HTML).toContain("peer.audioBitrate");
  expect(MESH_CALL_PAGE_HTML).toContain("!remoteVideoPaused && !peer.autoPauseCamera");
  expect(MESH_CALL_PAGE_HTML).toContain("remoteVideoPaused || peer.autoPauseCamera");
  expect(MESH_CALL_PAGE_HTML).toContain("function denoiseMicrophonePage(rawStream, mode)");
  expect(MESH_CALL_PAGE_HTML).toContain("function createRnnoisePage(ctx)");
  expect(MESH_CALL_PAGE_HTML).toContain("function createDeepFilterPage(");
  expect(MESH_CALL_PAGE_HTML).toContain("@sapphi-red/web-noise-suppressor/rnnoise");
  expect(MESH_CALL_PAGE_HTML).toContain('"zoo-deepfilter"');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "denoise-assets"');
  expect(MESH_CALL_PAGE_HTML).toContain('postDenoiseStatus("unavailable")');
  expect(MESH_CALL_PAGE_HTML).toContain('fallBack("overloaded")');
  expect(MESH_CALL_PAGE_HTML).toContain('setStatus("fallback")');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "denoise-status", status: status })');
  expect(MESH_CALL_PAGE_HTML).toContain("function startSfuPage(message)");
  expect(MESH_CALL_PAGE_HTML).toContain("function reconcileSfuPage(state)");
  expect(MESH_CALL_PAGE_HTML).toContain("function attachSfuAudioPage(state, key, stream)");
  expect(MESH_CALL_PAGE_HTML).toContain("function enableOpusDtxPage(sdp)");
  expect(MESH_CALL_PAGE_HTML).toContain("a=rtpmap:(\\d+) opus\\/48000");
  expect(MESH_CALL_PAGE_HTML).toContain('stun:stun.cloudflare.com:3478');
  expect(MESH_CALL_PAGE_HTML).toContain('bundlePolicy: "max-bundle"');
  expect(MESH_CALL_PAGE_HTML).toContain('sfuRequestPage("publish"');
  expect(MESH_CALL_PAGE_HTML).toContain('sfuRequestPage("pull"');
  expect(MESH_CALL_PAGE_HTML).toContain('sfuRequestPage("answer"');
  expect(MESH_CALL_PAGE_HTML).toContain("sfuRequestPage(\"publish\", { offer:");
  expect(MESH_CALL_PAGE_HTML).toContain('{ answer: { type: "answer", sdp: sdp } }');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "sfu-connected" })');
  expect(MESH_CALL_PAGE_HTML).toContain('post({ type: "sfu-failed", message: reason })');
  expect(MESH_CALL_PAGE_HTML).toContain('type: "sfu-request", id: id, op: op, body: body');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "sfu-start"');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "sfu-tracks"');
  expect(MESH_CALL_PAGE_HTML).toContain('type === "sfu-reply"');
  expect(MESH_CALL_PAGE_HTML).toContain('sfu.sender && typeof sfu.sender.replaceTrack === "function"');
  expect(MESH_CALL_PAGE_HTML).toContain("sfu.audios.forEach(function (audio)");
});

test("WebView mesh media engine probes video, queues commands and routes events", async () => {
  const engine = new WebViewMeshMediaEngine({ videoProbeTimeoutMs: 50 });
  const sent: unknown[] = [];
  const events: MeshMediaEvent[] = [];
  const detach = engine.attach((data) => sent.push(JSON.parse(data)));
  engine.onEvent((event) => events.push(event));
  const probing = engine.probeVideo();
  engine.start({ muted: false, iceServers: [{ urls: "stun:example.test" }] });
  engine.setIceServers([{ urls: ["turn:example.test"] }]);
  engine.ensurePeer("peer-2", true, true);
  expect(sent).toEqual([]);
  engine.handleMessage('{"source":"zoo-mesh-call","type":"ready"}');
  expect(sent).toEqual([
    {
      source: "zoo-app",
      type: "start",
      muted: false,
      iceServers: [{ urls: "stun:example.test" }],
    },
    {
      source: "zoo-app",
      type: "ice-servers",
      iceServers: [{ urls: ["turn:example.test"] }],
    },
    { source: "zoo-app", type: "peer", peerId: "peer-2", offerer: true, video: true },
  ]);
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"capability","video":true,"screen":true}',
  );
  expect(await probing).toBe(true);
  expect(await engine.probeVideo()).toBe(true);
  expect(engine.supportsScreenShare()).toBe(true);
  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "signal",
      peerId: "peer-2",
      signal: { type: "answer", z: "BBBB" },
    }),
  );
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"connected","peerId":"peer-2"}',
  );
  engine.handleMessage('{"source":"zoo-mesh-call","type":"camera-state","on":true}');
  engine.handleMessage('{"source":"zoo-mesh-call","type":"video-active","active":true}');
  engine.handleMessage('{"source":"zoo-mesh-call","type":"started"}');
  expect(events).toEqual([
    { type: "signal", peerId: "peer-2", signal: { type: "answer", z: "BBBB" } },
    { type: "connected", peerId: "peer-2" },
    { type: "camera-state", on: true },
    { type: "video-active", active: true },
    { type: "started" },
  ]);
  engine.mute(true);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "mute",
    muted: true,
  });
  engine.setCamera(true);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "camera",
    on: true,
  });
  engine.switchCamera();
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "switch-camera",
  });
  engine.setAudioProcessing({
    denoise: "deepfilter",
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "audio-processing",
    audioProcessing: {
      denoise: "deepfilter",
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    },
  });
  engine.listAudioDevices();
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "list-audio-devices",
  });
  engine.setMicrophone("mic-2");
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "audio-input",
    deviceId: "mic-2",
  });
  engine.setSpeaker("spk-2");
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "audio-output",
    deviceId: "spk-2",
  });
  engine.setScreenShare(true);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "screen",
    on: true,
  });
  engine.setVideoQuality("save");
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "video-quality",
    quality: "save",
  });
  engine.setRemoteVideoPaused(true);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "video-pause",
    paused: true,
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"camera-state","on":true,"switchable":true}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "camera-state",
    on: true,
    switchable: true,
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"camera-switch-failed","code":"notFound"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "camera-switch-failed",
    code: "notFound",
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-processing-applied"}',
  );
  expect(events[events.length - 1]).toEqual({ type: "audio-processing-applied" });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-processing-failed"}',
  );
  expect(events[events.length - 1]).toEqual({ type: "audio-processing-failed" });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-devices","inputs":[{"deviceId":"mic-1","label":"Mic"}],"outputs":[{"deviceId":"spk-1","label":"Speaker"}],"outputSupported":true}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "audio-devices",
    inputs: [{ deviceId: "mic-1", label: "Mic" }],
    outputs: [{ deviceId: "spk-1", label: "Speaker" }],
    outputSupported: true,
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-input-applied","deviceId":"mic-2"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "audio-input-applied",
    deviceId: "mic-2",
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-input-failed","deviceId":"mic-bad"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "audio-input-failed",
    deviceId: "mic-bad",
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-input-fallback"}',
  );
  expect(events[events.length - 1]).toEqual({ type: "audio-input-fallback" });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-output-applied","deviceId":"spk-2"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "audio-output-applied",
    deviceId: "spk-2",
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"audio-output-failed","deviceId":"spk-bad"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "audio-output-failed",
    deviceId: "spk-bad",
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"send-quality","camera":"medium","screen":null}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "send-quality",
    camera: "medium",
    screen: null,
  });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"screen-state","on":true}',
  );
  expect(events[events.length - 1]).toEqual({ type: "screen-state", on: true });
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"screen-failed","code":"permission"}',
  );
  expect(events[events.length - 1]).toEqual({
    type: "screen-failed",
    code: "permission",
  });
  engine.closePeer("peer-2");
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "close-peer",
    peerId: "peer-2",
  });
  engine.stop();
  expect(sent[sent.length - 1]).toEqual({ source: "zoo-app", type: "stop" });
  engine.pageFailed("gone");
  expect(events[events.length - 1]).toMatchObject({
    type: "failed",
    code: "failed",
    message: "gone",
  });
  detach();
  engine.dispose();

  const timed = new WebViewMeshMediaEngine({ videoProbeTimeoutMs: 10 });
  expect(await timed.probeVideo()).toBe(false);
  timed.dispose();
});

test("WebView mesh media engine bridges SFU requests, replies, and events", async () => {
  const engine = new WebViewMeshMediaEngine();
  const sent: Record<string, unknown>[] = [];
  const events: MeshMediaEvent[] = [];
  engine.attach((data) => sent.push(JSON.parse(data) as Record<string, unknown>));
  engine.onEvent((event) => events.push(event));
  engine.handleMessage('{"source":"zoo-mesh-call","type":"ready"}');
  const publishCalls: unknown[] = [];
  const pullCalls: unknown[] = [];
  const answerCalls: unknown[] = [];
  const api: import("./sfu").SfuApi = {
    publish: async (offer) => {
      publishCalls.push(offer);
      return {
        sessionDescription: { type: "answer", sdp: "v=0 answer" },
        tracks: [],
      };
    },
    pull: async (ids) => {
      pullCalls.push(ids);
      return { tracks: [{ mid: "1", trackName: "peer-1" }] };
    },
    answer: async (answer) => {
      answerCalls.push(answer);
    },
  };
  const track = { id: "t1", session_id: "peer-1", source: "direct" as const };
  engine.startSfu({
    sessionId: "b0000000-0000-4000-8000-000000000000",
    initialTracks: [track],
    initialVersion: 2,
    muted: true,
    api,
  });
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-start",
    sessionId: "b0000000-0000-4000-8000-000000000000",
    tracks: [track],
    version: 2,
    muted: true,
  });
  engine.updateSfuTracks([], 3);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-tracks",
    tracks: [],
    version: 3,
  });

  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 1,
      op: "publish",
      body: { offer: { type: "offer", sdp: "v=0 offer" } },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(publishCalls).toEqual([{ type: "offer", sdp: "v=0 offer" }]);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 1,
    ok: true,
    data: {
      sessionDescription: { type: "answer", sdp: "v=0 answer" },
      tracks: [],
    },
  });

  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 2,
      op: "pull",
      body: { track_ids: ["t1"] },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(pullCalls).toEqual([["t1"]]);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 2,
    ok: true,
    data: { tracks: [{ mid: "1", trackName: "peer-1" }] },
  });

  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 3,
      op: "answer",
      body: { answer: { type: "answer", sdp: "v=0 answer" } },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(answerCalls).toEqual([{ type: "answer", sdp: "v=0 answer" }]);
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 3,
    ok: true,
    data: {},
  });

  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 4,
      op: "publish",
      body: { offer: { type: "offer", sdp: "" } },
    }),
  );
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 4,
    ok: false,
    status: 400,
    message: "Invalid offer",
  });
  expect(publishCalls).toHaveLength(1);

  api.pull = async () => {
    throw Object.assign(new Error("conflict"), { status: 409 });
  };
  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 5,
      op: "pull",
      body: { track_ids: ["t1"] },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 5,
    ok: false,
    status: 409,
    message: "conflict",
  });

  engine.handleMessage('{"source":"zoo-mesh-call","type":"sfu-connected"}');
  engine.handleMessage(
    '{"source":"zoo-mesh-call","type":"sfu-failed","message":"cloudflare_failed"}',
  );
  expect(events).toEqual([
    { type: "sfu-connected" },
    { type: "sfu-failed", message: "cloudflare_failed" },
  ]);
  engine.stop();
  expect(sent[sent.length - 1]).toEqual({ source: "zoo-app", type: "stop" });
  engine.handleMessage(
    JSON.stringify({
      source: "zoo-mesh-call",
      type: "sfu-request",
      id: 6,
      op: "pull",
      body: { track_ids: ["t1"] },
    }),
  );
  expect(sent[sent.length - 1]).toEqual({
    source: "zoo-app",
    type: "sfu-reply",
    id: 6,
    ok: false,
    status: 404,
    message: "SFU is not active",
  });
  engine.dispose();
});
