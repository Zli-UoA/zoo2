import { ApiError, type ApiClient } from "../api/client";

export type Presence = "active" | "away";
export type OwnPresence = {
  /** Effective presence. Unknown until the first heartbeat or own profile. */
  presence?: Presence;
  /** Manual away lasts across devices until set back to auto. */
  override?: "auto" | "away";
  /** Notifications are paused until this time. */
  dndUntil: number | null;
  /** `dndUntil` comes from the own profile (a read, a save or another tab), not the default. */
  dndKnown?: boolean;
  /** Status columns from the own profile, for accounts absent from the users Shape. */
  status?: {
    status_text?: string;
    status_emoji?: string;
    status_expires_at?: string | null;
    profile_rev?: number;
  };
  /**
   * The newest `profile_rev` of the own profile known here (read, saved, or from another tab).
   * Unknown with an older server.
   */
  rev?: number;
  /** The last read of the own profile failed and nothing has supplied it since. */
  profileFailed?: boolean;
  /**
   * The own time zone setting; `name` null is unset. Unknown until the own profile is read, and
   * with an older server that does not have time zones. Not ordered by `rev`: saving it does not
   * move the revision (docs/user-status.md).
   */
  zone?: OwnZone;
  /**
   * A pause or resume saved here has an unknown outcome: given up after the time limit but still
   * running, or failed after that until a read started later confirms the setting. `dndUntil`
   * may be the value from before it, so the desktop app shows no new notifications meanwhile.
   */
  dndSettling?: boolean;
  /**
   * A zone answer was not taken because which save landed last is not known, and the own profile
   * is being read again: `zone` may be older than the server's until a read finishes. The
   * device's zone is not compared with it meanwhile (docs/user-status.md).
   */
  zoneSettling?: boolean;
  /**
   * Went offline, and this connection has not confirmed the own settings yet (no read started
   * after going offline has answered). Another device may have paused notifications meanwhile,
   * so the desktop app holds new notifications until then.
   */
  reconnectUnconfirmed?: boolean;
};

export type OwnZone = { name: string | null; automatic: boolean };

/** No operation in zoo for this long makes the user away. */
export const IDLE_MS = 60 * 60_000;
/** One heartbeat keeps the user active for at most this long on the server. */
export const LEASE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
/** How often the own settings are read again while a failed pause save holds notifications. */
const HELD_READ_RETRY_MS = 30_000;
export const QUERY_MS = 30_000;
/** Extra queries for a changed set of targets wait at least this long after the previous one. */
export const MIN_QUERY_GAP_MS = 5_000;
export const MAX_TARGETS = 100;
const MAX_BACKOFF_MS = 5 * 60_000;
const ACTIVITY_WRITE_MS = 15_000;
/**
 * A pause or resume save given up after `REQUEST_TIMEOUT_MS` still runs until then for its
 * outcome (then it counts as failed).
 */
const LATE_SAVE_MS = 120_000;
/** A heartbeat or query that has not answered by then is given up (and counts as failed). */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Why a query was given up without counting as a failure. */
const CANCELLED = "cancelled";

/** Seconds left until the idle limit, or 0 when already idle. */
export function remainingSeconds(now: number, lastActivity: number | null): number {
  if (lastActivity === null) return 0;
  const left = Math.ceil((lastActivity + IDLE_MS - now) / 1000);
  return Math.max(0, Math.min(3600, left));
}

/**
 * Whether a heartbeat may be sent now. After the lease ran out (sleep, a frozen page or a
 * long network gap) only an operation made after the lease ended resumes sending, so waking a
 * device alone does not show the user as active, even when the last operation came shortly
 * before the sleep.
 */
export function shouldSend(now: number, lastActivity: number | null, lastSent: number | null) {
  if (remainingSeconds(now, lastActivity) <= 0) return false;
  if (lastSent === null || now - lastSent <= LEASE_MS) return true;
  return lastActivity !== null && lastActivity > lastSent + LEASE_MS;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/**
 * A shown user. `channels` has one entry per registration made with a channel (a guest's shared
 * channel), latest last; the query sends the latest one still registered.
 */
/** `shown`: how many of the retainers are on screen now (see `PresenceHold.visible`). */
type Target = {
  channels: string[];
  refs: number;
  at: number;
  shown: number;
  /**
   * Channels a query asked through that left the user out (no longer shared, such as an old
   * message of a member who left), with when (`leftOutSeq`): the next query asks through
   * another registered channel. An answer through one removes it.
   */
  unshared?: Map<string, number>;
};
/** Orders the times a query left a user out. */
let leftOutSeq = 0;
/**
 * The channel a guest's query asks through: the newest registered one still shared. When every
 * one left the user out, the one left out longest ago, so the regular queries go round them and
 * find a channel shared again (the user rejoined) without extra requests.
 */
function via(target: Target) {
  let oldest: string | undefined;
  let oldestAt = Infinity;
  for (let i = target.channels.length - 1; i >= 0; i--) {
    const channel = target.channels[i]!;
    const at = target.unshared?.get(channel);
    if (at === undefined) return channel;
    if (at < oldestAt) [oldest, oldestAt] = [channel, at];
  }
  return oldest;
}
/**
 * Ends a `retain`. `visible` reports whether this retainer is on screen: with more targets than
 * one query carries, those on screen are asked first.
 */
export type PresenceHold = (() => void) & { visible: (shown: boolean) => void };
type Listener = () => void;
export type OwnProfile = {
  id?: string;
  profile_rev?: number;
  presence?: string;
  presence_override?: string;
  dnd_until?: string | null;
  status_text?: string;
  status_emoji?: string;
  status_expires_at?: string | null;
  /** The own IANA time zone; null is unset. Absent from older servers. */
  time_zone?: string | null;
  time_zone_automatic?: boolean;
};

function ownZone(profile: OwnProfile): OwnZone | undefined {
  if (typeof profile.time_zone_automatic !== "boolean") return undefined;
  return { name: profile.time_zone ?? null, automatic: profile.time_zone_automatic };
}
/** Shared between the tabs of one account so every tab shows the same own state. */
type OwnMessage =
  /** `savedAt`: when the save answered; an older save does not overwrite a newer one. */
  /** `zoneOnly`: a save of the time zone alone, which leaves presence and heartbeats alone. */
  /**
   * `zoneSentAt`: when the save was sent. A tab whose read applied a zone after that cannot tell
   * which landed last, so it reads again instead of taking the message's zone.
   */
  | {
      kind: "profile";
      profile: OwnProfile;
      savedAt?: number;
      zoneOnly?: boolean;
      zoneSentAt?: number;
    }
  /**
   * `presence` null is unknown, absent keeps it. `sentAt` is when a heartbeat the server
   * accepted was sent; its answer predates any save that answered before that.
   */
  | {
      kind: "presence";
      /**
       * As in the heartbeat's answer: away only while away is set by hand (older tabs read it
       * so). Null is unknown, absent keeps it.
       */
      presence?: Presence | null;
      /** The lamp, from the same heartbeat (absent from older tabs: then `presence`). */
      effective_presence?: Presence;
      /**
       * Sent only by tabs of b3612db0, whose `presence` was the lamp: the manual setting. When
       * present it decides manual away, and `presence` is the lamp.
       */
      override?: "auto" | "away";
      sentAt?: number;
    }
  /** A save's outcome is unknown (no answer in time): read the own profile again. */
  | { kind: "reload" };

/**
 * A save met a newer own profile (409 `profile_conflict`): nothing was written. `profile` is the
 * current one, already adopted by the hub.
 */
export class ProfileConflictError extends Error {
  constructor(readonly profile: OwnProfile) {
    super("profile_conflict");
  }
}

/** The current own profile sent with a 409 `profile_conflict`, or null. */
export function conflictProfile(error: unknown): OwnProfile | null {
  if (error instanceof ProfileConflictError) return error.profile;
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as { error?: unknown; profile?: OwnProfile } | null;
  return body?.error === "profile_conflict" && body.profile ? body.profile : null;
}

/** Aborts when any of the signals aborts. */
function anySignal(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Runs `run` with a signal that also aborts after REQUEST_TIMEOUT_MS, and settles as soon as
 * that signal aborts, even if the request itself does not stop (a hanging token refresh).
 */
function limited<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = new AbortController();
  const timer = window.setTimeout(
    () => timeout.abort(new DOMException("timed out", "TimeoutError")),
    REQUEST_TIMEOUT_MS,
  );
  const combined = anySignal(signal, timeout.signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(combined.reason);
    if (combined.aborted) return onAbort();
    combined.addEventListener("abort", onAbort, { once: true });
    run(combined).then(resolve, reject);
  }).finally(() => window.clearTimeout(timer));
}

/**
 * `presence` is away only while away is set by hand; `effective_presence` is what readers see
 * once the heartbeat is written (absent from older servers).
 */
type HeartbeatAnswer = { presence?: string; effective_presence?: string };

function isPresence(value: unknown): value is Presence {
  return value === "active" || value === "away";
}

/**
 * One per signed-in account and page. Sends heartbeats for the account (one tab at a time),
 * and reads the presence of the users on screen with one shared query.
 */
export class PresenceHub {
  private own: OwnPresence = { dndUntil: null };
  private others = new Map<string, Presence>();
  private targets = new Map<string, Target>();
  /** The users the latest query carried. */
  private asked = new Set<string>();
  private listeners = new Set<Listener>();
  private abort = new AbortController();
  private stopped = false;
  /** Stopped (signed out or switched account): its saves were aborted, not refused. */
  get isStopped() {
    return this.stopped;
  }
  /** Between pagehide/freeze and pageshow/resume, and before start. */
  private suspended = true;
  private leader = false;
  private releaseLeader: (() => void) | null = null;
  /** The pending Web Lock request of the current resume, aborted on suspend. */
  private lockRequest: AbortController | null = null;
  private channel: BroadcastChannel | null = null;
  /** Heartbeats waiting for the send lock; dropped when the page pauses. */
  private sendWaits = new Set<AbortController>();
  /** The heartbeat in flight; at most one at a time per tab. */
  private inflight: Promise<void> | null = null;
  /** Only the latest heartbeat's answer is shown. */
  private beatSeq = 0;
  /** Advances with each saved own profile; older answers do not overwrite it. */
  private ownGen = 0;
  /**
   * Moves with each time zone taken from a save (here or in another tab) or a read. A read
   * started before one does not bring back the zone it replaced, and a save sent before one reads
   * again instead of applying its answer: saving a zone keeps the same revision.
   */
  private zoneGen = 0;
  /** Advances with each accepted heartbeat; an older profile read keeps its presence. */
  private beatsAccepted = 0;
  /**
   * Advances each time the own lamp is cleared to unknown (tray, lapse, another tab): a profile
   * read already in flight is older and must not light it again.
   */
  private lampCleared = 0;
  /** When the latest known save of the own profile answered (here or in another tab). */
  private lastSavedAt = 0;
  /** `lastSavedAt` of the saves that may change presence (not time-zone-only saves). */
  private presenceSavedAt = 0;
  /**
   * The `savedAt` of the latest save that had answered when the last own read whose time zone
   * was applied started: that read already has those saves.
   */
  private zoneReadFrom = 0;
  /** When a read here last applied a time zone (see `zoneSentAt` of the messages). */
  private zoneReadAt = 0;
  /**
   * When a read here last found a manual setting changed by a newer revision (saved on another
   * device). Another tab's heartbeat sent before it may answer from the older setting.
   */
  private manualReadAt = 0;
  /**
   * An immediate heartbeat asked for while one was in flight: when it was asked for. Sent after
   * the one in flight settles, unless a send that started after it already reported.
   */
  private pendingImmediate: number | null = null;
  private lastSent: number | null = null;
  private lastActivityWrite = 0;
  private memoryActivity: number | null = null;
  private hiddenToTray = false;
  private heartbeatTimer: number | undefined;
  private queryTimer: number | undefined;
  private queryAt = 0;
  /** The query in flight; aborted when going offline, hidden, to the tray or suspended. */
  private queryAbort: AbortController | null = null;
  private querying = false;
  private dirty = false;
  private dirtyWake = false;
  private lastQuery = 0;
  private backoff = 0;
  private cleanups: (() => void)[] = [];

  constructor(
    private client: ApiClient,
    readonly userId: string,
  ) {}

  private get activityKey() {
    return `zoo:presence:activity:${this.userId}`;
  }

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getOwn = () => this.own;
  presenceOf = (userId: string): Presence | undefined =>
    userId === this.userId ? this.own.presence : this.others.get(userId);

  private emit() {
    for (const listener of this.listeners) listener();
  }
  private setOwn(next: Partial<OwnPresence>) {
    this.own = { ...this.own, ...next };
    if (this.own.override === "away") this.own.presence = "away";
    this.emit();
  }
  /**
   * Adopt `profile` unless its revision is older than one already known (a read or another
   * tab's message that crossed a later save). Values are never compared. `keepPresence`: a
   * heartbeat answered after this profile was read. `unknownLamp`: the own lamp was cleared
   * after it was read, so its presence is not shown (the manual setting still is). Returns
   * whether it was adopted.
   */
  private applyProfile(profile: OwnProfile, keepPresence = false, unknownLamp = false): boolean {
    const rev = typeof profile.profile_rev === "number" ? profile.profile_rev : undefined;
    if (rev !== undefined && this.own.rev !== undefined && rev < this.own.rev) return false;
    // Closed to the tray, this device does not report: the own lamp stays unknown (manual away
    // still shows away), also from a read started there before any report. Offline, an answer
    // that still arrives (a save or a 409) does not light the automatic lamp either; its manual
    // setting, pause and revision are taken.
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    const presence =
      isPresence(profile.presence) && !unknownLamp && !this.hiddenToTray && !offline
        ? profile.presence
        : undefined;
    const override = profile.presence_override === "away" ? "away" : "auto";
    // A heartbeat answered after this read also settled the manual setting (its `presence` is
    // away only while away is set by hand, on any device), so both stay as the heartbeat left them.
    // Except a read with a newer revision than the shown settings and another manual setting: it
    // was saved after them (manual away on another device), and the heartbeat carries no
    // revision to tell otherwise. Its manual setting is shown; the heartbeat's lamp stays unless
    // it came from the manual away that ended.
    const newerManual =
      keepPresence &&
      rev !== undefined &&
      (this.own.rev === undefined || rev > this.own.rev) &&
      override !== this.own.override;
    this.setOwn({
      ...(!keepPresence
        ? { presence, override }
        : newerManual
          ? { override, ...(override === "auto" && { presence }) }
          : {}),
      dndUntil: parseTime(profile.dnd_until),
      dndKnown: true,
      status: {
        status_text: profile.status_text,
        status_emoji: profile.status_emoji,
        status_expires_at: profile.status_expires_at,
        profile_rev: rev,
      },
      rev: rev ?? this.own.rev,
    });
    return true;
  }
  /**
   * A heartbeat's answer: `override` from its `presence` (away only while away is set by hand,
   * on any device), the lamp from `effective_presence` (also away when the lease ran out while
   * the heartbeat waited, which is not manual away).
   */
  /**
   * Whether `profile` (just adopted) brought a newer revision with another manual setting than
   * `before`: saved on another device after the settings shown, so a heartbeat sent before it
   * answers from the older setting.
   */
  private manualMoved(before: { rev?: number; override?: string }, profile: OwnProfile) {
    const rev = profile.profile_rev;
    if (typeof rev !== "number" || !(before.rev === undefined || rev > before.rev)) return false;
    // Before the first read, nothing shown stands for automatic: adopting manual away counts.
    return this.own.override !== (before.override ?? "auto");
  }
  private markZoneSettling(settling: boolean) {
    if (settling !== (this.own.zoneSettling === true)) this.setOwn({ zoneSettling: settling });
  }
  /** The time zone of a saved profile, which is newer than any read in flight. */
  private applyZone(profile: OwnProfile) {
    const zone = ownZone(profile);
    if (!zone) return;
    this.zoneGen += 1;
    this.setOwn({ zone });
  }
  private applyHeartbeat(presence: Presence, override: "auto" | "away") {
    this.setOwn({ presence, override });
  }
  private post(message: OwnMessage) {
    try {
      this.channel?.postMessage(message);
    } catch {
      // Other tabs catch up from their own heartbeat or profile.
    }
  }
  private receive(message: OwnMessage) {
    if (this.stopped) return;
    if (message.kind === "profile") {
      // Saves from two tabs crossed: the higher revision wins in both. Without revisions (an
      // older server) the save that answered later wins.
      if (message.profile.profile_rev === undefined && message.savedAt !== undefined) {
        if (message.savedAt < this.lastSavedAt) return;
      }
      // Zone saves keep the revision, so the answer time orders them: a save that answered
      // before one this tab already has, or before a read this tab applied, does not bring its
      // zone back.
      const older =
        message.savedAt !== undefined &&
        (message.savedAt < this.lastSavedAt || message.savedAt <= this.zoneReadFrom);
      const zoneOnly = message.zoneOnly === true;
      const before = { rev: this.own.rev, override: this.own.override };
      // A profile older than the revision this tab knows changes nothing here, its answer time
      // and zone included.
      if (!this.applyProfile(message.profile, zoneOnly)) return;
      // A zone-only save changed no presence, so heartbeats in flight stay valid, unless its
      // answer carried a manual setting saved meanwhile on another device.
      const presenceMoved = !zoneOnly || this.manualMoved(before, message.profile);
      if (message.savedAt !== undefined) {
        this.lastSavedAt = Math.max(this.lastSavedAt, message.savedAt);
        if (presenceMoved) this.presenceSavedAt = Math.max(this.presenceSavedAt, message.savedAt);
      }
      if (presenceMoved) this.ownGen += 1;
      if (message.savedAt === undefined || !older) {
        // A read here applied a zone after (or at the same time as) that save was sent: which
        // landed last is not known from the times, so read again rather than take either.
        if (
          message.zoneSentAt !== undefined &&
          this.zoneReadAt >= message.zoneSentAt &&
          ownZone(message.profile)
        ) {
          this.markZoneSettling(true);
          void this.loadOwn();
        } else {
          // A read in flight may find a later change from another device: the zone is not
          // compared with the device's until it has answered (see `zoneSettling`).
          if (this.ownRead) this.markZoneSettling(true);
          this.applyZone(message.profile);
        }
      }
    } else if (message.kind === "reload") {
      this.markZoneSettling(true);
      void this.loadOwn();
    } else {
      // The lease is per account, so every tab judges a lapse from the latest accepted send.
      if (message.sentAt !== undefined)
        this.lastSent = Math.max(this.lastSent ?? 0, message.sentAt);
      if (message.presence === null) {
        this.lampCleared += 1;
        this.setOwn({ presence: undefined });
      }
      // Delivered past the lease (the tab here was frozen): the presence it reported may have
      // ended. Not shown; without a send within the lease the lamp here goes unknown (only here:
      // the other tabs judge their own delivery).
      else if (message.sentAt !== undefined && Date.now() - message.sentAt > LEASE_MS) {
        if (this.lastSent === null || Date.now() - this.lastSent > LEASE_MS)
          this.forgetOwnPresence(false);
      }
      // A heartbeat sent before a save answered may predate it (manual away saved here while
      // another tab's heartbeat was in flight), and so may one sent before a read here found a
      // newer manual setting saved elsewhere: keep that setting.
      else if (
        message.presence &&
        !(
          message.sentAt !== undefined &&
          message.sentAt <= Math.max(this.presenceSavedAt, this.manualReadAt)
        )
      ) {
        // Another tab's accepted heartbeat is as new as one sent here: a read in flight here
        // does not take back the presence it reported.
        this.beatsAccepted += 1;
        this.applyHeartbeat(
          message.effective_presence ?? message.presence,
          message.override ?? (message.presence === "away" ? "away" : "auto"),
        );
      }
    }
  }
  /**
   * This device stopped reporting (idle, lease over or closed to the tray). Another device
   * may still be active, so the own lamp shows unknown rather than a stale value.
   */
  private forgetOwnPresence(share = true) {
    if (this.own.presence === undefined) return;
    // Newer than a read in flight: its automatic presence is not shown. Manual away still shows
    // away, but a read that ended it leaves the lamp unknown, not away.
    this.lampCleared += 1;
    if (this.own.override === "away") return;
    this.setOwn({ presence: undefined });
    if (share) this.post({ kind: "presence", presence: null });
  }

  /** Failing to report past the lease (or before any report) leaves the own state unknown. */
  private forgetIfLapsed(now: number) {
    if (this.lastSent === null || now - this.lastSent > LEASE_MS) this.forgetOwnPresence();
  }

  start() {
    const listen = <K extends keyof WindowEventMap>(
      type: K,
      handler: (event: WindowEventMap[K]) => void,
      options?: AddEventListenerOptions,
    ) => {
      window.addEventListener(type, handler, options);
      this.cleanups.push(() => window.removeEventListener(type, handler, options));
    };
    const onDocument = (type: string, handler: () => void) => {
      document.addEventListener(type, handler);
      this.cleanups.push(() => document.removeEventListener(type, handler));
    };
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(`zoo:presence:own:${this.userId}`);
      channel.onmessage = (event: MessageEvent<OwnMessage>) => this.receive(event.data);
      this.channel = channel;
      this.cleanups.push(() => {
        channel.close();
        this.channel = null;
      });
    }
    // Scrolling by hand comes as wheel, touch or keys; `scroll` itself also fires when new
    // messages scroll the list, which is not an operation.
    for (const type of ["keydown", "pointerdown", "wheel", "touchstart"] as const)
      listen(type, () => this.recordActivity(), { passive: true, capture: true });
    // The first operation in another tab after going idle resumes the sender at once.
    listen("storage", (event) => {
      if (event.key !== this.activityKey) return;
      const old = Number(event.oldValue);
      const previous = Math.max(Number.isFinite(old) ? old : 0, this.memoryActivity ?? 0);
      if (!shouldSend(Date.now(), previous || null, this.lastSent))
        void this.heartbeat("immediate");
    });
    listen("online", () => {
      this.retryOwn();
      void this.heartbeat();
      this.scheduleQuery(0, true);
    });
    // An answer read before going offline or hidden is not shown afterwards; offline, the
    // others' lamps go unknown until the query after coming back online.
    listen("offline", () => {
      this.cancelQuery(true);
      // The own settings read before going offline may miss a change made on another device
      // meanwhile: a read started after this confirms them (coming back online reads once).
      this.connectionMark = this.readStarts;
      if (!this.own.reconnectUnconfirmed) this.setOwn({ reconnectUnconfirmed: true });
    });
    listen("pagehide", () => this.suspend());
    listen("pageshow", () => this.resume());
    onDocument("freeze", () => this.suspend());
    onDocument("resume", () => this.resume());
    onDocument("visibilitychange", () => {
      if (document.hidden) this.cancelQuery(false);
      else this.scheduleQuery(0, true);
    });
    this.resume();
    // Opening zoo counts as an operation.
    this.recordActivity(true);
    void this.loadOwn();
  }

  stop() {
    this.suspend();
    this.stopped = true;
    window.clearTimeout(this.heldReadTimer);
    this.heldReadTimer = undefined;
    this.abort.abort();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.listeners.clear();
  }

  /** Desktop: a window closed to the tray counts as closed; showing it again is an operation. */
  setHiddenToTray(hidden: boolean) {
    const wasHidden = this.hiddenToTray;
    this.hiddenToTray = hidden;
    if (hidden) {
      this.forgetOwnPresence();
      // Nothing is on screen: stop reading others until the window is shown again.
      window.clearTimeout(this.queryTimer);
      this.queryTimer = undefined;
      this.cancelQuery(false);
    } else if (wasHidden) {
      this.recordActivity(true);
      this.scheduleQuery(0, true);
    }
  }

  private get sentKey() {
    return `zoo:presence:sent:${this.userId}`;
  }
  /** Adopts the latest accepted send of any tab, recorded under the send lock. */
  private readSent() {
    try {
      const value = Number(localStorage.getItem(this.sentKey));
      if (Number.isFinite(value) && value > 0) this.lastSent = Math.max(this.lastSent ?? 0, value);
    } catch {
      // Without storage the tabs still share sends by message.
    }
  }
  private writeSent(sentAt: number) {
    try {
      const value = Number(localStorage.getItem(this.sentKey));
      if (!(Number.isFinite(value) && value >= sentAt))
        localStorage.setItem(this.sentKey, String(sentAt));
    } catch {
      // As above.
    }
  }

  private readActivity(): number | null {
    try {
      const value = Number(localStorage.getItem(this.activityKey));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }
  private lastActivity() {
    const stored = this.readActivity();
    return stored === null ? this.memoryActivity : Math.max(stored, this.memoryActivity ?? 0);
  }
  private writeActivity(now: number) {
    this.lastActivityWrite = now;
    this.memoryActivity = now;
    try {
      localStorage.setItem(this.activityKey, String(now));
    } catch {
      // Private mode without storage: this tab still tracks its own operations.
    }
  }

  /**
   * Records an operation. Sends at once when `immediate` (opening zoo) or when it is the first
   * operation after going idle or after the lease ran out; otherwise the 30-second tick sends.
   */
  private recordActivity(immediate = false) {
    const now = Date.now();
    // The first operation after the lease ran out resumes the sender even within the write
    // interval (an operation just before the lapse was written while sends were failing).
    const resumed = !shouldSend(now, this.lastActivity(), this.lastSent);
    if (!immediate && !resumed && now - this.lastActivityWrite < ACTIVITY_WRITE_MS) return;
    this.writeActivity(now);
    if (immediate || resumed) void this.heartbeat("immediate");
  }

  private armHeartbeat() {
    window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = window.setInterval(() => void this.heartbeat(), HEARTBEAT_MS);
  }

  private resume() {
    if (this.stopped || !this.suspended) return;
    this.suspended = false;
    this.armHeartbeat();
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) {
      // Without Web Locks every tab sends; the server keeps the latest deadline.
      this.leader = true;
    } else {
      const request = new AbortController();
      this.lockRequest = request;
      void locks
        .request(`zoo:presence:${this.userId}`, { signal: request.signal }, () => {
          // Granted after this page was suspended or stopped: hand it on at once.
          if (this.stopped || request.signal.aborted) return Promise.resolve();
          return new Promise<void>((resolve) => {
            this.leader = true;
            this.releaseLeader = () => {
              this.leader = false;
              this.releaseLeader = null;
              resolve();
            };
            void this.heartbeat();
          });
        })
        .catch(() => {});
    }
    this.scheduleQuery(0, true);
  }

  private suspend() {
    if (this.suspended) return;
    this.suspended = true;
    window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    window.clearTimeout(this.queryTimer);
    this.queryTimer = undefined;
    this.cancelQuery(false);
    // A heartbeat still waiting for the send lock would report from before the pause.
    for (const wait of this.sendWaits) wait.abort();
    this.sendWaits.clear();
    // Drop a waiting lock request and hand the sender role to another open tab.
    this.lockRequest?.abort();
    this.lockRequest = null;
    this.releaseLeader?.();
    this.leader = false;
  }

  /**
   * Runs `run` under the account's send lock, so the tabs of one account have at most one
   * heartbeat in flight: a forced send waits for the sender tab's request. `signal` drops the
   * wait (and the run, if not yet started).
   */
  private withSendLock<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) return run();
    return locks.request(`zoo:presence:send:${this.userId}`, { signal }, () =>
      signal.aborted ? Promise.reject(signal.reason) : run(),
    ) as Promise<T>;
  }

  /**
   * Whether a heartbeat may leave now. Checked when it is planned and again once the send lock
   * is held, since waiting may span a pause, the loss of the sender role, an idle limit, a
   * lapse or another tab's accepted send. `since` is when the send was planned.
   */
  private due(mode: "periodic" | "immediate" | "force", now: number, since: number) {
    if (this.stopped) return "skip";
    this.readSent();
    if (mode === "force") return "send";
    if (this.hiddenToTray || !shouldSend(now, this.lastActivity(), this.lastSent)) return "stop";
    if (this.suspended || !this.leader) return "skip";
    // At most one periodic heartbeat per interval; resuming from idle, a lapse or the tray
    // reports at once, unless another tab reported while this one waited.
    if (this.lastSent === null) return "send";
    if (mode === "periodic" && now - this.lastSent < HEARTBEAT_MS) return "skip";
    if (mode === "immediate" && this.lastSent > since) return "skip";
    return "send";
  }

  /**
   * Sends one heartbeat when due. `force` sends from this tab now, whoever holds the sender
   * role, after any heartbeat in flight in any tab ("set active"). Resolves whether it was
   * accepted while its lease still ran.
   */
  private async heartbeat(
    mode: "periodic" | "immediate" | "force" = "periodic",
    asked?: number,
  ): Promise<boolean> {
    const force = mode === "force";
    if (force) {
      // Its answer predates this operation; send a new one after it.
      while (this.inflight) await this.inflight;
    } else if (this.inflight) {
      const now = Date.now();
      if (this.due(mode, now, now) === "stop") this.forgetOwnPresence();
      // The one in flight left before this operation (its extension may be the old, short
      // one): report again once it settles.
      // The latest request counts: one made after the send in flight left still reports.
      else if (mode === "immediate")
        this.pendingImmediate = Math.max(this.pendingImmediate ?? 0, asked ?? now);
      return false;
    }
    const planned = Date.now();
    // An immediate send counts from when it was asked for (see `pendingImmediate`).
    const since = asked ?? planned;
    const verdict = this.due(mode, planned, since);
    if (verdict === "stop") this.forgetOwnPresence();
    if (verdict !== "send") return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.forgetIfLapsed(planned);
      return false;
    }
    const seq = ++this.beatSeq;
    const gen = this.ownGen;
    // Pausing the page drops a send still waiting for the lock.
    const wait = new AbortController();
    this.sendWaits.add(wait);
    let sentAt = planned;
    const request = this.withSendLock(anySignal(this.abort.signal, wait.signal), async () => {
      sentAt = Date.now();
      // Decided again as of now, after another tab's request.
      const again = this.due(mode, sentAt, since);
      if (again !== "send") return { skipped: again };
      if (typeof navigator !== "undefined" && navigator.onLine === false)
        return { skipped: "offline" as const };
      let remaining = remainingSeconds(sentAt, this.lastActivity());
      const body = { remaining_seconds: remaining };
      // Cancelled only before it leaves; a request on the wire finishes under the lock.
      this.sendWaits.delete(wait);
      let late: "stop" | "skip" | undefined;
      let result: HeartbeatAnswer;
      try {
        result = await limited(this.abort.signal, (signal) =>
          this.client.request<HeartbeatAnswer>("/api/presence/heartbeat", {
            method: "POST",
            body,
            signal,
            // Decided once more after waiting for the token (a refresh): the lease and the time
            // left count from when it actually leaves, and one whose time ran out meanwhile is
            // not sent (it would extend an idle user with a stale value).
            beforeSend: () => {
              const at = Date.now();
              const now = this.due(mode, at, since);
              const left = remainingSeconds(at, this.lastActivity());
              if (now !== "send" || left <= 0) {
                late = now === "skip" ? "skip" : "stop";
                throw new DOMException("not due", "AbortError");
              }
              sentAt = at;
              remaining = left;
              body.remaining_seconds = left;
              // The next periodic send counts from when this one leaves, not from when it was
              // planned (it may have waited for another tab's send and for the token).
              if (this.heartbeatTimer !== undefined) this.armHeartbeat();
            },
          }),
        );
      } catch (error) {
        if (late) return { skipped: late };
        throw error;
      }
      // Recorded before the lock is released: the next tab decides from it under the lock,
      // even before this tab's message reaches it.
      this.writeSent(sentAt);
      return { result, remaining };
    });
    const settled = request.then(
      () => {},
      () => {},
    );
    this.inflight = settled;
    try {
      const outcome = await request;
      if (this.stopped) return false;
      if ("skipped" in outcome) {
        if (outcome.skipped === "stop") this.forgetOwnPresence();
        else if (outcome.skipped === "offline") this.forgetIfLapsed(Date.now());
        return false;
      }
      this.lastSent = Math.max(this.lastSent ?? 0, sentAt);
      // Answered after its lease ran out (a sleep while in flight): the server has already
      // let it lapse, so it does not show the user as active.
      if (Date.now() - sentAt > LEASE_MS) {
        // Unknown is newer than an own profile read before the lapse that answers after this
        // (a sleep with both in flight): that read keeps the lamp unknown, not its old active.
        // An answer ignored only because its short extension passed does not count (below).
        this.beatsAccepted += 1;
        this.forgetOwnPresence();
        return false;
      }
      // Closed to the tray while it was in flight: the own lamp stays unknown (the send still
      // counts for the lease). Answered after the extension it asked for (the time left before
      // the idle limit, at most the lease) ran out: an own profile read meanwhile may already
      // show the automatic away, which this answer must not undo.
      const answer = outcome.result;
      const inTime = Date.now() - sentAt <= Math.min(outcome.remaining * 1000, LEASE_MS);
      // Only an answer that may be shown is newer than an own profile read meanwhile; a late one
      // must not make that read drop the away it found.
      if (inTime) this.beatsAccepted += 1;
      const current = seq === this.beatSeq && gen === this.ownGen && !this.hiddenToTray && inTime;
      // `presence` keeps its meaning (manual away); an older server answers only that.
      const manual = current && isPresence(answer.presence) ? answer.presence : undefined;
      const shown = isPresence(answer.effective_presence) ? answer.effective_presence : manual;
      if (manual && shown) this.applyHeartbeat(shown, manual === "away" ? "away" : "auto");
      // Other tabs get both, in the answer's meanings, so an older tab still reads `presence`
      // as manual away and never takes an automatic away for it.
      this.post({
        kind: "presence",
        presence: manual,
        ...(manual && shown !== manual && { effective_presence: shown }),
        sentAt,
      });
      return true;
    } catch {
      if (this.stopped || wait.signal.aborted) return false;
      // The server lease expires on its own; the next tick retries.
      this.forgetIfLapsed(Date.now());
      return false;
    } finally {
      this.sendWaits.delete(wait);
      if (this.inflight === settled) this.inflight = null;
      const pending = this.pendingImmediate;
      if (pending !== null && !this.inflight) {
        this.pendingImmediate = null;
        if (!this.stopped) void this.heartbeat("immediate", pending);
      }
    }
  }

  /**
   * A revision of the own profile seen elsewhere (the users Shape). The Shape carries the
   * public status but not the private settings (manual away, the notification pause), so a
   * newer revision saved on another device is read once through the own profile. Undefined:
   * the Shape has no own row now (no channels, or the last one was left), so no revision tells
   * of a save elsewhere and `retryOwn` reads again.
   */
  noteRevision(rev: number | undefined) {
    if (this.stopped) return;
    this.ownRow = rev !== undefined;
    if (rev === undefined) return;
    this.seenRev = Math.max(this.seenRev ?? rev, rev);
    if (this.own.rev === undefined) {
      // While the first read is in flight, it decides after its answer (see `loadOwn`). After
      // it failed, a newer Shape revision reads again (once per revision).
      if (
        !this.ownRead &&
        !this.own.dndKnown &&
        !(this.askedRev !== undefined && rev <= this.askedRev)
      ) {
        this.askedRev = rev;
        void this.loadOwn();
      }
      return;
    }
    if (this.needsRead()) void this.loadOwn();
  }
  /** Whether the Shape shows an own row now (see `noteRevision`). */
  private ownRow = false;
  /** The highest own revision the Shape showed, and the last one a read was started for. */
  private seenRev: number | undefined;
  private askedRev: number | undefined;
  /** Whether the Shape showed a newer revision than known, not yet read for. */
  private needsRead() {
    const seen = this.seenRev;
    if (seen === undefined || this.own.rev === undefined || !(seen > this.own.rev)) return false;
    if (this.askedRev !== undefined && seen <= this.askedRev) return false;
    this.askedRev = seen;
    return true;
  }
  /**
   * Reads the own settings again on coming back online and on opening the own menu: while they
   * are still unknown (the first read failed), and while the Shape shows no own row (a user
   * without channels), since then no revision tells of a save on another device. While they
   * are being read, this is judged again once that read ends (it may fail, having started
   * offline, or miss a save made meanwhile).
   */
  retryOwn() {
    if (this.stopped) return;
    if (this.ownRead) {
      this.retryAfterRead = true;
      return;
    }
    if (!this.ownStale()) return;
    void this.loadOwn();
  }
  /** Whether the own settings may be out of date (see `retryOwn`). */
  private ownStale() {
    // A zone waiting to be read again (see `zoneSettling`) is read too.
    return (
      !this.own.dndKnown ||
      this.readFailed ||
      !this.ownRow ||
      this.own.zoneSettling === true ||
      this.own.reconnectUnconfirmed === true
    );
  }
  /** `readStarts` when going offline: a read started after it confirms the own settings. */
  private connectionMark = 0;
  /** `retryOwn` was asked for while a read was in flight. */
  private retryAfterRead = false;
  /**
   * The latest read of the own profile failed. A newer revision it was asked for stays unread
   * (`askedRev` already passed it), so coming back online or opening the menu reads again.
   */
  private readFailed = false;
  /** The read of the own profile in flight; a request meanwhile reads once more after it. */
  private ownRead: Promise<void> | null = null;
  private readAgain = false;

  loadOwn(): Promise<void> {
    if (this.ownRead) {
      this.readAgain = true;
      return this.ownRead;
    }
    const run = async () => {
      let read = false;
      try {
        do {
          this.readAgain = false;
          read = await this.readOwn();
          // A newer revision the Shape showed during the read (also before the first answer).
          if (!this.stopped && this.needsRead()) this.readAgain = true;
          // Back online or the menu opened during the read: judged as of its end.
          if (this.retryAfterRead) {
            this.retryAfterRead = false;
            if (!this.stopped && this.ownStale()) this.readAgain = true;
          }
        } while (this.readAgain && !this.stopped);
      } finally {
        // In the same step as the last check of `readAgain`: a request after it starts a new
        // read instead of being left to a loop that has ended.
        this.ownRead = null;
      }
      // The zone shown is the latest known once the last read has answered.
      if (read && !this.stopped) this.markZoneSettling(false);
    };
    this.ownRead = run();
    return this.ownRead;
  }

  /** Whether the server answered. */
  private async readOwn(): Promise<boolean> {
    const index = ++this.readStarts;
    const gen = this.ownGen;
    const zoneGen = this.zoneGen;
    const beats = this.beatsAccepted;
    const cleared = this.lampCleared;
    // Adopted saves store their `savedAt` when they answer, before telling the other tabs, so every save
    // that answered before this read has a `savedAt` up to this mark, and later ones above it.
    const readFrom = this.savedMark();
    if (this.own.profileFailed) this.setOwn({ profileFailed: false });
    try {
      // Given up after the time limit like other requests, so a read asked for meanwhile (a
      // newer revision, a save whose outcome is unknown) goes ahead.
      const profile = await limited(this.abort.signal, (signal) =>
        this.client.get<OwnProfile>("/api/users/me/profile", { signal }),
      );
      // A save that answered meanwhile has a higher revision (or, without revisions, moved the
      // generation). A heartbeat accepted meanwhile is newer than the presence read here.
      const current = profile.profile_rev !== undefined || gen === this.ownGen;
      this.readFailed = false;
      // A read answered: the retry of a held read is not needed (a later hold arms its own).
      window.clearTimeout(this.heldReadTimer);
      this.heldReadTimer = undefined;
      // Started after going offline: this connection has confirmed the own settings (an older
      // revision is not adopted, but a newer one is already known here).
      const confirmsConnection = index > this.connectionMark;
      const before = { rev: this.own.rev, override: this.own.override };
      // A clear of the own lamp meanwhile is newer too: the read does not light it again.
      if (!this.stopped && current) {
        const applied = this.applyProfile(
          profile,
          beats !== this.beatsAccepted,
          cleared !== this.lampCleared,
        );
        // A read may predate a pause save of unknown outcome, so it does not end the hold. Only
        // one started after such a save failed shows the saved setting.
        if (this.pauseUnknownSince !== null && index > this.pauseUnknownSince) {
          this.pauseUnknownSince = null;
          this.markPauseSettling();
        }
        // A newer revision changed the manual setting (saved on another device): a heartbeat
        // sent before it answers from the older setting, so its answer is not applied. The first
        // read counts too: nothing shown yet stands for automatic, so a manual away it finds is
        // not undone by a heartbeat sent at start.
        if (this.manualMoved(before, profile)) {
          this.ownGen += 1;
          this.manualReadAt = Date.now();
        }
        // A read older than the revision this tab knows brings back no zone either.
        const zone = ownZone(profile);
        // A save answered during the read with a zone: which landed last is not known, so read
        // once more (the zone the read found may be the later one).
        if (applied && zone && zoneGen !== this.zoneGen && !this.stopped) {
          this.markZoneSettling(true);
          this.readAgain = true;
        }
        if (applied && zone && zoneGen === this.zoneGen) {
          this.zoneReadFrom = Math.max(this.zoneReadFrom, readFrom);
          this.zoneReadAt = Date.now();
          // A save waiting for its answer meanwhile then reads again (reads run one at a time).
          this.zoneGen += 1;
          this.setOwn({ zone });
        }
      }
      // After the settings are applied, so the desktop app gets them together with the release.
      if (!this.stopped && confirmsConnection && this.own.reconnectUnconfirmed)
        this.setOwn({ reconnectUnconfirmed: false });
      return true;
    } catch {
      this.readFailed = true;
      // Keep the last known values; a missing own status can be retried.
      if (!this.stopped && !this.own.status) this.setOwn({ profileFailed: true });
      // A pause save whose outcome is unknown, or settings not yet confirmed since going offline,
      // hold the desktop app's notifications until a read answers: keep reading at an interval
      // (the server may come back without another `online` event), not only on opening the menu.
      if (!this.stopped && this.holdsNotifications()) this.retryHeldRead();
      return false;
    }
  }
  /** The next read while the desktop app's notifications are held (see `readOwn`). */
  private heldReadTimer: number | undefined;
  private retryHeldRead() {
    if (this.heldReadTimer !== undefined) return;
    this.heldReadTimer = window.setTimeout(() => {
      this.heldReadTimer = undefined;
      if (!this.stopped && this.holdsNotifications()) void this.loadOwn();
    }, HELD_READ_RETRY_MS);
  }
  /** A failed pause save or an unconfirmed reconnect holds the desktop app's notifications. */
  private holdsNotifications() {
    return this.pauseUnknownSince !== null || this.own.reconnectUnconfirmed === true;
  }

  /**
   * Save fields of the own profile and adopt the saved result in every tab. `signal` lets the
   * caller give up (a time limit); stopping the hub aborts it too.
   */
  /**
   * The answer time of a save, after every earlier save of the account (saves are serialized
   * across tabs, and storage carries the previous one even before its message arrives).
   */
  private savedMark() {
    let mark = this.lastSavedAt;
    try {
      const stored = Number(localStorage.getItem(`zoo:profile:saved:${this.userId}`));
      if (Number.isFinite(stored)) mark = Math.max(mark, stored);
    } catch {
      // Without storage, the messages between tabs still order most saves.
    }
    return mark;
  }
  private nextSavedAt() {
    const key = `zoo:profile:saved:${this.userId}`;
    const savedAt = Math.max(Date.now(), this.savedMark() + 1);
    try {
      localStorage.setItem(key, String(savedAt));
    } catch {
      // As above.
    }
    return savedAt;
  }

  async patchOwn(body: Record<string, unknown>, signal?: AbortSignal): Promise<OwnProfile> {
    const abort = signal ? anySignal(this.abort.signal, signal) : this.abort.signal;
    let saved: OwnProfile | undefined;
    // The time zone alone changes no presence: heartbeats in flight stay valid.
    const zoneOnly = Object.keys(body).every(
      (key) => key === "time_zone" || key === "time_zone_automatic",
    );
    // The zone this save started from. A zone read or adopted while it waited may be newer
    // than its answer (zone saves keep the revision), so then the server decides.
    let sentZoneGen = this.zoneGen;
    let zoneSentAt = Date.now();
    const adopt = (profile: OwnProfile) => {
      if (this.stopped) return;
      const before = { rev: this.own.rev, override: this.own.override };
      // An answer older than the revision this tab already read (another device saved after
      // it) brings back nothing, its zone and answer time included, here or in the other tabs.
      if (!this.applyProfile(profile, zoneOnly)) return;
      const savedAt = this.nextSavedAt();
      this.lastSavedAt = savedAt;
      // A zone-only answer can still carry a manual setting saved on another device meanwhile.
      if (!zoneOnly || this.manualMoved(before, profile)) {
        this.presenceSavedAt = savedAt;
        this.ownGen += 1;
      }
      if (this.zoneGen === sentZoneGen) {
        // A read in flight may find a later change from another device (see `zoneSettling`).
        if (this.ownRead) this.markZoneSettling(true);
        this.applyZone(profile);
        // Posted before the lock is released, so the next save (in any tab) answers later.
        this.post({ kind: "profile", profile, savedAt, zoneSentAt, ...(zoneOnly && { zoneOnly }) });
        return;
      }
      // Which zone landed last is not known from the order of answers: the other tabs get the
      // rest of the profile without its zone, and every tab reads the zone again.
      if (!zoneOnly) {
        const rest = { ...profile };
        delete rest.time_zone;
        delete rest.time_zone_automatic;
        this.post({ kind: "profile", profile: rest, savedAt });
      }
      this.markZoneSettling(true);
      void this.loadOwn();
      this.post({ kind: "reload" });
    };
    // A pause or resume decides the desktop app's notifications: given up after the limit, it
    // still runs for its outcome (see `settleLate`).
    const pause = "dnd_until" in body;
    const save = async () => {
      // A save that does not answer within the limit releases the lock for the other tabs.
      sentZoneGen = this.zoneGen;
      zoneSentAt = Date.now();
      try {
        if (!pause) {
          saved = await limited(abort, (limit) =>
            this.client.request<OwnProfile>("/api/users/me/profile", {
              method: "PATCH",
              body,
              signal: limit,
            }),
          );
        } else {
          const late = new AbortController();
          const cap = window.setTimeout(() => late.abort(), LATE_SAVE_MS);
          const request = this.client
            .request<OwnProfile>("/api/users/me/profile", {
              method: "PATCH",
              body,
              signal: anySignal(this.abort.signal, late.signal),
            })
            .finally(() => window.clearTimeout(cap));
          try {
            saved = await limited(abort, () => request);
          } catch (error) {
            if (error instanceof DOMException && error.name === "TimeoutError")
              this.settleLate(request, adopt);
            else late.abort();
            throw error;
          }
        }
      } catch (error) {
        // Another save landed after `base_rev`: nothing was written. Every tab shows the
        // current profile the server sent.
        const current = conflictProfile(error);
        if (!current) throw error;
        adopt(current);
        throw new ProfileConflictError(current);
      }
      adopt(saved);
    };
    // One save at a time across the tabs of the account: the server applies them in the order
    // they answer, so the latest answer is the saved value everywhere (and in the desktop app).
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    try {
      if (!locks) await save();
      else await locks.request(`zoo:profile:save:${this.userId}`, { signal: abort }, save);
    } catch (error) {
      if (error instanceof ProfileConflictError) throw error;
      // The save may have landed or not (no answer in time, a lost connection): show what the
      // server has, here and in the other tabs, so every menu and the next change start from
      // the saved value.
      if (!this.stopped) {
        void this.loadOwn();
        this.post({ kind: "reload" });
      }
      throw error;
    }
    return saved!;
  }

  /** Pause saves given up after the limit that still run. */
  private latePauses = 0;
  /**
   * After such a save failed: the read count then. Until a read started after it answers, the
   * pause shown may predate the save.
   */
  private pauseUnknownSince: number | null = null;
  /** Reads of the own profile started so far. */
  private readStarts = 0;
  private markPauseSettling() {
    const settling = this.latePauses > 0 || this.pauseUnknownSince !== null;
    if (settling !== (this.own.dndSettling === true)) this.setOwn({ dndSettling: settling });
  }
  /**
   * A pause save given up after the limit: hold until its outcome. Its answer (or a 409 with the
   * current profile) is adopted after the revision check and ends the hold; a failure holds
   * until a read started after it answers.
   */
  private settleLate(request: Promise<OwnProfile>, adopt: (profile: OwnProfile) => void) {
    this.latePauses += 1;
    const mark = this.readStarts;
    this.markPauseSettling();
    const done = (profile: OwnProfile | undefined) => {
      this.latePauses -= 1;
      if (this.stopped) return;
      if (profile) {
        adopt(profile);
        if (this.pauseUnknownSince === mark) this.pauseUnknownSince = null;
      } else {
        this.pauseUnknownSince = this.readStarts;
        void this.loadOwn();
      }
      this.markPauseSettling();
    };
    request.then(done, (error) => done(conflictProfile(error) ?? undefined));
  }

  /**
   * Saves start from a read own profile, so they carry its revision as `base_rev` (an older
   * server without revisions sends none). Without it, a save given up after the time limit that
   * landed later could be overwritten by the next one. Reads it first when unknown.
   */
  private async knowOwn() {
    if (!this.own.dndKnown) await this.loadOwn();
    if (!this.own.dndKnown) throw new Error("The own profile could not be read");
  }

  /**
   * The `base_rev` of a change made from what this tab shows (omitted while unknown). `shown`:
   * the revision the menu showed when it opened. A change saved elsewhere and read here after
   * that must end in a conflict, not be overwritten by the action chosen from the older menu.
   */
  private baseRev(shown?: number) {
    const rev = shown ?? this.own.rev;
    return rev === undefined ? {} : { base_rev: rev };
  }

  /**
   * Manual away, or back to automatic detection counted from this operation. Going back to
   * auto reports activity from this tab at once; resolves false when that report failed
   * (auto is saved either way).
   */
  async setManualAway(away: boolean, shownRev?: number): Promise<boolean> {
    await this.knowOwn();
    await this.patchOwn({ presence: away ? "away" : "auto", ...this.baseRev(shownRev) });
    if (away) return true;
    this.writeActivity(Date.now());
    return this.heartbeat("force");
  }

  /**
   * Save the own time zone. `automatic` switches the mode together with `name` (manual keeps
   * `name` until switched back); without it, `name` is a detection the server applies only in
   * automatic mode. Not ordered by revision, so no `base_rev`.
   */
  saveZone(name: string, automatic?: boolean, signal?: AbortSignal) {
    return this.patchOwn(
      automatic === undefined
        ? { time_zone: name }
        : { time_zone: name, time_zone_automatic: automatic },
      signal,
    );
  }

  /** Pause notifications until `until`, or resume them with null. `shownRev`: see `baseRev`. */
  async pauseNotifications(until: number | null, shownRev?: number) {
    await this.knowOwn();
    await this.patchOwn({
      dnd_until: until === null ? null : new Date(until).toISOString(),
      ...this.baseRev(shownRev),
    });
  }

  /** Keep `userId`'s presence fresh while the caller is mounted. */
  retain(userId: string, channelId?: string): PresenceHold {
    if (userId === this.userId) return Object.assign(() => {}, { visible: () => {} });
    const target = this.targets.get(userId);
    if (target) {
      target.refs += 1;
      target.at = Date.now();
      if (channelId) {
        const before = via(target);
        target.channels.push(channelId);
        // A newly shown shared channel: ask through it soon.
        if (via(target) !== before) this.scheduleQuery(300);
      }
    } else {
      this.targets.set(userId, {
        channels: channelId ? [channelId] : [],
        refs: 1,
        at: Date.now(),
        shown: 0,
      });
      this.scheduleQuery(300);
    }
    let released = false;
    let shown = false;
    const release = () => {
      const current = this.targets.get(userId);
      if (released || !current) return;
      released = true;
      if (shown) current.shown -= 1;
      current.refs -= 1;
      if (current.refs <= 0) {
        this.targets.delete(userId);
        this.others.delete(userId);
        return;
      }
      if (!channelId) return;
      const before = via(current);
      const index = current.channels.lastIndexOf(channelId);
      if (index >= 0) current.channels.splice(index, 1);
      if (!current.channels.includes(channelId)) current.unshared?.delete(channelId);
      // The query was asking through the channel that left: ask again through the one left.
      if (via(current) !== before) {
        this.others.delete(userId);
        this.emit();
        this.scheduleQuery(300);
      }
    };
    const visible = (now: boolean) => {
      const current = this.targets.get(userId);
      if (released || !current || now === shown) return;
      shown = now;
      current.shown += now ? 1 : -1;
      // Scrolled into view while the last query left it out (beyond the limit): ask soon.
      if (now && !this.asked.has(userId)) this.scheduleQuery(300);
    };
    return Object.assign(release, { visible });
  }

  /**
   * Plans a query `delay` ms from now (and at least MIN_QUERY_GAP_MS after the previous one),
   * moving an already planned later query earlier. `wake` (shown again, back online) may cut a
   * failure backoff short; new targets wait for it.
   */
  private scheduleQuery(delay: number, wake = false) {
    if (this.stopped || this.suspended) return;
    if (this.querying) {
      // One more query after the slow one, for all changes meanwhile.
      this.dirty = true;
      this.dirtyWake ||= wake;
      return;
    }
    if (!wake && this.backoff > 0 && this.queryTimer !== undefined) return;
    const now = Date.now();
    const at = Math.max(now + delay, this.lastQuery + MIN_QUERY_GAP_MS);
    if (this.queryTimer !== undefined) {
      if (this.queryAt <= at) return;
      window.clearTimeout(this.queryTimer);
    }
    this.queryAt = at;
    this.queryTimer = window.setTimeout(() => {
      this.queryTimer = undefined;
      void this.query();
    }, at - now);
  }

  /**
   * Gives up the query in flight without counting a failure: its answer is not shown. The
   * event that ends the pause (online, shown, resumed) queries again. `forget`: going offline
   * leaves every other user unknown, not only those of a query in flight: no lamp stays lit
   * from before the connection dropped, and coming back online reads them again.
   */
  private cancelQuery(forget: boolean) {
    const controller = this.queryAbort;
    if (forget && this.others.size) {
      this.others.clear();
      this.emit();
    }
    if (!controller) return;
    this.queryAbort = null;
    this.querying = false;
    controller.abort(CANCELLED);
  }

  private async query() {
    if (this.stopped) return;
    // Only the visible page reads others. Hidden pages keep sending heartbeats.
    if (document.hidden || this.hiddenToTray || this.targets.size === 0) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    // On-screen rows (and open profiles) first, then the most recently mounted: offscreen rows
    // of a long list do not take the places of the ones the user is looking at.
    const sorted = [...this.targets.entries()].sort(
      (a, b) => Number(b[1].shown > 0) - Number(a[1].shown > 0) || b[1].at - a[1].at,
    );
    const chosen = sorted
      .slice(0, MAX_TARGETS)
      .map(([id, target]) => [id, via(target), target] as const);
    // Targets beyond the limit stay unknown instead of growing the request.
    for (const [id] of sorted.slice(MAX_TARGETS)) this.others.delete(id);
    this.asked = new Set(chosen.map(([id]) => id));
    const controller = new AbortController();
    this.queryAbort = controller;
    this.querying = true;
    this.dirty = false;
    this.dirtyWake = false;
    this.lastQuery = Date.now();
    let next = QUERY_MS;
    let retry = false;
    try {
      const result = await limited(anySignal(this.abort.signal, controller.signal), (signal) =>
        this.client.request<{ users: { user_id: string; presence: string }[] }>(
          "/api/presence/query",
          {
            method: "POST",
            body: {
              users: chosen.map(([user_id, channel_id]) =>
                channel_id ? { user_id, channel_id } : { user_id },
              ),
            },
            signal,
          },
        ),
      );
      if (this.stopped || this.queryAbort !== controller) return;
      const seen = new Map(result.users.map((u) => [u.user_id, u.presence]));
      for (const [id, channelId, asked] of chosen) {
        const presence = seen.get(id);
        // Released while the query was in flight and registered again (the display closed and
        // reopened): that registration is newer than the query, so it waits for the next one.
        const target = this.targets.get(id) === asked ? asked : undefined;
        // Left out when asked through this channel: if another registered channel remains,
        // ask through it next (soon) instead of keeping the user unknown.
        if (presence === undefined && channelId !== undefined && target) {
          (target.unshared ??= new Map()).set(channelId, ++leftOutSeq);
          if (via(target) !== channelId && !target.unshared.has(via(target)!)) retry = true;
        } else if (channelId !== undefined) target?.unshared?.delete(channelId);
        // Released while the query was in flight, or asked through a channel that has left
        // since (another query asks through the channel left): keep it unknown.
        const current = target && (channelId === undefined || target.channels.includes(channelId));
        if (isPresence(presence) && current) this.others.set(id, presence);
        else this.others.delete(id);
      }
      this.backoff = 0;
    } catch {
      if (this.stopped || this.queryAbort !== controller) return;
      // Unknown is better than stale after a failure (including the time limit).
      for (const [id] of chosen) this.others.delete(id);
      this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff ? this.backoff * 2 : QUERY_MS);
      next = this.backoff;
    } finally {
      if (this.queryAbort === controller) {
        this.queryAbort = null;
        this.querying = false;
      }
    }
    this.emit();
    const again = (this.dirty || retry) && (this.backoff === 0 || this.dirtyWake);
    this.scheduleQuery(again ? 0 : next, this.dirtyWake);
  }
}
