import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../api/client";
import { IDLE_MS, LEASE_MS, PresenceHub, remainingSeconds, shouldSend } from "./presenceHub";

describe("presence timing", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");

  it("counts down the idle limit and caps it at one hour", () => {
    expect(remainingSeconds(now, now)).toBe(3600);
    expect(remainingSeconds(now, now - (IDLE_MS - 30_000))).toBe(30);
    expect(remainingSeconds(now, now - IDLE_MS)).toBe(0);
    expect(remainingSeconds(now, null)).toBe(0);
  });

  it("sends while operations are recent and the lease is alive", () => {
    expect(shouldSend(now, now - 1000, null)).toBe(true);
    expect(shouldSend(now, now - 1000, now - 30_000)).toBe(true);
    // Idle for 60 minutes: stop until the next operation.
    expect(shouldSend(now, now - IDLE_MS, now - 30_000)).toBe(false);
  });

  it("does not resume after the lease ran out until a new operation", () => {
    const lastSent = now - LEASE_MS - 5_000;
    // Waking from sleep with an operation from before the sleep.
    expect(shouldSend(now, lastSent - 10_000, lastSent)).toBe(false);
    // The first operation after waking resumes at once.
    expect(shouldSend(now, now - 100, lastSent)).toBe(true);
    // An operation after the last send but before the sleep does not resume it either.
    expect(shouldSend(now, lastSent + 20_000, lastSent)).toBe(false);
  });
});

type Options = { method?: string; body?: Record<string, unknown>; signal?: AbortSignal };

/** A Web Locks stand-in: one holder per name, waiting requests leave on abort. */
class FakeLocks {
  held = false;
  waiting: { grant: () => void; signal?: AbortSignal }[] = [];
  request(_name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        this.held = true;
        void callback().then(() => {
          this.held = false;
          resolve();
          this.waiting.shift()?.grant();
        });
      };
      if (!this.held) return grant();
      const entry = { grant, signal: options.signal };
      this.waiting.push(entry);
      options.signal?.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((e) => e !== entry);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }
  /** Someone else (another tab) holds the lock until the returned function is called. */
  occupy() {
    let release!: () => void;
    void this.request("x", {}, () => new Promise<void>((resolve) => (release = resolve)));
    return () => release();
  }
}

function setup({ locks, storage = true }: { locks?: FakeLocks; storage?: boolean } = {}) {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const store = new Map<string, string>();
  vi.stubGlobal(
    "window",
    Object.assign(win, {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: number) => clearInterval(id),
    }),
  );
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { onLine: true, locks });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (!storage) throw new Error("denied");
      return store.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (!storage) throw new Error("denied");
      store.set(key, value);
    },
  });
  const server = {
    others: {} as Record<string, string>,
    failQuery: false,
    failBeat: false,
    profile: { presence: "active", presence_override: "auto" } as Record<string, unknown>,
    profileDelay: Promise.resolve() as Promise<unknown>,
  };
  const calls: [string, Options | undefined][] = [];
  const client = {
    get: vi.fn(async () => {
      const profile = server.profile;
      await server.profileDelay;
      return profile;
    }),
    request: vi.fn(async (path: string, options?: Options) => {
      calls.push([path, options]);
      if (path === "/api/presence/heartbeat") {
        if (server.failBeat) throw new Error("offline");
        return { presence: server.profile.presence_override === "away" ? "away" : "active" };
      }
      if (path === "/api/presence/query") {
        if (server.failQuery) throw new Error("offline");
        const users = (options?.body?.users ?? []) as { user_id: string }[];
        return {
          users: users
            .filter((u) => server.others[u.user_id])
            .map((u) => ({ user_id: u.user_id, presence: server.others[u.user_id] })),
        };
      }
      if (path === "/api/users/me/profile") {
        const presence = options?.body?.presence;
        // An expired lease reads as away until the next heartbeat.
        if (presence) server.profile = { presence: "away", presence_override: presence };
        return server.profile;
      }
      throw new Error(`unexpected ${path}`);
    }),
  };
  const hubs: PresenceHub[] = [];
  const open = (userId = "me") => {
    const hub = new PresenceHub(client as unknown as ApiClient, userId);
    hub.start();
    hubs.push(hub);
    return hub;
  };
  const count = (path: string) => calls.filter(([p]) => p === path).length;
  const queried = () =>
    (calls.filter(([p]) => p === "/api/presence/query").at(-1)?.[1]?.body?.users ?? []) as {
      user_id: string;
    }[];
  const fire = (target: EventTarget, type: string, props: Record<string, unknown> = {}) =>
    target.dispatchEvent(Object.assign(new Event(type), props));
  return { win, doc, server, calls, open, hubs, count, queried, fire, store };
}

describe("PresenceHub", () => {
  let env: ReturnType<typeof setup>;
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-29T00:00:00Z") });
  });
  afterEach(() => {
    for (const hub of env?.hubs ?? []) hub.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("queries new targets soon after the 30-second schedule was set, but not during backoff", async () => {
    env = setup();
    const hub = env.open();
    hub.retain("a");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/presence/query")).toBe(1);
    // A member list opens: the planned query 30 s later moves up to the 5-second gap.
    hub.retain("b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.count("/api/presence/query")).toBe(2);
    expect(env.queried().map((u) => u.user_id)).toEqual(["b", "a"]);

    env.server.failQuery = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/query")).toBe(3);
    // While backing off, new targets wait; coming back to the page does not.
    hub.retain("c");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.count("/api/presence/query")).toBe(3);
    env.server.failQuery = false;
    env.fire(env.doc, "visibilitychange");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/query")).toBe(4);
  });

  it("queries the 100 most recently shown users and forgets the rest", async () => {
    env = setup();
    const hub = env.open();
    for (let i = 0; i < 100; i++) {
      env.server.others[`u${i}`] = "active";
      hub.retain(`u${i}`);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hub.presenceOf("u1")).toBe("active");
    // u0 is shown again, then a 101st user: u1 is now the oldest.
    hub.retain("u0");
    await vi.advanceTimersByTimeAsync(1);
    env.server.others.u100 = "away";
    hub.retain("u100");
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = env.queried().map((u) => u.user_id);
    expect(asked).toHaveLength(100);
    expect(asked.slice(0, 2)).toEqual(["u100", "u0"]);
    expect(asked).not.toContain("u1");
    expect(hub.presenceOf("u1")).toBeUndefined();
    expect(hub.presenceOf("u100")).toBe("away");
  });

  it("sends at most one heartbeat per 30 seconds, also without storage", async () => {
    env = setup({ storage: false });
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    for (let t = 0; t < 4; t++) {
      await vi.advanceTimersByTimeAsync(15_000);
      env.fire(env.win, "keydown");
    }
    await vi.advanceTimersByTimeAsync(0);
    // Opening at 0 s, then the ticks at 30 s and 60 s.
    expect(env.count("/api/presence/heartbeat")).toBe(3);
  });

  it("does not send for another tab's operation unless the lease ran out", async () => {
    env = setup();
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    const key = "zoo:presence:activity:me";
    const operate = () => {
      const oldValue = env.store.get(key) ?? null;
      env.store.set(key, String(Date.now()));
      env.fire(env.win, "storage", { key, oldValue });
    };
    operate();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    // The PC slept past the lease: the first operation in another tab resumes at once.
    vi.setSystemTime(Date.now() + 200_000);
    operate();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(3);
  });

  it("stays stopped after a sleep that followed an operation, until the next operation", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(20_000);
    env.fire(env.win, "keydown");
    // The PC sleeps 20 s after the last send, past the lease; timers run late on waking.
    vi.setSystemTime(Date.now() + 200_000);
    const before = env.count("/api/presence/heartbeat");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(before);
    expect(hub.getOwn().presence).toBeUndefined();
    // The first operation in another tab resumes at once.
    const key = "zoo:presence:activity:me";
    const oldValue = env.store.get(key) ?? null;
    env.store.set(key, String(Date.now()));
    env.fire(env.win, "storage", { key, oldValue });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
  });

  it("shows the own presence as unknown when reports keep failing past the lease", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    env.server.failBeat = true;
    for (let t = 0; t < 6; t++) {
      await vi.advanceTimersByTimeAsync(15_000);
      env.fire(env.win, "keydown");
    }
    // Failures within the lease keep the lamp; past it the lamp goes.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn().presence).toBeUndefined();
  });

  it("switches back to auto from a tab that does not send, and reports a failed send", async () => {
    const locks = new FakeLocks();
    const releaseOther = locks.occupy();
    env = setup({ locks });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(0);
    await hub.setManualAway(true);
    expect(hub.getOwn().presence).toBe("away");
    await expect(hub.setManualAway(false)).resolves.toBe(true);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    expect(hub.getOwn()).toMatchObject({ override: "auto", presence: "active" });

    await hub.setManualAway(true);
    env.server.failBeat = true;
    await expect(hub.setManualAway(false)).resolves.toBe(false);
    expect(hub.getOwn().override).toBe("auto");
    releaseOther();
  });

  it("drops its waiting lock request while suspended", async () => {
    const locks = new FakeLocks();
    const releaseOther = locks.occupy();
    env = setup({ locks });
    env.open();
    expect(locks.waiting).toHaveLength(1);
    env.fire(env.win, "pagehide");
    expect(locks.waiting).toHaveLength(0);
    // The sender closes while this page is suspended: the lock stays free.
    releaseOther();
    await vi.advanceTimersByTimeAsync(0);
    expect(locks.held).toBe(false);
    env.fire(env.win, "pageshow");
    env.fire(env.win, "pagehide");
    env.fire(env.win, "pageshow");
    await vi.advanceTimersByTimeAsync(0);
    expect(locks.held).toBe(true);
    expect(locks.waiting).toHaveLength(0);
  });

  it("resumes at once when the desktop window is shown from the tray", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    hub.setHiddenToTray(true);
    expect(hub.getOwn().presence).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    hub.setHiddenToTray(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    expect(hub.getOwn().presence).toBe("active");
  });

  it("reports at once when shown from the tray within 30 seconds of the last send", async () => {
    env = setup();
    env.server.others.peer = "active";
    const hub = env.open();
    hub.retain("peer");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    hub.setHiddenToTray(true);
    await vi.advanceTimersByTimeAsync(5_000);
    hub.setHiddenToTray(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    expect(hub.getOwn().presence).toBe("active");
    // Closed to the tray: no reading of others either.
    const queries = env.count("/api/presence/query");
    hub.setHiddenToTray(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(env.count("/api/presence/query")).toBe(queries);
    hub.setHiddenToTray(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/query")).toBe(queries + 1);
  });

  it("reports the first operation after an hour idle even right after a send", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(20_000);
    env.fire(env.win, "keydown");
    // The tick at 60:00 sends with 20 s left; the user returns 25 s later.
    await vi.advanceTimersByTimeAsync(3_580_000);
    const before = env.count("/api/presence/heartbeat");
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ remaining_seconds: 20 });
    await vi.advanceTimersByTimeAsync(25_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ remaining_seconds: 3600 });
    expect(hub.getOwn().presence).toBe("active");
  });

  it("follows manual away set on another device and keeps a newer heartbeat over an older read", async () => {
    let finishRead!: () => void;
    env = setup();
    env.server.profile = { presence: "away", presence_override: "auto" };
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    // The profile read before the heartbeat arrives later.
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto" });
    env.server.profile = { presence: "away", presence_override: "away" };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("shows the own presence as unknown after an hour without operation, unless manually away", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000);
    expect(hub.getOwn().presence).toBe("active");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn().presence).toBeUndefined();
    await hub.setManualAway(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn().presence).toBe("away");
  });
});
