import { describe, expect, it } from "vite-plus/test";

import {
  effectiveLevel,
  encodingFor,
  gradeLink,
  LinkQuality,
  sampleLink,
  type LinkSample,
} from "./media-quality";

function sample(over: Partial<LinkSample> & { at: number }): LinkSample {
  return {
    packetsSent: 0,
    packetsLost: 0,
    rttMs: 50,
    availableOutgoingBitrate: null,
    limitation: "none",
    ...over,
  };
}

/** Feeds samples 2 seconds apart, each adding `sent` packets and `lost` losses. */
function feed(
  q: LinkQuality,
  steps: { lost: number; rttMs?: number }[],
  start = { sent: 0, lost: 0, at: 0 },
) {
  const levels: string[] = [];
  let { sent, lost, at } = start;
  for (const s of steps) {
    sent += 100;
    lost += s.lost;
    at += 2000;
    q.push(sample({ at, packetsSent: sent, packetsLost: lost, rttMs: s.rttMs ?? 50 }), 400_000);
    levels.push(q.level);
  }
  return { levels, end: { sent, lost, at } };
}

describe("sampleLink", () => {
  it("sums every sent stream with a remote report and reads the limitation", () => {
    const s = sampleLink(
      [
        { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: 100 },
        {
          id: "v",
          type: "outbound-rtp",
          kind: "video",
          packetsSent: 300,
          qualityLimitationReason: "bandwidth",
        },
        { id: "ra", type: "remote-inbound-rtp", localId: "a", packetsLost: 1, roundTripTime: 0.04 },
        { id: "rv", type: "remote-inbound-rtp", localId: "v", packetsLost: 5, roundTripTime: 0.06 },
        {
          id: "p",
          type: "candidate-pair",
          nominated: true,
          state: "succeeded",
          availableOutgoingBitrate: 900_000,
        },
      ],
      1,
    );
    expect(s).toMatchObject({
      packetsSent: 400,
      packetsLost: 6,
      rttMs: 60,
      availableOutgoingBitrate: 900_000,
      limitation: "bandwidth",
    });
  });
});

describe("gradeLink", () => {
  const prev = sample({ at: 0, packetsSent: 0, packetsLost: 0 });
  it("uses the loss between two samples, not the total", () => {
    const next = sample({ at: 2000, packetsSent: 200, packetsLost: 10 });
    expect(gradeLink(prev, next, 50, 0)).toMatchObject({ grade: "bad", lossRatio: 10 / 200 });
  });
  it("counts the lost packets within the packets sent (10 of 100 is 10%)", () => {
    const next = sample({ at: 2000, packetsSent: 100, packetsLost: 10 });
    expect(gradeLink(prev, next, 50, 0)).toMatchObject({ grade: "severe", lossRatio: 0.1 });
    const three = sample({ at: 2000, packetsSent: 100, packetsLost: 3 });
    expect(gradeLink(prev, three, 50, 0)).toMatchObject({ grade: "bad", lossRatio: 0.03 });
  });
  it("judges RTT by its rise over the lowest RTT, so a far link is not always bad", () => {
    const next = sample({ at: 2000, packetsSent: 200, rttMs: 450 });
    expect(gradeLink(prev, next, 420, 0).grade).toBe("good");
    expect(gradeLink(prev, next, 40, 0).grade).toBe("severe");
  });
  it("ignores loss when too few packets were sent", () => {
    const next = sample({ at: 2000, packetsSent: 5, packetsLost: 5 });
    expect(gradeLink(prev, next, 50, 0).lossRatio).toBeNull();
  });
  it("treats an estimate below what is being sent as bad", () => {
    const next = sample({
      at: 2000,
      packetsSent: 200,
      availableOutgoingBitrate: 200_000,
      limitation: "bandwidth",
    });
    expect(gradeLink(prev, next, 50, 400_000).grade).toBe("bad");
    // A still screen sends little, so the estimate stays low on a good link. The encoder is not held back.
    const still = sample({
      at: 2000,
      packetsSent: 200,
      availableOutgoingBitrate: 200_000,
      limitation: "none",
    });
    expect(gradeLink(prev, still, 50, 1_500_000).grade).not.toBe("bad");
  });
});

describe("LinkQuality", () => {
  it("steps down after two bad samples, not one", () => {
    const q = new LinkQuality();
    const { levels } = feed(q, [{ lost: 0 }, { lost: 6 }, { lost: 6 }]);
    expect(levels).toEqual(["high", "high", "medium"]);
  });
  it("stops at low on a bad link and pauses only on a severe one", () => {
    const q = new LinkQuality();
    const bad = feed(
      q,
      Array.from({ length: 9 }, () => ({ lost: 6 })),
    );
    expect(q.level).toBe("low");
    feed(q, [{ lost: 20 }, { lost: 20 }], bad.end);
    expect(q.level).toBe("paused");
  });
  it("never raises a paused link on a merely bad sample", () => {
    const q = new LinkQuality();
    const severe = feed(
      q,
      Array.from({ length: 9 }, () => ({ lost: 20 })),
    );
    expect(q.level).toBe("paused");
    feed(q, [{ lost: 6 }, { lost: 6 }], severe.end);
    expect(q.level).toBe("paused");
  });
  it("steps up one level after about 10 good seconds", () => {
    const q = new LinkQuality();
    const down = feed(q, [{ lost: 0 }, { lost: 6 }, { lost: 6 }]);
    expect(q.level).toBe("medium");
    const { levels } = feed(
      q,
      Array.from({ length: 5 }, () => ({ lost: 0 })),
      down.end,
    );
    expect(levels).toEqual(["medium", "medium", "medium", "medium", "high"]);
  });
  it("waits twice as long after a step up that failed", () => {
    const q = new LinkQuality();
    let r = feed(q, [{ lost: 0 }, { lost: 6 }, { lost: 6 }]);
    r = feed(
      q,
      Array.from({ length: 5 }, () => ({ lost: 0 })),
      r.end,
    );
    expect(q.level).toBe("high");
    r = feed(q, [{ lost: 6 }, { lost: 6 }], r.end);
    expect(q.level).toBe("medium");
    const { levels } = feed(
      q,
      Array.from({ length: 10 }, () => ({ lost: 0 })),
      r.end,
    );
    expect(levels.indexOf("high")).toBe(9);
  });
});

describe("encodingFor", () => {
  it("lowers the camera resolution and keeps the screen resolution at medium", () => {
    expect(encodingFor("camera", "medium", 1).scaleResolutionDownBy).toBe(2);
    expect(encodingFor("screen", "low", 1).maxFramerate).toBe(2);
  });
  it("pauses only the camera", () => {
    expect(encodingFor("camera", "paused", 1).active).toBe(false);
    expect(encodingFor("screen", "paused", 1).active).toBe(true);
  });
  it("caps every sender with three or more peers and when the CPU is the limit", () => {
    expect(encodingFor("screen", "high", 3)).toEqual(encodingFor("screen", "medium", 1));
    expect(encodingFor("camera", "high", 1, true)).toEqual(encodingFor("camera", "medium", 1));
    expect(encodingFor("camera", "high", 4, true)).toEqual(encodingFor("camera", "low", 1));
  });
});

describe("effectiveLevel", () => {
  it("is what is actually sent, so the sender's tile shows a cap even on a good link", () => {
    expect(effectiveLevel("high", 1)).toBe("high");
    expect(effectiveLevel("high", 3)).toBe("medium");
    expect(effectiveLevel("high", 1, true)).toBe("medium");
    expect(effectiveLevel("high", 3, true)).toBe("low");
    expect(effectiveLevel("paused", 3, true)).toBe("paused");
  });
});
