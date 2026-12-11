import { describe, expect, it } from "vite-plus/test";

import { StatsCache } from "./stats-cache";

function fakePc(fail = false) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    getStats() {
      calls++;
      if (fail) return Promise.reject(new Error("closed"));
      const report = new Map([["a", { id: "a", type: "outbound-rtp", n: calls }]]);
      return Promise.resolve(report as unknown as RTCStatsReport);
    },
  };
}

describe("StatsCache", () => {
  it("shares one read between readers within the max age", async () => {
    let now = 0;
    const cache = new StatsCache(1000, () => now);
    const pc = fakePc();
    const [a, b] = await Promise.all([cache.read(pc), cache.read(pc)]);
    now = 999;
    const c = await cache.read(pc);
    expect(pc.calls).toBe(1);
    expect(b.items).toBe(a.items);
    expect(c.items).toBe(a.items);
    expect([a.reused, b.reused, c.reused]).toEqual([false, true, true]);
    expect(a.at).toBe(0);
    expect(a.items).toEqual([{ id: "a", type: "outbound-rtp", n: 1 }]);
  });
  it("reads again once the snapshot is old", async () => {
    let now = 0;
    const cache = new StatsCache(1000, () => now);
    const pc = fakePc();
    await cache.read(pc);
    now = 1000;
    const next = await cache.read(pc);
    expect(pc.calls).toBe(2);
    expect(next.at).toBe(1000);
    expect(next.reused).toBe(false);
  });
  it("keeps connections apart", async () => {
    const cache = new StatsCache(1000, () => 0);
    const a = fakePc();
    const b = fakePc();
    await Promise.all([cache.read(a), cache.read(b)]);
    expect([a.calls, b.calls]).toEqual([1, 1]);
  });
  it("does not keep a failed read", async () => {
    const cache = new StatsCache(1000, () => 0);
    const pc = fakePc(true);
    await expect(cache.read(pc)).rejects.toThrow("closed");
    await expect(cache.read(pc)).rejects.toThrow("closed");
    expect(pc.calls).toBe(2);
  });
});
