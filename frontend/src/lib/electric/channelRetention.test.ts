import { describe, expect, it, vi } from "vite-plus/test";

import { createChannelRetention } from "./channelRetention";

function setup(options: { maxIdle?: number; busy?: Set<string> } = {}) {
  const cached = new Set<string>();
  let time = 1_000_000;
  const scheduled: Array<{ run: () => void; delayMs: number }> = [];
  const cleaned: string[] = [];
  const retention = createChannelRetention({
    maxIdle: options.maxIdle ?? 2,
    graceMs: 100,
    now: () => time,
    schedule: (run, delayMs) => scheduled.push({ run, delayMs }),
    cached: () => cached,
    cleanup: (channelId) => {
      if (options.busy?.has(channelId)) return false;
      cached.delete(channelId);
      cleaned.push(channelId);
      return true;
    },
  });
  const open = (channelId: string) => {
    cached.add(channelId);
    retention.touch(channelId);
    return retention.retain(channelId);
  };
  return {
    retention,
    open,
    cleaned,
    cached,
    scheduled,
    advance: (ms: number) => {
      time += ms;
    },
    flush: () => {
      const run = scheduled.splice(0);
      for (const item of run) item.run();
    },
  };
}

describe("createChannelRetention", () => {
  it("keeps channels that are still retained, even beyond the idle cap", () => {
    const t = setup({ maxIdle: 1 });
    const releases = ["a", "b", "c", "d"].map(t.open);
    t.advance(1_000);
    t.retention.requestEvict();
    t.flush();
    expect(t.cleaned).toEqual([]);
    releases.forEach((release) => release());
  });

  it("cleans up the oldest idle channels once the cap is exceeded", () => {
    const t = setup({ maxIdle: 2 });
    for (const id of ["a", "b", "c", "d"]) {
      t.open(id)();
      t.advance(1_000);
    }
    t.flush();
    expect(t.cleaned).toEqual(["a", "b"]);
    expect([...t.cached]).toEqual(["c", "d"]);
  });

  it("defers eviction so a channel retained right after another is released survives", () => {
    const t = setup({ maxIdle: 1 });
    const releaseA = t.open("a");
    t.advance(1_000);
    t.open("b")();
    t.advance(1_000);
    // A を離れ、同じ更新で B を保持する (A→B の遷移)。解放は判定を遅らせる。
    releaseA();
    const releaseB = t.retention.retain("b");
    t.flush();
    expect(t.cleaned).toEqual([]);
    releaseB();
  });

  it("does not evict a channel inside the grace period and retries later", () => {
    const t = setup({ maxIdle: 0 });
    t.open("a")();
    t.flush();
    expect(t.cleaned).toEqual([]);
    const [retry] = t.scheduled;
    expect(retry?.delayMs).toBeGreaterThan(0);
    t.advance(200);
    t.flush();
    expect(t.cleaned).toEqual(["a"]);
  });

  it("does not clean up a channel while a write is pending", () => {
    const busy = new Set(["a"]);
    const t = setup({ maxIdle: 0, busy });
    t.open("a")();
    t.advance(200);
    t.flush();
    expect(t.cleaned).toEqual([]);
    busy.clear();
    t.advance(200);
    t.flush();
    expect(t.cleaned).toEqual(["a"]);
  });

  it("counts references per channel and ignores a double release", () => {
    const t = setup({ maxIdle: 0 });
    t.cached.add("a");
    const first = t.retention.retain("a");
    const second = t.retention.retain("a");
    first();
    first();
    t.advance(200);
    t.flush();
    expect(t.cleaned).toEqual([]);
    second();
    t.advance(200);
    t.flush();
    expect(t.cleaned).toEqual(["a"]);
  });

  it("uses the injected clock only", () => {
    const spy = vi.spyOn(Date, "now");
    setup().open("a")();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("releases an unreferenced channel immediately, but never one that is still retained or busy", () => {
    const t = setup({ busy: new Set(["busy"]) });
    const releaseUsed = t.open("used");
    t.open("busy")();
    t.open("free")();
    t.retention.release("used");
    t.retention.release("busy");
    t.retention.release("free");
    // 判定は遅らせる (本表示の保持登録が同じコミットで遅れて来ても、消さない)。
    expect(t.cleaned).toEqual([]);
    const late = t.retention.retain("late");
    t.cached.add("late");
    t.retention.release("late");
    t.flush();
    expect(t.cleaned).toEqual(["free"]);
    late();
    releaseUsed();
  });

  it("discards a failed prefetch instance at once unless the real view also holds it", () => {
    const t = setup();
    t.open("prefetchOnly"); // 先読み自身の参照だけ
    t.open("shared");
    t.retention.retain("shared"); // 本表示も参照
    t.retention.discard("prefetchOnly");
    t.retention.discard("shared");
    expect(t.cleaned).toEqual(["prefetchOnly"]);
  });
});
