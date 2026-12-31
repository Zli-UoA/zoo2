import { MESH_CALL_PAGE_HTML } from "./mediaPages/meshCallPage";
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
