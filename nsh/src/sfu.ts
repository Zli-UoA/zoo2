/**
 * SFU large-call support (docs/calls-sfu.md). The Cloudflare Realtime adapter
 * follows the Web/Android client: one PeerConnection publishes the microphone,
 * pulls remote tracks through the backend proxy, answers renegotiation, and
 * keeps per-session track subscriptions. NSH joins with cloudflare_only; the
 * LiveKit adapter is not implemented.
 */
export interface SfuTrackInfo {
  id: string;
  session_id: string;
  source: "direct" | "bridge";
  rev?: string;
}

export type SfuJoinResponse =
  | {
      sfu: "livekit";
      url: string;
      token: string;
      epoch: number;
      version: number;
      tracks: SfuTrackInfo[];
    }
  | {
      sfu: "cloudflare";
      epoch: number;
      version: number;
      tracks: SfuTrackInfo[];
    };

export interface SfuSessionDescription {
  type: string;
  sdp: string;
}

export interface SfuTracksResponse {
  sessionDescription?: SfuSessionDescription | null;
  requiresImmediateRenegotiation?: boolean;
  tracks?: {
    mid?: string | null;
    trackName?: string | null;
    errorCode?: string | null;
  }[];
}

export interface SfuTracksEvent {
  tracks: SfuTrackInfo[];
  version: number;
}

export interface SfuApi {
  publish(offer: SfuSessionDescription): Promise<SfuTracksResponse>;
  pull(trackIds: string[]): Promise<SfuTracksResponse>;
  answer(answer: SfuSessionDescription): Promise<void>;
}

export interface SfuCallbacks {
  onRemoteAudio(sessionId: string, stream: SfuMediaStream): void;
  onRemoteGone(sessionId: string): void;
  onFailed(reason: string): void;
}

export interface SfuMediaTrack {
  enabled: boolean;
  stop?(): void;
}

export interface SfuMediaStream {
  getTracks?(): SfuMediaTrack[];
}

export interface SfuTransceiver {
  mid?: string | null;
  sender?: {
    track?: SfuMediaTrack | null;
    replaceTrack(track: SfuMediaTrack): Promise<void>;
  };
}

export interface SfuPeerEvent {
  transceiver?: { mid?: string | null };
  streams?: SfuMediaStream[];
  track?: unknown;
}

export interface SfuPeerConnection {
  iceGatheringState?: string;
  connectionState?: string;
  localDescription?: { sdp?: string } | null;
  addTransceiver(
    track: SfuMediaTrack,
    init?: Record<string, unknown>,
  ): SfuTransceiver;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(description: { type: string; sdp: string }): Promise<void>;
  setRemoteDescription(description: SfuSessionDescription): Promise<void>;
  createAnswer(): Promise<{ type?: string; sdp?: string }>;
  addEventListener(name: string, listener: (event: SfuPeerEvent) => void): void;
  removeEventListener(name: string, listener: (event: SfuPeerEvent) => void): void;
  close(): void;
}

export interface SfuAdapterOptions {
  muted?: boolean;
  maxPullTracks?: number;
  createPeer?: (config: Record<string, unknown>) => SfuPeerConnection;
  createStream?: (tracks: unknown[]) => SfuMediaStream;
  timers?: {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  now?: () => number;
}

export const CF_ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];
export const CF_ICE_GATHERING_TIMEOUT_MS = 10_000;
export const CF_CONNECT_TIMEOUT_MS = 15_000;
export const CF_PULL_RETRY_BASE_MS = 1_000;
export const CF_PULL_RETRY_MAX_ATTEMPTS = 4;
const CF_PULL_REJECTED_STATUSES = new Set([400, 403, 404]);

export function isSfuTrackInfo(value: unknown): value is SfuTrackInfo {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const track = value as Record<string, unknown>;
  return (
    typeof track.id === "string" &&
    typeof track.session_id === "string" &&
    (track.source === "direct" || track.source === "bridge") &&
    (track.rev === undefined || typeof track.rev === "string")
  );
}

export function isSfuJoinResponse(value: unknown): value is SfuJoinResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  if (
    typeof response.epoch !== "number" ||
    typeof response.version !== "number" ||
    !Array.isArray(response.tracks) ||
    !response.tracks.every(isSfuTrackInfo)
  ) {
    return false;
  }
  if (response.sfu === "cloudflare") return true;
  return (
    response.sfu === "livekit" &&
    typeof response.url === "string" &&
    typeof response.token === "string"
  );
}

const MAX_SFU_SDP_LENGTH = 65_536;

function optionalTrackField(
  object: Record<string, unknown>,
  key: string,
): string | null | undefined | false {
  const value = object[key];
  if (value === undefined || value === null) return value;
  return typeof value === "string" ? value : false;
}

/** Validates the camelCase `TracksResponse` from the Cloudflare proxy endpoints. */
export function parseSfuTracksResponse(value: unknown): SfuTracksResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  let sessionDescription: SfuSessionDescription | null | undefined;
  if (raw.sessionDescription === undefined || raw.sessionDescription === null) {
    sessionDescription = raw.sessionDescription;
  } else if (
    typeof raw.sessionDescription === "object" &&
    !Array.isArray(raw.sessionDescription)
  ) {
    const description = raw.sessionDescription as Record<string, unknown>;
    if (
      typeof description.type !== "string" ||
      typeof description.sdp !== "string" ||
      description.sdp.length > MAX_SFU_SDP_LENGTH
    ) {
      return null;
    }
    sessionDescription = { type: description.type, sdp: description.sdp };
  } else {
    return null;
  }
  const renegotiate = raw.requiresImmediateRenegotiation;
  if (renegotiate !== undefined && typeof renegotiate !== "boolean") return null;
  const rawTracks = raw.tracks;
  if (rawTracks !== undefined && !Array.isArray(rawTracks)) return null;
  const tracks: NonNullable<SfuTracksResponse["tracks"]> = [];
  for (const item of rawTracks ?? []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    const mid = optionalTrackField(entry, "mid");
    const trackName = optionalTrackField(entry, "trackName");
    const errorCode = optionalTrackField(entry, "errorCode");
    if (mid === false || trackName === false || errorCode === false) return null;
    tracks.push({
      ...(mid !== undefined ? { mid } : {}),
      ...(trackName !== undefined ? { trackName } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  }
  return {
    ...(sessionDescription !== undefined ? { sessionDescription } : {}),
    ...(renegotiate !== undefined
      ? { requiresImmediateRenegotiation: renegotiate }
      : {}),
    tracks,
  };
}

/** Parses the `sfu_tracks` SSE payload; older events without tracks are kept with an empty list. */
export function parseSfuTracksEvent(data: Record<string, unknown>): SfuTracksEvent | null {
  const version = data.version;
  if (typeof version !== "number" || !Number.isFinite(version)) return null;
  const raw = Array.isArray(data.tracks) ? data.tracks : [];
  const tracks: SfuTrackInfo[] = [];
  for (const entry of raw) {
    if (!isSfuTrackInfo(entry)) return null;
    tracks.push({
      id: entry.id,
      session_id: entry.session_id,
      source: entry.source,
      ...(entry.rev !== undefined ? { rev: entry.rev } : {}),
    });
  }
  return { tracks, version };
}

export function isPullRejectedBeforeApply(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && CF_PULL_REJECTED_STATUSES.has(status);
}

/** Enables Opus DTX (silence is not sent) in an SDP offer. */
export function enableOpusDtx(sdp: string): string {
  const opus = /a=rtpmap:(\d+) opus\/48000/i.exec(sdp);
  if (!opus) return sdp;
  const pt = opus[1];
  const fmtp = new RegExp(`(a=fmtp:${pt} [^\\r\\n]*)`);
  if (!fmtp.test(sdp)) return sdp;
  return sdp.replace(fmtp, (line) =>
    /usedtx=/.test(line) ? line : `${line};usedtx=1`,
  );
}

export function trackNameOf(track: SfuTrackInfo): string {
  return track.source === "bridge"
    ? `${track.session_id}-bridge`
    : track.session_id;
}

export function speakerOfTrackName(trackName: string): string {
  return trackName.endsWith("-bridge")
    ? trackName.slice(0, -"-bridge".length)
    : trackName;
}

export class CloudflareStartFailure extends Error {
  constructor(
    readonly reason: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

interface RemoteSubscription {
  id: string;
  speaker: string;
  ready: boolean;
  stream?: SfuMediaStream;
}

interface PulledEntry {
  speaker: string;
  trackName: string;
  rev: string;
  generation: number;
}

function defaultCreatePeer(config: Record<string, unknown>): SfuPeerConnection {
  const Peer = (globalThis as unknown as {
    RTCPeerConnection?: new (config: Record<string, unknown>) => SfuPeerConnection;
  }).RTCPeerConnection;
  if (!Peer) throw new Error("WebRTC is not available");
  return new Peer(config);
}

function defaultCreateStream(tracks: unknown[]): SfuMediaStream {
  const Stream = (globalThis as unknown as {
    MediaStream?: new (tracks: unknown[]) => SfuMediaStream;
  }).MediaStream;
  if (!Stream) throw new Error("MediaStream is not available");
  return new Stream(tracks);
}

export class CloudflareSfuAdapter {
  readonly kind = "cloudflare" as const;
  private readonly pc: SfuPeerConnection;
  private readonly createStream: (tracks: unknown[]) => SfuMediaStream;
  private readonly timers: {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  private readonly now: () => number;
  private sender: NonNullable<SfuTransceiver["sender"]> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private version = -1;
  private pulled = new Map<string, PulledEntry>();
  private latestTracks: SfuTrackInfo[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = new Map<
    string,
    { rev: string; attempts: number; nextAt: number }
  >();
  private generation = 0;
  private remoteSubscriptions = new Map<string, RemoteSubscription>();
  private pendingInitial: { tracks: SfuTrackInfo[]; version: number } | null;
  private closed = false;
  private failed = false;
  private muted: boolean;
  private connected = false;
  private waiters = new Set<(err: Error) => void>();
  private startFailure: Error | null = null;
  private readonly onTrackEvent = (event: SfuPeerEvent) => {
    const mid = event.transceiver?.mid;
    const subscription = mid ? this.remoteSubscriptions.get(mid) : undefined;
    if (!subscription || this.closed || this.failed) return;
    subscription.stream =
      event.streams?.[0] ?? this.createStream([event.track]);
    this.deliverRemoteAudio();
  };
  private readonly onConnectionState = () => {
    this.deliverRemoteAudio();
    if (this.closed || !this.connected) return;
    if (this.pc.connectionState === "failed") {
      this.callbacks.onFailed("cloudflare_failed");
    }
  };

  constructor(
    private readonly selfSessionId: string,
    private mic: SfuMediaTrack,
    private readonly api: SfuApi,
    private readonly callbacks: SfuCallbacks,
    initial: { tracks: SfuTrackInfo[]; version: number },
    private readonly options: SfuAdapterOptions = {},
  ) {
    this.muted = options.muted ?? false;
    this.createStream = options.createStream ?? defaultCreateStream;
    this.timers = options.timers ?? { setTimeout, clearTimeout };
    this.now = options.now ?? (() => Date.now());
    this.pc = (options.createPeer ?? defaultCreatePeer)({
      iceServers: CF_ICE_SERVERS,
      bundlePolicy: "max-bundle",
    });
    this.pc.addEventListener("track", this.onTrackEvent);
    this.pc.addEventListener("connectionstatechange", this.onConnectionState);
    this.pendingInitial = initial;
  }

  private deliverRemoteAudio(): void {
    if (
      this.closed ||
      this.failed ||
      !this.connected ||
      this.pc.connectionState !== "connected"
    ) {
      return;
    }
    for (const subscription of this.remoteSubscriptions.values()) {
      if (!subscription.ready || !subscription.stream) continue;
      const stream = subscription.stream;
      subscription.stream = undefined;
      this.callbacks.onRemoteAudio(subscription.speaker, stream);
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.closed || this.failed) return;
      await task();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private wait(
    subscribe: (resolve: () => void, reject: (error: Error) => void) => () => void,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Closed"));
    return new Promise<void>((resolve, reject) => {
      let unsubscribe = () => {};
      const finish = (error?: Error) => {
        this.timers.clearTimeout(timer);
        this.waiters.delete(finish);
        unsubscribe();
        if (error) reject(error);
        else resolve();
      };
      const timer = this.timers.setTimeout(
        () => finish(new Error(timeoutMessage)),
        timeoutMs,
      );
      this.waiters.add(finish);
      unsubscribe = subscribe(
        () => finish(),
        (error) => finish(error),
      );
    });
  }

  private waitForIceGathering(): Promise<void> {
    return this.wait(
      (resolve) => {
        const check = () => {
          if (this.pc.iceGatheringState === "complete") resolve();
        };
        this.pc.addEventListener("icegatheringstatechange", check);
        check();
        return () => this.pc.removeEventListener("icegatheringstatechange", check);
      },
      CF_ICE_GATHERING_TIMEOUT_MS,
      "Cloudflare ICE gathering timed out",
    );
  }

  private waitForConnected(): Promise<void> {
    return this.wait(
      (resolve, reject) => {
        const check = () => {
          const state = this.pc.connectionState;
          if (state === "connected") resolve();
          else if (state === "failed" || state === "closed") {
            reject(new Error(`Cloudflare connection ${state}`));
          }
        };
        const listener = () => check();
        this.pc.addEventListener("connectionstatechange", listener);
        check();
        return () => this.pc.removeEventListener("connectionstatechange", listener);
      },
      CF_CONNECT_TIMEOUT_MS,
      "Cloudflare connection timed out",
    );
  }

  private async gatheredLocalSdp(): Promise<string> {
    await this.waitForIceGathering();
    const sdp = this.pc.localDescription?.sdp;
    if (!sdp) throw new Error("No local description");
    return sdp;
  }

  async start(): Promise<void> {
    const run = this.enqueue(async () => {
      if (this.muted) this.mic.enabled = false;
      let transceiver: SfuTransceiver;
      try {
        transceiver = this.pc.addTransceiver(this.mic, {
          direction: "sendonly",
          sendEncodings: [{ priority: "high", networkPriority: "high" }],
        });
      } catch {
        transceiver = this.pc.addTransceiver(this.mic, { direction: "sendonly" });
      }
      this.sender = transceiver.sender ?? null;
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription({
        type: "offer",
        sdp: enableOpusDtx(offer.sdp ?? ""),
      });
      const sdp = await this.gatheredLocalSdp();
      if (this.closed) return;
      const response = await this.api.publish({ type: "offer", sdp });
      if (this.closed) return;
      if (!response.sessionDescription) {
        throw new Error("Cloudflare returned no answer");
      }
      await this.pc.setRemoteDescription(response.sessionDescription);
    });
    const initial = this.pendingInitial;
    this.pendingInitial = null;
    if (initial) this.updateTracks(initial.tracks, initial.version);
    await run;
    if (this.closed) throw new Error("Closed");
    if (this.startFailure) throw this.startFailure;
    await this.waitForConnected();
    if (this.closed) throw new Error("Closed");
    if (this.startFailure) throw this.startFailure;
    this.connected = true;
    this.deliverRemoteAudio();
  }

  updateTracks(tracks: SfuTrackInfo[], version: number): void {
    if (version < this.version) return;
    if (version > this.version) {
      for (const [id, retry] of this.retries) {
        if (retry.nextAt === Infinity) this.retries.delete(id);
      }
    }
    this.version = version;
    this.latestTracks = tracks;
    this.reconcile();
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.closed || this.failed) return;
    const now = this.now();
    const next = Math.min(
      ...Array.from(this.retries, ([id, entry]) =>
        this.pulled.has(id) ? Infinity : entry.nextAt,
      ),
    );
    if (!Number.isFinite(next)) return;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.reconcile();
    }, Math.max(0, next - now));
  }

  private fail(reason: string, error: unknown): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.connected) {
      this.callbacks.onFailed(reason);
      return;
    }
    const failure = new CloudflareStartFailure(reason, error);
    this.startFailure ??= failure;
    for (const finish of this.waiters) finish(failure);
  }

  private reconcile(): void {
    if (this.failed) return;
    const wanted = new Map<string, SfuTrackInfo>();
    for (const track of this.latestTracks) {
      if (track.session_id === this.selfSessionId) continue;
      wanted.set(track.id, track);
    }
    for (const [id, entry] of this.pulled) {
      const want = wanted.get(id);
      if (!want || (want.rev ?? "") !== entry.rev) {
        this.pulled.delete(id);
        for (const [mid, subscription] of this.remoteSubscriptions) {
          if (subscription.id === id) this.remoteSubscriptions.delete(mid);
        }
        this.callbacks.onRemoteGone(entry.speaker);
      }
    }
    for (const [id, retry] of this.retries) {
      const track = wanted.get(id);
      if (!track || (track.rev ?? "") !== retry.rev) this.retries.delete(id);
    }
    const now = this.now();
    const toPull = [...wanted.keys()].filter(
      (id) => !this.pulled.has(id) && (this.retries.get(id)?.nextAt ?? 0) <= now,
    );
    if (toPull.length === 0) {
      this.scheduleRetry();
      return;
    }
    const generation = ++this.generation;
    for (const id of toPull) {
      const track = wanted.get(id)!;
      this.pulled.set(id, {
        speaker: track.session_id,
        trackName: trackNameOf(track),
        rev: track.rev ?? "",
        generation,
      });
    }
    this.scheduleRetry();
    const isMine = (id: string) => this.pulled.get(id)?.generation === generation;
    const release = (ids: string[]) => {
      let released = false;
      for (const id of ids) {
        const entry = this.pulled.get(id);
        if (entry?.generation !== generation) continue;
        this.pulled.delete(id);
        const attempts = (this.retries.get(id)?.attempts ?? 0) + 1;
        const nextAt =
          attempts > CF_PULL_RETRY_MAX_ATTEMPTS
            ? Infinity
            : this.now() + CF_PULL_RETRY_BASE_MS * 2 ** (attempts - 1);
        this.retries.set(id, { rev: entry.rev, attempts, nextAt });
        released = true;
      }
      if (released) this.scheduleRetry();
    };
    const batchSize = this.options.maxPullTracks ?? toPull.length;
    for (let offset = 0; offset < toPull.length; offset += batchSize) {
      const batch = toPull.slice(offset, offset + batchSize);
      void this.enqueue(async () => {
        const ids = batch.filter(isMine);
        if (ids.length === 0) return;
        let response: SfuTracksResponse;
        try {
          response = await this.api.pull(ids);
        } catch (error) {
          if (isPullRejectedBeforeApply(error)) release(ids);
          else this.fail("cloudflare_pull_failed", error);
          throw error;
        }
        if (this.closed) return;
        const subscriptions = new Map<string, RemoteSubscription>();
        const requested = new Map(
          ids.map((id) => [this.pulled.get(id)?.trackName, id]),
        );
        for (const track of response.tracks ?? []) {
          const id = track.trackName ? requested.get(track.trackName) : undefined;
          if (id && isMine(id) && track.mid && track.trackName && !track.errorCode) {
            const subscription: RemoteSubscription = {
              id,
              speaker: speakerOfTrackName(track.trackName),
              ready: false,
            };
            this.remoteSubscriptions.set(track.mid, subscription);
            subscriptions.set(id, subscription);
          }
        }
        release(ids.filter((id) => !subscriptions.has(id)));
        if (response.requiresImmediateRenegotiation) {
          try {
            if (!response.sessionDescription) {
              throw new Error("Cloudflare returned no offer");
            }
            await this.pc.setRemoteDescription(response.sessionDescription);
            const answer = await this.pc.createAnswer();
            await this.pc.setLocalDescription({
              type: "answer",
              sdp: answer.sdp ?? "",
            });
            const sdp = await this.gatheredLocalSdp();
            if (this.closed) return;
            await this.api.answer({ type: "answer", sdp });
          } catch (error) {
            this.fail("cloudflare_renegotiation_failed", error);
            throw error;
          }
        }
        for (const [id, subscription] of subscriptions) {
          if (!isMine(id)) continue;
          this.retries.delete(id);
          subscription.ready = true;
        }
        this.deliverRemoteAudio();
      });
    }
  }

  async replaceMicTrack(track: SfuMediaTrack): Promise<void> {
    if (!this.sender) {
      this.mic = track;
      return;
    }
    const sender = this.sender;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        this.waiters.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      this.waiters.add(finish);
      if (!sender.replaceTrack) {
        finish(new Error("Track replacement is not supported"));
        return;
      }
      sender.replaceTrack(track).then(
        () => finish(),
        (error: unknown) =>
          finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }

  async setMuted(muted: boolean): Promise<void> {
    this.muted = muted;
    const track = this.sender?.track;
    if (track) track.enabled = !muted;
  }

  peerConnections(): SfuPeerConnection[] {
    return [this.pc];
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const finish of this.waiters) finish(new Error("Closed"));
    const speakers = new Set<string>();
    for (const entry of this.pulled.values()) speakers.add(entry.speaker);
    for (const speaker of speakers) this.callbacks.onRemoteGone(speaker);
    this.pulled.clear();
    this.retries.clear();
    this.remoteSubscriptions.clear();
    this.pc.removeEventListener("track", this.onTrackEvent);
    this.pc.removeEventListener("connectionstatechange", this.onConnectionState);
    this.pc.close();
  }
}
