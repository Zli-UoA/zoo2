import { describe, expect, it } from "vite-plus/test";
import { IDLE_MS, LEASE_MS, remainingSeconds, shouldSend } from "./presenceHub";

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
  });
});
