// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vite-plus/test";

import { AudioCallMedia } from "./audio-media";

function fakeTrack(label: string) {
  return { kind: "audio", label, enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack & {
    stop: ReturnType<typeof vi.fn>;
  };
}
function fakeStream(track: MediaStreamTrack) {
  return { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
}
function fakePeer(reject: (track: MediaStreamTrack | null) => boolean) {
  const sender = {
    track: null as MediaStreamTrack | null,
    replaceTrack: vi.fn(async (track: MediaStreamTrack | null) => {
      if (reject(track)) throw new Error("rejected");
      sender.track = track;
    }),
  };
  const pc = { signalingState: "stable", getSenders: () => [sender] };
  return { pc, sender };
}

function mediaWith(oldTrack: MediaStreamTrack, peers: ReturnType<typeof fakePeer>[]) {
  const media = new AudioCallMedia("me", [], () => {});
  const internals = media as unknown as { stream: MediaStream; peers: Map<string, unknown> };
  internals.stream = fakeStream(oldTrack);
  peers.forEach((peer, i) => {
    peer.sender.track = oldTrack;
    internals.peers.set(`p${i}`, { pc: peer.pc });
  });
  return media;
}

describe("AudioCallMedia.replaceMicrophone", () => {
  it("差し替えたら古いマイクを止め、ミュートを引き継ぐ", async () => {
    const oldTrack = fakeTrack("old");
    oldTrack.enabled = false;
    const peer = fakePeer(() => false);
    const media = mediaWith(oldTrack, [peer]);
    const next = fakeTrack("new");
    await expect(media.replaceMicrophone(fakeStream(next))).resolves.toBe(true);
    expect(peer.sender.track).toBe(next);
    expect(next.enabled).toBe(false);
    expect(oldTrack.stop).toHaveBeenCalled();
    expect(next.stop).not.toHaveBeenCalled();
    expect(media.micTrack()).toBe(next);
  });

  it("どれかのピアが拒んだら、古いトラックに戻して新しいマイクを止める", async () => {
    const oldTrack = fakeTrack("old");
    const next = fakeTrack("new");
    const accepted = fakePeer(() => false);
    const rejected = fakePeer((track) => track === next);
    const media = mediaWith(oldTrack, [accepted, rejected]);
    await expect(media.replaceMicrophone(fakeStream(next))).resolves.toBe(false);
    expect(accepted.sender.track).toBe(oldTrack);
    expect(rejected.sender.track).toBe(oldTrack);
    expect(oldTrack.stop).not.toHaveBeenCalled();
    expect(next.stop).toHaveBeenCalled();
    expect(media.micTrack()).toBe(oldTrack);
  });
});
