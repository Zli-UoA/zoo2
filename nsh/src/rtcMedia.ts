import { asString, parseJsonObject } from "./types";

export type RtcSignal =
  | { type: "offer" | "answer"; sdp: string }
  | { type: "candidate"; candidate: Record<string, unknown> };

export type RtcCallEvent =
  | { type: "signal"; signal: RtcSignal }
  | { type: "connected" }
  | { type: "failed"; message?: string };

export interface RtcStartOptions {
  iceServers: unknown[];
  relayOnly: boolean;
  offerer: boolean;
}

export interface RtcCallSession {
  readonly id: string;
  start(options: RtcStartOptions): void;
  signal(signal: RtcSignal): void;
  mute(muted: boolean): void;
  stop(): void;
  onEvent(listener: (event: RtcCallEvent) => void): () => void;
}

export interface RtcMediaEngine {
  createSession(): RtcCallSession;
  dispose(): void;
}

export function normalizeRtcSignal(value: unknown): RtcSignal | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const type = asString(object.type);
  if (type === "offer" || type === "answer") {
    const sdp = asString(object.sdp);
    if (!sdp || sdp.trim() === "" || sdp.length > 65_536) return null;
    return { type, sdp };
  }
  if (type === "candidate") {
    const candidate = parseJsonObject(object.candidate);
    if (!candidate) return null;
    const line = asString(candidate.candidate);
    if (line === null || line.length > 8192) return null;
    const hasMid = typeof candidate.sdpMid === "string";
    const hasIndex =
      typeof candidate.sdpMLineIndex === "number" &&
      Number.isInteger(candidate.sdpMLineIndex) &&
      candidate.sdpMLineIndex >= 0;
    if (!hasMid && !hasIndex) return null;
    return { type: "candidate", candidate };
  }
  return null;
}

interface RtcProtocolEvent {
  type:
    | "ready"
    | "signal"
    | "connected"
    | "failed"
    | "stopped"
    | "error";
  callId?: string;
  signal?: RtcSignal;
  message?: string;
}

function parseRtcEvent(data: string): RtcProtocolEvent | null {
  if (data.length > 200_000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const object = parseJsonObject(parsed);
  if (!object || object.source !== "zoo-rtc") return null;
  const type = asString(object.type);
  if (type === "ready") return { type };
  if (type === "signal") {
    const callId = asString(object.callId);
    const signal = normalizeRtcSignal(object.signal);
    if (!callId || !signal) return null;
    return { type, callId, signal };
  }
  if (type === "connected" || type === "stopped") {
    const callId = asString(object.callId);
    return callId ? { type, callId } : null;
  }
  if (type === "failed" || type === "error") {
    return {
      type,
      callId: asString(object.callId) ?? undefined,
      message: asString(object.message) ?? undefined,
    };
  }
  return null;
}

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

interface PendingSession {
  listeners: Set<(event: RtcCallEvent) => void>;
  active: boolean;
}

class WebViewRtcSession implements RtcCallSession {
  private settings: PendingSession;

  constructor(
    readonly id: string,
    private readonly engine: WebViewRtcMediaEngine,
  ) {
    this.settings = { listeners: new Set(), active: true };
  }

  start(options: RtcStartOptions): void {
    if (!this.settings.active) return;
    this.engine.send({
      type: "start",
      callId: this.id,
      iceServers: Array.isArray(options.iceServers) ? options.iceServers : [],
      relayOnly: options.relayOnly,
      offerer: options.offerer,
    });
  }

  signal(signal: RtcSignal): void {
    if (!this.settings.active) return;
    this.engine.send({ type: "signal", callId: this.id, signal });
  }

  mute(muted: boolean): void {
    if (!this.settings.active) return;
    this.engine.send({ type: "mute", callId: this.id, muted });
  }

  stop(): void {
    if (!this.settings.active) return;
    this.engine.send({ type: "stop", callId: this.id });
    this.settings.active = false;
    this.settings.listeners.clear();
  }

  onEvent(listener: (event: RtcCallEvent) => void): () => void {
    this.settings.listeners.add(listener);
    return () => {
      this.settings.listeners.delete(listener);
    };
  }

  dispatch(event: RtcCallEvent): void {
    if (!this.settings.active) return;
    for (const listener of [...this.settings.listeners]) {
      try {
        listener(event);
      } catch {
        // A listener failure must not break the media bridge.
      }
    }
  }

  isActive(): boolean {
    return this.settings.active;
  }
}

/** The native WebView media bridge. Commands wait until the page reports ready. */
export class WebViewRtcMediaEngine implements RtcMediaEngine {
  private post: ((data: string) => void) | null = null;
  private ready = false;
  private queue: string[] = [];
  private sessions = new Map<string, WebViewRtcSession>();
  private nextId = 0;

  attach(post: (data: string) => void): () => void {
    this.post = post;
    this.ready = false;
    return () => {
      if (this.post !== post) return;
      this.post = null;
      this.ready = false;
    };
  }

  createSession(): RtcCallSession {
    const id = `rtc-${++this.nextId}`;
    const session = new WebViewRtcSession(id, this);
    this.sessions.set(id, session);
    return session;
  }

  send(message: Record<string, unknown>): void {
    const data = JSON.stringify({ source: "zoo-app", ...message });
    if (!this.post || !this.ready) {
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

  handleMessage(data: string): void {
    const event = parseRtcEvent(data);
    if (!event) return;
    if (event.type === "ready") {
      this.ready = true;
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
    if (event.type === "error") {
      if (event.callId) {
        this.sessions.get(event.callId)?.dispatch({
          type: "failed",
          message: event.message,
        });
      } else {
        this.failAll(event.message);
      }
      return;
    }
    if (!event.callId) return;
    const session = this.sessions.get(event.callId);
    if (!session) return;
    if (event.type === "signal" && event.signal) {
      session.dispatch({ type: "signal", signal: event.signal });
    } else if (event.type === "connected") {
      session.dispatch({ type: "connected" });
    } else if (event.type === "failed") {
      session.dispatch({ type: "failed", message: event.message });
    } else if (event.type === "stopped") {
      this.sessions.delete(event.callId);
    }
  }

  pageFailed(message = "Call media is unavailable"): void {
    this.ready = false;
    this.failAll(message);
  }

  private failAll(message?: string): void {
    for (const session of this.sessions.values()) {
      if (session.isActive()) session.dispatch({ type: "failed", message });
    }
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.stop();
    this.sessions.clear();
    this.queue = [];
    this.post = null;
    this.ready = false;
  }
}

interface BrowserPeer {
  onicecandidate: ((event: { candidate?: unknown }) => void) | null;
  ontrack: ((event: { streams?: unknown[]; track: unknown }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  connectionState?: string;
  remoteDescription?: unknown;
  localDescription?: { sdp?: string } | null;
  addTrack(track: unknown, stream: unknown): void;
  createOffer(options?: unknown): Promise<unknown>;
  createAnswer(): Promise<unknown>;
  setLocalDescription(description: unknown): Promise<void>;
  setRemoteDescription(description: unknown): Promise<void>;
  addIceCandidate(candidate: unknown): Promise<void>;
  close(): void;
}

interface BrowserStream {
  getTracks(): { stop(): void; enabled?: boolean }[];
  getAudioTracks(): { stop(): void; enabled?: boolean }[];
}

interface BrowserAudioElement {
  play?: () => Promise<void> | undefined;
  pause?: () => void;
  srcObject?: unknown;
  autoplay?: boolean;
  setAttribute?: (name: string, value: string) => void;
}

const browserGlobal = globalThis as unknown as {
  RTCPeerConnection?: new (config: Record<string, unknown>) => BrowserPeer;
  MediaStream?: new (tracks: unknown[]) => BrowserStream;
  navigator?: {
    mediaDevices?: {
      getUserMedia?: (constraints: Record<string, unknown>) => Promise<BrowserStream>;
    };
  };
  document?: {
    createElement?: (tag: string) => BrowserAudioElement;
    body?: { appendChild?: (node: unknown) => void };
  };
};

class BrowserRtcSession implements RtcCallSession {
  private listeners = new Set<(event: RtcCallEvent) => void>();
  private active = true;
  private closed = false;
  private pc: BrowserPeer | null = null;
  private stream: BrowserStream | null = null;
  private audio: BrowserAudioElement | null = null;
  private pending: Record<string, unknown>[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(readonly id: string) {}

  onEvent(listener: (event: RtcCallEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private dispatch(event: RtcCallEvent): void {
    if (!this.active || this.closed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Keep media events isolated from listener failures.
      }
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain
      .then(() => {
        if (!this.closed) return task();
      })
      .catch((error) => {
        if (this.closed) return;
        this.dispatch({
          type: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
        this.stop();
      });
  }

  start(options: RtcStartOptions): void {
    if (!this.active) return;
    this.enqueue(async () => {
      const Peer = browserGlobal.RTCPeerConnection;
      const media = browserGlobal.navigator?.mediaDevices;
      if (!Peer || !media?.getUserMedia) {
        throw new Error("WebRTC is not available in this browser");
      }
      const config: Record<string, unknown> = {
        iceServers: Array.isArray(options.iceServers) ? options.iceServers : [],
      };
      if (options.relayOnly) config.iceTransportPolicy = "relay";
      const pc = new Peer(config);
      this.pc = pc;
      pc.onicecandidate = (event) => {
        if (this.closed || !event.candidate) return;
        const candidate =
          typeof (event.candidate as { toJSON?: () => unknown }).toJSON === "function"
            ? (event.candidate as { toJSON: () => Record<string, unknown> }).toJSON()
            : (event.candidate as Record<string, unknown>);
        this.dispatch({
          type: "signal",
          signal: { type: "candidate", candidate },
        });
      };
      pc.ontrack = (event) => {
        if (this.closed) return;
        try {
          const audio = browserGlobal.document?.createElement?.("audio");
          if (!audio) return;
          audio.autoplay = true;
          audio.setAttribute?.("playsinline", "");
          this.audio = audio;
          browserGlobal.document?.body?.appendChild?.(audio);
          audio.srcObject =
            (event.streams && event.streams[0]) ??
            (browserGlobal.MediaStream ? new browserGlobal.MediaStream([event.track]) : null);
          const playing = audio.play?.();
          if (playing && typeof playing.catch === "function") playing.catch(() => {});
        } catch {
          // Playback failures surface through the call state.
        }
      };
      pc.onconnectionstatechange = () => {
        if (this.closed || !this.active) return;
        if (pc.connectionState === "connected") {
          this.dispatch({ type: "connected" });
        } else if (pc.connectionState === "failed") {
          this.dispatch({ type: "failed", message: "WebRTC connection failed" });
        }
      };
      const stream = await media.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
      if (!options.offerer) return;
      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      if (this.closed) return;
      const sdp = pc.localDescription?.sdp;
      if (sdp) this.dispatch({ type: "signal", signal: { type: "offer", sdp } });
    });
  }

  signal(signal: RtcSignal): void {
    if (!this.active) return;
    this.enqueue(async () => {
      const pc = this.pc;
      if (!pc) return;
      if (signal.type === "offer") {
        await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
        await this.flushCandidates();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (this.closed) return;
        const sdp = pc.localDescription?.sdp;
        if (sdp) this.dispatch({ type: "signal", signal: { type: "answer", sdp } });
      } else if (signal.type === "answer") {
        await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
        await this.flushCandidates();
      } else if (signal.type === "candidate") {
        if (pc.remoteDescription) {
          await pc.addIceCandidate(signal.candidate).catch(() => {});
        } else if (this.pending.length < 128) {
          this.pending.push(signal.candidate);
        }
      }
    });
  }

  private async flushCandidates(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    for (const candidate of this.pending.splice(0)) {
      await pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  mute(muted: boolean): void {
    if (!this.active || !this.stream) return;
    for (const track of this.stream.getAudioTracks()) track.enabled = !muted;
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.closed = true;
    this.listeners.clear();
    try {
      this.pc?.close();
    } catch {
      // Already closed.
    }
    this.pc = null;
    try {
      this.stream?.getTracks().forEach((track) => track.stop());
    } catch {
      // Tracks already ended.
    }
    this.stream = null;
    try {
      this.audio?.pause?.();
      if (this.audio) this.audio.srcObject = null;
    } catch {
      // Element already removed.
    }
    this.audio = null;
    this.pending = [];
  }
}

/** The browser's own WebRTC implementation when the app runs on the web. */
export class BrowserRtcMediaEngine implements RtcMediaEngine {
  private sessions = new Set<BrowserRtcSession>();
  private nextId = 0;

  createSession(): RtcCallSession {
    const session = new BrowserRtcSession(`web-rtc-${++this.nextId}`);
    this.sessions.add(session);
    return session;
  }

  dispose(): void {
    for (const session of this.sessions) session.stop();
    this.sessions.clear();
  }
}
