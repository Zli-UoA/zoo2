import { describe, expect, it, vi } from "vite-plus/test";

import { discardPendingTracks, pendingTrack } from "./pending-track";

function fakeTrack() {
  return { stop: vi.fn() } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
}

function deferred() {
  let resolve!: (t: MediaStreamTrack) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<MediaStreamTrack>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("pendingTrack", () => {
  it("stops a track picked after leaving the call, when it arrives", async () => {
    const pending = new Set<() => void>();
    const pick = deferred();
    const p = pendingTrack(pick.promise, pending);
    // Leaving while the picker is still open (an earlier task holds the queue).
    discardPendingTracks(pending);
    expect(pending.size).toBe(0);
    expect(p.dropped).toBe(true);
    const track = fakeTrack();
    pick.resolve(track);
    await flush();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("stops a track already picked but not adopted, at once", async () => {
    const pending = new Set<() => void>();
    const pick = deferred();
    pendingTrack(pick.promise, pending);
    const track = fakeTrack();
    pick.resolve(track);
    await flush();
    expect(track.stop).not.toHaveBeenCalled();
    discardPendingTracks(pending);
    expect(track.stop).toHaveBeenCalledTimes(1);
    discardPendingTracks(pending);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("leaves an adopted track alone", async () => {
    const pending = new Set<() => void>();
    const pick = deferred();
    const p = pendingTrack(pick.promise, pending);
    const track = fakeTrack();
    pick.resolve(track);
    await p.promise;
    p.adopt();
    discardPendingTracks(pending);
    expect(track.stop).not.toHaveBeenCalled();
    expect(p.dropped).toBe(false);
  });

  it("unregisters a pick that was cancelled", async () => {
    const pending = new Set<() => void>();
    const pick = deferred();
    pendingTrack(pick.promise, pending);
    pick.reject(new DOMException("cancelled", "NotAllowedError"));
    await flush();
    expect(pending.size).toBe(0);
  });

  it("stops every pending pick", async () => {
    const pending = new Set<() => void>();
    const a = deferred();
    const b = deferred();
    pendingTrack(a.promise, pending);
    pendingTrack(b.promise, pending);
    const [ta, tb] = [fakeTrack(), fakeTrack()];
    a.resolve(ta);
    await flush();
    discardPendingTracks(pending);
    b.resolve(tb);
    await flush();
    expect(ta.stop).toHaveBeenCalledTimes(1);
    expect(tb.stop).toHaveBeenCalledTimes(1);
  });
});
