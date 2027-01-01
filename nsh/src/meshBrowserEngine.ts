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

import { DEFAULT_MESH_AUDIO_PROCESSING, MeshAudioDevice, MeshAudioProcessing, MeshCameraErrorCode, MeshMediaEngine, MeshMediaEvent, MeshMediaFailureCode, MeshMediaStartOptions, MeshScreenErrorCode, MeshSignal, MeshVideoMids, MeshVideoQuality, SfuMediaStartOptions, normalizeMeshAudioProcessing } from "./meshMedia";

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
