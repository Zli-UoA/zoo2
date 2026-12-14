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
function fakePeer(
  reject: (track: MediaStreamTrack | null) => boolean,
  hang: (track: MediaStreamTrack | null) => boolean = () => false,
) {
  const sender = {
    track: null as MediaStreamTrack | null,
    replaceTrack: vi.fn(async (track: MediaStreamTrack | null) => {
      // 閉じた接続の replaceTrack のように、解決しないまま残る
      if (hang(track)) return new Promise<void>(() => {});
      if (reject(track)) throw new Error("rejected");
      sender.track = track;
    }),
  };
  const pc = { signalingState: "stable", getSenders: () => [sender], close: vi.fn() };
  return { pc, sender };
}

function mediaWith(oldTrack: MediaStreamTrack, peers: ReturnType<typeof fakePeer>[]) {
  const media = new AudioCallMedia("me", [], () => {});
  const internals = media as unknown as { stream: MediaStream; peers: Map<string, unknown> };
  internals.stream = fakeStream(oldTrack);
  peers.forEach((peer, i) => {
    peer.sender.track = oldTrack;
    internals.peers.set(`p${i}`, { pc: peer.pc, audio: { pause: () => {}, srcObject: null } });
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

  it("取り消しを待つあいだに閉じたら、古いマイクも新しいマイクも止める", async () => {
    const oldTrack = fakeTrack("old");
    const next = fakeTrack("new");
    // 新しいトラックは受け入れるが、古いトラックへ戻す replaceTrack が終わらない
    const accepted = fakePeer(
      () => false,
      (track) => track === oldTrack,
    );
    const rejected = fakePeer((track) => track === next);
    const media = mediaWith(oldTrack, [accepted, rejected]);
    const replacing = media.replaceMicrophone(fakeStream(next));
    await vi.waitFor(() => expect(accepted.sender.replaceTrack).toHaveBeenCalledWith(oldTrack));
    media.close();
    await expect(replacing).resolves.toBe(false);
    expect(oldTrack.stop).toHaveBeenCalled();
    expect(next.stop).toHaveBeenCalled();
  });

  it("取り消しを待つあいだは古いマイクを送らせ、ミュートは新旧の両方に反映する", async () => {
    const oldTrack = fakeTrack("old");
    const next = fakeTrack("new");
    // 古いトラックへ戻す replaceTrack を、テストが解決するまで待たせる
    let finishRollback = () => {};
    const accepted = fakePeer(() => false);
    accepted.sender.replaceTrack.mockImplementation(async (track: MediaStreamTrack | null) => {
      if (track === oldTrack) await new Promise<void>((resolve) => (finishRollback = resolve));
      accepted.sender.track = track;
    });
    const rejected = fakePeer((track) => track === next);
    const media = mediaWith(oldTrack, [accepted, rejected]);
    const replacing = media.replaceMicrophone(fakeStream(next));
    await vi.waitFor(() => expect(accepted.sender.replaceTrack).toHaveBeenCalledWith(oldTrack));
    // このあいだに参加したピア（peer()）は、送信中のマイク（this.stream）として古いトラックを使う
    expect(media.micTrack()).toBe(oldTrack);
    // まだ新しいトラックを送っている送信側があるので、ミュートは両方に反映する
    media.mute(true);
    expect(oldTrack.enabled).toBe(false);
    expect(next.enabled).toBe(false);
    finishRollback();
    await expect(replacing).resolves.toBe(false);
    expect(accepted.sender.track).toBe(oldTrack);
    expect(oldTrack.enabled).toBe(false);
    expect(next.stop).toHaveBeenCalled();
    expect(oldTrack.stop).not.toHaveBeenCalled();
  });
});
