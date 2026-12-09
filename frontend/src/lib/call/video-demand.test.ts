import { describe, expect, it } from "vite-plus/test";

import {
  desiredPause,
  readVideoPause,
  ReceiveHealth,
  sampleReceive,
  samePause,
  VIDEO_PAUSE,
  type ReceiveSample,
} from "./video-demand";

describe("desiredPause", () => {
  const visible = { camera: true, screen: true };
  it("receives what is on screen in a visible tab", () => {
    expect(desiredPause({ visible, documentVisible: true, cameraUnhealthy: false })).toEqual({
      camera: false,
      screen: false,
    });
  });
  it("pauses everything in a hidden tab", () => {
    expect(desiredPause({ visible, documentVisible: false, cameraUnhealthy: false })).toEqual({
      camera: true,
      screen: true,
    });
  });
  it("pauses a slot whose tile is collapsed or scrolled out", () => {
    expect(
      desiredPause({
        visible: { camera: false, screen: true },
        documentVisible: true,
        cameraUnhealthy: false,
      }),
    ).toEqual({ camera: true, screen: false });
  });
  it("pauses only the camera when the receive side cannot keep up", () => {
    expect(desiredPause({ visible, documentVisible: true, cameraUnhealthy: true })).toEqual({
      camera: true,
      screen: false,
    });
  });
});

describe("readVideoPause", () => {
  it("reads the whole wish and rejects anything else", () => {
    expect(readVideoPause({ type: VIDEO_PAUSE, seq: 3, camera: true, screen: false })).toEqual({
      seq: 3,
      pause: { camera: true, screen: false },
    });
    // A missing slot is a slot to receive.
    expect(readVideoPause({ type: VIDEO_PAUSE, seq: 1 })?.pause).toEqual({
      camera: false,
      screen: false,
    });
    expect(readVideoPause({ type: VIDEO_PAUSE, camera: true })).toBeNull();
    expect(readVideoPause({ type: "offer", seq: 1 })).toBeNull();
    expect(readVideoPause(null)).toBeNull();
  });
  it("compares wishes", () => {
    expect(samePause(undefined, { camera: true, screen: true })).toBe(false);
    expect(samePause({ camera: true, screen: false }, { camera: true, screen: false })).toBe(true);
  });
});

describe("sampleReceive", () => {
  const stats = [
    { type: "inbound-rtp", kind: "audio", mid: "0", packetsReceived: 100, packetsLost: 2 },
    {
      type: "inbound-rtp",
      kind: "video",
      mid: "1",
      trackIdentifier: "cam",
      packetsReceived: 300,
      packetsLost: 10,
      framesDecoded: 90,
      framesDropped: 5,
    },
    {
      type: "inbound-rtp",
      kind: "video",
      mid: "2",
      trackIdentifier: "screen",
      packetsReceived: 200,
      packetsLost: 0,
      framesDecoded: 10,
      framesDropped: 40,
    },
    { type: "outbound-rtp", kind: "video", packetsSent: 999 },
  ];

  it("sums packets of every inbound stream and frames of the camera only", () => {
    expect(sampleReceive(stats, { mid: "1" })).toEqual({
      packetsReceived: 600,
      packetsLost: 12,
      framesDecoded: 90,
      framesDropped: 5,
    });
  });

  it("finds the camera by its track when the stats carry no mid", () => {
    const noMid = stats.map(({ mid: _mid, ...rest }) => rest);
    expect(sampleReceive(noMid, { mid: "1", trackId: "cam" })).toMatchObject({
      framesDecoded: 90,
      framesDropped: 5,
    });
  });

  it("counts no frames when the camera is not known", () => {
    expect(sampleReceive(stats, {})).toMatchObject({ framesDecoded: 0, framesDropped: 0 });
  });
});

/** Feeds 100 packets per sample with `lost` of them lost, and `dropped` of 30 frames dropped. */
function feed(h: ReceiveHealth, steps: { lost: number; dropped?: number }[], from?: ReceiveSample) {
  let s: ReceiveSample = from ?? {
    packetsReceived: 0,
    packetsLost: 0,
    framesDecoded: 0,
    framesDropped: 0,
  };
  if (!from) h.push(s);
  const out: (boolean | null)[] = [];
  for (const { lost, dropped = 0 } of steps) {
    s = {
      packetsReceived: s.packetsReceived + 100 - lost,
      packetsLost: s.packetsLost + lost,
      framesDecoded: s.framesDecoded + 30 - dropped,
      framesDropped: s.framesDropped + dropped,
    };
    out.push(h.push(s));
  }
  return { out, last: s };
}

describe("ReceiveHealth", () => {
  it("pauses after two samples of heavy loss and not after one", () => {
    const h = new ReceiveHealth();
    expect(feed(h, [{ lost: 20 }, { lost: 0 }, { lost: 20 }, { lost: 20 }]).out).toEqual([
      null,
      null,
      null,
      true,
    ]);
    expect(h.paused).toBe(true);
  });

  it("pauses when the decoder drops frames (CPU)", () => {
    const h = new ReceiveHealth();
    expect(
      feed(h, [
        { lost: 0, dropped: 15 },
        { lost: 0, dropped: 15 },
      ]).out,
    ).toEqual([null, true]);
  });

  it("resumes after five good samples and waits twice as long after a resume that failed", () => {
    const h = new ReceiveHealth();
    let r = feed(h, [{ lost: 20 }, { lost: 20 }]);
    r = feed(h, Array(5).fill({ lost: 0 }), r.last);
    expect(r.out).toEqual([null, null, null, null, false]);
    // Bad again right away: the resume failed.
    r = feed(h, [{ lost: 20 }, { lost: 20 }], r.last);
    expect(r.out[1]).toBe(true);
    r = feed(h, Array(10).fill({ lost: 0 }), r.last);
    expect(r.out.indexOf(false)).toBe(9);
  });

  it("ignores samples with too few packets and counters that went back", () => {
    const h = new ReceiveHealth();
    h.push({ packetsReceived: 1000, packetsLost: 0, framesDecoded: 0, framesDropped: 0 });
    expect(
      h.push({ packetsReceived: 1005, packetsLost: 5, framesDecoded: 0, framesDropped: 0 }),
    ).toBeNull();
    // A rebuilt connection starts its counters again.
    expect(
      h.push({ packetsReceived: 10, packetsLost: 0, framesDecoded: 0, framesDropped: 0 }),
    ).toBe(null);
    expect(h.paused).toBe(false);
  });
});
