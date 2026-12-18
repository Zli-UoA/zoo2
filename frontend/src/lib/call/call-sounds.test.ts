// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CALL_SOUNDS_STORAGE_KEY,
  isCallSoundsEnabled,
  playCallSound,
  setCallSoundsEnabled,
  startRingback,
  startRingtone,
  shouldPlayRemoteJoin,
  shouldPlayRemoteLeave,
} from "./call-sounds";

describe("shouldPlayRemoteJoin", () => {
  const none = new Set<string>();
  it("自分のセッションでは鳴らさない", () => {
    expect(shouldPlayRemoteJoin("s1", "s1", [], none)).toBe(false);
  });
  it("既に参加者にいる (重複・room_state 由来) 場合は鳴らさない", () => {
    expect(shouldPlayRemoteJoin("s2", "s1", ["s1", "s2"], none)).toBe(false);
  });
  it("退出済みセッションでは鳴らさない", () => {
    expect(shouldPlayRemoteJoin("s2", "s1", ["s1"], new Set(["s2"]))).toBe(false);
  });
});

describe("shouldPlayRemoteLeave", () => {
  it("自分では鳴らさない", () => {
    expect(shouldPlayRemoteLeave("s1", "s1", ["s1"])).toBe(false);
  });
});

describe("同一チャンクで join→leave が続く場合", () => {
  it("同期的に更新した集合なら退出音も鳴る", () => {
    const known = new Set<string>(["s1"]);
    expect(shouldPlayRemoteJoin("s2", "s1", known, new Set())).toBe(true);
    known.add("s2");
    expect(shouldPlayRemoteLeave("s2", "s1", known)).toBe(true);
    known.delete("s2");
    // 退出後の重複通知では鳴らさない
    expect(shouldPlayRemoteLeave("s2", "s1", known)).toBe(false);
  });
});

describe("call sounds setting", () => {
  beforeEach(() => window.localStorage.clear());
  it("既定はオン", () => {
    expect(isCallSoundsEnabled()).toBe(true);
  });
  it("オフを保存できる", () => {
    setCallSoundsEnabled(false);
    expect(window.localStorage.getItem(CALL_SOUNDS_STORAGE_KEY)).toBe("off");
    expect(isCallSoundsEnabled()).toBe(false);
    setCallSoundsEnabled(true);
    expect(isCallSoundsEnabled()).toBe(true);
  });
  describe("保存に失敗する環境", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      // 成功する保存で現在ページ内の値を初期化する
      setCallSoundsEnabled(true);
    });
    it("保存できなくても現在のページでは選択を反映する", () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      setCallSoundsEnabled(false);
      expect(isCallSoundsEnabled()).toBe(false);
      setCallSoundsEnabled(true);
      expect(isCallSoundsEnabled()).toBe(true);
    });
  });
});

const tones: { startTime: number; end: number; pitch: number }[] = [];
class FakeContext {
  state = "running";
  currentTime = 0;
  destination = {};
  createOscillator() {
    const osc = {
      type: "",
      pitch: 0,
      frequency: {
        setValueAtTime(value: number) {
          osc.pitch = value;
        },
      },
      connect() {},
      end: Infinity,
      startTime: 0,
      start(when: number) {
        this.startTime = when;
        tones.push(this);
      },
      stop(when?: number) {
        this.end = when ?? 0;
      },
    };
    return osc;
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      disconnect() {},
    };
  }
}

describe("通話の呼び出し音", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    tones.length = 0;
    vi.stubGlobal("AudioContext", FakeContext);
    setCallSoundsEnabled(true);
  });

  afterEach(() => {
    setCallSoundsEnabled(true);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function expectRingtone() {
    expect(tones).toHaveLength(4);
    const [high, low, highAgain, lowAgain] = [...tones].sort((a, b) => a.startTime - b.startTime);
    expect(high.startTime).toBeLessThan(low.startTime);
    expect(low.startTime).toBeLessThan(highAgain.startTime);
    expect(highAgain.startTime).toBeLessThan(lowAgain.startTime);
    expect(high.pitch).toBeGreaterThan(low.pitch);
    expect(highAgain.pitch).toBe(high.pitch);
    expect(lowAgain.pitch).toBe(low.pitch);
  }

  function expectRingback() {
    expect(tones).toHaveLength(2);
    expect(tones[0].pitch).not.toBe(tones[1].pitch);
    expect(tones[0].startTime).toBe(tones[1].startTime);
  }

  it.each([
    ["着信音", 1200, startRingtone, expectRingtone],
    ["発信音", 2900, startRingback, expectRingback],
  ] as const)("%s はすぐに鳴り、%i ミリ秒ごとに繰り返す", (_, interval, start, checkSound) => {
    const stop = start();
    checkSound();
    expect(Math.max(...tones.map((tone) => tone.end)) * 1000).toBeLessThan(interval);
    tones.length = 0;
    vi.advanceTimersByTime(interval - 1);
    expect(tones).toHaveLength(0);
    vi.advanceTimersByTime(1);
    checkSound();
    stop();
    tones.length = 0;
    vi.advanceTimersByTime(interval * 3);
    expect(tones).toHaveLength(0);
  });

  it("設定がオフなら発信音は鳴らない", () => {
    setCallSoundsEnabled(false);
    const stop = startRingback();
    vi.advanceTimersByTime(2900);
    stop();
    expect(tones).toHaveLength(0);
  });

  it("発信音を止めても入室音は鳴り続ける", () => {
    const stop = startRingback();
    const ringback = tones.splice(0);
    playCallSound("join");
    expect(ringback.length).toBeGreaterThan(0);
    expect(tones.length).toBeGreaterThan(0);
    for (const tone of ringback) expect(tone.end).toBeGreaterThan(0);
    stop();
    for (const tone of ringback) expect(tone.end).toBe(0);
    for (const tone of tones) expect(tone.end).toBeGreaterThan(0);
  });
});
