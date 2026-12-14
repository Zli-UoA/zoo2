import { describe, expect, it } from "vite-plus/test";

import { denoiseNotice } from "./CallAudioProcessingSwitches";

describe("denoiseNotice", () => {
  it("オフなら、使えない環境でも案内しない", () => {
    expect(denoiseNotice("off", "unavailable", false)).toBeNull();
  });

  it("使えない環境・直近の取得で使えなかったときは知らせる", () => {
    expect(denoiseNotice("rnnoise", "off", false)).toBe("unavailable");
    expect(denoiseNotice("deepfilter", "unavailable", true)).toBe("unavailable");
  });

  it("高品質の代わりに軽量を使っているときは、その理由を知らせる", () => {
    expect(denoiseNotice("deepfilter", "loading", true)).toBe("loading");
    expect(denoiseNotice("deepfilter", "fallback", true)).toBe("fallback");
    expect(denoiseNotice("deepfilter", "overloaded", true)).toBe("overloaded");
    expect(denoiseNotice("deepfilter", "active", true)).toBeNull();
  });

  it("軽量を選んでいるときは、前の高品質の状態を案内しない", () => {
    expect(denoiseNotice("rnnoise", "overloaded", true)).toBeNull();
  });
});
