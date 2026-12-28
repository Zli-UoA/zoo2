import type { ApiClient } from "../api/client";

export type Presence = "active" | "away";
export type OwnPresence = {
  /** Effective presence. Unknown until the first heartbeat or own profile. */
  presence?: Presence;
  /** Manual away lasts across devices until set back to auto. */
  override?: "auto" | "away";
  /** Notifications are paused until this time. */
  dndUntil: number | null;
  /** Status columns from the own profile, for accounts absent from the users Shape. */
  status?: { status_text?: string; status_emoji?: string; status_expires_at?: string | null };
};

/** No operation in zoo for this long makes the user away. */
export const IDLE_MS = 60 * 60_000;
/** One heartbeat keeps the user active for at most this long on the server. */
export const LEASE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
export const QUERY_MS = 30_000;
/** Extra queries for a changed set of targets wait at least this long after the previous one. */
export const MIN_QUERY_GAP_MS = 5_000;
export const MAX_TARGETS = 100;
const MAX_BACKOFF_MS = 5 * 60_000;
const ACTIVITY_WRITE_MS = 15_000;

/** Seconds left until the idle limit, or 0 when already idle. */
export function remainingSeconds(now: number, lastActivity: number | null): number {
  if (lastActivity === null) return 0;
  const left = Math.ceil((lastActivity + IDLE_MS - now) / 1000);
  return Math.max(0, Math.min(3600, left));
}

/**
 * Whether a heartbeat may be sent now. After the lease ran out (sleep, a frozen page or a
 * long network gap) only a new operation resumes sending, so waking a device alone does not
 * show the user as active.
 */
export function shouldSend(now: number, lastActivity: number | null, lastSent: number | null) {
  if (remainingSeconds(now, lastActivity) <= 0) return false;
  if (lastSent === null || now - lastSent <= LEASE_MS) return true;
  return lastActivity !== null && lastActivity > lastSent;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

type Target = { channelId?: string; refs: number; at: number };
type Listener = () => void;
type OwnProfile = {
  presence?: string;
  presence_override?: string;
  dnd_until?: string | null;
  status_text?: string;
  status_emoji?: string;
  status_expires_at?: string | null;
};

/**
 * One per signed-in account and page. Sends heartbeats for the account (one tab at a time),
 * and reads the presence of the users on screen with one shared query.
 */
export class PresenceHub {
  private own: OwnPresence = { dndUntil: null };
  private others = new Map<string, Presence>();
  private targets = new Map<string, Target>();
  private listeners = new Set<Listener>();
  private abort = new AbortController();
  private stopped = false;
  private leader = false;
  private releaseLeader: (() => void) | null = null;
  private sending = false;
  private lastSent: number | null = null;
  private lastActivityWrite = 0;
  private hiddenToTray = false;
  private heartbeatTimer: number | undefined;
  private queryTimer: number | undefined;
  private querying = false;
  private dirty = false;
  private lastQuery = 0;
  private backoff = 0;
  private cleanups: (() => void)[] = [];

  constructor(
    private client: ApiClient,
    private userId: string,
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
  private applyProfile(profile: OwnProfile) {
    this.setOwn({
      presence:
        profile.presence === "active" || profile.presence === "away" ? profile.presence : undefined,
      override: profile.presence_override === "away" ? "away" : "auto",
      dndUntil: parseTime(profile.dnd_until),
      status: {
        status_text: profile.status_text,
        status_emoji: profile.status_emoji,
        status_expires_at: profile.status_expires_at,
      },
    });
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
    // Opening zoo counts as an operation.
    this.recordActivity(true);
    for (const type of ["keydown", "pointerdown", "wheel", "touchstart"] as const)
      listen(type, () => this.recordActivity(), { passive: true, capture: true });
    listen("scroll", () => this.recordActivity(), { passive: true, capture: true });
    // Another tab's operation can resume this tab's heartbeats right away.
    listen("storage", (event) => {
      if (event.key === this.activityKey) void this.heartbeat();
    });
    listen("online", () => {
      void this.heartbeat();
      this.scheduleQuery(0);
    });
    listen("pagehide", () => this.suspend());
    listen("pageshow", () => this.resume());
    onDocument("freeze", () => this.suspend());
    onDocument("resume", () => this.resume());
    onDocument("visibilitychange", () => {
      if (!document.hidden) this.scheduleQuery(0);
    });
    this.resume();
    void this.loadOwn();
  }

  stop() {
    this.stopped = true;
    this.abort.abort();
    this.suspend();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.listeners.clear();
  }

  /** Desktop: a window closed to the tray counts as closed. */
  setHiddenToTray(hidden: boolean) {
    this.hiddenToTray = hidden;
    if (!hidden) void this.heartbeat();
  }

  private readActivity(): number | null {
    try {
      const value = Number(localStorage.getItem(this.activityKey));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private recordActivity(force = false) {
    const now = Date.now();
    if (!force && now - this.lastActivityWrite < ACTIVITY_WRITE_MS) return;
    const previous = this.readActivity();
    this.lastActivityWrite = now;
    try {
      localStorage.setItem(this.activityKey, String(now));
    } catch {
      // Private mode without storage: this tab still tracks its own operations.
    }
    this.memoryActivity = now;
    // The first operation after going idle reports activity at once.
    if (force || !shouldSend(now - 1, previous, this.lastSent)) void this.heartbeat();
  }
  private memoryActivity: number | null = null;
  private lastActivity() {
    const stored = this.readActivity();
    return stored === null ? this.memoryActivity : Math.max(stored, this.memoryActivity ?? 0);
  }

  private resume() {
    if (this.stopped || this.heartbeatTimer !== undefined) return;
    this.heartbeatTimer = window.setInterval(() => void this.heartbeat(), HEARTBEAT_MS);
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) {
      // Without Web Locks every tab sends; the server keeps the latest deadline.
      this.leader = true;
    } else if (!this.releaseLeader) {
      void locks
        .request(
          `zoo:presence:${this.userId}`,
          { signal: this.abort.signal },
          () =>
            new Promise<void>((resolve) => {
              this.leader = true;
              this.releaseLeader = () => {
                this.leader = false;
                this.releaseLeader = null;
                resolve();
              };
              void this.heartbeat();
            }),
        )
        .catch(() => {});
    }
    this.scheduleQuery(0);
  }

  private suspend() {
    window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    window.clearTimeout(this.queryTimer);
    this.queryTimer = undefined;
    // Hand the sender role to another open tab.
    this.releaseLeader?.();
  }

  private async heartbeat() {
    if (this.stopped || this.sending || !this.leader || this.hiddenToTray) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const now = Date.now();
    const activity = this.lastActivity();
    if (!shouldSend(now, activity, this.lastSent)) return;
    this.sending = true;
    try {
      const result = await this.client.request<{ presence?: string }>("/api/presence/heartbeat", {
        method: "POST",
        body: { remaining_seconds: remainingSeconds(now, activity) },
        signal: this.abort.signal,
      });
      if (this.stopped) return;
      this.lastSent = now;
      if (result.presence === "active" || result.presence === "away")
        this.setOwn({ presence: result.presence });
    } catch {
      // The server lease expires on its own; the next tick retries.
    } finally {
      this.sending = false;
    }
  }

  async loadOwn() {
    try {
      const profile = await this.client.get<OwnProfile>("/api/users/me/profile", {
        signal: this.abort.signal,
      });
      if (!this.stopped) this.applyProfile(profile);
    } catch {
      // Keep the last known values.
    }
  }

  /** Save fields of the own profile and adopt the saved result. */
  async patchOwn(body: Record<string, unknown>) {
    const profile = await this.client.request<OwnProfile>("/api/users/me/profile", {
      method: "PATCH",
      body,
      signal: this.abort.signal,
    });
    if (!this.stopped) this.applyProfile(profile);
  }

  /** Manual away, or back to automatic detection counted from this operation. */
  async setManualAway(away: boolean) {
    await this.patchOwn({ presence: away ? "away" : "auto" });
    if (!away) {
      this.recordActivity(true);
      this.lastSent = null;
      await this.heartbeat();
    }
  }

  /** Pause notifications until `until`, or resume them with null. */
  async pauseNotifications(until: number | null) {
    await this.patchOwn({ dnd_until: until === null ? null : new Date(until).toISOString() });
  }

  /** Keep `userId`'s presence fresh while the caller is mounted. */
  retain(userId: string, channelId?: string) {
    if (userId === this.userId) return () => {};
    const target = this.targets.get(userId);
    if (target) {
      target.refs += 1;
      target.at = Date.now();
      if (channelId) target.channelId = channelId;
    } else {
      this.targets.set(userId, { channelId, refs: 1, at: Date.now() });
      this.scheduleQuery(300);
    }
    return () => {
      const current = this.targets.get(userId);
      if (!current) return;
      current.refs -= 1;
      if (current.refs <= 0) {
        this.targets.delete(userId);
        this.others.delete(userId);
      }
    };
  }

  private scheduleQuery(delay: number) {
    if (this.stopped || this.queryTimer !== undefined) return;
    const wait = Math.max(delay, this.lastQuery + MIN_QUERY_GAP_MS - Date.now(), 0);
    this.queryTimer = window.setTimeout(() => {
      this.queryTimer = undefined;
      void this.query();
    }, wait);
  }

  private async query() {
    if (this.stopped) return;
    if (this.querying) {
      this.dirty = true;
      return;
    }
    // Only the visible page reads others. Hidden pages keep sending heartbeats.
    if (document.hidden || this.targets.size === 0) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const chosen = [...this.targets.entries()]
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_TARGETS);
    // Targets beyond the limit stay unknown instead of growing the request.
    for (const [id] of [...this.targets.entries()].slice(MAX_TARGETS)) this.others.delete(id);
    this.querying = true;
    this.dirty = false;
    this.lastQuery = Date.now();
    let next = QUERY_MS;
    try {
      const result = await this.client.request<{ users: { user_id: string; presence: string }[] }>(
        "/api/presence/query",
        {
          method: "POST",
          body: {
            users: chosen.map(([user_id, t]) =>
              t.channelId ? { user_id, channel_id: t.channelId } : { user_id },
            ),
          },
          signal: this.abort.signal,
        },
      );
      if (this.stopped) return;
      const seen = new Map(result.users.map((u) => [u.user_id, u.presence]));
      for (const [id] of chosen) {
        const presence = seen.get(id);
        if (presence === "active" || presence === "away") this.others.set(id, presence);
        else this.others.delete(id);
      }
      this.backoff = 0;
    } catch {
      if (this.stopped) return;
      // Unknown is better than stale after a failure.
      for (const [id] of chosen) this.others.delete(id);
      this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff ? this.backoff * 2 : QUERY_MS);
      next = this.backoff;
    } finally {
      this.querying = false;
    }
    this.emit();
    this.scheduleQuery(this.dirty ? 0 : next);
  }
}
