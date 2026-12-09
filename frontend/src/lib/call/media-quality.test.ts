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
    rttMs: 50,
    availableOutgoingBitrate: null,
    bytesSent: 0,
    reports: {},
    limitation: "none",
    ...over,
  };
}

/** Feeds samples 2 seconds apart, each sending 100 packets with a new report that lost `lost` of them. */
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
    q.push(
      sample({
        at,
        packetsSent: sent,
        reports: { rv: { seq: at, fractionLost: s.lost / 100 } },
        rttMs: s.rttMs ?? 50,
      }),
    );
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
      rttMs: 60,
      availableOutgoingBitrate: 900_000,
      limitation: "bandwidth",
    });
  });
});

describe("sampleLink RTT", () => {
  it("prefers the remote reports' RTT to the candidate pair's, whatever the order", () => {
    const pair = {
      id: "p",
      type: "candidate-pair",
      nominated: true,
      state: "succeeded",
      currentRoundTripTime: 0.25,
    };
    const remote = { id: "rv", type: "remote-inbound-rtp", roundTripTime: 0.05 };
    expect(sampleLink([pair, remote], 1).rttMs).toBe(50);
    expect(sampleLink([remote, pair], 1).rttMs).toBe(50);
    expect(sampleLink([pair], 1).rttMs).toBe(250);
  });
});

describe("gradeLink", () => {
  const prev = sample({ at: 0, packetsSent: 0, reports: { rv: { seq: 0, fractionLost: 0 } } });
  const reported = (fractionLost: number, packetsSent = 100) =>
    sample({ at: 2000, packetsSent, reports: { rv: { seq: 1, fractionLost } } });
  it("grades the loss of the new report", () => {
    expect(gradeLink(prev, reported(0.1), 50)).toMatchObject({ grade: "severe", lossRatio: 0.1 });
    expect(gradeLink(prev, reported(0.03), 50)).toMatchObject({ grade: "bad", lossRatio: 0.03 });
    expect(gradeLink(prev, reported(0), 50)).toMatchObject({ grade: "good", lossRatio: 0 });
  });
  it("leaves the loss unknown, not pending, when the browser gives no fractionLost", () => {
    const bare = (at: number) => sample({ at, packetsSent: at / 20 });
    expect(gradeLink(bare(0), bare(2000), 50)).toMatchObject({
      grade: "good",
      lossRatio: null,
      lossPending: false,
    });
  });
  it("judges RTT by its rise over the lowest RTT, so a far link is not always bad", () => {
    const next = sample({ at: 2000, packetsSent: 200, rttMs: 450 });
    expect(gradeLink(prev, next, 420).grade).toBe("good");
    expect(gradeLink(prev, next, 40).grade).toBe("severe");
  });
  it("ignores loss when too few packets were sent", () => {
    const next = reported(0.5, 5);
    expect(gradeLink(prev, next, 50).lossRatio).toBeNull();
  });
  it("treats an estimate below the measured send rate as bad", () => {
    // 400 kbps for 2 seconds is 100,000 bytes; the estimate is half that.
    const next = sample({
      at: 2000,
      packetsSent: 200,
      bytesSent: 100_000,
      availableOutgoingBitrate: 200_000,
      limitation: "other",
    });
    expect(gradeLink(prev, next, 50).grade).toBe("bad");
  });
  it("does not take the encoder caps for the send rate (a still screen share)", () => {
    // 150 kbps actually sent under a 1.5 Mbps cap, with a 900 kbps estimate: the link is fine.
    const still = sample({
      at: 2000,
      packetsSent: 200,
      bytesSent: 37_500,
      availableOutgoingBitrate: 900_000,
      limitation: "other",
    });
    expect(gradeLink(prev, still, 50).grade).not.toBe("bad");
    // The encoder is not held back: a low estimate alone is not a bad link.
    const idle = sample({
      at: 2000,
      packetsSent: 200,
      bytesSent: 100_000,
      availableOutgoingBitrate: 200_000,
      limitation: "none",
    });
    expect(gradeLink(prev, idle, 50).grade).not.toBe("bad");
  });
  it("reads loss from each new report's own interval, with the first report as a baseline", () => {
    const first = sample({
      at: 2000,
      packetsSent: 100,
      reports: { rv: { seq: 1, fractionLost: 0.5 } },
    });
    // A stream's first report says nothing about this poll.
    expect(gradeLink(sample({ at: 0 }), first, 50).lossRatio).toBeNull();
    // Two polls' loss arriving in one late report is that report's fraction, not all of it in one poll.
    const late = sample({
      at: 4000,
      packetsSent: 200,
      reports: { rv: { seq: 2, fractionLost: 0.06 } },
    });
    expect(gradeLink(first, late, 50)).toMatchObject({ lossRatio: 0.06, grade: "bad" });
    // No new report since the last poll: no loss reading.
    const quiet = sample({
      at: 6000,
      packetsSent: 300,
      reports: { rv: { seq: 2, fractionLost: 0.06 } },
    });
    expect(gradeLink(late, quiet, 50).lossRatio).toBeNull();
  });
});

describe("sampleLink reports", () => {
  const out = { id: "v", type: "outbound-rtp", kind: "video", packetsSent: 300 };
  const remote = {
    id: "rv",
    type: "remote-inbound-rtp",
    localId: "v",
    fractionLost: 0.02,
    timestamp: 5000,
  };
  it("tells new reports by reportsReceived, else timestamp (not RTT measurements)", () => {
    expect(sampleLink([out, { ...remote, reportsReceived: 4 }], 1).reports).toEqual({
      rv: { seq: 4, fractionLost: 0.02 },
    });
    // roundTripTimeMeasurements skips reports without a valid RTT, so it is not used.
    expect(sampleLink([out, { ...remote, roundTripTimeMeasurements: 3 }], 1).reports).toEqual({
      rv: { seq: 5000, fractionLost: 0.02 },
    });
    expect(sampleLink([out, remote], 1).reports).toEqual({ rv: { seq: 5000, fractionLost: 0.02 } });
  });
  it("reads a report only once when the browser does not count its reports", () => {
    const at = (t: number, sent: number, lost: number, reportAt: number, fractionLost: number) =>
      sampleLink(
        [
          { ...out, packetsSent: sent },
          { ...remote, packetsLost: lost, fractionLost, timestamp: reportAt },
        ],
        t,
      );
    const first = at(0, 0, 0, 0, 0);
    // A late report moved packetsLost by 12 in one poll, but its own interval lost only 1%.
    const late = at(2000, 100, 12, 1900, 0.01);
    expect(gradeLink(first, late, 50)).toMatchObject({ lossRatio: 0.01, lossPending: false });
    // The same report on the next poll is not read again.
    const again = at(4000, 200, 12, 1900, 0.01);
    expect(gradeLink(late, again, 50)).toMatchObject({ lossRatio: null, lossPending: true });
  });
  it("does not step down on one lossy report read over two polls", () => {
    const q = new LinkQuality();
    const at = (t: number, reportAt: number, fractionLost: number) =>
      sampleLink(
        [
          { ...out, packetsSent: t / 20 },
          { ...remote, fractionLost, timestamp: reportAt },
        ],
        t,
      );
    for (const s of [at(0, 0, 0), at(2000, 1900, 0.06), at(4000, 1900, 0.06), at(6000, 5900, 0)])
      q.push(s);
    expect(q.level).toBe("high");
  });
});

describe("LinkQuality", () => {
  it("keeps a bad run across polls that bring no new report", () => {
    const q = new LinkQuality();
    // Reports every 4 seconds, polls every 2: each report says 6% loss.
    const reportAt = (at: number, count: number) =>
      sample({ at, packetsSent: at / 20, reports: { rv: { seq: count, fractionLost: 0.06 } } });
    const levels = [
      reportAt(0, 1),
      reportAt(2000, 2),
      reportAt(4000, 2),
      reportAt(6000, 3),
      reportAt(8000, 3),
    ].map((s) => (q.push(s), q.level));
    expect(levels).toEqual(["high", "high", "high", "medium", "medium"]);
  });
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
