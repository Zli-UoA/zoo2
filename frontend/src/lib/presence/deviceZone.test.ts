import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PresenceHub, OwnPresence, OwnProfile } from "./presenceHub";
import { syncDeviceZone, zoneAction, ZONE_CHECK_MS } from "./deviceZone";
import { ApiError } from "../api/client";

describe("zoneAction", () => {
  const auto = (name: string | null) => ({ name, automatic: true });
  it("sends the first detection of an account without a zone", () => {
    expect(zoneAction("Asia/Tokyo", null, auto(null))).toBe("send");
  });
  it("sends when this device's zone changed", () => {
    expect(zoneAction("Europe/Paris", "Asia/Tokyo", auto("Asia/Tokyo"))).toBe("send");
  });
  it("does not take back a zone another device set when this one did not move", () => {
    expect(zoneAction("Asia/Tokyo", "Asia/Tokyo", auto("Europe/Paris"))).toBe("skip");
  });
  it("remembers a detection the account already has without sending", () => {
    expect(zoneAction("Asia/Tokyo", null, auto("Asia/Tokyo"))).toBe("keep");
    expect(zoneAction("Asia/Tokyo", "Asia/Tokyo", auto("Asia/Tokyo"))).toBe("skip");
  });
  it("sends a changed detection even if it is the zone shown, which may be out of date", () => {
    expect(zoneAction("Europe/Paris", "Asia/Tokyo", auto("Europe/Paris"))).toBe("send");
  });
  it("does not repeat a zone the server refused, even for an account without one", () => {
    expect(zoneAction("Mars/Olympus", "Mars/Olympus", auto(null))).toBe("skip");
  });
  it("never sends while the zone is chosen by hand", () => {
    expect(zoneAction("Europe/Paris", "Asia/Tokyo", { name: "Asia/Tokyo", automatic: false })).toBe(
      "skip",
    );
  });
});

/** A hub with only what the sync uses. */
function fakeHub(zone: OwnPresence["zone"]) {
  let own: OwnPresence = { dndUntil: null, zone };
  const listeners = new Set<() => void>();
  const saves: string[] = [];
  const hub = {
    userId: `user-${Math.random()}`,
    getOwn: () => own,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    saveZone: vi.fn(async (name: string): Promise<OwnProfile> => {
      saves.push(name);
      const current = own.zone!;
      if (current.automatic) own = { ...own, zone: { name, automatic: true } };
      return { time_zone: own.zone!.name, time_zone_automatic: own.zone!.automatic };
    }),
    set(next: OwnPresence["zone"], more: Partial<OwnPresence> = {}) {
      own = { ...own, ...more, zone: next };
      for (const listener of listeners) listener();
    },
    retryOwn: vi.fn(),
  };
  return { hub, saves };
}

function deviceZone(zone: string) {
  const original = Intl.DateTimeFormat;
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(((...args: []) => {
    const format = new original(...args);
    return Object.assign(Object.create(format), {
      resolvedOptions: () => ({ ...format.resolvedOptions(), timeZone: zone }),
    });
  }) as unknown as typeof Intl.DateTimeFormat);
}

function browser() {
  const store = new Map<string, string>();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: number) => clearInterval(id),
    }),
  );
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });
}

describe("syncDeviceZone", () => {
  beforeEach(browser);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("applies the first zone, says it is public, and follows a device change", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    const onFirst = vi.fn();
    const stop = syncDeviceZone(hub as unknown as PresenceHub, { onFirst });
    await vi.waitFor(() => expect(onFirst).toHaveBeenCalledWith("Asia/Tokyo"));
    expect(saves).toEqual(["Asia/Tokyo"]);
    // Checking again sends nothing while nothing changed.
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Asia/Tokyo"]);
    vi.restoreAllMocks();
    deviceZone("Asia/Kathmandu");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Asia/Tokyo", "Asia/Kathmandu"]);
    expect(onFirst).toHaveBeenCalledTimes(1);
    stop();
  });

  it("stops watching while manual and after the session ends", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: false });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual([]);
    stop();
    hub.set({ name: "Asia/Tokyo", automatic: true });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual([]);
  });
  it("tries a failed save again once the pause ends", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    // The first save fails 10 s in, between two periodic checks.
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      throw new Error("offline");
    });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Asia/Tokyo"]);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(saves).toEqual(["Asia/Tokyo", "Asia/Tokyo"]);
    expect(hub.getOwn().zone).toEqual({ name: "Asia/Tokyo", automatic: true });
    stop();
  });
  it("leaves the retry of a hidden page to its return", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      throw new Error("offline");
    });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(5_000);
    Object.assign(document, { hidden: true });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual(["Asia/Tokyo"]);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["Asia/Tokyo", "Asia/Tokyo"]);
    stop();
  });
  it("does not repeat a refused zone in a browser without storage", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    deviceZone("Mars/Olympus");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    hub.saveZone.mockImplementation(async (name: string) => {
      saves.push(name);
      throw new ApiError(400, "unknown time zone");
    });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["Mars/Olympus"]);
    stop();
  });
  it("does not repeat a refused zone when storage keeps an older value it cannot replace", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", {
      getItem: () => "Asia/Tokyo",
      setItem: () => {
        throw new Error("quota");
      },
    });
    deviceZone("Mars/Olympus");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    hub.saveZone.mockImplementation(async (name: string) => {
      saves.push(name);
      throw new ApiError(400, "unknown time zone");
    });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Mars/Olympus"]);
    stop();
  });

  it("sends the next detection after a save without an answer, even if the device went back", async () => {
    vi.useFakeTimers();
    deviceZone("Europe/Paris");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      throw new Error("no answer");
    });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["Europe/Paris"]);
    // The Paris save may have landed; the device is back on Tokyo, the last zone it settled.
    vi.restoreAllMocks();
    deviceZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Europe/Paris", "Asia/Tokyo"]);
    stop();
  });
  it("keeps sending the zone it went back to while only an older zone is shown", async () => {
    vi.useFakeTimers();
    deviceZone("Europe/Paris");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const lost = async (name: string): Promise<OwnProfile> => {
      saves.push(name);
      throw new Error("no answer");
    };
    hub.saveZone.mockImplementationOnce(lost).mockImplementationOnce(lost);
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    // The device goes back to Tokyo, the zone still shown, and that save's answer is lost too.
    vi.restoreAllMocks();
    deviceZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Europe/Paris", "Asia/Tokyo"]);
    // Something else changes (no zone read): Tokyo shown is still from before Paris may have
    // landed, so Tokyo is sent again.
    hub.set(hub.getOwn().zone, { dndUntil: 1 });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Europe/Paris", "Asia/Tokyo", "Asia/Tokyo"]);
    stop();
  });
  it("does not keep a save that failed after the zone turned manual to send again", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    // The device moves; its save fails 10 s in, after the account turned manual meanwhile.
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      throw new Error("no answer");
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    hub.set({ name: "Europe/Berlin", automatic: false });
    // The device is back on its last zone when the save fails; another device then turns the
    // account automatic with its own zone.
    vi.restoreAllMocks();
    deviceZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(10_100);
    hub.set({ name: "America/Chicago", automatic: true });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual(["Europe/Paris"]);
    expect(hub.getOwn().zone).toEqual({ name: "America/Chicago", automatic: true });
    stop();
  });

  it("does not send a failed detection again over another device's zone while the device stays", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    // The device moves to Paris; its save fails without an answer while automatic.
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      throw new Error("no answer");
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    // The account turns manual, then another device turns it automatic with Chicago. The device
    // stays on Paris: nothing is sent over Chicago until its own zone changes.
    hub.set({ name: "Europe/Berlin", automatic: false });
    hub.set({ name: "America/Chicago", automatic: true });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Europe/Paris"]);
    vi.restoreAllMocks();
    deviceZone("Asia/Kathmandu");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris", "Asia/Kathmandu"]);
    stop();
  });

  it("does not send a detection again whose save failed after a manual turn while the device stays", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      throw new Error("no answer");
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    hub.set({ name: "Europe/Berlin", automatic: false });
    hub.set({ name: "America/Chicago", automatic: true });
    await vi.advanceTimersByTimeAsync(10_100);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Europe/Paris"]);
    expect(hub.getOwn().zone).toEqual({ name: "America/Chicago", automatic: true });
    stop();
  });

  it("does not send a detection again once a read shows it applied after a lost answer", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual([]);
    // The device moves to Paris; the save lands, but its answer is lost.
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      throw new Error("no answer");
    });
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    // A read shows Paris applied; later another device saves Chicago.
    hub.set({ name: "Europe/Paris", automatic: true });
    hub.set({ name: "America/Chicago", automatic: true });
    // The device did not move: Paris is not sent again over Chicago.
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Europe/Paris"]);
    expect(hub.getOwn().zone).toEqual({ name: "America/Chicago", automatic: true });
    stop();
  });

  it("does not send a detection again whose retry failed after a read showed it applied", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    const lost = async (name: string): Promise<OwnProfile> => {
      saves.push(name);
      throw new Error("no answer");
    };
    hub.saveZone.mockImplementationOnce(lost);
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    // The retry is on its way when a read shows Paris applied; then its answer is lost too.
    let fail: (error: Error) => void = () => {};
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      return new Promise<OwnProfile>((_, reject) => {
        fail = reject;
      });
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Europe/Paris", "Europe/Paris"]);
    hub.set({ name: "Europe/Paris", automatic: true });
    fail(new Error("no answer"));
    await vi.advanceTimersByTimeAsync(0);
    // Another device saves Chicago; this device did not move and sends nothing over it.
    hub.set({ name: "America/Chicago", automatic: true });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Europe/Paris", "Europe/Paris"]);
    stop();
  });

  it("keeps a retry confirmed by a read when a later read shows another device's zone before it fails", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    hub.saveZone.mockImplementationOnce(async (name: string): Promise<OwnProfile> => {
      saves.push(name);
      throw new Error("no answer");
    });
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    let fail: (error: Error) => void = () => {};
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      return new Promise<OwnProfile>((_, reject) => {
        fail = reject;
      });
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Europe/Paris", "Europe/Paris"]);
    // While the retry is on its way, a read shows Paris applied, then another device saves
    // Chicago and the next read shows it; the retry's answer is lost after that.
    hub.set({ name: "Europe/Paris", automatic: true });
    hub.set({ name: "America/Chicago", automatic: true });
    fail(new Error("no answer"));
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Europe/Paris", "Europe/Paris"]);
    stop();
  });

  it("says once that the first zone is public when a read shows it applied after a lost answer", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    // The first save lands, but its answer is lost; the hub then reads the zone applied.
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      throw new Error("no answer");
    });
    const onFirst = vi.fn();
    const stop = syncDeviceZone(hub as unknown as PresenceHub, { onFirst });
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["Asia/Tokyo"]);
    expect(onFirst).not.toHaveBeenCalled();
    hub.set({ name: "Asia/Tokyo", automatic: true });
    expect(onFirst).toHaveBeenCalledWith("Asia/Tokyo");
    // Nothing is sent again for it, and the notice is not repeated.
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 3);
    expect(saves).toEqual(["Asia/Tokyo"]);
    hub.set({ name: "Asia/Tokyo", automatic: true });
    expect(onFirst).toHaveBeenCalledTimes(1);
    stop();
  });

  it("says once that the first zone is public when sending it again succeeds after a lost answer", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: null, automatic: true });
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      throw new Error("no answer");
    });
    const onFirst = vi.fn();
    const stop = syncDeviceZone(hub as unknown as PresenceHub, { onFirst });
    await vi.advanceTimersByTimeAsync(0);
    // Still unset when read again: sent again after the pause. Like the hub, the answer is
    // applied (and its listeners told) before the save resolves.
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      hub.set({ name, automatic: true });
      return { time_zone: name, time_zone_automatic: true };
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS + 100);
    expect(saves).toEqual(["Asia/Tokyo", "Asia/Tokyo"]);
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onFirst).toHaveBeenCalledWith("Asia/Tokyo");
    stop();
  });

  it("says once that the first zone is public when the hub applies the answer first", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub } = fakeHub({ name: null, automatic: true });
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      hub.set({ name, automatic: true });
      return { time_zone: name, time_zone_automatic: true };
    });
    const onFirst = vi.fn();
    const stop = syncDeviceZone(hub as unknown as PresenceHub, { onFirst });
    await vi.advanceTimersByTimeAsync(0);
    expect(onFirst).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not say the first zone is public when the answer shows it chosen by hand", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub } = fakeHub({ name: null, automatic: true });
    // Another device chose the same zone by hand before this save landed; the hub has not
    // applied the answer yet.
    hub.saveZone.mockImplementationOnce(async (name: string) => ({
      time_zone: name,
      time_zone_automatic: false,
    }));
    const onFirst = vi.fn();
    const stop = syncDeviceZone(hub as unknown as PresenceHub, { onFirst });
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.saveZone).toHaveBeenCalledTimes(1);
    expect(onFirst).not.toHaveBeenCalled();
    stop();
  });

  it("does not send again a save that failed after a manual turn and back", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      throw new Error("no answer");
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    // While it waits, the account turns manual, then another device turns it automatic again
    // with its own zone; the device is back on its last zone.
    hub.set({ name: "Europe/Berlin", automatic: false });
    hub.set({ name: "America/Chicago", automatic: true });
    vi.restoreAllMocks();
    deviceZone("Asia/Tokyo");
    // The save fails with the account automatic: it is not sent again over Chicago.
    await vi.advanceTimersByTimeAsync(10_100);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual(["Europe/Paris"]);
    expect(hub.getOwn().zone).toEqual({ name: "America/Chicago", automatic: true });
    stop();
  });

  it("does not settle a detection against a zone shown while the hub reads it again", async () => {
    vi.useFakeTimers();
    deviceZone("Asia/Tokyo");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(0);
    vi.restoreAllMocks();
    deviceZone("Europe/Paris");
    // The save lands, but its answer overlapped another: the hub keeps the old zone and reads.
    hub.saveZone.mockImplementationOnce(async (name: string) => {
      saves.push(name);
      hub.set({ name: "Asia/Tokyo", automatic: true }, { zoneSettling: true });
      return { time_zone: name, time_zone_automatic: true };
    });
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual(["Europe/Paris"]);
    // The device is back on the zone still shown before the read answers.
    vi.restoreAllMocks();
    deviceZone("Asia/Tokyo");
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS * 2);
    expect(saves).toEqual(["Europe/Paris"]);
    expect(hub.retryOwn).toHaveBeenCalled();
    // The read shows the zone that landed: this device's current one is sent.
    hub.set({ name: "Europe/Paris", automatic: true }, { zoneSettling: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["Europe/Paris", "Asia/Tokyo"]);
    stop();
  });

  it("reads the detection another tab stored when this page can write too", async () => {
    vi.useFakeTimers();
    deviceZone("Europe/Paris");
    const { hub, saves } = fakeHub({ name: "Asia/Tokyo", automatic: true });
    // This tab settled Tokyo; another tab then stored Paris (the device moved) and saved it.
    localStorage.setItem(`zoo:time-zone:detected:${hub.userId}`, "Europe/Paris");
    const stop = syncDeviceZone(hub as unknown as PresenceHub);
    await vi.advanceTimersByTimeAsync(ZONE_CHECK_MS);
    expect(saves).toEqual([]);
    stop();
  });
});
