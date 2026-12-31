import {
  ADAPTIVE_POLL_MS,
  LinkQuality,
  ReceiveHealth,
  audioBitrateFor,
  encodingFor,
  sampleLink,
  sampleReceive,
  statsItems,
  summarizeSendQuality,
  type AdaptiveEncoding,
  type AdaptiveQualityLevel,
  type SendQuality,
} from "./adaptiveMedia";
import {
  DENOISE_MODES,
  defaultDenoiseEnvironment,
  denoiseMicrophone,
  loadDeepFilterBridgeAssets,
  loadRnnoiseBridgeAssets,
  type DenoiseEnvironment,
  type DenoiseStream,
  type MeshDenoiseMode,
  type MeshDenoiseStatus,
} from "./denoise";
import {
  CloudflareSfuAdapter,
  type SfuApi,
  type SfuJoinResponse,
  type SfuMediaStream,
  type SfuMediaTrack,
  type SfuPeerConnection,
  type SfuSessionDescription,
  type SfuTrackInfo,
  type SfuTracksResponse,
} from "./sfu";
import { normalizeRtcSignal } from "./rtcMedia";
import { asString, parseJsonObject } from "./types";

export type MeshMediaFailureCode = "micPermission" | "micNotFound" | "failed";
export type MeshCameraErrorCode = "permission" | "notFound" | "failed";
export type MeshScreenErrorCode = "permission" | "failed";
export type MeshVideoQuality = "auto" | "save" | "voice";

export interface MeshAudioProcessing {
  denoise: MeshDenoiseMode;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export const DEFAULT_MESH_AUDIO_PROCESSING: Readonly<MeshAudioProcessing> =
  Object.freeze({
    denoise: "rnnoise",
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });

export const CALL_AUDIO_PROCESSING_STORAGE_KEY = "zoo.nsh.callAudioProcessing";
export const CALL_AUDIO_DEVICES_STORAGE_KEY = "zoo.nsh.callAudioDevices";

export interface MeshAudioDevice {
  deviceId: string;
  label: string;
}

export interface MeshAudioDevices {
  inputs: MeshAudioDevice[];
  outputs: MeshAudioDevice[];
  outputSupported: boolean;
}

export const EMPTY_MESH_AUDIO_DEVICES: MeshAudioDevices = {
  inputs: [],
  outputs: [],
  outputSupported: false,
};

function parseMeshAudioDeviceList(value: unknown): MeshAudioDevice[] | null {
  if (!Array.isArray(value) || value.length > 128) return null;
  const list: MeshAudioDevice[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    if (!object) return null;
    const deviceId = asString(object.deviceId);
    const label = asString(object.label);
    if (
      deviceId === null ||
      deviceId.length === 0 ||
      deviceId.length > 256 ||
      label === null ||
      label.length > 256
    ) {
      return null;
    }
    list.push({ deviceId, label });
  }
  return list;
}

/** Validates stored or messaged audio constraints, filling missing fields with the defaults. */
export function normalizeMeshAudioProcessing(value: unknown): MeshAudioProcessing {
  const object = parseJsonObject(value);
  return {
    denoise:
      typeof object?.denoise === "string" &&
      (DENOISE_MODES as readonly string[]).includes(object.denoise)
        ? (object.denoise as MeshDenoiseMode)
        : DEFAULT_MESH_AUDIO_PROCESSING.denoise,
    echoCancellation:
      typeof object?.echoCancellation === "boolean"
        ? object.echoCancellation
        : DEFAULT_MESH_AUDIO_PROCESSING.echoCancellation,
    noiseSuppression:
      typeof object?.noiseSuppression === "boolean"
        ? object.noiseSuppression
        : DEFAULT_MESH_AUDIO_PROCESSING.noiseSuppression,
    autoGainControl:
      typeof object?.autoGainControl === "boolean"
        ? object.autoGainControl
        : DEFAULT_MESH_AUDIO_PROCESSING.autoGainControl,
  };
}

export interface MeshVideoMids {
  camera: string;
  screen: string;
}

/**
 * Mesh call signaling. Audio-only peers use the plain `sdp` form. Video
 * peers exchange deflate-raw compressed SDP (`z`) and the two video m-line
 * mids so each side can map the camera and screen transceivers.
 */
export type MeshSignal =
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "offer"; z: string; mids: MeshVideoMids }
  | { type: "answer"; z: string }
  | { type: "candidate"; candidate: Record<string, unknown> }
  | { type: "video_declined" }
  | { type: "video_pause"; seq: number; camera: boolean; screen: boolean };

export type MeshMediaEvent =
  | { type: "ready" }
  | { type: "capability"; video: boolean; screen: boolean }
  | { type: "started" }
  | { type: "signal"; peerId: string; signal: MeshSignal }
  | { type: "connected"; peerId: string }
  | { type: "failed"; peerId?: string; code?: MeshMediaFailureCode; message?: string }
  | { type: "camera-state"; on: boolean; switchable?: boolean }
  | { type: "camera-failed"; code: MeshCameraErrorCode; message?: string }
  | { type: "camera-switch-failed"; code: MeshCameraErrorCode; message?: string }
  | { type: "audio-processing-applied" }
  | { type: "audio-processing-failed" }
  | { type: "audio-devices"; inputs: MeshAudioDevice[]; outputs: MeshAudioDevice[]; outputSupported: boolean }
  | { type: "audio-input-applied"; deviceId: string }
  | { type: "audio-input-failed"; deviceId: string }
  | { type: "audio-input-fallback" }
  | { type: "audio-output-applied"; deviceId: string }
  | { type: "audio-output-failed"; deviceId: string }
  | { type: "denoise-status"; status: MeshDenoiseStatus }
  | { type: "sfu-connected" }
  | { type: "sfu-failed"; message?: string }
  | {
      type: "sfu-request";
      id: number;
      op: "publish" | "pull" | "answer";
      body: Record<string, unknown>;
    }
  | { type: "screen-state"; on: boolean }
  | { type: "screen-failed"; code: MeshScreenErrorCode; message?: string }
  | { type: "video-active"; active: boolean }
  | { type: "send-quality"; camera: AdaptiveQualityLevel | null; screen: AdaptiveQualityLevel | null };

export interface MeshMediaStartOptions {
  muted: boolean;
  iceServers: unknown[];
  audioProcessing?: MeshAudioProcessing;
  audioInputId?: string;
  audioOutputId?: string;
  denoiseBaseUrl?: string;
}

export interface SfuMediaStartOptions {
  sessionId: string;
  initialTracks: SfuTrackInfo[];
  initialVersion: number;
  muted: boolean;
  api: SfuApi;
}

export interface MeshMediaEngine {
  start(options: MeshMediaStartOptions): void;
  mute(muted: boolean): void;
  setIceServers(iceServers: unknown[]): void;
  probeVideo(): Promise<boolean>;
  supportsScreenShare(): boolean;
  ensurePeer(peerId: string, offerer: boolean, video: boolean): void;
  signal(peerId: string, signal: MeshSignal): void;
  setCamera(on: boolean): void;
  switchCamera(): void;
  setAudioProcessing(processing: MeshAudioProcessing): void;
  listAudioDevices(): void;
  setMicrophone(deviceId: string): void;
  setSpeaker(deviceId: string): void;
  setScreenShare(on: boolean): void;
  setVideoQuality(quality: MeshVideoQuality): void;
  setRemoteVideoPaused(paused: boolean): void;
  startSfu?(options: SfuMediaStartOptions): void;
  updateSfuTracks?(tracks: SfuTrackInfo[], version: number): void;
  closePeer(peerId: string): void;
  stop(): void;
  onEvent(listener: (event: MeshMediaEvent) => void): () => void;
  attach?(post: (data: string) => void): () => void;
  handleMessage?(data: string): void;
  pageFailed?(message?: string): void;
  dispose?(): void;
}

const MAX_MESSAGE_LENGTH = 200_000;
const MAX_SDP_LENGTH = 65_536;
const MAX_PACKED_SDP_LENGTH = 12_000;

const ADAPTIVE_LEVELS: readonly AdaptiveQualityLevel[] = [
  "high",
  "medium",
  "low",
  "paused",
  "audio",
];

function isAdaptiveLevel(value: unknown): value is AdaptiveQualityLevel {
  return (
    typeof value === "string" &&
    (ADAPTIVE_LEVELS as readonly string[]).includes(value)
  );
}

function validPeerId(value: unknown): string | null {
  const peerId = asString(value);
  if (!peerId || peerId.length > 128) return null;
  return peerId;
}

export function isMeshVideoMids(value: unknown): value is MeshVideoMids {
  const object = parseJsonObject(value);
  if (!object) return false;
  const camera = asString(object.camera);
  const screen = asString(object.screen);
  return (
    !!camera &&
    !!screen &&
    camera.length <= 64 &&
    screen.length <= 64 &&
    camera !== screen
  );
}

export function normalizeMeshSignal(value: unknown): MeshSignal | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const type = asString(object.type);
  if (type === "candidate") {
    const candidate = normalizeRtcSignal(object);
    return candidate && candidate.type === "candidate" ? candidate : null;
  }
  if (type === "video_declined") return { type: "video_declined" };
  if (type === "video_pause") {
    const seq = object.seq;
    if (
      typeof seq !== "number" ||
      !Number.isFinite(seq) ||
      typeof object.camera !== "boolean" ||
      typeof object.screen !== "boolean"
    ) {
      return null;
    }
    return {
      type: "video_pause",
      seq,
      camera: object.camera,
      screen: object.screen,
    };
  }
  if (type !== "offer" && type !== "answer") return null;
  const sdp = asString(object.sdp);
  if (sdp !== null) {
    if (sdp.trim() === "" || sdp.length > MAX_SDP_LENGTH) return null;
    return type === "offer" ? { type: "offer", sdp } : { type: "answer", sdp };
  }
  const z = asString(object.z);
  if (z === null) return null;
  if (
    z.length === 0 ||
    z.length > MAX_PACKED_SDP_LENGTH ||
    z.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(z)
  ) {
    return null;
  }
  if (type === "offer") {
    if (!isMeshVideoMids(object.mids)) return null;
    return { type: "offer", z, mids: object.mids };
  }
  if (object.mids !== undefined && !isMeshVideoMids(object.mids)) return null;
  return { type: "answer", z };
}

/** Parses a message from the mesh-call WebView page (`MESH_CALL_PAGE_HTML`). */
export function parseMeshMediaEvent(data: string): MeshMediaEvent | null {
  if (data.length === 0 || data.length > MAX_MESSAGE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const object = parseJsonObject(parsed);
  if (!object || object.source !== "zoo-mesh-call") return null;
  const type = asString(object.type);
  if (type === "ready") return { type: "ready" };
  if (type === "started") return { type: "started" };
  if (type === "capability") {
    return typeof object.video === "boolean" && typeof object.screen === "boolean"
      ? { type: "capability", video: object.video, screen: object.screen }
      : null;
  }
  if (type === "signal") {
    const peerId = validPeerId(object.peerId);
    const signal = normalizeMeshSignal(object.signal);
    if (!peerId || !signal) return null;
    return { type: "signal", peerId, signal };
  }
  if (type === "connected") {
    const peerId = validPeerId(object.peerId);
    return peerId ? { type: "connected", peerId } : null;
  }
  if (type === "failed") {
    const peerId = validPeerId(object.peerId) ?? undefined;
    const rawCode = asString(object.code);
    const code: MeshMediaFailureCode =
      rawCode === "micPermission" || rawCode === "micNotFound"
        ? rawCode
        : "failed";
    return {
      type: "failed",
      ...(peerId ? { peerId } : {}),
      code,
      ...(asString(object.message) ? { message: asString(object.message)! } : {}),
    };
  }
  if (type === "camera-state") {
    if (typeof object.on !== "boolean") return null;
    return {
      type: "camera-state",
      on: object.on,
      ...(typeof object.switchable === "boolean"
        ? { switchable: object.switchable }
        : {}),
    };
  }
  if (type === "camera-failed" || type === "camera-switch-failed") {
    const rawCode = asString(object.code);
    const code: MeshCameraErrorCode =
      rawCode === "permission" || rawCode === "notFound" ? rawCode : "failed";
    return {
      type,
      code,
      ...(asString(object.message) ? { message: asString(object.message)! } : {}),
    };
  }
  if (type === "audio-processing-applied") {
    return { type: "audio-processing-applied" };
  }
  if (type === "audio-processing-failed") {
    return { type: "audio-processing-failed" };
  }
  if (type === "audio-devices") {
    const inputs = parseMeshAudioDeviceList(object.inputs);
    const outputs = parseMeshAudioDeviceList(object.outputs);
    if (!inputs || !outputs || typeof object.outputSupported !== "boolean") {
      return null;
    }
    return {
      type: "audio-devices",
      inputs,
      outputs,
      outputSupported: object.outputSupported,
    };
  }
  if (
    type === "audio-input-applied" ||
    type === "audio-input-failed" ||
    type === "audio-output-applied" ||
    type === "audio-output-failed"
  ) {
    if (typeof object.deviceId !== "string" || object.deviceId.length > 256) {
      return null;
    }
    return { type, deviceId: object.deviceId };
  }
  if (type === "audio-input-fallback") {
    return { type: "audio-input-fallback" };
  }
  if (type === "sfu-connected") return { type: "sfu-connected" };
  if (type === "sfu-failed") {
    return {
      type: "sfu-failed",
      ...(asString(object.message) ? { message: asString(object.message)! } : {}),
    };
  }
  if (type === "sfu-request") {
    const id = object.id;
    const op = asString(object.op);
    const body = parseJsonObject(object.body);
    if (
      typeof id !== "number" ||
      !Number.isFinite(id) ||
      (op !== "publish" && op !== "pull" && op !== "answer") ||
      !body
    ) {
      return null;
    }
    return { type: "sfu-request", id, op, body };
  }
  if (type === "denoise-status") {
    const status = asString(object.status);
    if (
      status === "off" ||
      status === "active" ||
      status === "unavailable" ||
      status === "loading" ||
      status === "fallback" ||
      status === "overloaded"
    ) {
      return { type: "denoise-status", status };
    }
    return null;
  }
  if (type === "screen-state") {
    return typeof object.on === "boolean"
      ? { type: "screen-state", on: object.on }
      : null;
  }
  if (type === "screen-failed") {
    const rawCode = asString(object.code);
    const code: MeshScreenErrorCode =
      rawCode === "permission" ? "permission" : "failed";
    return {
      type: "screen-failed",
      code,
      ...(asString(object.message) ? { message: asString(object.message)! } : {}),
    };
  }
  if (type === "video-active") {
    return typeof object.active === "boolean"
      ? { type: "video-active", active: object.active }
      : null;
  }
  if (type === "send-quality") {
    const camera = object.camera;
    const screen = object.screen;
    if (
      !(camera === null || isAdaptiveLevel(camera)) ||
      !(screen === null || isAdaptiveLevel(screen))
    ) {
      return null;
    }
    return { type: "send-quality", camera, screen };
  }
  return null;
}

/**
 * The mesh call page loaded in an NSH WebView. It holds one shared
 * microphone stream, one camera track when enabled, and one RTCPeerConnection
 * + remote audio element per peer. Video-capable peers negotiate VP8 camera
 * and screen transceivers with deflate-raw compressed SDP; received video
 * (including another participant's screen share) is drawn into tiles inside
 * this page, which the app shows while a video tile is live.
 */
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

/** The native WebView bridge for mesh audio/video calls. */
export class WebViewMeshMediaEngine implements MeshMediaEngine {
  private post: ((data: string) => void) | null = null;
  private pageReady = false;
  private queue: string[] = [];
  private listeners = new Set<(event: MeshMediaEvent) => void>();
  private videoCapable: boolean | null = null;
  private screenCapable = false;
  private videoWaiters = new Set<(value: boolean) => void>();
  private videoProbeTimeoutMs: number;
  private denoiseBaseUrl: string | null = null;
  private rnnoiseAssetsSent = false;
  private rnnoiseAssetsLoading = false;
  private deepFilterBaseSent = "";
  private deepFilterBaseLoading = "";
  private sfuApi: SfuApi | null = null;

  constructor(options: { videoProbeTimeoutMs?: number } = {}) {
    this.videoProbeTimeoutMs = options.videoProbeTimeoutMs ?? 500;
  }

  attach(post: (data: string) => void): () => void {
    this.post = post;
    this.pageReady = false;
    this.videoCapable = null;
    this.screenCapable = false;
    this.rnnoiseAssetsSent = false;
    this.rnnoiseAssetsLoading = false;
    this.deepFilterBaseSent = "";
    this.deepFilterBaseLoading = "";
    return () => {
      if (this.post !== post) return;
      this.post = null;
      this.pageReady = false;
      this.resolveVideoWaiters(false);
    };
  }

  private dispatch(event: MeshMediaEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A listener failure must not break the media bridge.
      }
    }
  }

  private resolveVideoWaiters(value: boolean): void {
    for (const resolve of [...this.videoWaiters]) resolve(value);
    this.videoWaiters.clear();
  }

  private send(message: Record<string, unknown>): void {
    const data = JSON.stringify({ source: "zoo-app", ...message });
    if (!this.post || !this.pageReady) {
      if (this.queue.length >= 64) this.queue.shift();
      this.queue.push(data);
      return;
    }
    try {
      this.post(data);
    } catch {
      if (this.queue.length >= 64) this.queue.shift();
      this.queue.push(data);
    }
  }

  start(options: MeshMediaStartOptions): void {
    if (typeof options.denoiseBaseUrl === "string") {
      this.denoiseBaseUrl = options.denoiseBaseUrl;
    }
    const processing = options.audioProcessing
      ? normalizeMeshAudioProcessing(options.audioProcessing)
      : null;
    if (!processing || processing.denoise !== "off") {
      this.ensureRnnoiseAssets();
    }
    if (processing?.denoise === "deepfilter" && this.denoiseBaseUrl) {
      this.ensureDeepFilterAssets(this.denoiseBaseUrl);
    }
    this.send({
      type: "start",
      muted: options.muted,
      iceServers: Array.isArray(options.iceServers) ? options.iceServers : [],
      ...(processing ? { audioProcessing: processing } : {}),
      ...(typeof options.audioInputId === "string"
        ? { audioInputId: options.audioInputId }
        : {}),
      ...(typeof options.audioOutputId === "string"
        ? { audioOutputId: options.audioOutputId }
        : {}),
      ...(typeof options.denoiseBaseUrl === "string"
        ? { denoiseBaseUrl: options.denoiseBaseUrl }
        : {}),
    });
  }

  private ensureRnnoiseAssets(): void {
    if (this.rnnoiseAssetsSent || this.rnnoiseAssetsLoading) return;
    this.rnnoiseAssetsLoading = true;
    void loadRnnoiseBridgeAssets().then((assets) => {
      this.rnnoiseAssetsLoading = false;
      if (!assets) return;
      this.rnnoiseAssetsSent = true;
      this.send({ type: "denoise-assets", rnnoise: assets });
    });
  }

  private ensureDeepFilterAssets(baseUrl: string): void {
    if (!baseUrl) return;
    if (this.deepFilterBaseSent === baseUrl || this.deepFilterBaseLoading === baseUrl) {
      return;
    }
    this.deepFilterBaseLoading = baseUrl;
    void loadDeepFilterBridgeAssets(baseUrl).then((assets) => {
      if (this.deepFilterBaseLoading === baseUrl) this.deepFilterBaseLoading = "";
      if (assets) {
        this.deepFilterBaseSent = baseUrl;
        this.send({ type: "denoise-assets", deepfilter: assets });
      } else {
        this.send({ type: "denoise-assets", deepfilter: null });
      }
    });
  }

  mute(muted: boolean): void {
    this.send({ type: "mute", muted });
  }

  setIceServers(iceServers: unknown[]): void {
    this.send({ type: "ice-servers", iceServers: Array.isArray(iceServers) ? iceServers : [] });
  }

  probeVideo(): Promise<boolean> {
    if (this.videoCapable !== null) return Promise.resolve(this.videoCapable);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        this.videoWaiters.delete(finish);
        resolve(value);
      };
      this.videoWaiters.add(finish);
      setTimeout(() => finish(false), this.videoProbeTimeoutMs);
    });
  }

  supportsScreenShare(): boolean {
    return this.videoCapable === true && this.screenCapable;
  }

  ensurePeer(peerId: string, offerer: boolean, video: boolean): void {
    this.send({ type: "peer", peerId, offerer, video });
  }

  signal(peerId: string, signal: MeshSignal): void {
    this.send({ type: "signal", peerId, signal });
  }

  setCamera(on: boolean): void {
    this.send({ type: "camera", on });
  }

  switchCamera(): void {
    this.send({ type: "switch-camera" });
  }

  setAudioProcessing(processing: MeshAudioProcessing): void {
    const normalized = normalizeMeshAudioProcessing(processing);
    if (normalized.denoise !== "off") this.ensureRnnoiseAssets();
    if (normalized.denoise === "deepfilter" && this.denoiseBaseUrl) {
      this.ensureDeepFilterAssets(this.denoiseBaseUrl);
    }
    this.send({
      type: "audio-processing",
      audioProcessing: normalized,
    });
  }

  listAudioDevices(): void {
    this.send({ type: "list-audio-devices" });
  }

  setMicrophone(deviceId: string): void {
    this.send({
      type: "audio-input",
      deviceId: typeof deviceId === "string" ? deviceId : "",
    });
  }

  setSpeaker(deviceId: string): void {
    this.send({
      type: "audio-output",
      deviceId: typeof deviceId === "string" ? deviceId : "",
    });
  }

  setScreenShare(on: boolean): void {
    this.send({ type: "screen", on });
  }

  setVideoQuality(quality: MeshVideoQuality): void {
    this.send({ type: "video-quality", quality });
  }

  setRemoteVideoPaused(paused: boolean): void {
    this.send({ type: "video-pause", paused });
  }

  startSfu(options: SfuMediaStartOptions): void {
    this.sfuApi = options.api;
    this.send({
      type: "sfu-start",
      sessionId: options.sessionId,
      tracks: options.initialTracks,
      version: options.initialVersion,
      muted: options.muted,
    });
  }

  updateSfuTracks(tracks: SfuTrackInfo[], version: number): void {
    this.send({ type: "sfu-tracks", tracks, version });
  }

  private replySfu(id: number, ok: boolean, data?: unknown, status?: number, message?: string): void {
    this.send({
      type: "sfu-reply",
      id,
      ok,
      ...(ok ? { data: data ?? null } : { ...(status !== undefined ? { status } : {}), ...(message ? { message } : {}) }),
    });
  }

  private handleSfuRequest(event: Extract<MeshMediaEvent, { type: "sfu-request" }>): void {
    const api = this.sfuApi;
    if (!api) {
      this.replySfu(event.id, false, undefined, 404, "SFU is not active");
      return;
    }
    let task: Promise<unknown>;
    if (event.op === "publish") {
      const offer = parseJsonObject(event.body.offer);
      const type = asString(offer?.type);
      const sdp = asString(offer?.sdp);
      if (!offer || type !== "offer" || !sdp) {
        this.replySfu(event.id, false, undefined, 400, "Invalid offer");
        return;
      }
      task = api.publish({ type: "offer", sdp });
    } else if (event.op === "pull") {
      const raw = event.body.track_ids;
      const ids = Array.isArray(raw)
        ? raw.filter((id): id is string => typeof id === "string")
        : null;
      if (!ids || ids.length === 0) {
        this.replySfu(event.id, false, undefined, 400, "Invalid track_ids");
        return;
      }
      task = api.pull(ids);
    } else {
      const answer = parseJsonObject(event.body.answer);
      const type = asString(answer?.type);
      const sdp = asString(answer?.sdp);
      if (!answer || type !== "answer" || !sdp) {
        this.replySfu(event.id, false, undefined, 400, "Invalid answer");
        return;
      }
      task = api.answer({ type: "answer", sdp }).then(() => ({}));
    }
    void task.then(
      (data) => {
        if (this.sfuApi === api) this.replySfu(event.id, true, data);
      },
      (error) => {
        if (this.sfuApi !== api) return;
        const status =
          error && typeof error === "object" && "status" in error &&
          typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : undefined;
        this.replySfu(
          event.id,
          false,
          undefined,
          status,
          error instanceof Error ? error.message : String(error),
        );
      },
    );
  }

  closePeer(peerId: string): void {
    this.send({ type: "close-peer", peerId });
  }

  stop(): void {
    this.sfuApi = null;
    this.queue = [];
    if (!this.post || !this.pageReady) return;
    try {
      this.post(JSON.stringify({ source: "zoo-app", type: "stop" }));
    } catch {
      // The web view is gone during teardown.
    }
  }

  onEvent(listener: (event: MeshMediaEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  handleMessage(data: string): void {
    const event = parseMeshMediaEvent(data);
    if (!event) return;
    if (event.type === "ready") {
      this.pageReady = true;
      const queued = this.queue.splice(0);
      if (!this.post) return;
      for (const message of queued) {
        try {
          this.post(message);
        } catch {
          this.queue.push(message);
          break;
        }
      }
      return;
    }
    if (event.type === "capability") {
      this.videoCapable = event.video;
      this.screenCapable = event.video && event.screen;
      this.resolveVideoWaiters(event.video);
      return;
    }
    if (event.type === "sfu-request") {
      this.handleSfuRequest(event);
      return;
    }
    this.dispatch(event);
  }

  pageFailed(message = "Call media is unavailable"): void {
    this.pageReady = false;
    this.queue = [];
    this.videoCapable = null;
    this.screenCapable = false;
    this.resolveVideoWaiters(false);
    this.dispatch({ type: "failed", code: "failed", message });
  }

  dispose(): void {
    this.stop();
    this.resolveVideoWaiters(false);
    this.listeners.clear();
    this.queue = [];
    this.post = null;
    this.pageReady = false;
  }
}

interface BrowserCodec {
  mimeType?: string;
}

interface BrowserEncoding {
  active?: boolean;
  maxBitrate?: number;
  maxFramerate?: number;
  scaleResolutionDownBy?: number;
}

interface BrowserTrack {
  kind: string;
  id?: string;
  stop(): void;
  enabled?: boolean;
  readyState?: string;
  muted?: boolean;
  contentHint?: string;
  getSettings?(): { facingMode?: string };
  onmute?: (() => void) | null;
  onunmute?: (() => void) | null;
  onended?: (() => void) | null;
}

interface BrowserStream {
  getTracks(): BrowserTrack[];
  getAudioTracks(): BrowserTrack[];
  getVideoTracks?(): BrowserTrack[];
}

interface BrowserSender {
  track?: BrowserTrack | null;
  replaceTrack?(track: BrowserTrack | null): Promise<void>;
  getParameters?(): { encodings?: BrowserEncoding[] } | null;
  setParameters?(parameters: { encodings?: BrowserEncoding[] }): Promise<void>;
}

interface BrowserReceiver {
  track?: BrowserTrack | null;
}

interface BrowserTransceiver {
  mid?: string | null;
  direction?: string;
  receiver?: BrowserReceiver;
  sender?: BrowserSender;
  setCodecPreferences?(codecs: BrowserCodec[]): void;
}

interface BrowserPeer {
  onicecandidate: ((event: { candidate?: unknown }) => void) | null;
  ontrack: ((event: { streams?: BrowserStream[]; track?: BrowserTrack; transceiver?: BrowserTransceiver }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  connectionState?: string;
  remoteDescription?: unknown;
  localDescription?: { sdp?: string } | null;
  addTrack(track: BrowserTrack, stream: BrowserStream): void;
  getSenders?(): BrowserSender[];
  getStats?(): Promise<unknown>;
  addTransceiver?(kind: string, init?: { direction?: string }): BrowserTransceiver;
  getTransceivers?(): BrowserTransceiver[];
  createOffer(options?: unknown): Promise<unknown>;
  createAnswer(): Promise<unknown>;
  setLocalDescription(description: unknown): Promise<void>;
  setRemoteDescription(description: unknown): Promise<void>;
  addIceCandidate(candidate: unknown): Promise<void>;
  close(): void;
}

interface BrowserElement {
  tagName?: string;
  className?: string;
  style?: { cssText?: string };
  setSinkId?(deviceId: string): Promise<void> | void;
  firstChild?: BrowserElement | null;
  parentNode?: BrowserElement | null;
  appendChild?(node: BrowserElement): void;
  removeChild?(node: BrowserElement): void;
  setAttribute?(name: string, value: string): void;
  play?(): Promise<void> | undefined;
  pause?(): void;
  srcObject?: unknown;
  muted?: boolean;
  autoplay?: boolean;
}

interface BrowserDocument {
  createElement?(tag: string): BrowserElement;
  body?: BrowserElement | null;
}

interface BrowserElementEncoder {
  encode(value: string): Uint8Array;
}

interface BrowserElementDecoder {
  decode(value: Uint8Array): string;
}

interface BrowserCompressionGlobal {
  CompressionStream?: new (format: string) => unknown;
  DecompressionStream?: new (format: string) => unknown;
  Blob?: new (parts: Uint8Array[]) => { stream(): { pipeThrough(stream: unknown): unknown } };
  Response?: new (body: unknown) => { arrayBuffer(): Promise<ArrayBuffer> };
  TextEncoder?: new () => BrowserElementEncoder;
  TextDecoder?: new () => BrowserElementDecoder;
  btoa?: (value: string) => string;
  atob?: (value: string) => string;
}

interface BrowserRtpSenderGlobal {
  getCapabilities?(kind: string): { codecs?: BrowserCodec[] } | null;
  prototype?: { setParameters?: unknown };
}

interface BrowserRtpTransceiverGlobal {
  prototype?: { setCodecPreferences?: unknown };
}

export interface BrowserRuntime {
  RTCPeerConnection?: new (config: Record<string, unknown>) => BrowserPeer;
  RTCRtpSender?: BrowserRtpSenderGlobal;
  RTCRtpTransceiver?: BrowserRtpTransceiverGlobal;
  MediaStream?: new (tracks: BrowserTrack[]) => BrowserStream;
  navigator?: {
    mediaDevices?: {
      getUserMedia?(constraints: Record<string, unknown>): Promise<BrowserStream>;
      getDisplayMedia?(constraints: Record<string, unknown>): Promise<BrowserStream>;
      enumerateDevices?(): Promise<
        { kind?: string; deviceId?: string; label?: string }[]
      >;
      addEventListener?(name: string, listener: () => void): void;
      removeEventListener?(name: string, listener: () => void): void;
    };
  };
  document?: BrowserDocument;
  packSdp?(sdp: string): Promise<string>;
  unpackSdp?(z: string): Promise<string>;
}

function bytesToBase64(bytes: Uint8Array, encode: (value: string) => string): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return encode(text);
}

function base64ToBytes(text: string, decode: (value: string) => string): Uint8Array {
  const raw = decode(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function browserPackSdp(scope: BrowserCompressionGlobal, sdp: string): Promise<string> {
  if (
    !scope.CompressionStream ||
    !scope.Blob ||
    !scope.Response ||
    !scope.TextEncoder ||
    !scope.btoa
  ) {
    return Promise.reject(new Error("deflate-raw is not available"));
  }
  const stream = new scope.Blob([new scope.TextEncoder().encode(sdp)]).stream().pipeThrough(
    new scope.CompressionStream("deflate-raw"),
  );
  return new scope.Response(stream).arrayBuffer().then((buffer) =>
    bytesToBase64(new Uint8Array(buffer), scope.btoa!),
  );
}

function browserUnpackSdp(scope: BrowserCompressionGlobal, z: string): Promise<string> {
  if (
    !scope.DecompressionStream ||
    !scope.Blob ||
    !scope.Response ||
    !scope.TextDecoder ||
    !scope.atob
  ) {
    return Promise.reject(new Error("deflate-raw is not available"));
  }
  const bytes = base64ToBytes(z, scope.atob);
  const stream = new scope.Blob([bytes]).stream().pipeThrough(
    new scope.DecompressionStream("deflate-raw"),
  );
  return new scope.Response(stream)
    .arrayBuffer()
    .then((buffer) => new scope.TextDecoder!().decode(new Uint8Array(buffer)));
}

function defaultBrowserRuntime(): BrowserRuntime {
  const scope = globalThis as unknown as BrowserRuntime & BrowserCompressionGlobal;
  return {
    RTCPeerConnection: scope.RTCPeerConnection,
    RTCRtpSender: scope.RTCRtpSender,
    RTCRtpTransceiver: scope.RTCRtpTransceiver,
    MediaStream: scope.MediaStream,
    navigator: scope.navigator,
    document: scope.document,
    packSdp: (sdp) => browserPackSdp(scope, sdp),
    unpackSdp: (z) => browserUnpackSdp(scope, z),
  };
}

interface BrowserMeshPeer {
  id: string;
  offerer: boolean;
  pc: BrowserPeer;
  pending: Record<string, unknown>[];
  chain: Promise<void>;
  closed: boolean;
  audio: BrowserElement | null;
  video: { camera: BrowserTransceiver; screen: BrowserTransceiver } | null;
  videoMids: MeshVideoMids | null;
  remote: { camera: BrowserTrack | null; screen: BrowserTrack | null };
  pause: { camera: boolean; screen: boolean };
  pauseSeq: number;
  quality: LinkQuality;
  receive: ReceiveHealth;
  autoPauseCamera: boolean;
  audioBitrate?: number | null;
}

function browserErrorCode(error: unknown): MeshMediaFailureCode {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "micPermission";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return "micNotFound";
  }
  return "failed";
}

function browserCameraErrorCode(error: unknown): MeshCameraErrorCode {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "permission";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return "notFound";
  }
  return "failed";
}

function browserScreenErrorCode(error: unknown): MeshScreenErrorCode {
  return browserCameraErrorCode(error) === "permission" ? "permission" : "failed";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The browser's own WebRTC implementation for mesh calls when the app runs
 * on the web. It negotiates the same VP8 / deflate-raw video protocol as the
 * WebView engine, sends camera and screen tracks, renders received video into
 * a fixed DOM panel, and handles video_pause and quality settings.
 */
export class BrowserMeshMediaEngine implements MeshMediaEngine {
  private listeners = new Set<(event: MeshMediaEvent) => void>();
  private peers = new Map<string, BrowserMeshPeer>();
  private earlySignals = new Map<string, MeshSignal[]>();
  private micPromise: Promise<BrowserStream | null> = Promise.resolve(null);
  private stream: BrowserStream | null = null;
  private cameraTrack: BrowserTrack | null = null;
  private screenTrack: BrowserTrack | null = null;
  private cameraRequest = 0;
  private screenRequest = 0;
  private started = false;
  private muted = false;
  private generation = 0;
  private iceServers: unknown[] = [];
  private videoProbe: Promise<boolean> | null = null;
  private videoCapable = false;
  private videoCodecs: BrowserCodec[] | null = null;
  private videoQuality: MeshVideoQuality = "auto";
  private remoteVideoPaused = false;
  private pauseSeq = 0;
  private stage: BrowserElement | null = null;
  private lastStageKey = "";
  private lastVideoActive = false;
  private cameraFacing: "user" | "environment" = "user";
  private audioProcessing: MeshAudioProcessing = {
    ...DEFAULT_MESH_AUDIO_PROCESSING,
  };
  private audioInputId = "";
  private appliedAudioInputId = "";
  private audioOutputId = "";
  private micVersion = 0;
  private micQueue: Promise<void> = Promise.resolve();
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  private qualityInFlight = false;
  private cpuLimitedUntil = 0;
  private lastCpuLimited = false;
  private lastCrowd = false;
  private lastSendQuality: SendQuality = { camera: null, screen: null };
  private denoiseBaseUrl: string | null = null;
  private sfuAdapter: CloudflareSfuAdapter | null = null;
  private sfuSessionId: string | null = null;
  private sfuGeneration = 0;
  private sfuAudio = new Map<string, BrowserElement>();
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly denoiseEnvironment: DenoiseEnvironment;

  constructor(
    private readonly runtime: BrowserRuntime = defaultBrowserRuntime(),
    options: {
      pollIntervalMs?: number;
      now?: () => number;
      denoiseEnvironment?: DenoiseEnvironment;
    } = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? ADAPTIVE_POLL_MS;
    this.now = options.now ?? (() => Date.now());
    this.denoiseEnvironment = options.denoiseEnvironment ?? defaultDenoiseEnvironment();
  }

  private async applyDenoise(
    raw: BrowserStream,
    gen: number,
    version?: number,
  ): Promise<BrowserStream> {
    const mode = this.audioProcessing.denoise;
    if (mode === "off") {
      this.dispatch({ type: "denoise-status", status: "off" });
      return raw;
    }
    const current = () =>
      gen === this.generation &&
      this.started &&
      (version === undefined || version === this.micVersion);
    const result = await denoiseMicrophone(raw as unknown as DenoiseStream, mode, {
      env: this.denoiseEnvironment,
      deepFilterBaseUrl: this.denoiseBaseUrl,
      onStatus: (status) => {
        if (current()) this.dispatch({ type: "denoise-status", status });
      },
    });
    return result.stream as unknown as BrowserStream;
  }

  onEvent(listener: (event: MeshMediaEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private dispatch(event: MeshMediaEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Keep media events isolated from listener failures.
      }
    }
  }

  private pickVideoCodecs(): BrowserCodec[] | null {
    try {
      const sender = this.runtime.RTCRtpSender;
      if (!sender?.getCapabilities) return null;
      const capabilities = sender.getCapabilities("video");
      const list = capabilities?.codecs;
      if (!Array.isArray(list)) return null;
      const picked: BrowserCodec[] = [];
      let hasVp8 = false;
      for (const codec of list) {
        const mime = String(codec?.mimeType ?? "").toLowerCase();
        if (mime === "video/vp8") {
          hasVp8 = true;
          picked.push(codec);
        } else if (mime === "video/rtx") {
          picked.push(codec);
        }
      }
      return hasVp8 ? picked : null;
    } catch {
      return null;
    }
  }

  probeVideo(): Promise<boolean> {
    if (this.videoProbe) return this.videoProbe;
    this.videoProbe = (async () => {
      const Peer = this.runtime.RTCPeerConnection;
      const sender = this.runtime.RTCRtpSender;
      const transceiver = this.runtime.RTCRtpTransceiver;
      const media = this.runtime.navigator?.mediaDevices;
      if (
        !Peer ||
        !sender ||
        !transceiver ||
        typeof transceiver.prototype?.setCodecPreferences !== "function" ||
        typeof sender.prototype?.setParameters !== "function" ||
        typeof media?.getUserMedia !== "function" ||
        !this.runtime.packSdp ||
        !this.runtime.unpackSdp
      ) {
        return false;
      }
      const codecs = this.pickVideoCodecs();
      if (!codecs) return false;
      const sample = "v=0\r\n";
      try {
        const roundTrip = await this.runtime.unpackSdp(
          await this.runtime.packSdp(sample),
        );
        if (roundTrip !== sample) return false;
      } catch {
        return false;
      }
      this.videoCodecs = codecs;
      this.videoCapable = true;
      return true;
    })();
    return this.videoProbe;
  }

  supportsScreenShare(): boolean {
    return this.videoCapable && typeof this.runtime.navigator?.mediaDevices?.getDisplayMedia === "function";
  }

  private signalBytes(signal: unknown): number {
    const text = JSON.stringify(signal);
    return new TextEncoder().encode(text).length;
  }

  private preferVp8(transceiver: BrowserTransceiver | undefined): void {
    if (!this.videoCodecs || !transceiver?.setCodecPreferences) return;
    try {
      transceiver.setCodecPreferences(this.videoCodecs);
    } catch {
      // Leave browser defaults if the transceiver refuses the preference.
    }
  }

  private addVideoTransceivers(pc: BrowserPeer): {
    camera: BrowserTransceiver;
    screen: BrowserTransceiver;
  } | null {
    if (!pc.addTransceiver) return null;
    try {
      const camera = pc.addTransceiver("video", { direction: "sendrecv" });
      const screen = pc.addTransceiver("video", { direction: "sendrecv" });
      this.preferVp8(camera);
      this.preferVp8(screen);
      return { camera, screen };
    } catch {
      return null;
    }
  }

  private videoMidsOf(peer: BrowserMeshPeer): MeshVideoMids | null {
    if (!peer.video) return null;
    const camera = peer.video.camera.mid;
    const screen = peer.video.screen.mid;
    if (!camera || !screen || camera === screen) return null;
    return { camera, screen };
  }

  private adoptVideoTransceivers(
    pc: BrowserPeer,
    mids: MeshVideoMids,
  ): { camera: BrowserTransceiver; screen: BrowserTransceiver } | null {
    const list = pc.getTransceivers?.() ?? [];
    const find = (mid: string) =>
      list.find(
        (item) =>
          item.mid === mid && item.receiver?.track?.kind === "video",
      ) ?? null;
    const camera = find(mids.camera);
    const screen = find(mids.screen);
    if (!camera || !screen) return null;
    camera.direction = "sendrecv";
    screen.direction = "sendrecv";
    this.preferVp8(camera);
    this.preferVp8(screen);
    return { camera, screen };
  }

  private attachTrack(
    sender: BrowserSender | undefined,
    track: BrowserTrack | null,
  ): void {
    if (!sender?.replaceTrack) return;
    try {
      void sender.replaceTrack(track).catch(() => {});
    } catch {
      // A closed connection rejects replacement.
    }
  }

  private attachLocalVideo(peer: BrowserMeshPeer): void {
    if (!peer.video) return;
    if (this.cameraTrack && this.cameraTrack.readyState !== "ended") {
      this.attachTrack(peer.video.camera.sender, this.cameraTrack);
    }
    if (this.screenTrack && this.screenTrack.readyState !== "ended") {
      this.attachTrack(peer.video.screen.sender, this.screenTrack);
    }
    this.applyPeerEncoding(peer);
  }

  private videoPeerCount(): number {
    let count = 0;
    for (const peer of this.peers.values()) {
      if (!peer.closed && peer.video) count += 1;
    }
    return count;
  }

  private cpuLimitedNow(): boolean {
    return this.now() < this.cpuLimitedUntil;
  }

  private applySenderEncoding(
    sender: BrowserSender | undefined,
    encoding: AdaptiveEncoding,
  ): void {
    if (!sender?.getParameters || !sender.setParameters) return;
    try {
      const params = sender.getParameters();
      const encodings = params?.encodings;
      if (!Array.isArray(encodings) || encodings.length === 0) return;
      for (const item of encodings) {
        item.active = encoding.active;
        item.maxBitrate = encoding.maxBitrate;
        item.maxFramerate = encoding.maxFramerate;
        item.scaleResolutionDownBy = encoding.scaleResolutionDownBy;
      }
      const result = sender.setParameters({ encodings });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Encoding changes are retried on the next poll or negotiation.
    }
  }

  private applyPeerAudioBitrate(
    peer: BrowserMeshPeer,
    bitrate: number | null,
  ): void {
    if (peer.audioBitrate === bitrate) return;
    try {
      let applied = false;
      for (const sender of peer.pc.getSenders?.() ?? []) {
        if (!sender.track || sender.track.kind !== "audio") continue;
        if (!sender.getParameters || !sender.setParameters) continue;
        const params = sender.getParameters();
        const encodings = params?.encodings;
        if (!Array.isArray(encodings) || encodings.length === 0) continue;
        for (const item of encodings) {
          if (bitrate === null) delete item.maxBitrate;
          else item.maxBitrate = bitrate;
        }
        const result = sender.setParameters({ encodings });
        if (result && typeof result.catch === "function") result.catch(() => {});
        applied = true;
      }
      if (applied) peer.audioBitrate = bitrate;
    } catch {
      // Retried on the next poll.
    }
  }

  private applyPeerEncoding(peer: BrowserMeshPeer): void {
    const level = peer.quality.sendLevel;
    const count = this.videoPeerCount();
    const cpu = this.cpuLimitedNow();
    if (peer.video) {
      const camera = encodingFor(
        "camera",
        level,
        this.videoQuality,
        count,
        cpu,
        peer.pause.camera,
      );
      const screen = encodingFor(
        "screen",
        level,
        this.videoQuality,
        count,
        cpu,
        peer.pause.screen,
      );
      this.applySenderEncoding(peer.video.camera.sender, camera.encoding);
      this.applySenderEncoding(peer.video.screen.sender, screen.encoding);
    }
    this.applyPeerAudioBitrate(peer, audioBitrateFor(level));
  }

  private syncSendQuality(): void {
    const count = this.videoPeerCount();
    const cpu = this.cpuLimitedNow();
    const entries: {
      cameraTrack: boolean;
      screenTrack: boolean;
      cameraPaused: boolean;
      screenPaused: boolean;
      cameraLevel: AdaptiveQualityLevel;
      screenLevel: AdaptiveQualityLevel;
    }[] = [];
    for (const peer of this.peers.values()) {
      if (peer.closed || !peer.video) continue;
      const level = peer.quality.sendLevel;
      const camera = encodingFor(
        "camera",
        level,
        this.videoQuality,
        count,
        cpu,
        peer.pause.camera,
      );
      const screen = encodingFor(
        "screen",
        level,
        this.videoQuality,
        count,
        cpu,
        peer.pause.screen,
      );
      entries.push({
        cameraTrack:
          !!this.cameraTrack &&
          this.cameraTrack.readyState !== "ended" &&
          !!peer.video.camera.sender?.track,
        screenTrack:
          !!this.screenTrack &&
          this.screenTrack.readyState !== "ended" &&
          !!peer.video.screen.sender?.track,
        cameraPaused: peer.pause.camera,
        screenPaused: peer.pause.screen,
        cameraLevel: camera.level,
        screenLevel: screen.level,
      });
    }
    const summary = summarizeSendQuality(entries);
    if (
      summary.camera === this.lastSendQuality.camera &&
      summary.screen === this.lastSendQuality.screen
    ) {
      return;
    }
    this.lastSendQuality = summary;
    this.dispatch({ type: "send-quality", ...summary });
  }

  private startQualityLoop(): void {
    this.stopQualityLoop();
    if (!this.started) return;
    this.qualityTimer = setInterval(() => {
      void this.pollQuality();
    }, this.pollIntervalMs);
  }

  private stopQualityLoop(): void {
    if (this.qualityTimer !== null) {
      clearInterval(this.qualityTimer);
      this.qualityTimer = null;
    }
    this.qualityInFlight = false;
  }

  private async pollQuality(): Promise<void> {
    if (!this.started || this.qualityInFlight) return;
    this.qualityInFlight = true;
    const gen = this.generation;
    try {
      const now = this.now();
      const entries = [...this.peers.values()].filter(
        (peer) =>
          !peer.closed &&
          peer.pc.connectionState === "connected" &&
          typeof peer.pc.getStats === "function",
      );
      if (entries.length === 0) return;
      const changed = new Set<BrowserMeshPeer>();
      let cpuLimited = false;
      await Promise.all(
        entries.map(async (peer) => {
          let report: unknown;
          try {
            report = await peer.pc.getStats?.();
          } catch {
            return;
          }
          if (gen !== this.generation || !this.started || peer.closed) return;
          const items = statsItems(report);
          const levelBefore = peer.quality.sendLevel;
          peer.quality.push(sampleLink(items, now));
          if (peer.quality.reading?.cpuLimited) cpuLimited = true;
          if (peer.video) {
            const cameraMid =
              peer.video.camera.mid ?? peer.videoMids?.camera ?? null;
            const cameraTrackId =
              peer.video.camera.receiver?.track?.id ?? null;
            const paused = peer.receive.push(
              sampleReceive(items, { mid: cameraMid, trackId: cameraTrackId }),
            );
            if (paused !== null) {
              peer.autoPauseCamera = paused;
              this.sendPauseToPeer(peer, true);
              changed.add(peer);
              this.renderStage();
            }
          }
          if (peer.quality.sendLevel !== levelBefore) changed.add(peer);
        }),
      );
      if (gen !== this.generation || !this.started) return;
      if (cpuLimited) this.cpuLimitedUntil = now + 30_000;
      const cpu = this.cpuLimitedNow();
      const crowd = this.videoPeerCount() >= 3;
      this.lastCpuLimited = cpu;
      this.lastCrowd = crowd;
      for (const peer of entries) {
        if (peer.closed) continue;
        // Reapply on every poll so rejected or not-yet-ready parameters are retried too.
        this.applyPeerEncoding(peer);
      }
      this.syncSendQuality();
    } finally {
      this.qualityInFlight = false;
    }
  }

  private sendPauseToPeer(peer: BrowserMeshPeer, advanceSeq = false): void {
    if (peer.closed || !(peer.video || peer.videoMids)) return;
    if (advanceSeq) this.pauseSeq += 1;
    this.dispatch({
      type: "signal",
      peerId: peer.id,
      signal: {
        type: "video_pause",
        seq: this.pauseSeq,
        camera: this.remoteVideoPaused || peer.autoPauseCamera,
        screen: this.remoteVideoPaused,
      },
    });
  }

  private ensureStage(): BrowserElement | null {
    if (this.stage) return this.stage;
    const doc = this.runtime.document;
    const element = doc?.createElement?.("div");
    if (!element || !doc?.body?.appendChild) return null;
    element.className = "zoo-call-video-stage";
    if (element.style) {
      element.style.cssText =
        "position:fixed;right:12px;top:120px;width:320px;height:200px;z-index:40;display:flex;flex-wrap:wrap;gap:4px;padding:4px;box-sizing:border-box;background:#000;border-radius:12px;overflow:hidden;align-content:center;justify-content:center";
    }
    doc.body.appendChild(element);
    this.stage = element;
    return element;
  }

  private removeStage(): void {
    const stage = this.stage;
    this.stage = null;
    if (stage?.parentNode?.removeChild) {
      try {
        stage.parentNode.removeChild(stage);
      } catch {
        // Already removed.
      }
    }
    this.lastStageKey = "";
  }

  private renderStage(): void {
    const entries: {
      key: string;
      track: BrowserTrack;
      local: boolean;
      screen: boolean;
    }[] = [];
    if (this.cameraTrack && this.cameraTrack.readyState !== "ended") {
      entries.push({ key: "local:camera", track: this.cameraTrack, local: true, screen: false });
    }
    if (this.screenTrack && this.screenTrack.readyState !== "ended") {
      entries.push({ key: "local:screen", track: this.screenTrack, local: false, screen: true });
    }
    for (const peer of this.peers.values()) {
      if (
        !this.remoteVideoPaused &&
        !peer.autoPauseCamera &&
        peer.remote.camera &&
        !peer.remote.camera.muted
      ) {
        entries.push({ key: `${peer.id}:camera`, track: peer.remote.camera, local: false, screen: false });
      }
      if (
        !this.remoteVideoPaused &&
        peer.remote.screen &&
        !peer.remote.screen.muted
      ) {
        entries.push({ key: `${peer.id}:screen`, track: peer.remote.screen, local: false, screen: true });
      }
    }
    const active = entries.length > 0;
    if (active !== this.lastVideoActive) {
      this.lastVideoActive = active;
      this.dispatch({ type: "video-active", active });
    }
    const key = entries.map((entry) => entry.key).join("|");
    if (key === this.lastStageKey) return;
    this.lastStageKey = key;
    if (entries.length === 0) {
      this.removeStage();
      return;
    }
    const stage = this.ensureStage();
    const doc = this.runtime.document;
    if (!stage || !doc?.createElement) return;
    if (stage.firstChild && stage.removeChild) {
      while (stage.firstChild) stage.removeChild(stage.firstChild);
    }
    for (const entry of entries) {
      const tile = doc.createElement("div");
      tile.className = entry.screen
        ? "tile screen"
        : entry.local
          ? "tile local"
          : "tile";
      if (tile.style) {
        tile.style.cssText =
          "position:relative;flex:1 1 45%;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:8px;background:#111;" +
          (entry.screen ? "flex-basis:100%;height:78%;" : "");
      }
      const video = doc.createElement("video");
      video.autoplay = true;
      video.muted = true;
      video.setAttribute?.("playsinline", "");
      if (video.style) {
        video.style.cssText =
          "display:block;width:100%;height:100%;object-fit:contain;background:#000;" +
          (entry.local ? "transform:scaleX(-1);" : "");
      }
      video.srcObject = this.runtime.MediaStream
        ? new this.runtime.MediaStream([entry.track])
        : null;
      tile.appendChild?.(video);
      stage.appendChild?.(tile);
      const playing = video.play?.();
      if (playing && typeof playing.catch === "function") playing.catch(() => {});
    }
  }

  private enqueue(peer: BrowserMeshPeer, task: () => Promise<void>): void {
    peer.chain = peer.chain
      .then(() => {
        if (peer.closed) return;
        return task();
      })
      .catch((error) => {
        if (peer.closed) return;
        this.dispatch({
          type: "failed",
          peerId: peer.id,
          message: errorText(error),
        });
        this.closePeer(peer.id);
      });
  }

  private stopPeerMedia(peer: BrowserMeshPeer): void {
    try {
      peer.audio?.pause?.();
      if (peer.audio) {
        peer.audio.srcObject = null;
        peer.audio.parentNode?.removeChild?.(peer.audio);
      }
    } catch {
      // Element already removed.
    }
    peer.audio = null;
    peer.remote.camera = null;
    peer.remote.screen = null;
    peer.pending = [];
  }

  private closeBrowserPeer(peer: BrowserMeshPeer): void {
    if (peer.closed) return;
    peer.closed = true;
    try {
      peer.pc.close();
    } catch {
      // Already closed.
    }
    this.stopPeerMedia(peer);
  }

  private async flushCandidates(peer: BrowserMeshPeer): Promise<void> {
    for (const candidate of peer.pending.splice(0)) {
      await peer.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  private async handleSignal(peer: BrowserMeshPeer, signal: MeshSignal): Promise<void> {
    if (peer.closed) return;
    if (signal.type === "video_pause") {
      if (signal.seq > peer.pauseSeq) {
        peer.pauseSeq = signal.seq;
        peer.pause = { camera: signal.camera, screen: signal.screen };
        this.applyPeerEncoding(peer);
      }
      return;
    }
    if (signal.type === "video_declined") {
      if (peer.offerer && peer.video) {
        this.closePeer(peer.id);
        this.ensurePeer(peer.id, true, false);
      }
      return;
    }
    if (signal.type === "offer") {
      if ("z" in signal) {
        let sdp: string;
        try {
          if (!this.videoCapable || !this.runtime.unpackSdp) throw new Error("video unsupported");
          sdp = await this.runtime.unpackSdp(signal.z);
        } catch {
          this.dispatch({
            type: "signal",
            peerId: peer.id,
            signal: { type: "video_declined" },
          });
          this.closePeer(peer.id);
          return;
        }
        if (peer.closed) return;
        peer.videoMids = signal.mids;
        await peer.pc.setRemoteDescription({ type: "offer", sdp });
        if (peer.closed) return;
        const video = this.adoptVideoTransceivers(peer.pc, signal.mids);
        if (!video) {
          this.dispatch({
            type: "signal",
            peerId: peer.id,
            signal: { type: "video_declined" },
          });
          this.closePeer(peer.id);
          return;
        }
        peer.video = video;
        this.attachTrack(video.camera.sender, this.cameraTrack);
        this.attachTrack(video.screen.sender, this.screenTrack);
        this.applyPeerEncoding(peer);
        await this.flushCandidates(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        if (peer.closed) return;
        const answerSdp = peer.pc.localDescription?.sdp;
        if (!answerSdp || !this.runtime.packSdp) {
          this.dispatch({
            type: "signal",
            peerId: peer.id,
            signal: { type: "video_declined" },
          });
          this.closePeer(peer.id);
          return;
        }
        let z: string;
        try {
          z = await this.runtime.packSdp(answerSdp);
        } catch {
          this.dispatch({
            type: "signal",
            peerId: peer.id,
            signal: { type: "video_declined" },
          });
          this.closePeer(peer.id);
          return;
        }
        const answerSignal = { type: "answer" as const, z };
        if (this.signalBytes(answerSignal) + 64 > 6500) {
          this.dispatch({
            type: "signal",
            peerId: peer.id,
            signal: { type: "video_declined" },
          });
          this.closePeer(peer.id);
          return;
        }
        if (peer.closed) return;
        this.dispatch({ type: "signal", peerId: peer.id, signal: answerSignal });
        if (this.remoteVideoPaused || peer.autoPauseCamera) this.sendPauseToPeer(peer);
        return;
      }
      await peer.pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
      await this.flushCandidates(peer);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      if (peer.closed) return;
      const sdp = peer.pc.localDescription?.sdp;
      if (sdp) {
        this.dispatch({ type: "signal", peerId: peer.id, signal: { type: "answer", sdp } });
      }
      return;
    }
    if (signal.type === "answer") {
      if ("z" in signal) {
        if (!this.videoCapable || !this.runtime.unpackSdp) {
          if (peer.offerer && peer.video) {
            this.closePeer(peer.id);
            this.ensurePeer(peer.id, true, false);
          }
          return;
        }
        let sdp: string;
        try {
          sdp = await this.runtime.unpackSdp(signal.z);
        } catch {
          if (peer.offerer && peer.video) {
            this.closePeer(peer.id);
            this.ensurePeer(peer.id, true, false);
          }
          return;
        }
        if (peer.closed) return;
        await peer.pc.setRemoteDescription({ type: "answer", sdp });
        this.applyPeerEncoding(peer);
        if (this.remoteVideoPaused || peer.autoPauseCamera) this.sendPauseToPeer(peer);
        await this.flushCandidates(peer);
        return;
      }
      await peer.pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
      await this.flushCandidates(peer);
      return;
    }
    if (signal.type === "candidate") {
      if (peer.pc.remoteDescription) {
        await peer.pc.addIceCandidate(signal.candidate).catch(() => {});
      } else if (peer.pending.length < 128) {
        peer.pending.push(signal.candidate);
      }
    }
  }

  private async sendOffer(peer: BrowserMeshPeer): Promise<void> {
    if (peer.closed) return;
    const sdp = peer.pc.localDescription?.sdp;
    if (!sdp) return;
    if (!peer.video) {
      this.dispatch({ type: "signal", peerId: peer.id, signal: { type: "offer", sdp } });
      return;
    }
    const mids = this.videoMidsOf(peer);
    if (!mids || !this.runtime.packSdp) {
      this.closePeer(peer.id);
      this.ensurePeer(peer.id, true, false);
      return;
    }
    try {
      const z = await this.runtime.packSdp(sdp);
      const signal = { type: "offer" as const, z, mids };
      if (this.signalBytes(signal) + 64 > 6500) throw new Error("offer too large");
      if (peer.closed) return;
      this.dispatch({ type: "signal", peerId: peer.id, signal });
      if (this.remoteVideoPaused || peer.autoPauseCamera) this.sendPauseToPeer(peer);
    } catch {
      if (peer.closed) return;
      this.closePeer(peer.id);
      this.ensurePeer(peer.id, true, false);
    }
  }

  private async createPeer(
    peerId: string,
    offerer: boolean,
    video: boolean,
    stream: BrowserStream,
  ): Promise<BrowserMeshPeer | null> {
    const Peer = this.runtime.RTCPeerConnection;
    if (!Peer) return null;
    const pc = new Peer({ iceServers: this.iceServers });
    const peer: BrowserMeshPeer = {
      id: peerId,
      offerer,
      pc,
      pending: [],
      chain: Promise.resolve(),
      closed: false,
      audio: null,
      video: null,
      videoMids: null,
      remote: { camera: null, screen: null },
      pause: { camera: false, screen: false },
      pauseSeq: -1,
      quality: new LinkQuality(),
      receive: new ReceiveHealth(),
      autoPauseCamera: false,
    };
    pc.onicecandidate = (event) => {
      if (peer.closed || !event.candidate) return;
      const candidate =
        typeof (event.candidate as { toJSON?: () => unknown }).toJSON === "function"
          ? (event.candidate as { toJSON: () => Record<string, unknown> }).toJSON()
          : (event.candidate as Record<string, unknown>);
      this.dispatch({
        type: "signal",
        peerId: peer.id,
        signal: { type: "candidate", candidate },
      });
    };
    pc.ontrack = (event) => {
      if (peer.closed) return;
      const track = event.track;
      if (!track) return;
      if (track.kind === "audio") {
        try {
          const doc = this.runtime.document;
          const audio = doc?.createElement?.("audio");
          if (!audio || !doc?.body?.appendChild) return;
          audio.autoplay = true;
          audio.setAttribute?.("playsinline", "");
          audio.srcObject =
            (event.streams && event.streams[0]) ??
            (this.runtime.MediaStream ? new this.runtime.MediaStream([track]) : null);
          peer.audio = audio;
          this.applyAudioOutput(audio);
          doc.body.appendChild(audio);
          const playing = audio.play?.();
          if (playing && typeof playing.catch === "function") playing.catch(() => {});
        } catch {
          // Playback failures surface through the call state.
        }
        return;
      }
      if (track.kind === "video") {
        const mid = event.transceiver?.mid;
        let slot: "camera" | "screen" | null = null;
        if (mid && peer.videoMids?.camera === mid) slot = "camera";
        else if (mid && peer.videoMids?.screen === mid) slot = "screen";
        else if (peer.video && event.transceiver === peer.video.camera) slot = "camera";
        else if (peer.video && event.transceiver === peer.video.screen) slot = "screen";
        if (!slot) return;
        peer.remote[slot] = track;
        track.onmute = () => {
          if (!peer.closed) this.renderStage();
        };
        track.onunmute = () => {
          if (!peer.closed) this.renderStage();
        };
        track.onended = () => {
          if (peer.closed) return;
          if (peer.remote[slot!] === track) peer.remote[slot!] = null;
          this.renderStage();
        };
        this.renderStage();
      }
    };
    pc.onconnectionstatechange = () => {
      if (peer.closed) return;
      if (pc.connectionState === "connected") {
        this.applyPeerEncoding(peer);
        this.syncSendQuality();
        this.dispatch({ type: "connected", peerId: peer.id });
      } else if (pc.connectionState === "failed") {
        this.dispatch({ type: "failed", peerId: peer.id, message: "WebRTC connection failed" });
      }
    };
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    if (offerer && video) {
      peer.video = this.addVideoTransceivers(pc);
      if (peer.video) this.attachLocalVideo(peer);
    }
    this.peers.set(peerId, peer);
    this.syncSendQuality();
    const early = this.earlySignals.get(peerId) ?? [];
    this.earlySignals.delete(peerId);
    for (const signal of early) this.enqueue(peer, () => this.handleSignal(peer, signal));
    if (offerer) {
      this.enqueue(peer, async () => {
        const offer = await pc.createOffer({ offerToReceiveAudio: true });
        if (peer.closed) return;
        await pc.setLocalDescription(offer);
        if (peer.closed) return;
        await this.sendOffer(peer);
      });
    }
    return peer;
  }

  ensurePeer(peerId: string, offerer: boolean, video: boolean): void {
    const gen = this.generation;
    void this.micPromise.then(async (stream) => {
      if (gen !== this.generation || !this.started || !stream || this.peers.has(peerId)) return;
      await this.createPeer(peerId, offerer, video, stream);
    });
  }

  private dispatchSignal(peerId: string, signal: MeshSignal): void {
    if (signal.type === "offer") {
      const existing = this.peers.get(peerId);
      if (existing) {
        this.enqueue(existing, () => this.handleSignal(existing, signal));
        return;
      }
      const gen = this.generation;
      void this.micPromise.then(async (stream) => {
        if (gen !== this.generation || !this.started || !stream) return;
        let peer = this.peers.get(peerId);
        if (!peer) peer = await this.createPeer(peerId, false, false, stream) ?? undefined;
        if (peer) this.enqueue(peer, () => this.handleSignal(peer, signal));
      });
      return;
    }
    const peer = this.peers.get(peerId);
    if (!peer) {
      const list = this.earlySignals.get(peerId) ?? [];
      if (list.length < 128) list.push(signal);
      this.earlySignals.set(peerId, list);
      return;
    }
    this.enqueue(peer, () => this.handleSignal(peer, signal));
  }

  private baseAudioConstraints(): Record<string, unknown> {
    return {
      echoCancellation: this.audioProcessing.echoCancellation,
      noiseSuppression: this.audioProcessing.noiseSuppression,
      autoGainControl: this.audioProcessing.autoGainControl,
    };
  }

  private async acquireMicStream(
    media: NonNullable<BrowserRuntime["navigator"]>["mediaDevices"],
    deviceId: string,
    allowFallback: boolean,
  ): Promise<{ stream: BrowserStream; inputId: string; fellBack: boolean }> {
    if (!media?.getUserMedia) throw new Error("microphone is not available");
    if (!deviceId) {
      return {
        stream: await media.getUserMedia({
          audio: this.baseAudioConstraints(),
          video: false,
        }),
        inputId: "",
        fellBack: false,
      };
    }
    try {
      return {
        stream: await media.getUserMedia({
          audio: { ...this.baseAudioConstraints(), deviceId: { exact: deviceId } },
          video: false,
        }),
        inputId: deviceId,
        fellBack: false,
      };
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      if (
        !allowFallback ||
        (name !== "OverconstrainedError" && name !== "NotFoundError")
      ) {
        throw error;
      }
    }
    return {
      stream: await media.getUserMedia({
        audio: this.baseAudioConstraints(),
        video: false,
      }),
      inputId: "",
      fellBack: true,
    };
  }

  start(options: MeshMediaStartOptions): void {
    this.stop();
    const gen = ++this.generation;
    this.started = true;
    this.muted = options.muted;
    this.iceServers = Array.isArray(options.iceServers) ? options.iceServers : [];
    if (options.audioProcessing) {
      this.audioProcessing = normalizeMeshAudioProcessing(options.audioProcessing);
    }
    if (typeof options.audioInputId === "string") {
      this.audioInputId = options.audioInputId;
    }
    if (typeof options.audioOutputId === "string") {
      this.audioOutputId = options.audioOutputId;
    }
    if (typeof options.denoiseBaseUrl === "string") {
      this.denoiseBaseUrl = options.denoiseBaseUrl;
    }
    this.appliedAudioInputId = "";
    this.cpuLimitedUntil = 0;
    this.lastCpuLimited = false;
    this.lastCrowd = false;
    this.lastSendQuality = { camera: null, screen: null };
    const Peer = this.runtime.RTCPeerConnection;
    const media = this.runtime.navigator?.mediaDevices;
    if (!Peer || !media?.getUserMedia) {
      this.started = false;
      this.dispatch({
        type: "failed",
        code: "failed",
        message: "WebRTC is not available in this browser",
      });
      return;
    }
    this.startQualityLoop();
    this.micPromise = this.acquireMicStream(media, this.audioInputId, true)
      .then(async (acquired) => {
        if (gen !== this.generation || !this.started) {
          acquired.stream.getTracks().forEach((track) => track.stop());
          return null;
        }
        let stream = acquired.stream;
        try {
          stream = await this.applyDenoise(acquired.stream, gen);
        } catch {
          stream = acquired.stream;
        }
        if (gen !== this.generation || !this.started) {
          stream.getTracks().forEach((track) => track.stop());
          if (stream !== acquired.stream) {
            acquired.stream.getTracks().forEach((track) => track.stop());
          }
          return null;
        }
        this.stream = stream;
        this.appliedAudioInputId = acquired.inputId;
        if (acquired.fellBack) {
          this.audioInputId = "";
          this.dispatch({ type: "audio-input-fallback" });
        } else {
          this.dispatch({ type: "audio-input-applied", deviceId: acquired.inputId });
        }
        for (const track of stream.getAudioTracks()) track.enabled = !this.muted;
        this.dispatch({ type: "started" });
        return stream;
      })
      .catch((error) => {
        if (gen !== this.generation) return null;
        this.started = false;
        this.dispatch({
          type: "failed",
          code: browserErrorCode(error),
          message: errorText(error),
        });
        return null;
      });
  }

  mute(muted: boolean): void {
    this.muted = muted;
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) track.enabled = !muted;
    }
    void this.sfuAdapter?.setMuted(muted).catch(() => {});
  }

  setIceServers(iceServers: unknown[]): void {
    this.iceServers = Array.isArray(iceServers) ? iceServers : [];
  }

  signal(peerId: string, signal: MeshSignal): void {
    if (!this.started) return;
    this.dispatchSignal(peerId, signal);
  }

  private cameraSwitchable(track: BrowserTrack): Promise<boolean> {
    let facing: string | undefined;
    try {
      facing = track.getSettings?.().facingMode;
    } catch {
      facing = undefined;
    }
    const media = this.runtime.navigator?.mediaDevices;
    if (media?.enumerateDevices) {
      return media
        .enumerateDevices()
        .then((devices) => {
          const count = devices.filter((device) => device.kind === "videoinput").length;
          return count > 0 ? count > 1 : facing === "user" || facing === "environment";
        })
        .catch(() => facing === "user" || facing === "environment");
    }
    return Promise.resolve(facing === "user" || facing === "environment");
  }

  private announceCamera(track: BrowserTrack, gen: number, request: number): void {
    void this.cameraSwitchable(track).then((switchable) => {
      if (
        gen !== this.generation ||
        request !== this.cameraRequest ||
        this.cameraTrack !== track
      ) {
        return;
      }
      this.dispatch({ type: "camera-state", on: true, switchable });
    });
  }

  private attachCameraEnded(track: BrowserTrack): void {
    track.onended = () => {
      if (this.cameraTrack !== track) return;
      this.cameraTrack = null;
      for (const peer of this.peers.values()) {
        if (peer.video) this.attachTrack(peer.video.camera.sender, null);
      }
      this.renderStage();
      this.dispatch({ type: "camera-state", on: false });
    };
  }

  private attachCameraToPeers(track: BrowserTrack): void {
    for (const peer of this.peers.values()) {
      if (peer.video) {
        this.attachTrack(peer.video.camera.sender, track);
        this.applyPeerEncoding(peer);
      }
    }
  }

  setCamera(on: boolean): void {
    const request = ++this.cameraRequest;
    if (!on) {
      const track = this.cameraTrack;
      this.cameraTrack = null;
      if (track) {
        track.onended = null;
        try {
          track.stop();
        } catch {
          // Already stopped.
        }
      }
      for (const peer of this.peers.values()) {
        if (peer.video) this.attachTrack(peer.video.camera.sender, null);
      }
      this.renderStage();
      this.dispatch({ type: "camera-state", on: false });
      return;
    }
    if (!this.started) {
      this.dispatch({ type: "camera-failed", code: "failed", message: "Call is not active" });
      return;
    }
    if (this.cameraTrack && this.cameraTrack.readyState !== "ended") {
      this.renderStage();
      this.announceCamera(this.cameraTrack, this.generation, request);
      return;
    }
    const media = this.runtime.navigator?.mediaDevices;
    if (!media?.getUserMedia) {
      this.dispatch({ type: "camera-failed", code: "failed", message: "camera is not available" });
      return;
    }
    const gen = this.generation;
    void media
      .getUserMedia({
        audio: false,
        video: {
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 15, max: 30 },
          facingMode: { ideal: this.cameraFacing },
        },
      })
      .then((stream) => {
        if (gen !== this.generation || request !== this.cameraRequest) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const track = stream.getVideoTracks?.()[0] ?? stream.getTracks()[0];
        if (!track) {
          stream.getTracks().forEach((item) => item.stop());
          this.dispatch({ type: "camera-failed", code: "notFound", message: "no camera track" });
          return;
        }
        this.cameraTrack = track;
        track.contentHint = "motion";
        this.attachCameraEnded(track);
        this.attachCameraToPeers(track);
        this.renderStage();
        this.announceCamera(track, gen, request);
      })
      .catch((error) => {
        if (gen !== this.generation || request !== this.cameraRequest) return;
        this.dispatch({
          type: "camera-failed",
          code: browserCameraErrorCode(error),
          message: errorText(error),
        });
        this.dispatch({ type: "camera-state", on: false });
      });
  }

  switchCamera(): void {
    const next = this.cameraFacing === "user" ? "environment" : "user";
    if (
      !this.started ||
      !this.cameraTrack ||
      this.cameraTrack.readyState === "ended"
    ) {
      this.cameraFacing = next;
      return;
    }
    const media = this.runtime.navigator?.mediaDevices;
    if (!media?.getUserMedia) {
      this.dispatch({
        type: "camera-switch-failed",
        code: "failed",
        message: "camera is not available",
      });
      return;
    }
    const gen = this.generation;
    const request = ++this.cameraRequest;
    const previous = this.cameraTrack;
    void media
      .getUserMedia({
        audio: false,
        video: {
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 15, max: 30 },
          facingMode: { exact: next },
        },
      })
      .then((stream) => {
        if (gen !== this.generation || request !== this.cameraRequest) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const track = stream.getVideoTracks?.()[0] ?? stream.getTracks()[0];
        if (!track) {
          stream.getTracks().forEach((item) => item.stop());
          this.dispatch({
            type: "camera-switch-failed",
            code: "notFound",
            message: "no camera track",
          });
          return;
        }
        previous.onended = null;
        try {
          previous.stop();
        } catch {
          // Already stopped.
        }
        this.cameraFacing = next;
        this.cameraTrack = track;
        track.contentHint = "motion";
        this.attachCameraEnded(track);
        this.attachCameraToPeers(track);
        this.renderStage();
        this.announceCamera(track, gen, request);
      })
      .catch((error) => {
        if (gen !== this.generation || request !== this.cameraRequest) return;
        this.dispatch({
          type: "camera-switch-failed",
          code: browserCameraErrorCode(error),
          message: errorText(error),
        });
      });
  }

  setAudioProcessing(processing: MeshAudioProcessing): void {
    this.audioProcessing = normalizeMeshAudioProcessing(processing);
    this.scheduleMicReacquire("processing", this.appliedAudioInputId);
  }

  setMicrophone(deviceId: string): void {
    const next = typeof deviceId === "string" ? deviceId : "";
    this.audioInputId = next;
    this.scheduleMicReacquire("input", next);
  }

  private scheduleMicReacquire(
    kind: "processing" | "input",
    requestedDevice: string,
  ): void {
    const version = ++this.micVersion;
    const gen = this.generation;
    if (!this.started) return;
    this.micQueue = this.micQueue
      .then(async () => {
        if (
          gen !== this.generation ||
          !this.started ||
          version !== this.micVersion
        ) {
          return;
        }
        const stream = await this.micPromise;
        if (
          gen !== this.generation ||
          !this.started ||
          version !== this.micVersion ||
          !stream
        ) {
          return;
        }
        await this.reacquireMicrophone(gen, version, stream, requestedDevice, kind);
      })
      .catch(() => {});
  }

  private async reacquireMicrophone(
    gen: number,
    version: number,
    stream: BrowserStream,
    requestedDevice: string,
    kind: "processing" | "input",
  ): Promise<void> {
    const media = this.runtime.navigator?.mediaDevices;
    const fail = () => {
      if (gen !== this.generation || !this.started || version !== this.micVersion) {
        return;
      }
      if (kind === "input") {
        this.audioInputId = this.appliedAudioInputId;
        this.dispatch({ type: "audio-input-failed", deviceId: requestedDevice });
      } else {
        this.dispatch({ type: "audio-processing-failed" });
      }
    };
    if (!media?.getUserMedia) {
      fail();
      return;
    }
    let acquired: { stream: BrowserStream; inputId: string; fellBack: boolean };
    try {
      acquired = await this.acquireMicStream(media, requestedDevice, false);
    } catch {
      fail();
      return;
    }
    const current = () =>
      gen === this.generation &&
      this.started &&
      version === this.micVersion;
    if (!current()) {
      acquired.stream.getTracks().forEach((track) => track.stop());
      return;
    }
    let next = acquired.stream;
    try {
      next = await this.applyDenoise(acquired.stream, gen, version);
    } catch {
      next = acquired.stream;
    }
    if (!current()) {
      next.getTracks().forEach((track) => track.stop());
      if (next !== acquired.stream) acquired.stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const oldTrack = stream.getAudioTracks()[0] ?? null;
    const newTrack = next.getAudioTracks()[0] ?? null;
    if (!newTrack) {
      next.getTracks().forEach((track) => track.stop());
      fail();
      return;
    }
    newTrack.enabled = !this.muted;
    const applied: BrowserSender[] = [];
    try {
      for (const peer of this.peers.values()) {
        if (peer.closed) continue;
        for (const sender of peer.pc.getSenders?.() ?? []) {
          if (!sender.replaceTrack) continue;
          if (oldTrack ? sender.track !== oldTrack : sender.track?.kind !== "audio") {
            continue;
          }
          await sender.replaceTrack(newTrack);
          applied.push(sender);
        }
      }
    } catch {
      for (const sender of applied) {
        try {
          await sender.replaceTrack?.(oldTrack);
        } catch {
          // Keep the previous track where restoration is refused.
        }
      }
      next.getTracks().forEach((track) => track.stop());
      fail();
      return;
    }
    if (!current()) {
      for (const sender of applied) {
        try {
          await sender.replaceTrack?.(oldTrack);
        } catch {
          // Keep the previous track where restoration is refused.
        }
      }
      next.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = next;
    this.micPromise = Promise.resolve(next);
    if (this.sfuAdapter) {
      await this.sfuAdapter
        .replaceMicTrack(newTrack as unknown as SfuMediaTrack)
        .catch(() => {});
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Already stopped.
      }
    }
    if (kind === "input") {
      this.appliedAudioInputId = acquired.inputId;
      this.audioInputId = acquired.inputId;
      this.dispatch({ type: "audio-input-applied", deviceId: acquired.inputId });
    } else {
      this.dispatch({ type: "audio-processing-applied" });
    }
  }

  private probeOutputSupport(): boolean {
    try {
      const audio = this.runtime.document?.createElement?.("audio");
      return typeof audio?.setSinkId === "function";
    } catch {
      return false;
    }
  }

  private applyAudioOutput(audio: BrowserElement): void {
    if (!this.audioOutputId || typeof audio.setSinkId !== "function") return;
    try {
      const result = audio.setSinkId(this.audioOutputId);
      if (result && typeof result.catch === "function") {
        result.catch(() => {
          this.dispatch({ type: "audio-output-failed", deviceId: this.audioOutputId });
        });
      }
    } catch {
      this.dispatch({ type: "audio-output-failed", deviceId: this.audioOutputId });
    }
  }

  listAudioDevices(): void {
    void this.enumerateAudioDevices();
  }

  private async enumerateAudioDevices(): Promise<void> {
    const outputSupported = this.probeOutputSupport();
    const media = this.runtime.navigator?.mediaDevices;
    if (!media?.enumerateDevices) {
      this.dispatch({ type: "audio-devices", inputs: [], outputs: [], outputSupported });
      return;
    }
    try {
      const devices = await media.enumerateDevices();
      const inputs: MeshAudioDevice[] = [];
      const outputs: MeshAudioDevice[] = [];
      for (const device of devices) {
        const deviceId = device?.deviceId;
        if (
          typeof deviceId !== "string" ||
          !deviceId ||
          deviceId === "default" ||
          deviceId === "communications"
        ) {
          continue;
        }
        const label = typeof device.label === "string" ? device.label : "";
        if (device.kind === "audioinput") inputs.push({ deviceId, label });
        else if (device.kind === "audiooutput") outputs.push({ deviceId, label });
      }
      this.dispatch({ type: "audio-devices", inputs, outputs, outputSupported });
    } catch {
      this.dispatch({ type: "audio-devices", inputs: [], outputs: [], outputSupported });
    }
  }

  setSpeaker(deviceId: string): void {
    this.audioOutputId = typeof deviceId === "string" ? deviceId : "";
    if (this.audioOutputId && !this.probeOutputSupport()) {
      this.dispatch({
        type: "audio-output-failed",
        deviceId: this.audioOutputId,
      });
      return;
    }
    const audios: BrowserElement[] = [];
    for (const peer of this.peers.values()) {
      if (peer.audio) audios.push(peer.audio);
    }
    for (const audio of this.sfuAudio.values()) audios.push(audio);
    void (async () => {
      try {
        for (const audio of audios) {
          if (typeof audio.setSinkId !== "function") continue;
          await audio.setSinkId(this.audioOutputId);
        }
        this.dispatch({
          type: "audio-output-applied",
          deviceId: this.audioOutputId,
        });
      } catch {
        this.dispatch({
          type: "audio-output-failed",
          deviceId: this.audioOutputId,
        });
      }
    })();
  }

  setScreenShare(on: boolean): void {
    const request = ++this.screenRequest;
    if (!on) {
      const track = this.screenTrack;
      this.screenTrack = null;
      if (track) {
        track.onended = null;
        try {
          track.stop();
        } catch {
          // Already stopped.
        }
      }
      for (const peer of this.peers.values()) {
        if (peer.video) this.attachTrack(peer.video.screen.sender, null);
      }
      this.renderStage();
      this.dispatch({ type: "screen-state", on: false });
      return;
    }
    if (!this.started) {
      this.dispatch({ type: "screen-failed", code: "failed", message: "Call is not active" });
      return;
    }
    const media = this.runtime.navigator?.mediaDevices;
    if (!this.videoCapable || !media?.getDisplayMedia) {
      this.dispatch({ type: "screen-failed", code: "failed", message: "screen sharing is not available" });
      return;
    }
    if (this.screenTrack && this.screenTrack.readyState !== "ended") {
      this.dispatch({ type: "screen-state", on: true });
      this.renderStage();
      return;
    }
    const gen = this.generation;
    void media
      .getDisplayMedia({ video: true, audio: false })
      .then((stream) => {
        if (gen !== this.generation || request !== this.screenRequest) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const track = stream.getVideoTracks?.()[0] ?? stream.getTracks()[0];
        if (!track) {
          stream.getTracks().forEach((item) => item.stop());
          this.dispatch({ type: "screen-failed", code: "failed", message: "no screen track" });
          return;
        }
        this.screenTrack = track;
        track.contentHint = "detail";
        track.onended = () => {
          if (this.screenTrack !== track) return;
          this.screenTrack = null;
          for (const peer of this.peers.values()) {
            if (peer.video) this.attachTrack(peer.video.screen.sender, null);
          }
          this.renderStage();
          this.dispatch({ type: "screen-state", on: false });
        };
        for (const peer of this.peers.values()) {
          if (peer.video) {
            this.attachTrack(peer.video.screen.sender, track);
            this.applyPeerEncoding(peer);
          }
        }
        this.renderStage();
        this.dispatch({ type: "screen-state", on: true });
      })
      .catch((error) => {
        if (gen !== this.generation || request !== this.screenRequest) return;
        this.dispatch({
          type: "screen-failed",
          code: browserScreenErrorCode(error),
          message: errorText(error),
        });
        this.dispatch({ type: "screen-state", on: false });
      });
  }

  setVideoQuality(quality: MeshVideoQuality): void {
    this.videoQuality = quality === "save" || quality === "voice" ? quality : "auto";
    for (const peer of this.peers.values()) this.applyPeerEncoding(peer);
    this.syncSendQuality();
  }

  setRemoteVideoPaused(paused: boolean): void {
    const next = paused === true;
    if (next === this.remoteVideoPaused) return;
    this.remoteVideoPaused = next;
    this.pauseSeq += 1;
    for (const peer of this.peers.values()) this.sendPauseToPeer(peer);
    this.renderStage();
  }

  private detachSfuAudio(sessionId: string): void {
    const audio = this.sfuAudio.get(sessionId);
    if (!audio) return;
    this.sfuAudio.delete(sessionId);
    try {
      audio.pause?.();
      audio.srcObject = null;
      audio.parentNode?.removeChild?.(audio);
    } catch {
      // Element already removed.
    }
  }

  private attachSfuAudio(sessionId: string, stream: SfuMediaStream): void {
    this.detachSfuAudio(sessionId);
    try {
      const doc = this.runtime.document;
      const audio = doc?.createElement?.("audio");
      if (!audio || !doc?.body?.appendChild) return;
      audio.autoplay = true;
      audio.setAttribute?.("playsinline", "");
      audio.srcObject = stream;
      this.sfuAudio.set(sessionId, audio);
      this.applyAudioOutput(audio);
      doc.body.appendChild(audio);
      const playing = audio.play?.();
      if (playing && typeof playing.catch === "function") playing.catch(() => {});
    } catch {
      // Playback failures surface through the call state.
    }
  }

  private closeSfuSessions(): void {
    this.sfuGeneration += 1;
    const adapter = this.sfuAdapter;
    this.sfuAdapter = null;
    this.sfuSessionId = null;
    adapter?.close();
    for (const sessionId of [...this.sfuAudio.keys()]) {
      this.detachSfuAudio(sessionId);
    }
  }

  private closeMeshForSfu(): void {
    this.stopQualityLoop();
    for (const peer of this.peers.values()) this.closeBrowserPeer(peer);
    this.peers.clear();
    this.earlySignals.clear();
    const hadCamera = this.cameraTrack !== null;
    const hadScreen = this.screenTrack !== null;
    if (this.cameraTrack) {
      this.cameraTrack.onended = null;
      try {
        this.cameraTrack.stop();
      } catch {
        // Already stopped.
      }
    }
    this.cameraTrack = null;
    if (this.screenTrack) {
      this.screenTrack.onended = null;
      try {
        this.screenTrack.stop();
      } catch {
        // Already stopped.
      }
    }
    this.screenTrack = null;
    this.removeStage();
    if (hadCamera) this.dispatch({ type: "camera-state", on: false });
    if (hadScreen) this.dispatch({ type: "screen-state", on: false });
    if (this.lastVideoActive) {
      this.lastVideoActive = false;
      this.dispatch({ type: "video-active", active: false });
    }
  }

  startSfu(options: SfuMediaStartOptions): void {
    void this.startSfuInternal(options);
  }

  private async startSfuInternal(options: SfuMediaStartOptions): Promise<void> {
    const gen = this.generation;
    this.closeMeshForSfu();
    this.closeSfuSessions();
    const sfuGen = this.sfuGeneration;
    const stream = await this.micPromise;
    if (
      gen !== this.generation ||
      sfuGen !== this.sfuGeneration ||
      !this.started
    ) {
      return;
    }
    const track = stream?.getAudioTracks()[0];
    const Peer = this.runtime.RTCPeerConnection;
    if (!track || !Peer || !this.runtime.MediaStream) {
      this.dispatch({
        type: "sfu-failed",
        message: "SFU is not available in this browser",
      });
      return;
    }
    const createStream = (tracks: unknown[]): SfuMediaStream =>
      new this.runtime.MediaStream!(tracks as BrowserTrack[]) as unknown as SfuMediaStream;
    const adapter = new CloudflareSfuAdapter(
      options.sessionId,
      track as unknown as SfuMediaTrack,
      options.api,
      {
        onRemoteAudio: (sessionId, remoteStream) =>
          this.attachSfuAudio(sessionId, remoteStream),
        onRemoteGone: (sessionId) => this.detachSfuAudio(sessionId),
        onFailed: (reason) => {
          if (gen === this.generation && sfuGen === this.sfuGeneration) {
            this.dispatch({ type: "sfu-failed", message: reason });
          }
        },
      },
      { tracks: options.initialTracks, version: options.initialVersion },
      {
        muted: options.muted,
        createPeer: (config) =>
          new Peer(config) as unknown as SfuPeerConnection,
        createStream,
        timers: { setTimeout, clearTimeout },
      },
    );
    this.sfuAdapter = adapter;
    this.sfuSessionId = options.sessionId;
    try {
      await adapter.start();
      if (
        gen === this.generation &&
        sfuGen === this.sfuGeneration &&
        this.sfuAdapter === adapter
      ) {
        if (this.muted !== options.muted) {
          await adapter.setMuted(this.muted).catch(() => {});
        }
        this.dispatch({ type: "sfu-connected" });
      }
    } catch (error) {
      if (
        gen === this.generation &&
        sfuGen === this.sfuGeneration &&
        this.sfuAdapter === adapter
      ) {
        this.closeSfuSessions();
        this.dispatch({
          type: "sfu-failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  updateSfuTracks(tracks: SfuTrackInfo[], version: number): void {
    this.sfuAdapter?.updateTracks(tracks, version);
  }

  closePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer) {
      this.closeBrowserPeer(peer);
      this.peers.delete(peerId);
    }
    this.earlySignals.delete(peerId);
    for (const other of this.peers.values()) this.applyPeerEncoding(other);
    this.syncSendQuality();
    this.renderStage();
  }

  stop(): void {
    this.generation += 1;
    this.started = false;
    this.stopQualityLoop();
    this.closeSfuSessions();
    this.cameraRequest += 1;
    this.screenRequest += 1;
    this.micVersion += 1;
    this.micQueue = Promise.resolve();
    this.appliedAudioInputId = "";
    this.cpuLimitedUntil = 0;
    this.lastCpuLimited = false;
    this.lastCrowd = false;
    const hadCamera = this.cameraTrack !== null;
    const hadScreen = this.screenTrack !== null;
    if (this.cameraTrack) {
      this.cameraTrack.onended = null;
      try {
        this.cameraTrack.stop();
      } catch {
        // Already stopped.
      }
    }
    this.cameraTrack = null;
    if (this.screenTrack) {
      this.screenTrack.onended = null;
      try {
        this.screenTrack.stop();
      } catch {
        // Already stopped.
      }
    }
    this.screenTrack = null;
    for (const peer of this.peers.values()) this.closeBrowserPeer(peer);
    this.peers.clear();
    this.earlySignals.clear();
    try {
      this.stream?.getTracks().forEach((track) => track.stop());
    } catch {
      // Tracks already ended.
    }
    this.stream = null;
    this.micPromise = Promise.resolve(null);
    this.videoQuality = "auto";
    this.remoteVideoPaused = false;
    this.pauseSeq = 0;
    this.removeStage();
    if (hadCamera) this.dispatch({ type: "camera-state", on: false });
    if (hadScreen) this.dispatch({ type: "screen-state", on: false });
    if (this.lastVideoActive) {
      this.lastVideoActive = false;
      this.dispatch({ type: "video-active", active: false });
    }
    if (this.lastSendQuality.camera !== null || this.lastSendQuality.screen !== null) {
      this.lastSendQuality = { camera: null, screen: null };
      this.dispatch({ type: "send-quality", camera: null, screen: null });
    }
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
    this.videoProbe = null;
  }
}
