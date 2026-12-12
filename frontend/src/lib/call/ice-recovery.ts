/**
 * Reconnects a mesh peer whose ICE connection dropped (docs/calls.md「接続が切れたときのつなぎ直し」).
 *
 * The offerer (the smaller session id) restarts ICE on the same connection with
 * `createOffer({ iceRestart: true })`, which keeps the tracks, the transceivers and the DTLS session, so
 * neither side leaves the call. When the restarts do not bring it back, the offerer builds a new
 * connection and offers again. The answerer never offers: it asks the offerer with `ice_restart_request`.
 *
 * Only one offer is in flight per connection: a restart waits for `stable` and nothing here listens to
 * `negotiationneeded`, so a restart and a browser-fired renegotiation cannot send two offers at once.
 */

/** `disconnected` often comes back on its own (a lost packet burst, a Wi-Fi roam): wait before acting. */
export const ICE_DISCONNECT_GRACE_MS = 2_500;
/** How long a restart (or a request to the offerer) has to bring the connection back. */
export const ICE_RESTART_TIMEOUT_MS = 10_000;
/** Restarts on the same connection before building a new one. */
export const ICE_MAX_RESTARTS = 2;
/** Upper bound of the wait between attempts once restarts have failed. */
export const ICE_MAX_BACKOFF_MS = 30_000;

export const ICE_RESTART_REQUEST = "ice_restart_request";

export interface IceRecoveryTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const windowTimers: IceRecoveryTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface IceRecoveryOptions {
  pc: RTCPeerConnection;
  /** This side sends the offers for the pair. */
  offerer: boolean;
  /** Offerer: sends an ICE-restart offer on `pc`. Resolves false when it could not (not `stable`, closed). */
  restart: () => Promise<boolean>;
  /** Offerer: replaces `pc` with a new connection and offers again. This recovery is disposed first. */
  rebuild: () => Promise<void>;
  /**
   * Whether the far side answers a new connection's offer with a new connection of its own. iOS applies
   * every offer to its existing connection, where a new DTLS session fails, so peers not known to handle
   * it get ICE restarts only (an unanswered offer is rolled back first). Default: true.
   */
  canRebuild?: () => boolean;
  /** Answerer: asks the offerer to restart. */
  request: () => Promise<void>;
  /** Called when `maxAttempts` attempts failed. The caller decides (Android ends the call). */
  giveUp?: () => void;
  /** Attempts (restarts, rebuilds or requests) before giving up. Unbounded by default: the web keeps
   * trying while the participant is in the room, with the wait capped at ICE_MAX_BACKOFF_MS. */
  maxAttempts?: number;
  /** Rebuilds already made for this pair, carried over to the new connection's recovery. */
  attemptsSoFar?: number;
  timers?: IceRecoveryTimers;
  now?: () => number;
}

function healthy(pc: RTCPeerConnection) {
  return pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
}

export class IceRecovery {
  private timer: unknown = null;
  private inFlight = false;
  /** The timer waits for the result of an attempt already sent (not the grace before the first). */
  private waiting = false;
  private disposed = false;
  private restarts = 0;
  private attempts: number;
  private readonly timers: IceRecoveryTimers;
  private readonly onChange = () => this.observe();

  constructor(private readonly opts: IceRecoveryOptions) {
    this.timers = opts.timers ?? windowTimers;
    this.attempts = opts.attemptsSoFar ?? 0;
    opts.pc.addEventListener("iceconnectionstatechange", this.onChange);
    // A rebuilt connection may never reach `failed` (its offer can go unanswered): check it later anyway.
    if (this.attempts > 0) this.wait();
  }

  /** Attempts so far; a rebuild hands this to the new connection's recovery. */
  get attemptCount() {
    return this.attempts;
  }

  get active() {
    return this.timer !== null || this.inFlight;
  }

  private clearTimer() {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.waiting = false;
  }

  private schedule(ms: number) {
    this.clearTimer();
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.waiting = false;
      void this.attempt();
    }, ms);
  }

  /** Gives the attempt just sent its time before the next one. */
  private wait() {
    this.schedule(this.backoff());
    this.waiting = true;
  }

  /** Wait after the n-th failed attempt: the restart timeout, then doubling up to the cap. */
  private backoff() {
    const extra = Math.max(0, this.attempts - ICE_MAX_RESTARTS - 1);
    return Math.min(ICE_RESTART_TIMEOUT_MS * 2 ** extra, ICE_MAX_BACKOFF_MS);
  }

  private observe() {
    if (this.disposed) return;
    const { pc } = this.opts;
    if (pc.signalingState === "closed") {
      this.dispose();
      return;
    }
    if (healthy(pc)) {
      // Back: forget the failures, so a later drop starts again with a restart.
      this.clearTimer();
      this.restarts = 0;
      this.attempts = 0;
      return;
    }
    if (this.inFlight || this.timer !== null) return;
    if (pc.iceConnectionState === "failed") void this.attempt();
    else if (pc.iceConnectionState === "disconnected") this.schedule(ICE_DISCONNECT_GRACE_MS);
  }

  /**
   * The answerer asked for a restart: it sees the connection down even when this side does not
   * (one-way loss). A request that arrives while an attempt is running or waiting for its answer is the
   * far side seeing the same drop: it joins that attempt instead of cutting its wait short (which would
   * rebuild the connection before the restart's answer had a chance to arrive).
   */
  requested() {
    if (this.disposed || !this.opts.offerer || this.inFlight || this.waiting) return;
    this.clearTimer();
    void this.attempt(true);
  }

  private async attempt(force = false) {
    if (this.disposed || this.inFlight) return;
    const { pc } = this.opts;
    if (pc.signalingState === "closed") {
      this.dispose();
      return;
    }
    if (!force && healthy(pc)) return;
    if (this.opts.maxAttempts !== undefined && this.attempts >= this.opts.maxAttempts) {
      this.dispose();
      this.opts.giveUp?.();
      return;
    }
    this.attempts++;
    this.inFlight = true;
    try {
      if (!this.opts.offerer) {
        await this.opts.request().catch(() => {});
      } else if (
        (this.restarts < ICE_MAX_RESTARTS && pc.signalingState === "stable") ||
        !(this.opts.canRebuild?.() ?? true)
      ) {
        this.restarts++;
        // Not sent (the connection left `stable` meanwhile): the next attempt rebuilds.
        if (!(await this.opts.restart().catch(() => false))) this.restarts = ICE_MAX_RESTARTS;
      } else {
        // Restarts did not help, or an earlier offer never got its answer (`have-local-offer`).
        this.dispose();
        await this.opts.rebuild();
        return;
      }
    } finally {
      this.inFlight = false;
    }
    if (!this.disposed) this.wait();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.opts.pc.removeEventListener("iceconnectionstatechange", this.onChange);
  }
}

// Connections with a restart offer being made: a second caller gets null instead of a second offer.
const restarting = new WeakSet<RTCPeerConnection>();

/**
 * Makes an ICE-restart offer on an existing connection and sets it as the local description. Returns
 * null without offering unless the connection is `stable` (after the optional rollback of an unanswered
 * offer) and no other restart offer is being made on it, so it never races another offer.
 */
export async function createIceRestartOffer(
  pc: RTCPeerConnection,
  { rollback = false }: { rollback?: boolean } = {},
): Promise<RTCSessionDescriptionInit | null> {
  if (restarting.has(pc)) return null;
  restarting.add(pc);
  try {
    // An earlier offer that never got its answer: take it back and offer again (`rollback`).
    if (rollback && pc.signalingState === "have-local-offer")
      await pc.setLocalDescription({ type: "rollback" });
    if (pc.signalingState !== "stable") return null;
    const offer = await pc.createOffer({ iceRestart: true });
    if (pc.signalingState !== "stable") return null;
    await pc.setLocalDescription(offer);
    return offer;
  } finally {
    restarting.delete(pc);
  }
}

/** The ICE username fragment of the connection's current remote description. */
export function remoteUfrag(pc: RTCPeerConnection): string | null {
  return /a=ice-ufrag:(\S+)/.exec(pc.remoteDescription?.sdp ?? "")?.[1] ?? null;
}

/**
 * A candidate of another ICE generation than the remote description. After a restart, the far side
 * trickles new candidates as soon as it sets its own description, and they can arrive before the offer
 * or answer that carries the new ufrag: hold them until it is applied instead of losing them.
 */
export function candidateForOtherGeneration(
  pc: RTCPeerConnection,
  candidate: RTCIceCandidateInit,
): boolean {
  const ufrag = candidate.usernameFragment;
  if (!ufrag || !pc.remoteDescription) return false;
  const current = remoteUfrag(pc);
  return !!current && current !== ufrag;
}

function fingerprints(sdp: string): string {
  return [...sdp.matchAll(/^a=fingerprint:(.+)$/gm)]
    .map((m) => m[1].trim().toLowerCase())
    .sort()
    .join("\n");
}

/**
 * Whether an offer comes from the same DTLS session as the connection's current remote description: an
 * ICE restart (or another renegotiation) on the far side's existing connection, from either role. Each
 * new RTCPeerConnection makes its own certificate, so a rebuilt connection has another fingerprint.
 */
export function sameDtlsSession(pc: RTCPeerConnection, offerSdp: string): boolean {
  const current = pc.remoteDescription?.sdp;
  if (!current) return false;
  const known = fingerprints(current);
  return known !== "" && known === fingerprints(offerSdp);
}
