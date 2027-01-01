import { expect, test } from "nsh/test";
import {
  CloudflareSfuAdapter,
  enableOpusDtx,
  isPullRejectedBeforeApply,
  isSfuJoinResponse,
  isSfuTrackInfo,
  parseSfuTracksEvent,
  parseSfuTracksResponse,
  speakerOfTrackName,
  trackNameOf,
  type SfuMediaStream,
  type SfuMediaTrack,
  type SfuPeerConnection,
  type SfuPeerEvent,
  type SfuTracksResponse,
} from "./sfu";

test("validates SFU responses, track events, DTX, and track names", () => {
  const direct = { id: "t1", session_id: "peer-a", source: "direct" as const };
  const bridge = { id: "t2", session_id: "peer-b", source: "bridge" as const, rev: "abc" };
  expect(isSfuTrackInfo(direct)).toBe(true);
  expect(isSfuTrackInfo(bridge)).toBe(true);
  expect(isSfuTrackInfo({ id: "t", session_id: "s", source: "other" })).toBe(false);
  expect(
    isSfuJoinResponse({ sfu: "cloudflare", epoch: 1, version: 2, tracks: [direct] }),
  ).toBe(true);
  expect(
    isSfuJoinResponse({
      sfu: "livekit",
      url: "wss://livekit.test",
      token: "token",
      epoch: 1,
      version: 2,
      tracks: [],
    }),
  ).toBe(true);
  expect(
    isSfuJoinResponse({ sfu: "livekit", epoch: 1, version: 2, tracks: [] }),
  ).toBe(false);
  expect(parseSfuTracksEvent({ version: 3, tracks: [bridge] })).toEqual({
    tracks: [bridge],
    version: 3,
  });
  expect(parseSfuTracksEvent({ version: 3, tracks: [{ id: "" }] })).toBeNull();
  expect(parseSfuTracksEvent({ version: "3", tracks: [] })).toBeNull();
  expect(trackNameOf(direct)).toBe("peer-a");
  expect(trackNameOf(bridge)).toBe("peer-b-bridge");
  expect(speakerOfTrackName("peer-b-bridge")).toBe("peer-b");
  expect(speakerOfTrackName("peer-a")).toBe("peer-a");
  expect(isPullRejectedBeforeApply({ status: 404 })).toBe(true);
  expect(isPullRejectedBeforeApply({ status: 409 })).toBe(false);
  expect(isPullRejectedBeforeApply(new Error("network"))).toBe(false);
  const sdp =
    "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10";
  expect(enableOpusDtx(sdp)).toContain("a=fmtp:111 minptime=10;usedtx=1");
  expect(enableOpusDtx(sdp + ";usedtx=1")).not.toContain("usedtx=1;usedtx=1");
  expect(enableOpusDtx("v=0\r\n")).toBe("v=0\r\n");
  expect(
    parseSfuTracksResponse({
      sessionDescription: { type: "answer", sdp: "v=0 answer" },
      requiresImmediateRenegotiation: false,
      tracks: [{ mid: "0", trackName: "peer-a", errorCode: null }],
    }),
  ).toEqual({
    sessionDescription: { type: "answer", sdp: "v=0 answer" },
    requiresImmediateRenegotiation: false,
    tracks: [{ mid: "0", trackName: "peer-a", errorCode: null }],
  });
  expect(parseSfuTracksResponse({ tracks: [] })).toEqual({ tracks: [] });
  expect(parseSfuTracksResponse({ sessionDescription: { type: "answer" } })).toBeNull();
  expect(parseSfuTracksResponse({ requiresImmediateRenegotiation: "no" })).toBeNull();
  expect(parseSfuTracksResponse({ tracks: [{ mid: 1 }] })).toBeNull();
  expect(parseSfuTracksResponse("bad")).toBeNull();
});

class FakeTrack implements SfuMediaTrack {
  enabled = true;
  stopped = false;
  constructor(public name = "mic") {}
  stop() {
    this.stopped = true;
  }
}

class FakeStream implements SfuMediaStream {
  constructor(private readonly tracks: SfuMediaTrack[] = []) {}
  getTracks() {
    return this.tracks;
  }
}

class FakePC implements SfuPeerConnection {
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: { sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  transceivers: {
    mid: string;
    init?: Record<string, unknown>;
    sender: { track: SfuMediaTrack; replaceTrack(track: SfuMediaTrack): Promise<void> };
  }[] = [];
  listeners = new Map<string, ((event: SfuPeerEvent) => void)[]>();
  closed = false;
  constructor(public config: Record<string, unknown>) {}
  addTransceiver(track: SfuMediaTrack, init?: Record<string, unknown>) {
    const transceiver = {
      mid: "local-mid",
      sender: {
        track,
        replaceTrack: (next: SfuMediaTrack) => {
          transceiver.sender.track = next;
          return Promise.resolve();
        },
      },
      init,
    };
    this.transceivers.push(transceiver);
    return transceiver;
  }
  createOffer() {
    return Promise.resolve({
      type: "offer",
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10",
    });
  }
  setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = { sdp: description.sdp };
    return Promise.resolve();
  }
  setRemoteDescription(description: { type: string; sdp: string }) {
    this.remoteDescription = description;
    if (description.type === "answer") {
      this.connectionState = "connected";
      this.emit("connectionstatechange", {});
    }
    return Promise.resolve();
  }
  createAnswer() {
    return Promise.resolve({ type: "answer", sdp: "v=0\r\nanswer" });
  }
  addEventListener(name: string, listener: (event: SfuPeerEvent) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  removeEventListener(name: string, listener: (event: SfuPeerEvent) => void) {
    this.listeners.set(
      name,
      (this.listeners.get(name) ?? []).filter((item) => item !== listener),
    );
  }
  emit(name: string, event: SfuPeerEvent) {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }
  close() {
    this.closed = true;
  }
}

const tick = async (count = 10) => {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

test("Cloudflare SFU adapter publishes, pulls, answers, delivers audio, and cleans up", async () => {
  const pcs: FakePC[] = [];
  const mic = new FakeTrack("mic");
  const nextMic = new FakeTrack("next-mic");
  const published: string[] = [];
  const pulled: string[][] = [];
  const answers: string[] = [];
  let pullResponse: SfuTracksResponse = {
    requiresImmediateRenegotiation: true,
    sessionDescription: { type: "offer", sdp: "v=0 remote-offer" },
    tracks: [{ mid: "remote-mid", trackName: "peer-a" }],
  };
  const api = {
    async publish(offer: { type: string; sdp: string }) {
      published.push(offer.sdp);
      return { sessionDescription: { type: "answer", sdp: "v=0 answer" } };
    },
    async pull(ids: string[]) {
      pulled.push(ids);
      return pullResponse;
    },
    async answer(answer: { type: string; sdp: string }) {
      answers.push(answer.sdp);
    },
  };
  const audio: { sessionId: string; stream: SfuMediaStream }[] = [];
  const gone: string[] = [];
  const failed: string[] = [];
  const adapter = new CloudflareSfuAdapter(
    "self-session",
    mic,
    api,
    {
      onRemoteAudio: (sessionId, stream) => audio.push({ sessionId, stream }),
      onRemoteGone: (sessionId) => gone.push(sessionId),
      onFailed: (reason) => failed.push(reason),
    },
    {
      tracks: [
        { id: "own", session_id: "self-session", source: "direct" },
        { id: "t1", session_id: "peer-a", source: "direct", rev: "r1" },
      ],
      version: 1,
    },
    {
      muted: true,
      createPeer: (config) => {
        const pc = new FakePC(config);
        pcs.push(pc);
        return pc;
      },
      createStream: (tracks) => new FakeStream(tracks as SfuMediaTrack[]),
    },
  );
  await adapter.start();
  await tick();
  const pc = pcs[0];
  expect(pc.config).toMatchObject({ bundlePolicy: "max-bundle" });
  expect(pc.transceivers).toHaveLength(1);
  expect(pc.transceivers[0].init).toMatchObject({
    direction: "sendonly",
    sendEncodings: [{ priority: "high", networkPriority: "high" }],
  });
  expect(mic.enabled).toBe(false);
  expect(published).toHaveLength(1);
  expect(published[0]).toContain("usedtx=1");
  expect(pulled).toEqual([["t1"]]);
  expect(answers).toEqual(["v=0\r\nanswer"]);

  const stream = new FakeStream([new FakeTrack("remote")]);
  pc.emit("track", { transceiver: { mid: "remote-mid" }, streams: [stream] });
  await tick();
  expect(audio).toEqual([{ sessionId: "peer-a", stream }]);

  await adapter.setMuted(false);
  expect(senderEnabled(pc)).toBe(true);
  await adapter.replaceMicTrack(nextMic);
  expect(pc.transceivers[0].sender.track).toBe(nextMic);

  adapter.updateTracks([], 2);
  await tick();
  expect(gone).toEqual(["peer-a"]);

  pullResponse = {
    tracks: [{ mid: "remote-mid2", trackName: "peer-b-bridge" }],
  };
  adapter.updateTracks(
    [{ id: "t2", session_id: "peer-b", source: "bridge", rev: "r2" }],
    3,
  );
  await tick();
  expect(pulled[pulled.length - 1]).toEqual(["t2"]);

  const originalPull = api.pull;
  api.pull = async () => {
    throw Object.assign(new Error("gone"), { status: 409 });
  };
  // Non-rejected status fails the session once connected.
  const adapter2 = new CloudflareSfuAdapter(
    "self-session",
    mic,
    api,
    {
      onRemoteAudio: () => {},
      onRemoteGone: () => {},
      onFailed: (reason) => failed.push(reason),
    },
    { tracks: [], version: 1 },
    { createPeer: (config) => new FakePC(config) },
  );
  await adapter2.start();
  adapter2.updateTracks(
    [{ id: "t3", session_id: "peer-c", source: "direct" }],
    2,
  );
  await tick();
  expect(failed).toContain("cloudflare_pull_failed");

  adapter.close();
  expect(pc.closed).toBe(true);
  expect(gone).toContain("peer-b");
  api.pull = originalPull;
});

function senderEnabled(pc: FakePC): boolean {
  return pc.transceivers[0].sender.track.enabled;
}
