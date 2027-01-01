import type { SendQuality } from "./adaptiveMedia";
import type { MeshDenoiseStatus } from "./denoise";
import {
  parseSfuTracksEvent,
  type SfuApi,
  type SfuJoinResponse,
  type SfuSessionDescription,
  type SfuTrackInfo,
  type SfuTracksResponse,
} from "./sfu";
import {
  DEFAULT_MESH_AUDIO_PROCESSING,
  EMPTY_MESH_AUDIO_DEVICES,
  normalizeMeshAudioProcessing,
  normalizeMeshSignal,
  type MeshAudioProcessing,
  type MeshAudioDevices,
  type MeshCameraErrorCode,
  type MeshMediaEngine,
  type MeshMediaEvent,
  type MeshScreenErrorCode,
  type MeshSignal,
  type MeshVideoQuality,
} from "./meshMedia";
import { asBoolean, asString, parseJsonObject } from "./types";

export type CallMode = "mesh" | "sfu";

export interface CallParticipant {
  session_id: string;
  user_id: string;
  user_name: string;
  display_name: string;
  is_muted: boolean;
  joined_at: string;
  video_capable: boolean;
  is_video_on: boolean;
  is_screen_sharing: boolean;
}

export interface CallInvite {
  id: string;
  channel_id: string;
  inviter_id: string;
  invitee_id: string;
  status: string;
  created_at: string;
  expires_at: string;
}

export interface CallStatus {
  is_active: boolean;
  channel_id: string;
  participant_count: number;
  participants: CallParticipant[];
  max_participants: number;
  ice_servers: unknown[];
  mode: CallMode;
}

export type CallPhase = "idle" | "connecting" | "connected" | "error";

export type CallAudioDeviceError = "mic" | "speaker" | "micFallback";

export type CallErrorCode =
  | "full"
  | "archived"
  | "notFound"
  | "reconnecting"
  | "connectError"
  | "disconnected"
  | "micPermission"
  | "micNotFound"
  | "micFailed"
  | "sfuUnsupported"
  | "sfuFailed";

export interface CallState {
  phase: CallPhase;
  channelId: string | null;
  sessionId: string | null;
  participants: CallParticipant[];
  muted: boolean;
  error: CallErrorCode | null;
  mode: CallMode;
  videoSupported: boolean;
  screenShareSupported: boolean;
  localCameraOn: boolean;
  localScreenSharing: boolean;
  videoActive: boolean;
  cameraError: MeshCameraErrorCode | null;
  screenError: MeshScreenErrorCode | null;
  remoteVideoPaused: boolean;
  videoQuality: MeshVideoQuality;
  cameraSwitchable: boolean;
  cameraSwitchFailed: boolean;
  audioProcessing: MeshAudioProcessing;
  audioProcessingError: boolean;
  audioInputId: string;
  audioOutputId: string;
  audioDevices: MeshAudioDevices;
  audioInputBusy: boolean;
  audioOutputBusy: boolean;
  audioDeviceError: CallAudioDeviceError | null;
  sendQuality: SendQuality;
  denoiseStatus: MeshDenoiseStatus;
  sfuConnecting: boolean;
  sfuConnected: boolean;
  maxParticipants: number;
}

export const initialCallState: CallState = {
  phase: "idle",
  channelId: null,
  sessionId: null,
  participants: [],
  muted: false,
  error: null,
  mode: "mesh",
  videoSupported: false,
  screenShareSupported: false,
  localCameraOn: false,
  localScreenSharing: false,
  videoActive: false,
  cameraError: null,
  screenError: null,
  remoteVideoPaused: false,
  videoQuality: "auto",
  cameraSwitchable: false,
  cameraSwitchFailed: false,
  audioProcessing: { ...DEFAULT_MESH_AUDIO_PROCESSING },
  audioProcessingError: false,
  audioInputId: "",
  audioOutputId: "",
  audioDevices: {
    inputs: [],
    outputs: [],
    outputSupported: false,
  },
  audioInputBusy: false,
  audioOutputBusy: false,
  audioDeviceError: null,
  sendQuality: { camera: null, screen: null },
  denoiseStatus: "off",
  sfuConnecting: false,
  sfuConnected: false,
  maxParticipants: 6,
};

export function normalizeCallParticipant(value: unknown): CallParticipant | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const sessionId = asString(object.session_id);
  const userId = asString(object.user_id);
  if (!sessionId || !userId || sessionId.length > 128) return null;
  return {
    session_id: sessionId,
    user_id: userId,
    user_name: asString(object.user_name) ?? "",
    display_name: asString(object.display_name) ?? "",
    is_muted: asBoolean(object.is_muted),
    joined_at: asString(object.joined_at) ?? "",
    video_capable: asBoolean(object.video_capable),
    is_video_on: asBoolean(object.is_video_on),
    is_screen_sharing: asBoolean(object.is_screen_sharing),
  };
}

export function normalizeCallStatus(value: unknown): CallStatus | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const channelId = asString(object.channel_id);
  if (!channelId || typeof object.is_active !== "boolean") return null;
  const rawParticipants = Array.isArray(object.participants) ? object.participants : [];
  const participants: CallParticipant[] = [];
  for (const entry of rawParticipants) {
    const participant = normalizeCallParticipant(entry);
    if (participant) participants.push(participant);
  }
  const max =
    typeof object.max_participants === "number" && Number.isFinite(object.max_participants)
      ? object.max_participants
      : 6;
  return {
    is_active: object.is_active,
    channel_id: channelId,
    participant_count:
      typeof object.participant_count === "number" &&
      Number.isFinite(object.participant_count)
        ? object.participant_count
        : participants.length,
    participants,
    max_participants: max,
    ice_servers: Array.isArray(object.ice_servers) ? object.ice_servers : [],
    mode: object.mode === "sfu" ? "sfu" : "mesh",
  };
}

export function normalizeCallInvite(value: unknown): CallInvite | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const channelId = asString(object.channel_id);
  const inviterId = asString(object.inviter_id);
  const inviteeId = asString(object.invitee_id);
  if (!id || !channelId || !inviterId || !inviteeId) return null;
  return {
    id,
    channel_id: channelId,
    inviter_id: inviterId,
    invitee_id: inviteeId,
    status: asString(object.status) ?? "pending",
    created_at: asString(object.created_at) ?? "",
    expires_at: asString(object.expires_at) ?? "",
  };
}

/** Electric の timestamptz（`2026-11-14 10:00:00.123+00`）をミリ秒にする。読めなければ 0。 */
export function callInviteExpiresAt(row: Pick<CallInvite, "expires_at">): number {
  let value = row.expires_at.trim().replace(" ", "T");
  value = value.replace(/([+-]\d{2})$/, "$1:00");
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

export function liveCallInvites(rows: readonly CallInvite[], now: number): CallInvite[] {
  return rows
    .filter((row) => row.status === "pending" && callInviteExpiresAt(row) > now)
    .sort(
      (a, b) =>
        callInviteExpiresAt(a) - callInviteExpiresAt(b) || a.id.localeCompare(b.id),
    );
}

export function splitCallInvites(
  rows: readonly CallInvite[],
  userId: string | null,
  now: number,
): { incoming: CallInvite[]; outgoing: CallInvite[] } {
  const live = userId ? liveCallInvites(rows, now) : [];
  return {
    incoming: live.filter((row) => row.invitee_id === userId),
    outgoing: live.filter((row) => row.inviter_id === userId),
  };
}

export interface CallStreamEvent {
  eventType: string;
  data: Record<string, unknown>;
}

export interface CallStreamHandlers {
  onOpen(): void;
  onEvent(eventType: string, data: Record<string, unknown>): void;
}

export interface CallSignalBody {
  session_id: string;
  target_session_id: string;
  signal: MeshSignal;
}

export interface CallUpdateStateBody {
  session_id: string;
  is_muted: boolean;
  is_video_on: boolean;
  is_screen_sharing: boolean;
}

export interface CallApi {
  openStream(
    channelId: string,
    sessionId: string,
    handlers: CallStreamHandlers,
    video: boolean,
    sfu: boolean,
    signal: AbortSignal,
  ): Promise<void>;
  signal(channelId: string, body: CallSignalBody, signal?: AbortSignal): Promise<void>;
  state(channelId: string, body: CallUpdateStateBody): Promise<void>;
  heartbeat(channelId: string, sessionId: string): Promise<void>;
  leave(channelId: string, sessionId: string): Promise<void>;
  joinSfu(
    channelId: string,
    sessionId: string,
    fallback?: boolean,
  ): Promise<SfuJoinResponse>;
  sfuPublish(
    channelId: string,
    sessionId: string,
    offer: SfuSessionDescription,
  ): Promise<SfuTracksResponse>;
  sfuPull(
    channelId: string,
    sessionId: string,
    trackIds: string[],
  ): Promise<SfuTracksResponse>;
  sfuAnswer(
    channelId: string,
    sessionId: string,
    answer: SfuSessionDescription,
  ): Promise<void>;
}

export interface CallControllerOptions {
  newSessionId(): string;
  heartbeatIntervalMs?: number;
  heartbeatFailureLimit?: number;
  denoiseBaseUrl?: () => string | null;
}

function errorStatus(error: unknown): number {
  if (error && typeof error === "object" && "status" in error) {
    const value = (error as { status?: unknown }).status;
    if (typeof value === "number") return value;
  }
  return 0;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const value = (error as { code?: unknown }).code;
    if (typeof value === "string") return value;
  }
  return "";
}

export function callErrorFromFailure(error: unknown): CallErrorCode {
  const status = errorStatus(error);
  const code = errorCode(error);
  if (status === 409 && code === "CALL_SFU_UNSUPPORTED") return "sfuUnsupported";
  if (status === 409) return "full";
  if (status === 403) return "archived";
  if (status === 404) return "notFound";
  if (status === 503) return "reconnecting";
  return "connectError";
}

function deferredOpen() {
  let settled = false;
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = () => {
      if (settled) return;
      settled = true;
      yes();
    };
    reject = (reason) => {
      if (settled) return;
      settled = true;
      no(reason);
    };
  });
  promise.catch(() => {});
  return {
    promise,
    resolve,
    reject,
    get settled() {
      return settled;
    },
  };
}

/**
 * Channel/DM audio call controller. It joins the call SSE stream, exchanges
 * mesh offers, answers and ICE candidates through the signal API, joins a
 * Cloudflare SFU room when the room switches to SFU, sends heartbeats and mute
 * state, and stops the media engine when leaving or when the stream drops.
 */
export class CallController {
  private state: CallState = {
    ...initialCallState,
    audioProcessing: { ...initialCallState.audioProcessing },
    audioDevices: { ...EMPTY_MESH_AUDIO_DEVICES, inputs: [], outputs: [] },
  };
  private appliedMicId = "";
  private appliedSpeakerId = "";
  private listeners = new Set<() => void>();
  private generation = 0;
  private streamAbort: AbortController | null = null;
  private mediaUnsubscribe: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatFailures = 0;
  private iceServers: unknown[] = [];
  private knownPeers = new Set<string>();
  private leftSessions = new Set<string>();
  private pendingEarly: CallStreamEvent[] = [];
  private hasRoomState = false;
  private disposed = false;
  private videoCapable = false;
  private cameraPending: boolean | null = null;
  private sfuActive = false;
  private sfuStarting = false;
  private latestSfuTracks: { tracks: SfuTrackInfo[]; version: number } | null = null;

  constructor(
    private readonly api: CallApi,
    private readonly engine: MeshMediaEngine,
    private readonly options: CallControllerOptions,
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): CallState {
    return this.state;
  }

  private set(patch: Partial<CallState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Keep controller updates isolated from listener failures.
      }
    }
  }

  private currentCall(gen: number): boolean {
    return gen === this.generation && this.state.sessionId !== null;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatFailures = 0;
  }

  private abortStream(): void {
    const abort = this.streamAbort;
    this.streamAbort = null;
    if (abort) abort.abort();
  }

  private detachMedia(): void {
    const unsubscribe = this.mediaUnsubscribe;
    this.mediaUnsubscribe = null;
    if (unsubscribe) unsubscribe();
  }

  private stopLocal(): void {
    this.clearHeartbeat();
    this.abortStream();
    this.detachMedia();
    this.engine.stop();
    this.knownPeers.clear();
    this.leftSessions.clear();
    this.pendingEarly = [];
    this.hasRoomState = false;
    this.iceServers = [];
    this.videoCapable = false;
    this.cameraPending = null;
    this.sfuActive = false;
    this.sfuStarting = false;
    this.latestSfuTracks = null;
  }

  private finishWithError(gen: number, error: CallErrorCode, sendLeave: boolean): void {
    if (gen !== this.generation) return;
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    this.generation += 1;
    this.stopLocal();
    this.set({
      ...initialCallState,
      audioProcessing: this.state.audioProcessing,
      audioInputId: this.state.audioInputId,
      audioOutputId: this.state.audioOutputId,
      audioDevices: this.state.audioDevices,
      phase: "error",
      error,
      participants: [],
      channelId: null,
      sessionId: null,
    });
    if (sendLeave && channelId && sessionId) {
      void this.api.leave(channelId, sessionId).catch(() => {});
    }
  }

  async leave(): Promise<void> {
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    this.generation += 1;
    this.stopLocal();
    this.set({
      ...initialCallState,
      audioProcessing: this.state.audioProcessing,
      audioInputId: this.state.audioInputId,
      audioOutputId: this.state.audioOutputId,
      audioDevices: this.state.audioDevices,
      participants: [],
    });
    if (channelId && sessionId) {
      void this.api.leave(channelId, sessionId).catch(() => {});
    }
  }

  clearError(): void {
    if (this.state.phase === "error") {
      this.set({
      ...initialCallState,
      audioProcessing: this.state.audioProcessing,
      audioInputId: this.state.audioInputId,
      audioOutputId: this.state.audioOutputId,
      audioDevices: this.state.audioDevices,
      participants: [],
    });
    } else if (this.state.error !== null) {
      this.set({ error: null });
    }
  }

  async join(channelId: string): Promise<void> {
    if (this.disposed || !channelId) return;
    if (
      this.state.channelId === channelId &&
      (this.state.phase === "connecting" || this.state.phase === "connected")
    ) {
      return;
    }
    if (this.state.phase !== "idle") await this.leave();
    if (this.disposed) return;
    const sessionId = this.options.newSessionId();
    const gen = ++this.generation;
    this.knownPeers.clear();
    this.leftSessions.clear();
    this.pendingEarly = [];
    this.hasRoomState = false;
    this.iceServers = [];
    this.set({
      phase: "connecting",
      channelId,
      sessionId,
      participants: [],
      muted: false,
      error: null,
      mode: "mesh",
      videoSupported: false,
      screenShareSupported: false,
      localCameraOn: false,
      localScreenSharing: false,
      videoActive: false,
      cameraError: null,
      screenError: null,
      remoteVideoPaused: false,
      videoQuality: "auto",
      cameraSwitchable: false,
      cameraSwitchFailed: false,
      audioProcessingError: false,
      audioInputBusy: false,
      audioOutputBusy: false,
      audioDeviceError: null,
      sendQuality: { camera: null, screen: null },
      denoiseStatus: "off",
      sfuConnecting: false,
      sfuConnected: false,
      maxParticipants: 6,
    });
    this.appliedMicId = this.state.audioInputId;
    this.appliedSpeakerId = this.state.audioOutputId;
    this.detachMedia();
    this.mediaUnsubscribe = this.engine.onEvent((event) => {
      this.handleMediaEvent(gen, event);
    });
    this.engine.start({
      muted: false,
      iceServers: [],
      audioProcessing: this.state.audioProcessing,
      audioInputId: this.state.audioInputId,
      audioOutputId: this.state.audioOutputId,
      denoiseBaseUrl: this.options.denoiseBaseUrl?.() ?? undefined,
    });
    if (gen !== this.generation) return;
    let videoSupported = false;
    try {
      videoSupported = await this.engine.probeVideo();
    } catch {
      videoSupported = false;
    }
    if (gen !== this.generation) return;
    this.videoCapable = videoSupported;
    const screenSupported =
      videoSupported && this.engine.supportsScreenShare();
    this.set({ videoSupported, screenShareSupported: screenSupported });
    const abort = new AbortController();
    this.streamAbort = abort;
    const opened = deferredOpen();
    void this.api
      .openStream(
        channelId,
        sessionId,
        {
          onOpen: () => opened.resolve(),
          onEvent: (eventType, data) =>
            this.handleStreamEvent(gen, eventType, data),
        },
        videoSupported,
        true,
        abort.signal,
      )
      .then(() => {
        opened.resolve();
        if (this.currentCall(gen) && !abort.signal.aborted) {
          this.finishWithError(gen, "disconnected", false);
        }
      })
      .catch((error) => {
        if (!opened.settled) opened.reject(error);
        if (this.currentCall(gen) && !abort.signal.aborted) {
          this.finishWithError(gen, callErrorFromFailure(error), false);
        }
      });
    try {
      await opened.promise;
    } catch (error) {
      if (gen === this.generation) {
        this.finishWithError(gen, callErrorFromFailure(error), false);
      }
      return;
    }
    if (gen !== this.generation || abort.signal.aborted) return;
    this.set({ phase: "connected", error: null });
    this.startHeartbeat(gen, channelId, sessionId);
  }

  private startHeartbeat(gen: number, channelId: string, sessionId: string): void {
    this.clearHeartbeat();
    const interval = this.options.heartbeatIntervalMs ?? 10_000;
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatOnce(gen, channelId, sessionId);
    }, interval);
  }

  private async heartbeatOnce(gen: number, channelId: string, sessionId: string): Promise<void> {
    if (gen !== this.generation) return;
    try {
      await this.api.heartbeat(channelId, sessionId);
      if (gen !== this.generation) return;
      this.heartbeatFailures = 0;
    } catch (error) {
      if (gen !== this.generation) return;
      const status = errorStatus(error);
      if (status === 404 || status === 403) {
        this.finishWithError(gen, "disconnected", false);
        return;
      }
      this.heartbeatFailures += 1;
      if (this.heartbeatFailures >= (this.options.heartbeatFailureLimit ?? 3)) {
        this.finishWithError(gen, "disconnected", false);
      }
    }
  }

  async toggleMute(): Promise<void> {
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    if (
      !channelId ||
      !sessionId ||
      this.state.phase === "idle" ||
      this.state.phase === "error"
    ) {
      return;
    }
    const muted = !this.state.muted;
    this.engine.mute(muted);
    this.set({ muted });
    try {
      await this.api.state(channelId, {
        session_id: sessionId,
        is_muted: muted,
        is_video_on: this.state.localCameraOn,
        is_screen_sharing: this.state.localScreenSharing,
      });
    } catch {
      // Keep the local mute state; the next heartbeat/presence update can recover.
    }
  }

  private syncPresenceState(): void {
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    if (!channelId || !sessionId) return;
    void this.api
      .state(channelId, {
        session_id: sessionId,
        is_muted: this.state.muted,
        is_video_on: this.state.localCameraOn,
        is_screen_sharing: this.state.localScreenSharing,
      })
      .catch(() => {});
  }

  async toggleCamera(): Promise<void> {
    const state = this.state;
    if (
      state.phase !== "connected" ||
      !state.videoSupported ||
      state.mode !== "mesh" ||
      !state.sessionId
    ) {
      return;
    }
    this.set({ cameraError: null, cameraSwitchFailed: false });
    const next = !(this.cameraPending ?? state.localCameraOn);
    this.cameraPending = next;
    this.engine.setCamera(next);
  }

  switchCamera(): void {
    const state = this.state;
    if (
      state.phase !== "connected" ||
      !state.videoSupported ||
      state.mode !== "mesh" ||
      !state.sessionId ||
      !state.localCameraOn
    ) {
      return;
    }
    this.set({ cameraSwitchFailed: false });
    this.engine.switchCamera();
  }

  setAudioProcessing(processing: MeshAudioProcessing): void {
    const next = normalizeMeshAudioProcessing(processing);
    this.set({ audioProcessing: next, audioProcessingError: false });
    this.engine.setAudioProcessing(next);
  }

  retryAudioProcessing(): void {
    this.set({ audioProcessingError: false });
    this.engine.setAudioProcessing(this.state.audioProcessing);
  }

  setAudioSelection(inputId: string, outputId: string): void {
    this.set({
      audioInputId: typeof inputId === "string" ? inputId : "",
      audioOutputId: typeof outputId === "string" ? outputId : "",
      audioDeviceError: null,
    });
  }

  listAudioDevices(): void {
    this.engine.listAudioDevices();
  }

  setMicrophone(deviceId: string): void {
    const next = typeof deviceId === "string" ? deviceId : "";
    const state = this.state;
    if (state.phase !== "connected" || state.audioInputBusy) return;
    if (next === state.audioInputId) return;
    this.set({
      audioInputId: next,
      audioInputBusy: true,
      audioDeviceError: null,
    });
    this.engine.setMicrophone(next);
  }

  setSpeaker(deviceId: string): void {
    const next = typeof deviceId === "string" ? deviceId : "";
    const state = this.state;
    if (state.phase !== "connected" || state.audioOutputBusy) return;
    if (next === state.audioOutputId) return;
    this.set({
      audioOutputId: next,
      audioOutputBusy: true,
      audioDeviceError: null,
    });
    this.engine.setSpeaker(next);
  }

  async toggleScreenShare(): Promise<void> {
    const state = this.state;
    if (
      state.phase !== "connected" ||
      !state.videoSupported ||
      !state.screenShareSupported ||
      state.mode !== "mesh" ||
      !state.sessionId
    ) {
      return;
    }
    this.set({ screenError: null });
    this.engine.setScreenShare(!state.localScreenSharing);
  }

  setVideoQuality(quality: MeshVideoQuality): void {
    if (quality !== "auto" && quality !== "save" && quality !== "voice") return;
    this.set({ videoQuality: quality });
    this.engine.setVideoQuality(quality);
  }

  toggleRemoteVideoPause(): void {
    if (
      !this.state.sessionId ||
      this.state.phase === "idle" ||
      this.state.phase === "error"
    ) {
      return;
    }
    const next = !this.state.remoteVideoPaused;
    this.set({ remoteVideoPaused: next });
    this.engine.setRemoteVideoPaused(next);
  }

  private ensurePeerFor(peerId: string, videoCapable: boolean): void {
    const self = this.state.sessionId;
    if (this.state.mode !== "mesh") return;
    if (!self || peerId === self || this.leftSessions.has(peerId)) return;
    if (this.knownPeers.has(peerId)) return;
    this.knownPeers.add(peerId);
    this.engine.ensurePeer(
      peerId,
      self.localeCompare(peerId) < 0,
      this.videoCapable && videoCapable,
    );
  }

  private handleMediaEvent(gen: number, event: MeshMediaEvent): void {
    if (gen !== this.generation) return;
    if (event.type === "signal") {
      const channelId = this.state.channelId;
      const sessionId = this.state.sessionId;
      if (!channelId || !sessionId) return;
      void this.api
        .signal(channelId, {
          session_id: sessionId,
          target_session_id: event.peerId,
          signal: event.signal,
        })
        .catch((error) => {
          if (gen !== this.generation) return;
          if (errorStatus(error) === 404 || errorStatus(error) === 403) {
            this.finishWithError(gen, "disconnected", false);
          }
        });
      return;
    }
    if (event.type === "sfu-connected") {
      if (this.state.mode !== "sfu") return;
      this.set({ sfuConnected: true, sfuConnecting: false });
      if (this.latestSfuTracks) {
        this.engine.updateSfuTracks?.(
          this.latestSfuTracks.tracks,
          this.latestSfuTracks.version,
        );
      }
      return;
    }
    if (event.type === "sfu-failed") {
      this.finishWithError(gen, "sfuFailed", true);
      return;
    }
    if (event.type === "failed") {
      if (event.peerId) {
        this.knownPeers.delete(event.peerId);
        this.engine.closePeer(event.peerId);
        return;
      }
      const code: CallErrorCode =
        event.code === "micPermission"
          ? "micPermission"
          : event.code === "micNotFound"
            ? "micNotFound"
            : "micFailed";
      this.finishWithError(gen, code, true);
      return;
    }
    if (event.type === "camera-state") {
      this.cameraPending = null;
      this.set({
        localCameraOn: event.on,
        cameraError: null,
        cameraSwitchable: event.on && event.switchable === true,
        cameraSwitchFailed: false,
      });
      this.syncPresenceState();
      return;
    }
    if (event.type === "camera-failed") {
      this.cameraPending = null;
      this.set({
        localCameraOn: false,
        cameraError: event.code,
        cameraSwitchable: false,
        cameraSwitchFailed: false,
      });
      this.syncPresenceState();
      return;
    }
    if (event.type === "camera-switch-failed") {
      this.set({ cameraSwitchFailed: true });
      return;
    }
    if (event.type === "denoise-status") {
      if (this.state.denoiseStatus !== event.status) {
        this.set({ denoiseStatus: event.status });
      }
      return;
    }
    if (event.type === "audio-processing-applied") {
      this.set({ audioProcessingError: false });
      return;
    }
    if (event.type === "audio-processing-failed") {
      this.set({ audioProcessingError: true });
      return;
    }
    if (event.type === "started") {
      this.engine.listAudioDevices();
      return;
    }
    if (event.type === "audio-devices") {
      const clearOutput =
        !event.outputSupported && this.state.audioOutputId !== "";
      if (clearOutput) this.appliedSpeakerId = "";
      this.set({
        audioDevices: {
          inputs: event.inputs.map((device) => ({ ...device })),
          outputs: event.outputs.map((device) => ({ ...device })),
          outputSupported: event.outputSupported,
        },
        ...(clearOutput
          ? { audioOutputId: "", audioOutputBusy: false }
          : {}),
      });
      return;
    }
    if (event.type === "audio-input-applied") {
      this.appliedMicId = event.deviceId;
      this.set({
        audioInputId: event.deviceId,
        audioInputBusy: false,
        audioDeviceError: null,
      });
      return;
    }
    if (event.type === "audio-input-failed") {
      this.set({
        audioInputId: this.appliedMicId,
        audioInputBusy: false,
        audioDeviceError: "mic",
      });
      return;
    }
    if (event.type === "audio-input-fallback") {
      this.appliedMicId = "";
      this.set({
        audioInputId: "",
        audioInputBusy: false,
        audioDeviceError: "micFallback",
      });
      return;
    }
    if (event.type === "audio-output-applied") {
      this.appliedSpeakerId = event.deviceId;
      this.set({
        audioOutputId: event.deviceId,
        audioOutputBusy: false,
        audioDeviceError: null,
      });
      return;
    }
    if (event.type === "send-quality") {
      const current = this.state.sendQuality;
      if (current.camera !== event.camera || current.screen !== event.screen) {
        this.set({ sendQuality: { camera: event.camera, screen: event.screen } });
      }
      return;
    }
    if (event.type === "audio-output-failed") {
      const fallback =
        this.appliedSpeakerId === event.deviceId ? "" : this.appliedSpeakerId;
      this.appliedSpeakerId = fallback;
      this.set({
        audioOutputId: fallback,
        audioOutputBusy: false,
        audioDeviceError: "speaker",
      });
      return;
    }
    if (event.type === "video-active") {
      this.set({ videoActive: event.active });
      return;
    }
    if (event.type === "screen-state") {
      this.set({ localScreenSharing: event.on, screenError: null });
      this.syncPresenceState();
      return;
    }
    if (event.type === "screen-failed") {
      this.set({ localScreenSharing: false, screenError: event.code });
      this.syncPresenceState();
    }
  }

  private handleStreamEvent(gen: number, eventType: string, data: Record<string, unknown>): void {
    if (gen !== this.generation) return;
    if (!this.hasRoomState && eventType !== "room_state") {
      if (eventType === "participant_left") {
        const left = asString(data.session_id);
        if (left) this.leftSessions.add(left);
      }
      if (this.pendingEarly.length >= 128) this.pendingEarly.shift();
      this.pendingEarly.push({ eventType, data });
      return;
    }
    this.processEvent(gen, eventType, data);
  }

  private processEvent(gen: number, eventType: string, data: Record<string, unknown>): void {
    if (gen !== this.generation) return;
    if (eventType === "room_state") {
      const raw = Array.isArray(data.participants) ? data.participants : [];
      const participants: CallParticipant[] = [];
      for (const entry of raw) {
        const participant = normalizeCallParticipant(entry);
        if (participant && !this.leftSessions.has(participant.session_id)) {
          participants.push(participant);
        }
      }
      this.iceServers = Array.isArray(data.ice_servers) ? data.ice_servers : [];
      const mode: CallMode = data.mode === "sfu" ? "sfu" : "mesh";
      const maxParticipants =
        typeof data.max_participants === "number" &&
        Number.isFinite(data.max_participants) &&
        data.max_participants > 0
          ? Math.floor(data.max_participants)
          : mode === "sfu"
            ? 50
            : 6;
      this.set({ participants, mode, maxParticipants });
      if (mode === "sfu") {
        this.hasRoomState = true;
        this.enterSfu(gen);
        const early = this.pendingEarly.splice(0);
        for (const event of early) {
          if (gen !== this.generation) return;
          this.processEvent(gen, event.eventType, event.data);
        }
        return;
      }
      this.engine.setIceServers(this.iceServers);
      if (
        (this.state.muted || this.state.localCameraOn) &&
        this.state.channelId &&
        this.state.sessionId
      ) {
        this.syncPresenceState();
      }
      const self = this.state.sessionId;
      for (const participant of participants) {
        if (participant.session_id !== self) {
          this.ensurePeerFor(participant.session_id, participant.video_capable);
        }
      }
      this.hasRoomState = true;
      const early = this.pendingEarly.splice(0);
      for (const event of early) {
        if (gen !== this.generation) return;
        this.processEvent(gen, event.eventType, event.data);
      }
      return;
    }
    if (eventType === "participant_joined") {
      const participant = normalizeCallParticipant(data.participant);
      if (!participant || this.leftSessions.has(participant.session_id)) return;
      const self = this.state.sessionId;
      if (participant.session_id === self) return;
      const next = this.state.participants.some(
        (p) => p.session_id === participant.session_id,
      )
        ? this.state.participants.map((p) =>
            p.session_id === participant.session_id ? participant : p,
          )
        : [...this.state.participants, participant];
      this.set({ participants: next });
      this.ensurePeerFor(participant.session_id, participant.video_capable);
      return;
    }
    if (eventType === "participant_updated") {
      const participant = normalizeCallParticipant(data.participant);
      if (!participant) return;
      const exists = this.state.participants.some(
        (p) => p.session_id === participant.session_id,
      );
      this.set({
        participants: exists
          ? this.state.participants.map((p) =>
              p.session_id === participant.session_id ? participant : p,
            )
          : [...this.state.participants, participant],
      });
      return;
    }
    if (eventType === "participant_left") {
      const left = asString(data.session_id);
      if (!left) return;
      this.leftSessions.add(left);
      this.knownPeers.delete(left);
      if (left === this.state.sessionId) {
        this.finishWithError(gen, "disconnected", false);
        return;
      }
      if (this.state.mode === "mesh") this.engine.closePeer(left);
      this.set({
        participants: this.state.participants.filter((p) => p.session_id !== left),
      });
      return;
    }
    if (eventType === "signal") {
      if (this.state.mode !== "mesh") return;
      const from = asString(data.from_session_id);
      const signal = normalizeMeshSignal(data.signal);
      const self = this.state.sessionId;
      if (!from || !signal || from === self || this.leftSessions.has(from)) return;
      if (!this.knownPeers.has(from)) {
        this.knownPeers.add(from);
        const participant = this.state.participants.find(
          (item) => item.session_id === from,
        );
        this.engine.ensurePeer(
          from,
          false,
          this.videoCapable && participant?.video_capable === true,
        );
      }
      this.engine.signal(from, signal);
      return;
    }
    if (eventType === "mode_changed") {
      if (data.mode === "sfu" && this.state.mode !== "sfu") {
        const maxParticipants =
          typeof data.max_participants === "number" &&
          Number.isFinite(data.max_participants) &&
          data.max_participants > 0
            ? Math.floor(data.max_participants)
            : 50;
        this.set({
          mode: "sfu",
          maxParticipants,
          localCameraOn: false,
          localScreenSharing: false,
          videoActive: false,
          remoteVideoPaused: false,
          cameraError: null,
          screenError: null,
        });
        this.enterSfu(gen);
      }
      return;
    }
    if (eventType === "sfu_tracks") {
      const parsed = parseSfuTracksEvent(data);
      if (!parsed) return;
      if (this.latestSfuTracks && parsed.version <= this.latestSfuTracks.version) return;
      this.latestSfuTracks = parsed;
      if (this.sfuActive) this.engine.updateSfuTracks?.(parsed.tracks, parsed.version);
      return;
    }
    if (eventType === "sfu_reassign") {
      // Cloudflare-only clients stay on Cloudflare; nothing to reassign.
      return;
    }
  }

  private enterSfu(gen: number): void {
    if (gen !== this.generation || this.sfuStarting || this.sfuActive) return;
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    if (!channelId || !sessionId) return;
    this.sfuStarting = true;
    this.set({ sfuConnecting: true, sfuConnected: false });
    void this.api
      .joinSfu(channelId, sessionId, false)
      .then((joined) => {
        if (gen !== this.generation) return;
        if (!joined || joined.sfu !== "cloudflare" || !this.engine.startSfu) {
          this.sfuStarting = false;
          this.set({ sfuConnecting: false });
          this.finishWithError(gen, "sfuFailed", true);
          return;
        }
        const latest = this.latestSfuTracks;
        const initial =
          latest && latest.version > joined.version
            ? latest
            : { tracks: joined.tracks, version: joined.version };
        this.sfuStarting = false;
        this.sfuActive = true;
        const api: SfuApi = {
          publish: (offer) => this.api.sfuPublish(channelId, sessionId, offer),
          pull: (trackIds) => this.api.sfuPull(channelId, sessionId, trackIds),
          answer: (answer) => this.api.sfuAnswer(channelId, sessionId, answer),
        };
        this.engine.startSfu?.({
          sessionId,
          initialTracks: initial.tracks,
          initialVersion: initial.version,
          muted: this.state.muted,
          api,
        });
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.sfuStarting = false;
        this.set({ sfuConnecting: false });
        this.finishWithError(gen, "sfuFailed", true);
      });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const channelId = this.state.channelId;
    const sessionId = this.state.sessionId;
    this.generation += 1;
    this.stopLocal();
    this.set({
      ...initialCallState,
      audioProcessing: this.state.audioProcessing,
      audioInputId: this.state.audioInputId,
      audioOutputId: this.state.audioOutputId,
      audioDevices: this.state.audioDevices,
      participants: [],
    });
    if (channelId && sessionId) {
      void this.api.leave(channelId, sessionId).catch(() => {});
    }
    this.listeners.clear();
    this.engine.dispose?.();
  }
}
