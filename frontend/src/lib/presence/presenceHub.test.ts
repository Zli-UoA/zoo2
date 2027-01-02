import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../api/client";
import {
  IDLE_MS,
  LEASE_MS,
  PresenceHub,
  REQUEST_TIMEOUT_MS,
  remainingSeconds,
  shouldSend,
} from "./presenceHub";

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

type Options = {
  method?: string;
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  beforeSend?: () => void;
};

const LEADER = "zoo:presence:me";

/** A Web Locks stand-in: one holder per name, waiting requests leave on abort. */
class FakeLocks {
  private names = new Map<string, { held: boolean; waiting: { grant: () => void }[] }>();
  private lock(name: string) {
    let lock = this.names.get(name);
    if (!lock) this.names.set(name, (lock = { held: false, waiting: [] }));
    return lock;
  }
  /** The sender role. */
  get held() {
    return this.lock(LEADER).held;
  }
  get waiting() {
    return this.lock(LEADER).waiting;
  }
  request<T>(name: string, options: { signal?: AbortSignal }, callback: () => Promise<T>) {
    const lock = this.lock(name);
    return new Promise<T>((resolve, reject) => {
      const grant = () => {
        lock.held = true;
        const done = () => {
          lock.held = false;
          lock.waiting.shift()?.grant();
        };
        void callback().then(
          (value) => {
            done();
            resolve(value);
          },
          (error) => {
            done();
            reject(error);
          },
        );
      };
      if (!lock.held) return grant();
      const entry = { grant };
      lock.waiting.push(entry);
      options.signal?.addEventListener("abort", () => {
        lock.waiting = lock.waiting.filter((e) => e !== entry);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }
  /** Someone else (another tab) holds the lock until the returned function is called. */
  occupy(name = LEADER) {
    let release!: () => void;
    void this.request(name, {}, () => new Promise<void>((resolve) => (release = resolve)));
    return () => release();
  }
}

/** BroadcastChannel between the hubs of one test; messages wait for `flush`. */
function fakeChannels() {
  const queue: (() => void)[] = [];
  const members = new Set<FakeChannel>();
  class FakeChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {
      members.add(this);
    }
    postMessage(data: unknown) {
      for (const member of members)
        if (member !== this && member.name === this.name)
          queue.push(() => member.onmessage?.({ data } as MessageEvent));
    }
    close() {
      members.delete(this);
    }
  }
  return { FakeChannel, flush: () => queue.splice(0).forEach((deliver) => deliver()) };
}

function setup({
  locks,
  storage = true,
  channels,
}: {
  locks?: FakeLocks;
  storage?: boolean;
  channels?: ReturnType<typeof fakeChannels>;
} = {}) {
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
  vi.stubGlobal("BroadcastChannel", channels?.FakeChannel);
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
    /** The heartbeat waited for the row past its lease: automatic away (absent: older server). */
    beatEffective: undefined as string | undefined,
    profile: { presence: "active", presence_override: "auto" } as Record<string, unknown>,
    profileDelay: Promise.resolve() as Promise<unknown>,
    /** Holds answers after the server handled the request; aborting the request ends it. */
    beatDelay: Promise.resolve() as Promise<unknown>,
    queryDelay: Promise.resolve() as Promise<unknown>,
    patchDelay: Promise.resolve() as Promise<unknown>,
    /** Holds a heartbeat while its token is refreshed, before it leaves. */
    authDelay: Promise.resolve() as Promise<unknown>,
    leftChannels: [] as string[],
  };
  const held = (delay: Promise<unknown>, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
      void delay.then(() => resolve());
    });
  let inFlightBeats = 0;
  let maxInFlightBeats = 0;
  const calls: [string, Options | undefined][] = [];
  const client = {
    get: vi.fn(async () => {
      const profile = server.profile;
      await server.profileDelay;
      return profile;
    }),
    request: vi.fn(async (path: string, options?: Options) => {
      if (path === "/api/presence/heartbeat") {
        await server.authDelay;
        options?.beforeSend?.();
        // Recorded as sent: the body is read as it left.
        calls.push([path, options && { ...options, body: { ...options.body } }]);
      } else {
        calls.push([path, options]);
      }
      if (path === "/api/presence/heartbeat") {
        if (server.failBeat) throw new Error("offline");
        const presence = server.profile.presence_override === "away" ? "away" : "active";
        maxInFlightBeats = Math.max(maxInFlightBeats, ++inFlightBeats);
        try {
          await held(server.beatDelay, options?.signal);
        } finally {
          inFlightBeats -= 1;
        }
        return server.beatEffective === undefined
          ? { presence }
          : { presence, effective_presence: server.beatEffective };
      }
      if (path === "/api/presence/query") {
        if (server.failQuery) throw new Error("offline");
        const users = (options?.body?.users ?? []) as { user_id: string; channel_id?: string }[];
        // Guests share a channel with the reader only through the channels still in common.
        const answer = users
          .filter((u) => server.others[u.user_id])
          .filter((u) => !u.channel_id || !server.leftChannels.includes(u.channel_id))
          .map((u) => ({ user_id: u.user_id, presence: server.others[u.user_id] }));
        await held(server.queryDelay, options?.signal);
        return { users: answer };
      }
      if (path === "/api/users/me/profile") {
        await held(server.patchDelay, options?.signal);
        if (options?.body?.dnd_until !== undefined)
          server.profile = { ...server.profile, dnd_until: options.body.dnd_until };
        if (options?.body?.time_zone !== undefined)
          server.profile = {
            ...server.profile,
            time_zone: options.body.time_zone,
            ...(options.body.time_zone_automatic !== undefined && {
              time_zone_automatic: options.body.time_zone_automatic,
            }),
          };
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
      channel_id?: string;
    }[];
  const fire = (target: EventTarget, type: string, props: Record<string, unknown> = {}) =>
    target.dispatchEvent(Object.assign(new Event(type), props));
  const maxBeats = () => maxInFlightBeats;
  return { win, doc, server, calls, open, hubs, count, queried, fire, store, maxBeats, client };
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

  it("asks the users on screen first when more than 100 are mounted", async () => {
    env = setup();
    const hub = env.open();
    const holds = [];
    for (let i = 0; i < 150; i++) {
      env.server.others[`u${i}`] = "active";
      holds.push(hub.retain(`u${i}`));
      await vi.advanceTimersByTimeAsync(1);
    }
    // Only the first rows of a long list are on screen; they were mounted first (oldest).
    for (let i = 0; i < 10; i++) holds[i]!.visible(true);
    await vi.advanceTimersByTimeAsync(6_000);
    let asked = env.queried().map((u) => u.user_id);
    expect(asked).toHaveLength(100);
    for (let i = 0; i < 10; i++) expect(asked).toContain(`u${i}`);
    expect(hub.presenceOf("u0")).toBe("active");
    const before = env.count("/api/presence/query");

    // Scrolling: u20 comes into view, left out of the last query; it is asked soon.
    expect(asked).not.toContain("u20");
    holds[20]!.visible(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(env.count("/api/presence/query")).toBe(before + 1);
    asked = env.queried().map((u) => u.user_id);
    expect(asked).toContain("u20");
    expect(hub.presenceOf("u20")).toBe("active");

    // A row already asked coming into view does not query again before the schedule.
    holds[149]!.visible(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.count("/api/presence/query")).toBe(before + 1);

    // Another retainer of the same user still on screen keeps it first after one leaves.
    const second = hub.retain("u20");
    second.visible(true);
    holds[20]!.visible(false);
    for (let i = 0; i < 10; i++) holds[i]!.visible(false);
    await vi.advanceTimersByTimeAsync(30_000);
    asked = env.queried().map((u) => u.user_id);
    expect(asked.slice(0, 2).sort()).toEqual(["u149", "u20"]);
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

  it("reports the first operation after the lease ran out, even within 15 seconds of the last", async () => {
    env = setup();
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // The sends at 30, 60 and 90 s fail; an operation at 85 s is written within the lease.
    env.server.failBeat = true;
    await vi.advanceTimersByTimeAsync(85_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(7_000);
    const failed = env.count("/api/presence/heartbeat");
    // Back at 92 s. The operation at 95 s is the first after the lease ran out: it is sent at
    // once, and the periodic sends go on after it.
    env.server.failBeat = false;
    await vi.advanceTimersByTimeAsync(3_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(failed + 1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(failed + 2);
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

  it("does not show the own lamp from an answer that arrives after closing to the tray", async () => {
    env = setup();
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    hub.setHiddenToTray(true);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBeUndefined();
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

  it("reads again after the first read when the Shape showed a newer revision meanwhile", async () => {
    env = setup();
    let finishRead!: () => void;
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const hub = env.open();
    // Another device saved revision 2 while the first read (of revision 1) was on its way.
    hub.noteRevision(2);
    env.server.profileDelay = Promise.resolve();
    env.server.profile = {
      presence: "active",
      presence_override: "auto",
      dnd_until: "2099-01-01T00:00:00Z",
      profile_rev: 2,
    };
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(hub.getOwn()).toMatchObject({ rev: 2, dndUntil: Date.parse("2099-01-01T00:00:00Z") });
    // Seen and read: nothing more.
    hub.noteRevision(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
  });

  it("gives up a hanging own profile read after the time limit and goes on to the next one", async () => {
    env = setup();
    env.server.profileDelay = new Promise(() => {});
    const hub = env.open();
    // A read asked for while the first hangs (a save whose outcome is unknown, say).
    const asked = hub.loadOwn();
    env.server.profileDelay = Promise.resolve();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 4 };
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await asked;
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(hub.getOwn()).toMatchObject({ rev: 4, dndKnown: true });
  });

  it("shows a lease that ran out while the heartbeat waited as away, not as manual away", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    env.server.beatEffective = "away";
    // A tab of an older version reads only `presence`, as manual away.
    const older: { presence?: string | null; effective_presence?: string }[] = [];
    const oldTab = new channels.FakeChannel("zoo:presence:own:me");
    oldTab.onmessage = (event) => {
      if (event.data.kind === "presence") older.push(event.data);
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    for (const hub of [a, b])
      expect(hub.getOwn()).toMatchObject({ presence: "away", override: "auto" });
    expect(older).toEqual([
      expect.objectContaining({ presence: "active", effective_presence: "away" }),
    ]);
    // Manual away still comes from `presence`.
    env.server.beatEffective = undefined;
    env.server.profile = { presence: "away", presence_override: "away" };
    await vi.advanceTimersByTimeAsync(30_000);
    channels.flush();
    for (const hub of [a, b])
      expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("does not light the own lamp from another tab's heartbeat delivered past the lease", async () => {
    const locks = new FakeLocks();
    const releaseOther = locks.occupy();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    env.server.profile = { presence: "away", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const otherTab = new channels.FakeChannel("zoo:presence:own:me");
    const cleared: unknown[] = [];
    const listener = new channels.FakeChannel("zoo:presence:own:me");
    listener.onmessage = (event) => {
      if (event.data?.presence === null) cleared.push(event.data);
    };
    // Accepted in time but delivered late (this tab was frozen): the user may have left since.
    otherTab.postMessage({
      kind: "presence",
      presence: "active",
      sentAt: Date.now() - LEASE_MS - 1,
    });
    channels.flush();
    expect(hub.getOwn().presence).toBeUndefined();
    // Only this tab's lamp goes unknown: the other tabs are not told.
    expect(cleared).toEqual([]);
    // A heartbeat delivered in time lights it.
    otherTab.postMessage({ kind: "presence", presence: "active", sentAt: Date.now() });
    channels.flush();
    expect(hub.getOwn().presence).toBe("active");
    // A late one after it, while a send within the lease is known, changes nothing.
    otherTab.postMessage({ kind: "presence", presence: "away", sentAt: Date.now() - LEASE_MS - 1 });
    channels.flush();
    expect(hub.getOwn().presence).toBe("active");
    releaseOther();
  });

  it("reads the lamp and the manual setting from a tab that sends the effective presence", async () => {
    const locks = new FakeLocks();
    const releaseOther = locks.occupy();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    // A tab of b3612db0 sent `presence` as the lamp and `override` as the manual setting: its
    // heartbeat ran out while it waited for the row lock (automatic away).
    const olderTab = new channels.FakeChannel("zoo:presence:own:me");
    olderTab.postMessage({
      kind: "presence",
      presence: "away",
      override: "auto",
      sentAt: Date.now(),
    });
    channels.flush();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "auto" });
    olderTab.postMessage({
      kind: "presence",
      presence: "away",
      override: "away",
      sentAt: Date.now(),
    });
    channels.flush();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
    releaseOther();
  });

  it("reads the own settings again after a failed first read: on a newer revision and online", async () => {
    env = setup();
    let failRead = true;
    env.client.get.mockImplementation(async () => {
      if (failRead) throw new Error("offline");
      return env.server.profile;
    });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(1);
    expect(hub.getOwn().dndKnown).toBeFalsy();
    // A newer Shape revision reads again once, even without a known revision.
    hub.noteRevision(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    hub.noteRevision(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    // Coming back online reads again while still unknown.
    failRead = false;
    env.server.profile = {
      ...env.server.profile,
      dnd_until: "2099-01-01T00:00:00Z",
      profile_rev: 3,
    };
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(3);
    expect(hub.getOwn()).toMatchObject({
      dndKnown: true,
      dndUntil: Date.parse("2099-01-01T00:00:00Z"),
    });
    // Known: opening the menu reads nothing more.
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(3);
  });

  it("reads the own profile before a change, so the change carries its revision", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 3 };
    let failRead = true;
    env.client.get.mockImplementation(async () => {
      if (failRead) throw new Error("offline");
      return env.server.profile;
    });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().dndKnown).toBeFalsy();
    // Still unreadable: the change is not sent without a revision.
    await expect(hub.pauseNotifications(null)).rejects.toThrow();
    expect(env.count("/api/users/me/profile")).toBe(0);
    failRead = false;
    await hub.pauseNotifications(null);
    const patch = env.calls.find(([path]) => path === "/api/users/me/profile");
    expect(patch?.[1]?.body).toMatchObject({ dnd_until: null, base_rev: 3 });
  });

  it("keeps the manual setting a newer heartbeat confirmed over an older read", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    // A read while manually away answers late; another device switched back to auto meanwhile
    // and the next heartbeat answered active.
    let finishRead!: () => void;
    env.server.profile = { presence: "away", presence_override: "away" };
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    void hub.loadOwn();
    env.server.profile = { presence: "active", presence_override: "auto" };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto" });
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto" });
  });

  it("shows manual away from a newer read even after a heartbeat answered while it was in flight", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto", rev: 1 });
    const auto = env.server.profile;
    // A read is served after another device set manual away (revision 2); its answer waits.
    // A heartbeat handled before that save answers automatic active meanwhile.
    // (Within the read's 15-second limit: the heartbeat is due 10 seconds after it starts.)
    await vi.advanceTimersByTimeAsync(20_000);
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    env.server.profile = { presence: "away", presence_override: "away", profile_rev: 2 };
    void hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    env.server.profile = auto;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away", rev: 2 });

    // A newer read with the same (automatic) setting keeps the heartbeat's lamp: its away is
    // the lease it saw run out, older than the heartbeat.
    await hub.setManualAway(false);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto" });
    await vi.advanceTimersByTimeAsync(20_000);
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    env.server.profile = { presence: "away", presence_override: "auto", profile_rev: 4 };
    void hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 4 };
    const beats = env.count("/api/presence/heartbeat");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.count("/api/presence/heartbeat")).toBe(beats + 1);
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto", rev: 4 });
  });

  it("keeps both the manual setting and the lamp of a heartbeat over a same-revision read", async () => {
    env = setup();
    env.server.profile = { presence: "away", presence_override: "away", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away", rev: 1 });
    // Manually away, a read of revision 1 starts (within its 15-second limit of the next
    // heartbeat). Another device goes back to automatic; the heartbeat answers active.
    await vi.advanceTimersByTimeAsync(20_000);
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto" });
    // The read (revision 1, manual away) answers: neither the setting nor the lamp go back.
    finishRead();
    await read;
    expect(hub.getOwn()).toMatchObject({ presence: "active", override: "auto", rev: 1 });
  });

  it("reads the own profile again for a newer revision saved elsewhere, once per revision", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(1);
    // The same or an older revision (this tab's own save) reads nothing.
    hub.noteRevision(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(1);
    // Another device pauses notifications: the Shape shows revision 2.
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    env.server.profile = {
      presence: "active",
      presence_override: "auto",
      dnd_until: "2099-01-01T00:00:00Z",
      profile_rev: 2,
    };
    hub.noteRevision(2);
    hub.noteRevision(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    // The same revision noted again while reading is read only once.
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(hub.getOwn()).toMatchObject({ rev: 2, dndUntil: Date.parse("2099-01-01T00:00:00Z") });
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
  it("does not let an answer after its short extension undo an automatic away read meanwhile", async () => {
    env = setup();
    const hub = env.open();
    const beats = () => env.calls.filter(([path]) => path === "/api/presence/heartbeat");
    // The last operation is 35 seconds in (operations are written at most every 15 seconds), so
    // the heartbeat 30 seconds after the hour asks for the 5 seconds left.
    await vi.advanceTimersByTimeAsync(35_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(IDLE_MS - 6_000);
    // That heartbeat answers 8 seconds after it was sent.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const before = beats().length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(beats()).toHaveLength(before + 1);
    expect(beats().at(-1)?.[1]?.body).toEqual({ remaining_seconds: 5 });
    // The user acts right after; the 5 seconds run out on the server, and a read of the own
    // profile shows the automatic away.
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(6_000);
    env.server.profile = { presence: "away", presence_override: "auto" };
    await hub.loadOwn();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "auto" });
    await vi.advanceTimersByTimeAsync(2_000);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "auto" });
  });

  it("keeps the lamp unknown when a read from before a lapsed lease answers after it", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    // A heartbeat and a read of the own profile (active) are both in flight when the device
    // sleeps past the lease; on waking the heartbeat's answer comes first, then the read's.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + LEASE_MS + 5_000);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBeUndefined();
    finishRead();
    await read;
    expect(hub.getOwn().presence).toBeUndefined();
  });

  it("keeps the own lamp unknown when a read from before the lamp was cleared answers after it", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    // Closed to the tray while a read of the own profile (active) is in flight.
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    let read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    hub.setHiddenToTray(true);
    expect(hub.getOwn().presence).toBeUndefined();
    finishRead();
    await read;
    expect(hub.getOwn().presence).toBeUndefined();
    // Its other settings are still adopted.
    expect(hub.getOwn().dndKnown).toBe(true);

    // Shown again; then reports fail past the lease while another read is in flight.
    hub.setHiddenToTray(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    read = hub.loadOwn();
    env.server.failBeat = true;
    for (let t = 0; t < 8; t++) {
      await vi.advanceTimersByTimeAsync(15_000);
      env.fire(env.win, "keydown");
    }
    expect(hub.getOwn().presence).toBeUndefined();
    finishRead();
    await read;
    expect(hub.getOwn().presence).toBeUndefined();

    // Manually away (shown as away) when the tab closes to the tray; a read started before that
    // answers that another device went back to automatic: unknown, not away nor its active.
    env.server.failBeat = false;
    env.server.profile = { presence: "away", presence_override: "away" };
    await hub.setManualAway(true);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    env.server.profile = { presence: "active", presence_override: "auto" };
    read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    hub.setHiddenToTray(true);
    expect(hub.getOwn().presence).toBe("away");
    finishRead();
    await read;
    expect(hub.getOwn()).toMatchObject({ presence: undefined, override: "auto" });
  });

  it("does not let a late heartbeat answer make a read in flight drop the away it found", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(35_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(IDLE_MS - 6_000);
    // The heartbeat asking for the last 5 seconds answers 8 seconds after it was sent.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(1_000);
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(6_000);
    // A read of the own profile starts after the 5 seconds and finds the automatic away, but
    // its answer comes after the heartbeat's.
    let finishRead!: () => void;
    env.server.profile = { presence: "away", presence_override: "auto" };
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(2_000);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    finishRead();
    await read;
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "auto" });
  });

  it("does not count scrolling by new messages as an operation", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000);
    expect(hub.getOwn().presence).toBe("active");
    // New messages keep scrolling the open conversation for a minute.
    for (let i = 0; i < 10; i++) {
      env.fire(env.win, "scroll");
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(hub.getOwn().presence).toBeUndefined();
  });

  it("keeps manual away saved in this tab over another tab's older heartbeat answer", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const sender = env.open();
    const tab = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // The sender's next heartbeat is handled before the save but answers after it.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await tab.setManualAway(true);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    // The sender shows its answer until the save reaches it.
    expect(sender.getOwn().override).toBe("auto");
    channels.flush();
    expect(tab.getOwn()).toMatchObject({ override: "away", presence: "away" });
    expect(sender.getOwn()).toMatchObject({ override: "away", presence: "away" });
  });

  it("sends 'set active' from another tab only after the sender's request in flight", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    env.open();
    const tab = env.open();
    await vi.advanceTimersByTimeAsync(0);
    await tab.setManualAway(true);
    channels.flush();
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    const before = env.count("/api/presence/heartbeat");
    const reported = tab.setManualAway(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before);
    answer();
    await expect(reported).resolves.toBe(true);
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
    expect(env.maxBeats()).toBe(1);
    expect(tab.getOwn()).toMatchObject({ override: "auto", presence: "active" });
  });

  it("asks about a guest through a channel still shown, and drops answers through one that left", async () => {
    env = setup();
    env.server.others.guest = "active";
    const hub = env.open();
    hub.retain("guest", "dm");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    const releaseTalk = hub.retain("guest", "talk");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "talk" }]);
    // Leaving the conversation while the DM stays on screen.
    env.server.leftChannels.push("talk");
    releaseTalk();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    expect(hub.presenceOf("guest")).toBe("active");

    // A conversation shown and left again while its query is in flight.
    const releaseOther = hub.retain("guest", "other");
    let answer!: () => void;
    env.server.queryDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "other" }]);
    releaseOther();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.presenceOf("guest")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    expect(hub.presenceOf("guest")).toBe("active");
  });

  it("does not show an answer from before the display closed on the display reopened meanwhile", async () => {
    env = setup();
    env.server.others.guest = "active";
    const hub = env.open();
    let answer!: () => void;
    env.server.queryDelay = new Promise<void>((resolve) => (answer = resolve));
    const release = hub.retain("guest", "dm");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    // The conversation closes and opens again on the same channel while the query waits.
    release();
    hub.retain("guest", "dm");
    env.server.others.guest = "away";
    env.server.queryDelay = Promise.resolve();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.presenceOf("guest")).toBeUndefined();
    // The next query, started after it reopened, shows it.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hub.presenceOf("guest")).toBe("away");
  });

  it("asks through another shown channel when the newest one no longer shares the user", async () => {
    env = setup();
    env.server.others.guest = "active";
    const hub = env.open();
    hub.retain("guest", "dm");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hub.presenceOf("guest")).toBe("active");
    // An old message of the user in a channel they left is shown after the DM.
    env.server.leftChannels.push("old");
    hub.retain("guest", "old");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "old" }]);
    expect(hub.presenceOf("guest")).toBeUndefined();
    // The next query (after the 5-second gap) asks through the DM still shared.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    expect(hub.presenceOf("guest")).toBe("active");
    // And keeps asking through it.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "dm" }]);
    expect(hub.presenceOf("guest")).toBe("active");
  });

  it("finds a channel shared again after every shown channel left the guest out", async () => {
    env = setup();
    env.server.others.guest = "active";
    const hub = env.open();
    hub.retain("guest", "a");
    hub.retain("guest", "b");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hub.presenceOf("guest")).toBe("active");
    // The guest leaves both channels; their DMs stay registered.
    env.server.leftChannels.push("a", "b");
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.presenceOf("guest")).toBeUndefined();
    // The guest rejoins the older one: the regular queries go round both and find it.
    env.server.leftChannels.splice(env.server.leftChannels.indexOf("a"), 1);
    const asked: (string | undefined)[] = [];
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      asked.push(...env.queried().map((u) => u.channel_id));
    }
    expect(asked).toContain("a");
    expect(hub.presenceOf("guest")).toBe("active");
    // And keeps asking through it.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.queried()).toEqual([{ user_id: "guest", channel_id: "a" }]);
    expect(hub.presenceOf("guest")).toBe("active");
  });

  it("does not show the own lamp from a read answered while closed to the tray", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", dnd_until: null };
    const hub = new PresenceHub(env.client as never, "me");
    env.hubs.push(hub);
    // The desktop app opens in the tray: the state is set before the hub starts.
    hub.setHiddenToTray(true);
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(0);
    expect(hub.getOwn()).toMatchObject({ presence: undefined, dndKnown: true });
    // Manual away still shows away.
    env.server.profile = { presence: "away", presence_override: "away" };
    await hub.loadOwn();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("counts another tab's heartbeat as newer than a read in flight here", async () => {
    const locks = new FakeLocks();
    const releaseOther = locks.occupy();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(0);
    // A read finds the automatic away (the lease ran out); its answer waits.
    let finishRead!: () => void;
    env.server.profile = { presence: "away", presence_override: "auto" };
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    const read = hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    // Meanwhile the sending tab's heartbeat is accepted and reported here.
    const other = new channels.FakeChannel("zoo:presence:own:me");
    other.postMessage({ kind: "presence", presence: "active", sentAt: Date.now() });
    channels.flush();
    expect(hub.getOwn().presence).toBe("active");
    finishRead();
    await read;
    expect(hub.getOwn().presence).toBe("active");
    releaseOther();
  });

  it("reads a newer revision again after its read failed, on coming back online or opening the menu", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ rev: 1, dndKnown: true });
    const reads = () => env.client.get.mock.calls.length;
    const before = reads();
    // Another device pauses notifications (revision 2); its read fails.
    env.client.get.mockRejectedValueOnce(new Error("offline"));
    hub.noteRevision(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 1);
    expect(hub.getOwn().rev).toBe(1);
    const until = new Date(Date.now() + 3600_000).toISOString();
    env.server.profile = { ...env.server.profile, dnd_until: until, profile_rev: 2 };
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 2);
    expect(hub.getOwn()).toMatchObject({ rev: 2, dndUntil: Date.parse(until) });
    // Known and read: nothing more to retry.
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 2);
  });

  it("reads the own settings again on opening the menu or coming online while the Shape has no own row", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ rev: 1, dndKnown: true });
    const reads = () => env.client.get.mock.calls.length;
    const before = reads();
    // A user without channels has no own row in the users Shape, so no revision reaches the
    // hub when another device pauses notifications (revision 2).
    const until = new Date(Date.now() + 3600_000).toISOString();
    env.server.profile = { ...env.server.profile, dnd_until: until, profile_rev: 2 };
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 1);
    expect(hub.getOwn()).toMatchObject({ rev: 2, dndUntil: Date.parse(until) });
    env.server.profile = { ...env.server.profile, dnd_until: null, profile_rev: 3 };
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ rev: 3, dndUntil: null });
    // Once the Shape carries the own row, its revisions start the reads instead.
    hub.noteRevision(3);
    const after = reads();
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(after);
  });

  it("reads the own settings again on opening the menu or coming online after the own row left the Shape", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    hub.noteRevision(1);
    const reads = () => env.client.get.mock.calls.length;
    const before = reads();
    // With the own row in the Shape, the revisions start the reads: the menu reads nothing.
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before);
    // The user leaves their last channel: the own row leaves the Shape. Another device then
    // pauses notifications (revision 2), which no Shape revision tells of.
    hub.noteRevision(undefined);
    const until = new Date(Date.now() + 3600_000).toISOString();
    env.server.profile = { ...env.server.profile, dnd_until: until, profile_rev: 2 };
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 1);
    expect(hub.getOwn()).toMatchObject({ rev: 2, dndUntil: Date.parse(until) });
    env.server.profile = { ...env.server.profile, dnd_until: null, profile_rev: 3 };
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ rev: 3, dndUntil: null });
  });

  it("does not let a heartbeat sent before a newer manual away undo it", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    // A heartbeat (automatic, active) is in flight when another device sets manual away
    // (revision 2) and a read here shows it.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    env.server.profile = { presence: "away", presence_override: "away", profile_rev: 2 };
    await hub.loadOwn();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away", rev: 2 });
    // The heartbeat answered from before the change (its answer was computed then).
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 2 };
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("does not let a heartbeat sent before the first read undo the manual away it found", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    // The heartbeat at start answers from the automatic setting after the first read, which
    // shows manual away set on another device meanwhile (revision 2).
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    env.client.get.mockImplementationOnce(async () => ({
      presence: "away",
      presence_override: "away",
      profile_rev: 2,
    }));
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away", rev: 2 });
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("holds the own settings as unconfirmed from going offline until a read started after it answers", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ rev: 1, dndKnown: true });
    expect(hub.getOwn().reconnectUnconfirmed).toBeFalsy();
    const reads = () => env.client.get.mock.calls.length;
    // A read started before going offline answers after it: it does not confirm this connection.
    let answer!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answer = resolve));
    hub.noteRevision(1);
    void hub.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    const before = reads();
    env.fire(env.win, "offline");
    expect(hub.getOwn().reconnectUnconfirmed).toBe(true);
    // Another device pauses notifications meanwhile.
    const until = new Date(Date.now() + 3600_000).toISOString();
    env.server.profile = { ...env.server.profile, dnd_until: until, profile_rev: 2 };
    answer();
    env.server.profileDelay = Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().reconnectUnconfirmed).toBe(true);
    // Back online: the settings looked fresh, but they are read once, and that read confirms.
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 1);
    expect(hub.getOwn()).toMatchObject({
      rev: 2,
      dndUntil: Date.parse(until),
      reconnectUnconfirmed: false,
    });
    // Confirmed: coming online again without going offline reads nothing more.
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(before + 1);
  });

  it("keeps reading the own settings after coming back online until a read confirms them", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const reads = () => env.client.get.mock.calls.length;
    env.fire(env.win, "offline");
    // Back online, but the server does not answer yet: the read fails.
    env.client.get.mockRejectedValue(new Error("down"));
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(0);
    const failed = reads();
    expect(hub.getOwn().reconnectUnconfirmed).toBe(true);
    // Still down 30 s later: read again, still unconfirmed.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads()).toBe(failed + 1);
    expect(hub.getOwn().reconnectUnconfirmed).toBe(true);
    // The server answers the next read: confirmed, and no more reads after that.
    env.client.get.mockImplementation(async () => env.server.profile);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn().reconnectUnconfirmed).toBe(false);
    const settled = reads();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads()).toBe(settled);
  });

  it("reads the own settings once more when back online during a read that then fails", async () => {
    env = setup();
    // The first read started offline and fails only after the connection came back.
    let fail!: () => void;
    env.client.get.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error("offline")))) as never,
    );
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(1);
    env.fire(env.win, "online");
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(hub.getOwn().dndKnown).toBe(true);
  });

  it("gives up a query on going offline or hidden and reads again when back", async () => {
    env = setup();
    env.server.others.peer = "active";
    const hub = env.open();
    // The connection drops while the query waits for its answer.
    env.server.queryDelay = new Promise(() => {});
    hub.retain("peer");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/presence/query")).toBe(1);
    const nav = navigator as { onLine: boolean };
    nav.onLine = false;
    env.fire(env.win, "offline");
    env.server.queryDelay = Promise.resolve();
    nav.onLine = true;
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.count("/api/presence/query")).toBe(2);
    expect(hub.presenceOf("peer")).toBe("active");

    // An answer read before the page was hidden is not shown when it comes back.
    let answer!: () => void;
    env.server.queryDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/query")).toBe(3);
    env.server.others.peer = "away";
    env.doc.hidden = true;
    env.fire(env.doc, "visibilitychange");
    answer();
    env.server.queryDelay = Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.presenceOf("peer")).toBe("active");
    env.doc.hidden = false;
    env.fire(env.doc, "visibilitychange");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.count("/api/presence/query")).toBe(4);
    expect(hub.presenceOf("peer")).toBe("away");
  });

  it("forgets the others' presence on going offline between queries and reads it when back", async () => {
    env = setup();
    env.server.others.peer = "active";
    const hub = env.open();
    hub.retain("peer");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hub.presenceOf("peer")).toBe("active");
    // No query is in flight when the connection drops: the lamp still goes.
    const nav = navigator as { onLine: boolean };
    nav.onLine = false;
    env.fire(env.win, "offline");
    expect(hub.presenceOf("peer")).toBeUndefined();
    // Nothing is asked while offline, even when the interval comes round.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/query")).toBe(1);
    expect(hub.presenceOf("peer")).toBeUndefined();
    env.server.others.peer = "away";
    nav.onLine = true;
    env.fire(env.win, "online");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(env.count("/api/presence/query")).toBe(2);
    expect(hub.presenceOf("peer")).toBe("away");
  });

  it("gives up a query that does not answer within the time limit", async () => {
    env = setup();
    env.server.others.peer = "active";
    const hub = env.open();
    env.server.queryDelay = new Promise(() => {});
    hub.retain("peer");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/presence/query")).toBe(1);
    env.server.queryDelay = Promise.resolve();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    // Counted as a failure: read again after the backoff.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/query")).toBe(2);
    expect(hub.presenceOf("peer")).toBe("active");
  });
  it("drops a heartbeat waiting for another tab's send when the page pauses", async () => {
    const locks = new FakeLocks();
    env = setup({ locks });
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // Another tab's "set active" is in flight when the periodic send comes due.
    const releaseSend = locks.occupy("zoo:presence:send:me");
    await vi.advanceTimersByTimeAsync(30_000);
    env.fire(env.win, "pagehide");
    releaseSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
  });

  it("does not send again within 30 seconds of a send another tab made while it waited", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    const other = new channels.FakeChannel("zoo:presence:own:me");
    const releaseSend = locks.occupy("zoo:presence:send:me");
    await vi.advanceTimersByTimeAsync(30_000);
    // The other tab's request is accepted while the periodic send waits for the lock.
    other.postMessage({ kind: "presence", presence: "active", sentAt: Date.now() });
    channels.flush();
    releaseSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
  });

  it("counts the next periodic send from when the send left, after waiting for another tab's", async () => {
    const locks = new FakeLocks();
    env = setup({ locks });
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // Another tab's "set active" holds the send lock from 25 s to 40 s; the tick at 30 s waits.
    await vi.advanceTimersByTimeAsync(25_000);
    env.fire(env.win, "keydown");
    const releaseSend = locks.occupy("zoo:presence:send:me");
    await vi.advanceTimersByTimeAsync(15_000);
    releaseSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    // The next one leaves 30 s after that send (70 s), not 30 s after it was planned.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/presence/heartbeat")).toBe(3);
  });

  it("counts the next periodic send from when the send left, after waiting for the token", async () => {
    env = setup();
    env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // The tick at 30 s waits 5 s for a token refresh and leaves at 35 s.
    let authorize!: () => void;
    env.server.authDelay = new Promise<void>((resolve) => (authorize = resolve));
    await vi.advanceTimersByTimeAsync(35_000);
    authorize();
    env.server.authDelay = Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    // The next one leaves 30 s after that (65 s), not skipped at 60 s and sent at 90 s.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/presence/heartbeat")).toBe(3);
  });

  it("decides the time left after waiting for the token, and does not send once it ran out", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(20_000);
    env.fire(env.win, "keydown");
    // The tick at 60:00 (20 s left) waits for a token refresh; the clock moves 10 s meanwhile.
    await vi.advanceTimersByTimeAsync(3_579_000);
    let authorize!: () => void;
    env.server.authDelay = new Promise<void>((resolve) => (authorize = resolve));
    await vi.advanceTimersByTimeAsync(1_000);
    const before = env.count("/api/presence/heartbeat");
    vi.setSystemTime(Date.now() + 10_000);
    authorize();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ remaining_seconds: 10 });
    expect(hub.getOwn().presence).toBe("active");
    // The user returns; that send waits for a token past the idle limit of the operation
    // before (a sleep): it is not sent, and the lamp goes unknown.
    env.fire(env.win, "keydown");
    await vi.advanceTimersByTimeAsync(0);
    const resumed = env.count("/api/presence/heartbeat");
    env.server.authDelay = new Promise<void>((resolve) => (authorize = resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(Date.now() + 3_600_000);
    authorize();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(resumed);
    expect(hub.getOwn().presence).toBeUndefined();
  });

  it("reports again after the send in flight when an operation asked for an immediate send", async () => {
    env = setup();
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(20_000);
    env.fire(env.win, "keydown");
    // The tick at 60:00 sends with 20 s left and is still in flight when the window is shown
    // again from the tray (an operation that asks for an immediate send).
    await vi.advanceTimersByTimeAsync(3_579_000);
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(1_000);
    const before = env.count("/api/presence/heartbeat");
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ remaining_seconds: 20 });
    await vi.advanceTimersByTimeAsync(3_000);
    hub.setHiddenToTray(true);
    hub.setHiddenToTray(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before);
    env.server.beatDelay = Promise.resolve();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    // Sent once the one in flight settled, with the full extension, before the next tick.
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ remaining_seconds: 3600 });
    expect(hub.getOwn().presence).toBe("active");
  });

  it("reports again for an immediate send asked for after the send in flight left", async () => {
    const locks = new FakeLocks();
    env = setup({ locks });
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // The tick at 30 s waits for another tab's send; shown from the tray meanwhile (31 s).
    const releaseSend = locks.occupy("zoo:presence:send:me");
    await vi.advanceTimersByTimeAsync(31_000);
    hub.setHiddenToTray(true);
    hub.setHiddenToTray(false);
    // It leaves at 35 s and is in flight when the window is shown again at 36 s.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    await vi.advanceTimersByTimeAsync(4_000);
    releaseSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    hub.setHiddenToTray(true);
    hub.setHiddenToTray(false);
    env.server.beatDelay = Promise.resolve();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    // The request at 36 s came after that send left: it is reported once more.
    expect(env.count("/api/presence/heartbeat")).toBe(3);
  });

  it("does not let another tab's heartbeat sent before a read found a newer manual away undo it", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const other = new channels.FakeChannel("zoo:presence:own:me");
    // Another tab's heartbeat leaves; then another device sets manual away (revision 2) and a
    // read here shows it before that heartbeat's answer arrives.
    const sentAt = Date.now();
    await vi.advanceTimersByTimeAsync(1_000);
    env.server.profile = { presence: "away", presence_override: "away", profile_rev: 2 };
    await hub.loadOwn();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away", rev: 2 });
    other.postMessage({ kind: "presence", presence: "active", sentAt });
    channels.flush();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
    // A heartbeat sent after the read is applied.
    other.postMessage({ kind: "presence", presence: "away", sentAt: Date.now() + 1 });
    channels.flush();
    expect(hub.getOwn()).toMatchObject({ presence: "away", override: "away" });
  });

  it("does not show active from a success answered after the lease ran out", async () => {
    env = setup();
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // The PC sleeps with the request in flight; the success comes after waking.
    vi.setSystemTime(Date.now() + 200_000);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBeUndefined();
    // Sending waits for the next operation.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
  });
  it("holds the pause as unsettled while a save given up after the limit still runs", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ dndUntil: null, rev: 1 });
    let land!: () => void;
    env.server.patchDelay = new Promise<void>((resolve) => (land = resolve));
    const until = Date.now() + 30 * 60_000;
    const saving = hub.pauseNotifications(until).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    // The menu stops waiting, but the request still runs: the pause is unsettled.
    expect(await saving).toBeInstanceOf(DOMException);
    expect(hub.getOwn().dndSettling).toBe(true);
    // The read after giving up answers before the save lands: its old setting does not end
    // the hold.
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(hub.getOwn()).toMatchObject({ dndUntil: null, dndSettling: true });
    // The late answer is adopted and ends the hold.
    env.server.profile = { ...env.server.profile, profile_rev: 2 };
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ dndUntil: until, rev: 2, dndSettling: false });
  });

  it("holds the pause as unsettled after a late save failed, until a later read answers", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    env.server.patchDelay = new Promise(() => {});
    void hub.pauseNotifications(Date.now() + 30 * 60_000).catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    expect(hub.getOwn().dndSettling).toBe(true);
    // A read started after the late request failed confirms the setting.
    let finishRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (finishRead = resolve));
    // The late request gives up 2 minutes after it was sent.
    await vi.advanceTimersByTimeAsync(105_000);
    expect(env.client.get).toHaveBeenCalledTimes(3);
    expect(hub.getOwn().dndSettling).toBe(true);
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn()).toMatchObject({ dndUntil: null, dndSettling: false });
  });

  it("keeps reading the own settings while a failed pause save holds, until a read answers", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    env.server.patchDelay = new Promise(() => {});
    void hub.pauseNotifications(Date.now() + 30 * 60_000).catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    // The server is down: the late save and the read after it both fail, and the browser stays
    // "online" (no event when the server comes back).
    env.client.get.mockRejectedValue(new Error("down"));
    await vi.advanceTimersByTimeAsync(105_000);
    expect(hub.getOwn().dndSettling).toBe(true);
    const reads = env.client.get.mock.calls.length;
    // Still down 30 s later: read again, still held.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.client.get.mock.calls.length).toBe(reads + 1);
    expect(hub.getOwn().dndSettling).toBe(true);
    // Back: the next read answers and ends the hold; no more reads after that.
    env.client.get.mockImplementation(async () => env.server.profile);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.getOwn()).toMatchObject({ dndUntil: null, dndSettling: false });
    const settled = env.client.get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(env.client.get.mock.calls.length).toBe(settled);
  });

  it("drops the retry of a held read once a read answers before it", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    env.server.patchDelay = new Promise(() => {});
    void hub.pauseNotifications(Date.now() + 30 * 60_000).catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    env.client.get.mockRejectedValue(new Error("down"));
    await vi.advanceTimersByTimeAsync(105_000);
    expect(hub.getOwn().dndSettling).toBe(true);
    const held = vi.getTimerCount();
    // Back, and the menu opened before the retry was due: that read answers and ends the hold,
    // and the retry's timer goes with it.
    env.client.get.mockImplementation(async () => env.server.profile);
    hub.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().dndSettling).toBe(false);
    expect(vi.getTimerCount()).toBe(held - 1);
  });

  it("keeps the own lamp unknown for a save answered after going offline", async () => {
    env = setup();
    env.server.profile = { presence: "active", presence_override: "auto", profile_rev: 1 };
    const hub = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.getOwn().presence).toBe("active");
    let answer!: () => void;
    env.server.patchDelay = new Promise<void>((resolve) => (answer = resolve));
    const until = Date.now() + 30 * 60_000;
    const saving = hub.pauseNotifications(until);
    await vi.advanceTimersByTimeAsync(0);
    // The connection drops before the save answers; the answer still arrives.
    (navigator as { onLine: boolean }).onLine = false;
    env.fire(env.win, "offline");
    env.server.profile = { ...env.server.profile, profile_rev: 2 };
    answer();
    await saving;
    // The pause and the revision are taken; the automatic lamp is not lit again.
    expect(hub.getOwn()).toMatchObject({ presence: undefined, dndUntil: until, rev: 2 });
  });

  it("saves the own profile one tab at a time, so every tab ends on the last save", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    let answer!: () => void;
    env.server.patchDelay = new Promise<void>((resolve) => (answer = resolve));
    const first = a.pauseNotifications(Date.now() + 30 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    const second = b.pauseNotifications(Date.now() + 120 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    // The second tab waits for the first save to answer.
    expect(env.count("/api/users/me/profile")).toBe(1);
    env.server.patchDelay = Promise.resolve();
    answer();
    await first;
    channels.flush();
    await second;
    channels.flush();
    expect(env.count("/api/users/me/profile")).toBe(2);
    const until = Date.parse(env.server.profile.dnd_until as string);
    expect(a.getOwn().dndUntil).toBe(until);
    expect(b.getOwn().dndUntil).toBe(until);
    expect(until - Date.now()).toBe(120 * 60_000);
  });
  it("does not send right after another tab's send whose message has not arrived yet", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const sender = env.open();
    const tab = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    expect(sender).toBeDefined();
    await tab.setManualAway(true);
    channels.flush();
    await vi.advanceTimersByTimeAsync(29_000);
    // "Set active" in the other tab is in flight when the periodic send comes due and waits.
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const reported = tab.setManualAway(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const before = env.count("/api/presence/heartbeat");
    // The lock is released before the other tab's message is delivered.
    answer();
    await expect(reported).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(before);
    channels.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.count("/api/presence/heartbeat")).toBe(before + 1);
  });

  it("tells the other tabs to read the own profile again when a save's outcome is unknown", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    expect(b.getOwn().dndUntil).toBeNull();
    // The server applies the pause, but the answer never comes back.
    const until = Date.now() + 30 * 60_000;
    env.server.patchDelay = new Promise(() => {});
    const stuck = a.pauseNotifications(until);
    const failed = expect(stuck).rejects.toBeDefined();
    env.server.profile = { ...env.server.profile, dnd_until: new Date(until).toISOString() };
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await failed;
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    // The other tab, which saved nothing, shows the value the server has.
    expect(b.getOwn().dndUntil).toBe(until);
    expect(a.getOwn().dndUntil).toBe(until);
  });

  it("orders the own profile between tabs by revision, not by arrival", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const other = new channels.FakeChannel("zoo:presence:own:me");
    const until = Date.now() + 60 * 60_000;
    other.postMessage({
      kind: "profile",
      profile: {
        presence_override: "auto",
        dnd_until: new Date(until).toISOString(),
        profile_rev: 7,
      },
    });
    // An older save's message arrives later; it does not bring back the earlier value.
    other.postMessage({
      kind: "profile",
      profile: { presence_override: "auto", dnd_until: null, profile_rev: 6 },
      savedAt: Date.now() + 1,
    });
    channels.flush();
    expect(a.getOwn().dndUntil).toBe(until);
    expect(a.getOwn().rev).toBe(7);
    // The next change is sent from that revision.
    await a.pauseNotifications(null);
    expect(env.calls.at(-1)?.[1]?.body).toEqual({ dnd_until: null, base_rev: 7 });
  });

  it("keeps the zone of the later save when an earlier save's message arrives after it", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const other = new channels.FakeChannel("zoo:presence:own:me");
    const profile = { presence_override: "auto", dnd_until: null, profile_rev: 3 } as const;
    // Zone saves keep the revision, so only the answer time orders them.
    other.postMessage({
      kind: "profile",
      profile: { ...profile, time_zone: "Europe/Paris", time_zone_automatic: false },
      savedAt: Date.now() + 2,
    });
    other.postMessage({
      kind: "profile",
      profile: { ...profile, time_zone: "Asia/Tokyo", time_zone_automatic: true },
      savedAt: Date.now() + 1,
    });
    channels.flush();
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
  });

  it("does not let an earlier save's late message undo the zone a later read found", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    const saved = { presence_override: "auto", dnd_until: null, profile_rev: 3 } as const;
    env.server.profile = { ...saved, time_zone: "Europe/Paris", time_zone_automatic: false };
    // The other tab's save answered in the same millisecond as this read starts, and was
    // numbered after an earlier one (not by the clock): it is still before the read.
    const before = Date.now() + 5;
    env.store.set("zoo:profile:saved:me", String(before));
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
    // Another tab's save answered before this read started; its message arrives only now.
    new channels.FakeChannel("zoo:presence:own:me").postMessage({
      kind: "profile",
      profile: { ...saved, time_zone: "Asia/Tokyo", time_zone_automatic: true },
      savedAt: before,
      zoneOnly: true,
    });
    channels.flush();
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
  });

  it("takes the zone of a status save answer that overlapped no other save as newly shown", async () => {
    env = setup();
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Asia/Tokyo",
      time_zone_automatic: true,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    const before = a.getOwn().zone;
    // A time zone save to Paris lost its answer; a later status save answers with Paris applied.
    // The device zone sync takes a newly shown zone as confirming the lost save (see
    // `syncDeviceZone`), so it is not sent again over a zone another device saves later.
    env.client.request.mockImplementationOnce(async () => ({
      presence_override: "auto",
      profile_rev: 6,
      status_text: "会議中",
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    }));
    await a.patchOwn({ status_text: "会議中" });
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: true });
    expect(a.getOwn().zone).not.toBe(before);
    expect(a.getOwn().zoneSettling).not.toBe(true);
  });

  it("does not take the zone from a save answer older than the revision already read", async () => {
    env = setup();
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: false,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().rev).toBe(5);
    // The save landed before another device's (revision 5) but answers only now.
    env.client.request.mockImplementationOnce(async () => ({
      presence_override: "auto",
      profile_rev: 4,
      time_zone: "Asia/Tokyo",
      time_zone_automatic: false,
    }));
    await a.saveZone("Asia/Tokyo", false);
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
  });

  it("does not take the zone from another tab's answer older than the revision this tab read", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: false,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    // The other tab saved before revision 5 landed, but its message is the newest one here.
    new channels.FakeChannel("zoo:presence:own:me").postMessage({
      kind: "profile",
      profile: {
        presence_override: "auto",
        profile_rev: 4,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      },
      savedAt: Date.now() + 10,
    });
    channels.flush();
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
  });

  it("does not let another tab's answer older than the revision read here drop a later heartbeat", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = { presence_override: "auto", profile_rev: 5 };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().override).toBe("auto");
    const channel = new channels.FakeChannel("zoo:presence:own:me");
    // A save from before revision 5 answers late; it is not adopted, so its time orders nothing.
    channel.postMessage({
      kind: "profile",
      profile: { presence_override: "auto", profile_rev: 4 },
      savedAt: Date.now() + 10,
    });
    // A heartbeat sent after it found away set by hand on another device.
    channel.postMessage({ kind: "presence", presence: "away", sentAt: Date.now() + 5 });
    channels.flush();
    expect(a.getOwn()).toMatchObject({ override: "away", presence: "away" });
  });

  it("does not take the zone from a read older than the revision already known", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: false,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    // A replica behind the save of revision 5 answers the next read.
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 4,
      time_zone: "Asia/Tokyo",
      time_zone_automatic: true,
    };
    new channels.FakeChannel("zoo:presence:own:me").postMessage({ kind: "reload" });
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get).toHaveBeenCalledTimes(2);
    expect(a.getOwn().zone).toEqual({ name: "Europe/Paris", automatic: false });
  });

  it("reads the zone again when a read found another one while a save waited for its answer", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    // The save lands first but answers late.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await answered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(0);
    // Another device then chose a zone by hand (same revision), and this tab read it.
    env.server.profile = {
      ...env.server.profile,
      time_zone: "America/Chicago",
      time_zone_automatic: false,
    };
    new channels.FakeChannel("zoo:presence:own:me").postMessage({ kind: "reload" });
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    const reads = env.client.get.mock.calls.length;
    answer();
    await saving;
    // Neither tab takes the late answer's zone, not even before reading again.
    channels.flush();
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get.mock.calls.length).toBeGreaterThan(reads);
    expect(a.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
  });

  it("marks the zone as settling in every tab until the read after a save answer it did not take", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await answered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(0);
    // A read in tab a finds another zone while the save waits for its answer.
    env.server.profile = { ...env.server.profile, time_zone: "America/Chicago" };
    await a.loadOwn();
    expect(a.getOwn().zoneSettling).not.toBe(true);
    // The server keeps Tokyo from here on; the reads are held until checked below.
    env.server.profile = { ...env.server.profile, time_zone: "Asia/Tokyo" };
    let release!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (release = resolve));
    answer();
    await saving;
    channels.flush();
    // Neither tab took the answer's zone: both still show Chicago, marked as settling.
    expect(a.getOwn()).toMatchObject({ zone: { name: "America/Chicago" }, zoneSettling: true });
    expect(b.getOwn().zoneSettling).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ zone: { name: "Asia/Tokyo" }, zoneSettling: false });
    expect(b.getOwn()).toMatchObject({ zone: { name: "Asia/Tokyo" }, zoneSettling: false });
  });

  it("drops a heartbeat in flight when a zone-only save answers with a newer manual setting", async () => {
    env = setup();
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 1,
      time_zone: null,
      time_zone_automatic: true,
    };
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    // Another device set away by hand (revision 2); the zone save answers with it.
    env.client.request.mockImplementationOnce(async () => ({
      presence: "away",
      presence_override: "away",
      profile_rev: 2,
      time_zone: "Asia/Tokyo",
      time_zone_automatic: true,
    }));
    await a.saveZone("Asia/Tokyo");
    expect(a.getOwn().override).toBe("away");
    // The heartbeat sent before it answers from the older setting.
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ override: "away", presence: "away" });
  });

  it("reads again when a save's zone answered while a read was under way", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    let answerSave!: () => void;
    const saveAnswered = new Promise<void>((resolve) => (answerSave = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await saveAnswered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(0);
    // Another device then chose a zone by hand (same revision); this tab's read finds it but
    // answers only after the save.
    env.server.profile = {
      ...env.server.profile,
      time_zone: "America/Chicago",
      time_zone_automatic: false,
    };
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    new channels.FakeChannel("zoo:presence:own:me").postMessage({ kind: "reload" });
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    answerSave();
    await saving;
    expect(a.getOwn().zone).toEqual({ name: "Asia/Tokyo", automatic: true });
    const reads = env.client.get.mock.calls.length;
    env.server.profileDelay = Promise.resolve();
    answerRead();
    await vi.advanceTimersByTimeAsync(0);
    // Which one landed last is not known from the answers: the server is read once more.
    expect(env.client.get.mock.calls.length).toBe(reads + 1);
    expect(a.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
  });

  it("keeps the zone settling while a read that discarded its zone reads again", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    let answerSave!: () => void;
    const saveAnswered = new Promise<void>((resolve) => (answerSave = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await saveAnswered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(0);
    env.server.profile = { ...env.server.profile, time_zone: "America/Chicago" };
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    void a.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    answerSave();
    await saving;
    // Taken during the read, the save's zone is not compared with the device's until it answers.
    expect(a.getOwn()).toMatchObject({ zone: { name: "Asia/Tokyo" }, zoneSettling: true });
    // The read answers after the save: its zone is not taken, and the next read is held.
    let answerAgain!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerAgain = resolve));
    answerRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ zone: { name: "Asia/Tokyo" }, zoneSettling: true });
    answerAgain();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ zone: { name: "America/Chicago" }, zoneSettling: false });
  });

  it("keeps the zone settling until a newer revision seen during the read is read", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    // The first read fails, so the revision stays unknown.
    env.client.get.mockRejectedValueOnce(new Error("offline"));
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().rev).toBeUndefined();
    // Another tab asks to read again; the Shape shows revision 6 during that read.
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    new channels.FakeChannel("zoo:presence:own:me").postMessage({ kind: "reload" });
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().zoneSettling).toBe(true);
    a.noteRevision(6);
    const settling: (boolean | undefined)[] = [];
    a.subscribe(() => settling.push(a.getOwn().zoneSettling));
    // The read in flight answers revision 5; the next one finds revision 6.
    env.server.profile = { ...env.server.profile, profile_rev: 6, time_zone: "Asia/Tokyo" };
    let answerAgain!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerAgain = resolve));
    answerRead();
    await vi.advanceTimersByTimeAsync(0);
    // Revision 5 is older than the one seen: still settling while revision 6 is read.
    expect(a.getOwn()).toMatchObject({ rev: 5, zoneSettling: true });
    answerAgain();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ rev: 6, zone: { name: "Asia/Tokyo" }, zoneSettling: false });
    expect(settling.indexOf(false)).toBe(settling.length - 1);
  });

  it("reads again for a save answer that comes as a read ends, and when asked while settling", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    a.noteRevision(5);
    await vi.advanceTimersByTimeAsync(0);
    let answerSave!: () => void;
    const saveAnswered = new Promise<void>((resolve) => (answerSave = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await saveAnswered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(0);
    env.server.profile = { ...env.server.profile, time_zone: "America/Chicago" };
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    void a.loadOwn();
    await vi.advanceTimersByTimeAsync(0);
    const reads = env.client.get.mock.calls.length;
    // The save answers one step after the read: the read applies Chicago and its loop ends, then
    // the save's answer is not taken and asks for another read before that read is let go.
    env.server.profileDelay = Promise.resolve();
    answerRead();
    await Promise.resolve();
    answerSave();
    await saving;
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get.mock.calls.length).toBeGreaterThan(reads);
    expect(a.getOwn().zoneSettling).not.toBe(true);
    // Asked while settling (a check of the device's zone), the hub reads even with all known.
    env.client.get.mockRejectedValueOnce(new Error("offline"));
    new channels.FakeChannel("zoo:presence:own:me").postMessage({ kind: "reload" });
    channels.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().zoneSettling).toBe(true);
    const before = env.client.get.mock.calls.length;
    a.retryOwn();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get.mock.calls.length).toBe(before + 1);
    expect(a.getOwn().zoneSettling).toBe(false);
  });

  it("marks another tab's save as settling while a read here is under way", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    // Tab b reads; another device has saved Chicago by then.
    env.server.profile = { ...env.server.profile, time_zone: "America/Chicago" };
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    void b.loadOwn();
    await vi.advanceTimersByTimeAsync(10);
    env.server.profileDelay = Promise.resolve();
    // Tab a's save answers Tokyo (before Chicago landed) while that read is under way.
    env.client.request.mockImplementationOnce(async () => ({
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Asia/Tokyo",
      time_zone_automatic: true,
    }));
    await a.saveZone("Asia/Tokyo");
    channels.flush();
    expect(a.getOwn().zoneSettling).not.toBe(true);
    expect(b.getOwn()).toMatchObject({ zone: { name: "Asia/Tokyo" }, zoneSettling: true });
    answerRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.getOwn()).toMatchObject({ zone: { name: "America/Chicago" }, zoneSettling: false });
  });

  it("drops a heartbeat in flight for another tab's zone save with manual away before the first read", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = { presence_override: "auto", profile_rev: 1 };
    let answerRead!: () => void;
    env.server.profileDelay = new Promise<void>((resolve) => (answerRead = resolve));
    let answerBeat!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answerBeat = resolve));
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    expect(a.getOwn().override).toBeUndefined();
    // Away set by hand on another device (revision 2) arrives with another tab's zone save.
    new channels.FakeChannel("zoo:presence:own:me").postMessage({
      kind: "profile",
      profile: {
        presence: "away",
        presence_override: "away",
        profile_rev: 2,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      },
      savedAt: Date.now() + 10,
      zoneOnly: true,
    });
    channels.flush();
    expect(a.getOwn().override).toBe("away");
    // The heartbeat sent before it answers from the automatic setting.
    answerBeat();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn()).toMatchObject({ override: "away", presence: "away" });
    answerRead();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("reads again when another tab's save was sent before a zone this tab read", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    // Tab a's save lands first but answers late.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await answered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(10);
    // Another device then chose a zone by hand (same revision); only tab b reads it.
    env.server.profile = {
      ...env.server.profile,
      time_zone: "America/Chicago",
      time_zone_automatic: false,
    };
    await b.loadOwn();
    await vi.advanceTimersByTimeAsync(10);
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    const reads = env.client.get.mock.calls.length;
    answer();
    await saving;
    channels.flush();
    // Tab b cannot tell which landed last: it reads again instead of taking tab a's zone.
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get.mock.calls.length).toBe(reads + 1);
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
  });

  it("reads again when another tab's save was sent at the same time as a zone this tab read", async () => {
    const channels = fakeChannels();
    env = setup({ channels });
    env.server.profile = {
      presence_override: "auto",
      profile_rev: 5,
      time_zone: "Europe/Paris",
      time_zone_automatic: true,
    };
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    // Tab a's save lands first but answers late.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    env.client.request.mockImplementationOnce(async () => {
      await answered;
      return {
        presence_override: "auto",
        profile_rev: 5,
        time_zone: "Asia/Tokyo",
        time_zone_automatic: true,
      };
    });
    const saving = a.saveZone("Asia/Tokyo");
    // The save is sent, but the clock does not move before tab b's read applies its zone.
    await vi.advanceTimersByTimeAsync(0);
    const sentAt = Date.now();
    // Another device then chose a zone by hand (same revision); only tab b reads it.
    env.server.profile = {
      ...env.server.profile,
      time_zone: "America/Chicago",
      time_zone_automatic: false,
    };
    await b.loadOwn();
    expect(Date.now()).toBe(sentAt);
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    const reads = env.client.get.mock.calls.length;
    answer();
    await saving;
    channels.flush();
    // Tab b cannot tell which landed last: it reads again instead of taking tab a's zone.
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.client.get.mock.calls.length).toBe(reads + 1);
    expect(b.getOwn().zone).toEqual({ name: "America/Chicago", automatic: false });
  });

  it("keeps a heartbeat in flight valid across a save of the time zone alone", async () => {
    env = setup();
    // The profile still reads away from before; the heartbeat in flight makes it active.
    env.server.profile = {
      presence: "away",
      presence_override: "auto",
      profile_rev: 1,
      time_zone: null,
      time_zone_automatic: true,
    };
    let answer!: () => void;
    env.server.beatDelay = new Promise<void>((resolve) => (answer = resolve));
    const a = env.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.count("/api/presence/heartbeat")).toBe(1);
    await a.saveZone("Asia/Tokyo");
    expect(a.getOwn().zone).toEqual({ name: "Asia/Tokyo", automatic: true });
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getOwn().presence).toBe("active");
  });

  it("gives up a save without an answer so other tabs can save, and reads back the saved value", async () => {
    const locks = new FakeLocks();
    const channels = fakeChannels();
    env = setup({ locks, channels });
    const a = env.open();
    const b = env.open();
    await vi.advanceTimersByTimeAsync(0);
    channels.flush();
    const reads = env.client.get.mock.calls.length;
    env.server.patchDelay = new Promise(() => {});
    const stuck = a.pauseNotifications(Date.now() + 30 * 60_000);
    const failed = expect(stuck).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(1_000);
    env.server.patchDelay = Promise.resolve();
    const next = b.pauseNotifications(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.count("/api/users/me/profile")).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
    await next;
    expect(env.count("/api/users/me/profile")).toBe(2);
    // The tab whose save was left unknown shows the server's value again.
    expect(env.client.get.mock.calls.length).toBeGreaterThan(reads);
  });
});
