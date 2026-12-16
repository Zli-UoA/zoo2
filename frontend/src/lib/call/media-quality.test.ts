import { describe, expect, it } from "vite-plus/test";

import {
  audioBitrateFor,
  FrameRate,
  pickScreenFps,
  planEncoding,
  ScreenMotion,
  screenInputFps,
  UplinkBudget,
  effectiveLevel,
  explainSendLevel,
  encodingFor,
  gradeLink,
  LinkQuality,
  REDUCED_AUDIO_BITRATE,
  sampleLink,
  sendsVideo,
  isCrowded,
  summarizeSendLevels,
  type BudgetReading,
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
  const sendLevels: string[] = [];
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
        // Each poll brings a new RTT measurement
        rtts: { rv: { seq: at, rttMs: s.rttMs ?? 50 } },
      }),
    );
    levels.push(q.level);
    sendLevels.push(q.sendLevel);
  }
  return { levels, sendLevels, end: { sent, lost, at } };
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
  it("counts congestion only on loss, an RTT rise or an estimate below the send rate", () => {
    // A screen with motion at its 1.5 Mbps cap: the encoder says bandwidth, the estimate is 3 Mbps
    const atCap = sample({
      at: 2000,
      packetsSent: 200,
      bytesSent: 375_000,
      availableOutgoingBitrate: 3_000_000,
      limitation: "bandwidth",
    });
    expect(gradeLink(prev, atCap, 50)).toMatchObject({ grade: "bad", congested: false });
    expect(gradeLink(prev, reported(0.03), 50)).toMatchObject({ grade: "bad", congested: true });
    const starved = sample({
      at: 2000,
      packetsSent: 200,
      bytesSent: 100_000,
      availableOutgoingBitrate: 200_000,
      limitation: "bandwidth",
    });
    expect(gradeLink(prev, starved, 50).congested).toBe(true);
    const rising = sample({ at: 2000, packetsSent: 200, rttMs: 300 });
    expect(gradeLink(prev, rising, 50).congested).toBe(true);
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

describe("LinkQuality audio guard", () => {
  const severe = (n: number) => Array.from({ length: n }, () => ({ lost: 20 }));
  const good = (n: number) => Array.from({ length: n }, () => ({ lost: 0 }));

  it("stops all video after three severe samples in a row, not two", () => {
    const q = new LinkQuality();
    const { sendLevels } = feed(q, [{ lost: 0 }, ...severe(3)]);
    expect(sendLevels).toEqual(["high", "high", "medium", "audio"]);
    expect(q.audioOnly).toBe(true);
    // The ladder waits at its bottom, so the video comes back at the lowest step
    expect(q.level).toBe("paused");
  });
  it("does not stop the video on a merely bad link, however long", () => {
    const q = new LinkQuality();
    feed(
      q,
      Array.from({ length: 20 }, () => ({ lost: 6 })),
    );
    expect(q.audioOnly).toBe(false);
    expect(q.sendLevel).toBe("low");
  });
  it("starts over when a severe run is broken by a better sample", () => {
    const q = new LinkQuality();
    feed(q, [{ lost: 0 }, ...severe(2), { lost: 6 }, ...severe(2)]);
    expect(q.audioOnly).toBe(false);
  });
  it("keeps a severe run across polls without a new report", () => {
    const q = new LinkQuality();
    const reportAt = (at: number, seq: number) =>
      sample({ at, packetsSent: at / 20, reports: { rv: { seq, fractionLost: 0.2 } } });
    for (const [at, seq] of [
      [0, 1],
      [2000, 2],
      [4000, 2],
      [6000, 3],
      [8000, 3],
    ])
      q.push(reportAt(at, seq));
    expect(q.audioOnly).toBe(false);
    q.push(reportAt(10000, 4));
    expect(q.audioOnly).toBe(true);
  });
  it("also guards on a rising RTT (queueing), with no loss", () => {
    const q = new LinkQuality();
    feed(q, [{ lost: 0 }, ...Array.from({ length: 3 }, () => ({ lost: 0, rttMs: 500 }))]);
    expect(q.sendLevel).toBe("audio");
  });
  it("lets the video back after about 10 good seconds, from paused, and does not climb while guarded", () => {
    const q = new LinkQuality();
    const down = feed(q, [{ lost: 0 }, ...severe(3)]);
    const { sendLevels } = feed(q, good(5), down.end);
    expect(sendLevels).toEqual(["audio", "audio", "audio", "audio", "paused"]);
  });
  it("needs good samples to let the video back, not merely ok ones", () => {
    const q = new LinkQuality();
    const down = feed(q, [{ lost: 0 }, ...severe(3)]);
    // 2% loss is neither bad nor good
    feed(
      q,
      Array.from({ length: 10 }, () => ({ lost: 2 })),
      down.end,
    );
    expect(q.sendLevel).toBe("audio");
  });
  it("waits twice as long after a release that failed", () => {
    const q = new LinkQuality();
    let r = feed(q, [{ lost: 0 }, ...severe(3)]);
    r = feed(q, good(5), r.end);
    expect(q.audioOnly).toBe(false);
    r = feed(q, severe(3), r.end);
    expect(q.audioOnly).toBe(true);
    const { sendLevels } = feed(q, good(10), r.end);
    expect(sendLevels.indexOf("paused")).toBe(9);
  });
  it("forgets failed releases after a long calm run", () => {
    const q = new LinkQuality();
    let r = feed(q, [{ lost: 0 }, ...severe(3)]);
    r = feed(q, good(5), r.end);
    r = feed(q, severe(3), r.end);
    r = feed(q, good(10), r.end);
    r = feed(q, good(40), r.end);
    r = feed(q, severe(3), r.end);
    const { sendLevels } = feed(q, good(5), r.end);
    expect(sendLevels[4]).toBe("paused");
  });
  it("reports the change of send level when the guard turns on and off", () => {
    const q = new LinkQuality();
    const r = feed(q, [{ lost: 0 }, ...severe(2)]);
    r.end.at += 2000;
    r.end.sent += 100;
    const on = q.push(
      sample({
        at: r.end.at,
        packetsSent: r.end.sent,
        reports: { rv: { seq: r.end.at, fractionLost: 0.2 } },
      }),
    );
    expect(on?.level).toBe("audio");
  });
});

describe("RTT of stopped streams", () => {
  /** Stats of a link whose audio reports keep coming and whose (stopped) video report is frozen. */
  const stats = (at: number, n: number, audioRtt: number, videoRtt: number, videoN: number) =>
    sampleLink(
      [
        { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: n * 100 },
        { id: "v", type: "outbound-rtp", kind: "video", packetsSent: 5000 },
        {
          id: "ra",
          type: "remote-inbound-rtp",
          localId: "a",
          reportsReceived: n,
          roundTripTimeMeasurements: n,
          fractionLost: 0,
          roundTripTime: audioRtt / 1000,
        },
        {
          id: "rv",
          type: "remote-inbound-rtp",
          localId: "v",
          reportsReceived: videoN,
          roundTripTimeMeasurements: videoN,
          fractionLost: 0,
          roundTripTime: videoRtt / 1000,
        },
      ],
      at,
    );

  it("judges only the RTTs measured since the last poll", () => {
    const q = new LinkQuality();
    q.push(stats(0, 1, 50, 50, 1));
    // The video's last report says 500 ms, then the video stops and its report never changes again
    q.push(stats(2000, 2, 50, 500, 2));
    const readings = [3, 4, 5].map((n) => (q.push(stats(n * 2000, n, 50, 500, 2)), q.reading));
    for (const r of readings) expect(r?.rttRiseMs).toBe(0);
  });
  it("lets the video back once the audio's own RTT is good, whatever the stopped video's last RTT", () => {
    const q = new LinkQuality();
    q.push(stats(0, 1, 50, 50, 1));
    // Severe: both streams report a high RTT, so the guard stops the video
    for (const n of [2, 3, 4]) q.push(stats(n * 2000, n, 600, 600, n));
    expect(q.audioOnly).toBe(true);
    // The video report stays at 600 ms; the audio recovers
    for (const n of [5, 6, 7, 8, 9]) q.push(stats(n * 2000, n, 50, 600, 4));
    expect(q.audioOnly).toBe(false);
  });
  it("keeps the runs over polls with no new RTT when the loss is not read (no fractionLost)", () => {
    // RTT measured every 4 seconds, polled every 2; no fractionLost at all
    const at = (t: number, n: number, rtt: number) =>
      sampleLink(
        [
          { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: t / 20 },
          {
            id: "ra",
            type: "remote-inbound-rtp",
            localId: "a",
            roundTripTimeMeasurements: n,
            roundTripTime: rtt / 1000,
          },
        ],
        t,
      );
    const q = new LinkQuality();
    q.push(at(0, 1, 50));
    const polls: [number, number][] = [
      [2000, 1],
      [4000, 2],
      [6000, 2],
      [8000, 3],
      [10000, 3],
    ];
    for (const [t, n] of polls) q.push(at(t, n, 500));
    expect(q.reading?.pending).toBe(true);
    expect(q.audioOnly).toBe(false);
    q.push(at(12000, 4, 500));
    expect(q.audioOnly).toBe(true);
  });
  it("breaks the calm run on a starved poll, even with no new RTT", () => {
    // No fractionLost; the RTT is measured every other poll
    const at = (t: number, n: number, rtt: number, available: number | null = null) =>
      sampleLink(
        [
          {
            id: "a",
            type: "outbound-rtp",
            kind: "audio",
            packetsSent: t / 20,
            bytesSent: t * 10,
          },
          {
            id: "ra",
            type: "remote-inbound-rtp",
            localId: "a",
            roundTripTimeMeasurements: n,
            roundTripTime: rtt / 1000,
          },
          ...(available === null
            ? []
            : [
                {
                  id: "p",
                  type: "candidate-pair",
                  nominated: true,
                  state: "succeeded",
                  availableOutgoingBitrate: available,
                },
              ]),
        ],
        t,
      );
    const q = new LinkQuality();
    q.push(at(0, 1, 50));
    // Severe three times: guarded
    for (const n of [2, 3, 4]) q.push(at(n * 2000, n, 600));
    expect(q.audioOnly).toBe(true);
    // Four good polls
    for (const n of [5, 6, 7, 8]) q.push(at(n * 2000, n, 50));
    expect(q.reading?.grade).toBe("good");
    // A poll with no new RTT, but the bandwidth limit says bad
    q.push(at(18000, 8, 50, 1000));
    expect(q.reading?.grade).toBe("bad");
    expect(q.reading?.pending).toBe(false);
    q.push(at(20000, 9, 50));
    expect(q.audioOnly).toBe(true);
  });
  it("keeps the severe run over a bandwidth-only bad poll, and guards on steady loss", () => {
    // Loss reports every 4 seconds say 20%; the video stays bandwidth-limited all along
    const at = (t: number, n: number) =>
      sampleLink(
        [
          { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: t / 20 },
          {
            id: "v",
            type: "outbound-rtp",
            kind: "video",
            packetsSent: 0,
            qualityLimitationReason: "bandwidth",
          },
          {
            id: "ra",
            type: "remote-inbound-rtp",
            localId: "a",
            reportsReceived: n,
            roundTripTimeMeasurements: n,
            fractionLost: 0.2,
            roundTripTime: 0.05,
          },
        ],
        t,
      );
    const q = new LinkQuality();
    q.push(at(0, 1));
    const grades: string[] = [];
    for (const [t, n] of [
      [2000, 2],
      [4000, 2],
      [6000, 3],
      [8000, 3],
    ]) {
      q.push(at(t, n));
      grades.push(q.reading!.grade);
    }
    expect(grades).toEqual(["severe", "bad", "severe", "bad"]);
    expect(q.audioOnly).toBe(false);
    q.push(at(10000, 4));
    expect(q.audioOnly).toBe(true);
  });
  /** A candidate pair without `responsesReceived` (no remote report has an RTT). */
  const bareP = (t: number, rtt: number) =>
    sampleLink(
      [
        { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: t / 20 },
        {
          id: "p",
          type: "candidate-pair",
          nominated: true,
          state: "succeeded",
          currentRoundTripTime: rtt / 1000,
        },
      ],
      t,
    );
  it("does not count a candidate pair's RTT again while its value stays the same", () => {
    // No responsesReceived: one slow measurement stays on the pair over four polls
    const q = new LinkQuality();
    q.push(bareP(0, 50));
    for (const t of [2000, 4000, 6000, 8000]) q.push(bareP(t, 500));
    expect(q.reading?.pending).toBe(true);
    expect(q.audioOnly).toBe(false);
  });
  it("guards on a candidate pair's RTT that keeps changing, without responsesReceived", () => {
    const q = new LinkQuality();
    q.push(bareP(0, 50));
    q.push(bareP(2000, 500));
    q.push(bareP(4000, 550));
    expect(q.audioOnly).toBe(false);
    q.push(bareP(6000, 600));
    expect(q.reading?.severeEvidence).toBe(true);
    expect(q.audioOnly).toBe(true);
  });
  it("counts the candidate pair's RTT once per STUN response", () => {
    const pair = (t: number, responses: number, rtt: number) =>
      sampleLink(
        [
          { id: "a", type: "outbound-rtp", kind: "audio", packetsSent: t / 20 },
          {
            id: "p",
            type: "candidate-pair",
            nominated: true,
            state: "succeeded",
            currentRoundTripTime: rtt / 1000,
            responsesReceived: responses,
          },
        ],
        t,
      );
    const q = new LinkQuality();
    q.push(pair(0, 1, 50));
    // One slow response stays on the pair over three polls
    q.push(pair(2000, 2, 500));
    q.push(pair(4000, 2, 500));
    q.push(pair(6000, 2, 500));
    expect(q.audioOnly).toBe(false);
    expect(q.reading?.pending).toBe(true);
  });
  it("falls back to the candidate pair's RTT without remote reports", () => {
    const s = sampleLink(
      [
        {
          id: "p",
          type: "candidate-pair",
          nominated: true,
          state: "succeeded",
          currentRoundTripTime: 0.08,
        },
      ],
      0,
    );
    expect(s.rtts).toEqual({ "candidate-pair": { seq: 0, rttMs: 80, byValue: true } });
    expect(s.rttMs).toBe(80);
  });
});

describe("summarizeSendLevels", () => {
  it("shows the lowest level, and says when the video stopped for some peers only", () => {
    expect(summarizeSendLevels("camera", [])).toBeNull();
    expect(summarizeSendLevels("camera", ["high", "low"])).toBe("low");
    expect(summarizeSendLevels("camera", ["audio", "audio"])).toBe("audio");
    expect(summarizeSendLevels("camera", ["high", "audio"])).toBe("audioSome");
    expect(summarizeSendLevels("screen", ["paused", "audio"])).toBe("audioSome");
  });
  it("does not say some peers still get the camera when the others' camera is paused", () => {
    // A paused camera is not sent, so no peer receives it
    expect(summarizeSendLevels("camera", ["paused", "audio"])).toBe("audio");
  });
});

describe("audio bitrate", () => {
  it("caps Opus only while the guard is on", () => {
    expect(audioBitrateFor("audio")).toBe(REDUCED_AUDIO_BITRATE);
    for (const level of ["high", "medium", "low", "paused"] as const)
      expect(audioBitrateFor(level)).toBeNull();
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
  it("stops the camera and the screen while the audio is guarded, whatever the caps", () => {
    for (const slot of ["camera", "screen"] as const) {
      expect(encodingFor(slot, "audio", 1).active).toBe(false);
      expect(encodingFor(slot, "audio", 4, true).active).toBe(false);
    }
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
    expect(effectiveLevel("audio", 3, true)).toBe("audio");
  });
});

describe("explainSendLevel", () => {
  it("includes only limits tied for the actual level", () => {
    expect(explainSendLevel("high", 3, false, "low")).toEqual({
      level: "low",
      reasons: ["preference"],
    });
    expect(explainSendLevel("low", 3, false, "low")).toEqual({
      level: "low",
      reasons: ["link", "preference"],
    });
  });
  it("実際に送る段階と、その段階まで下げている理由（回線・人数・CPU）をすべて返す", () => {
    expect(explainSendLevel("high", 1)).toEqual({ level: "high", reasons: [] });
    expect(explainSendLevel("low", 1)).toEqual({ level: "low", reasons: ["link"] });
    expect(explainSendLevel("high", 3)).toEqual({ level: "medium", reasons: ["crowd"] });
    expect(explainSendLevel("high", 1, true)).toEqual({ level: "medium", reasons: ["cpu"] });
    // 回線と人数が同じ上限なら、両方を理由にする
    expect(explainSendLevel("medium", 3)).toEqual({ level: "medium", reasons: ["link", "crowd"] });
    expect(explainSendLevel("medium", 1, true)).toEqual({
      level: "medium",
      reasons: ["link", "cpu"],
    });
    // 一番低い上限をかけている理由だけ（人数の medium より、CPU の low が効いている）
    expect(explainSendLevel("medium", 3, true)).toEqual({ level: "low", reasons: ["cpu"] });
    expect(explainSendLevel("audio", 3, true)).toEqual({ level: "audio", reasons: ["link"] });
  });
});

describe("min RTT window", () => {
  it("forgets an old low RTT, so a link that moved is not bad for ever", () => {
    const q = new LinkQuality();
    // 10 ms for a while, then the path becomes 170 ms with no loss (a relay, say)
    let r = feed(
      q,
      Array.from({ length: 3 }, () => ({ lost: 0, rttMs: 10 })),
    );
    r = feed(
      q,
      Array.from({ length: 100 }, () => ({ lost: 0, rttMs: 170 })),
      r.end,
    );
    // After the 3-minute window only 170 ms is left, so the rise is 0 and the link is good again
    expect(q.reading?.grade).toBe("good");
    expect(q.level).toBe("high");
  });
  it("resets on a new candidate pair at once", () => {
    const q = new LinkQuality();
    let at = 0;
    const push = (pathId: string, rttMs: number) => {
      at += 2000;
      q.push(
        sample({
          at,
          pathId,
          packetsSent: at / 20,
          reports: { rv: { seq: at, fractionLost: 0 } },
          rtts: { rv: { seq: at, rttMs } },
        }),
      );
    };
    push("a", 10);
    push("a", 10);
    push("b", 170);
    push("b", 170);
    expect(q.reading?.rttRiseMs).toBe(0);
  });
  it("does not take the old path's last RTT, seen with the switch, as the new minimum", () => {
    const q = new LinkQuality();
    let at = 0;
    const push = (pathId: string, rttMs: number) => {
      at += 2000;
      q.push(
        sample({
          at,
          pathId,
          packetsSent: at / 20,
          reports: { rv: { seq: at, fractionLost: 0 } },
          rtts: { rv: { seq: at, rttMs } },
        }),
      );
    };
    push("a", 10);
    push("a", 10);
    // The switch is seen with a report measured on the old path just before it
    push("b", 10);
    expect(q.reading?.rttRiseMs).toBeNull();
    // The next measurements are the new path's: 170 ms is its normal, not a 160 ms rise
    push("b", 170);
    expect(q.reading?.rttRiseMs).toBe(0);
    push("b", 170);
    expect(q.reading?.grade).toBe("good");
  });
});

describe("CPU limitation", () => {
  it("is not counted as a starved link", () => {
    const prev = sample({ at: 0, packetsSent: 0, bytesSent: 0 });
    const next = (limitation: LinkSample["limitation"]) =>
      sample({
        at: 2000,
        packetsSent: 100,
        bytesSent: 500_000, // 2 Mbps
        availableOutgoingBitrate: 500_000,
        limitation,
        reports: {},
      });
    expect(gradeLink(prev, next("cpu"), 50).grade).not.toBe("bad");
    expect(gradeLink(prev, next("other"), 50).grade).toBe("bad");
  });
});

describe("sampleLink path id", () => {
  const pair = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    type: "candidate-pair",
    nominated: true,
    state: "succeeded",
    ...extra,
  });
  it("takes the transport's selected pair over the last nominated one", () => {
    const s = sampleLink(
      [pair("p1"), pair("p2"), { id: "t", type: "transport", selectedCandidatePairId: "p1" }],
      0,
    );
    expect(s.pathId).toBe("p1");
  });
  it("takes a pair marked selected (Firefox) when there is no transport", () => {
    const s = sampleLink([pair("p1", { selected: true }), pair("p2")], 0);
    expect(s.pathId).toBe("p1");
  });
  it("falls back to the last nominated pair", () => {
    expect(sampleLink([pair("p1"), pair("p2")], 0).pathId).toBe("p2");
  });
  it("prefers the transport's pair to a pair marked selected, whatever the order", () => {
    const t = { id: "t", type: "transport", selectedCandidatePairId: "p2" };
    expect(sampleLink([pair("p1", { selected: true }), pair("p2"), t], 0).pathId).toBe("p2");
    expect(sampleLink([t, pair("p1", { selected: true }), pair("p2")], 0).pathId).toBe("p2");
  });
  it("reads the estimate and the RTT from the pair in use, not an old nominated one", () => {
    const s = sampleLink(
      [
        { id: "t", type: "transport", selectedCandidatePairId: "b" },
        pair("b", {
          availableOutgoingBitrate: 300_000,
          currentRoundTripTime: 0.17,
          responsesReceived: 4,
        }),
        // The old pair stays nominated and succeeded after the switch, listed last
        pair("a", {
          availableOutgoingBitrate: 2_000_000,
          currentRoundTripTime: 0.01,
          responsesReceived: 90,
        }),
      ],
      0,
    );
    expect(s).toMatchObject({ pathId: "b", availableOutgoingBitrate: 300_000, rttMs: 170 });
    expect(s.rtts?.["candidate-pair"]).toEqual({ seq: 4, rttMs: 170 });
  });
});

describe("mixed limitation", () => {
  it("grades bad when one stream is bandwidth-limited and another CPU-limited", () => {
    const s = sampleLink(
      [
        { id: "c", type: "outbound-rtp", kind: "video", qualityLimitationReason: "cpu" },
        { id: "v", type: "outbound-rtp", kind: "video", qualityLimitationReason: "bandwidth" },
      ],
      2000,
    );
    expect(s.limitation).toBe("cpu");
    expect(s.bandwidthLimited).toBe(true);
    const prev = sample({ at: 0 });
    const reading = gradeLink(prev, { ...s, rttMs: 50 }, 50);
    expect(reading.grade).toBe("bad");
    expect(reading.cpuLimited).toBe(true);
  });
});

describe("sendsVideo", () => {
  it("stops the camera at paused and audio, the screen only at audio", () => {
    expect(sendsVideo("camera", "low")).toBe(true);
    expect(sendsVideo("camera", "paused")).toBe(false);
    expect(sendsVideo("camera", "audio")).toBe(false);
    expect(sendsVideo("screen", "paused")).toBe(true);
    expect(sendsVideo("screen", "audio")).toBe(false);
  });
});

describe("isCrowded", () => {
  it("caps every sender from three peers", () => {
    expect(isCrowded(2)).toBe(false);
    expect(isCrowded(3)).toBe(true);
    expect(isCrowded(4)).toBe(true);
  });
});

describe("repeated snapshot", () => {
  it("ignores a sample no newer than the last one", () => {
    const q = new LinkQuality();
    const r = feed(q, [{ lost: 0 }, { lost: 6 }]);
    const again = sample({
      at: r.end.at,
      packetsSent: r.end.sent,
      reports: { rv: { seq: r.end.at, fractionLost: 0.06 } },
    });
    expect(q.push(again)).toBeNull();
    // One more bad sample steps down: the repeat did not count as a second one
    expect(q.level).toBe("high");
    feed(q, [{ lost: 6 }], r.end);
    expect(q.level).toBe("medium");
  });
});

describe("time-based hysteresis", () => {
  /** Feeds samples `every` ms apart with a new report each time. */
  /** Feeds samples `every` ms apart, each sending 100 packets; carries the totals on from `start`. */
  function feedEvery(q: LinkQuality, every: number, losses: number[], start = { at: 0, sent: 0 }) {
    let { at, sent } = start;
    for (const lost of losses) {
      at += every;
      sent += 100;
      q.push(
        sample({
          at,
          packetsSent: sent,
          reports: { rv: { seq: at, fractionLost: lost / 100 } },
          rtts: { rv: { seq: at, rttMs: 50 } },
        }),
      );
    }
    return { at, sent };
  }
  it("steps down after the same time, not the same number of polls", () => {
    const q = new LinkQuality();
    // At 1-second polls: the threshold is two 2-second polls less half a poll (3 s), so two bad seconds
    // are not enough and three are
    const end = feedEvery(q, 1000, [0, 6, 6]);
    expect(q.level).toBe("high");
    feedEvery(q, 1000, [6], end);
    expect(q.level).toBe("medium");
  });
  it("steps up after about 9 good seconds at 1-second polls", () => {
    const q = new LinkQuality();
    let end = feedEvery(q, 1000, [0, 6, 6, 6]);
    expect(q.level).toBe("medium");
    // 9 seconds: five 2-second polls less half a poll
    end = feedEvery(
      q,
      1000,
      Array.from({ length: 8 }, () => 0),
      end,
    );
    expect(q.level).toBe("medium");
    feedEvery(q, 1000, [0], end);
    expect(q.level).toBe("high");
  });
  it("counts one failed step up once, even when two steps down follow it", () => {
    const q = new LinkQuality();
    let end = feedEvery(q, 1000, [0, 6, 6, 6]);
    expect(q.level).toBe("medium");
    end = feedEvery(
      q,
      1000,
      Array.from({ length: 9 }, () => 0),
      end,
    );
    expect(q.level).toBe("high");
    // Two steps down within the failure window (high to medium at +3 s, medium to low at +6 s)
    end = feedEvery(q, 1000, [6, 6, 6, 6, 6, 6], end);
    expect(q.level).toBe("low");
    // The wait doubled once (19 s), not twice (39 s)
    end = feedEvery(
      q,
      1000,
      Array.from({ length: 18 }, () => 0),
      end,
    );
    expect(q.level).toBe("low");
    feedEvery(q, 1000, [0], end);
    expect(q.level).toBe("medium");
  });
  it("counts a sample after a long gap as one poll, not a long run", () => {
    const q = new LinkQuality();
    const end = feedEvery(q, 2000, [0]);
    // A throttled tab: the next poll comes 60 seconds later and is bad
    feedEvery(q, 60_000, [6], end);
    expect(q.reading?.grade).toBe("bad");
    expect(q.level).toBe("high");
  });
});

describe("encodingFor with a budget", () => {
  it("is the level's own encoding without a budget", () => {
    expect(encodingFor("camera", "high", 1)).toEqual(encodingFor("camera", "high", 1, false, {}));
    expect(encodingFor("camera", "high", 1, false, { budgetScale: null }).maxBitrate).toBe(400_000);
  });
  it("takes the highest rung under the scaled cap, keeping the level's resolution first", () => {
    // 400 kbps * 0.75 = 300 kbps
    const e = encodingFor("camera", "high", 1, false, { budgetScale: 0.75 });
    expect(e).toEqual({
      active: true,
      scaleResolutionDownBy: 1,
      maxFramerate: 12,
      maxBitrate: 260_000,
    });
    // 180 kbps
    const m = encodingFor("camera", "high", 1, false, { budgetScale: 0.45 });
    expect(m.scaleResolutionDownBy).toBe(2);
    expect(m.maxBitrate).toBe(150_000);
  });
  it("scales each slot's own cap, so a screen keeps more than a camera", () => {
    // 1.5 Mbps * 0.85: the screen keeps full resolution at 1.2 Mbps
    expect(encodingFor("screen", "high", 1, false, { budgetScale: 0.85 })).toMatchObject({
      scaleResolutionDownBy: 1,
      maxBitrate: 1_200_000,
    });
  });
  it("never goes above the level, nor below low", () => {
    const e = encodingFor("camera", "medium", 1, false, { budgetScale: 0.05 });
    expect(e).toEqual({
      active: true,
      scaleResolutionDownBy: 4,
      maxFramerate: 6,
      maxBitrate: 70_000,
    });
    expect(encodingFor("camera", "paused", 1, false, { budgetScale: 0.05 }).active).toBe(false);
    // The screen at paused keeps its own 1 fps encoding
    expect(encodingFor("screen", "paused", 1, false, { budgetScale: 0.05 }).maxFramerate).toBe(1);
  });
});

describe("screen motion encoding", () => {
  it("keeps the frame rate and gives up resolution while the screen moves", () => {
    const still = encodingFor("screen", "medium", 1);
    const moving = encodingFor("screen", "medium", 1, false, { motion: true });
    expect(still.maxFramerate).toBe(5);
    expect(moving.maxFramerate).toBe(12);
    expect(moving.degradationPreference).toBe("maintain-framerate");
    expect(still.degradationPreference).toBeUndefined();
    // The camera ignores it
    expect(encodingFor("camera", "high", 1, false, { motion: true })).toEqual(
      encodingFor("camera", "high", 1),
    );
  });
  it("uses the motion rungs under a budget", () => {
    // 1.5 Mbps * 0.45 = 675 kbps
    const e = encodingFor("screen", "high", 1, false, { motion: true, budgetScale: 0.45 });
    expect(e.maxFramerate).toBe(12);
    expect(e.maxBitrate).toBe(600_000);
  });
});

describe("UplinkBudget", () => {
  type Kind = { congested: boolean; observed: boolean };
  const congested: Kind = { congested: true, observed: true };
  const clear: Kind = { congested: false, observed: true };
  // Nothing new observed: a pending reading, or one graded bad on the encoder's limitation alone
  const pending: Kind = { congested: false, observed: false };
  /** One reading per peer, keyed by its position. */
  const peers = (kinds: Kind[]) => kinds.map((k, i) => ({ ...k, key: i }));
  const push = (b: UplinkBudget, at: number, readings: readonly BudgetReading[]) =>
    b.push(at, readings, new Set(readings.map(({ key }) => key)));
  /** Pushes the same readings every 2 seconds from `from` up to and including `to`. */
  const run = (b: UplinkBudget, from: number, to: number, kinds: Kind[]) => {
    for (let at = from; at <= to; at += 2000) push(b, at, peers(kinds));
  };
  it("scales the caps down when every link, or every link but one, is congested", () => {
    const b = new UplinkBudget();
    expect(push(b, 0, peers([congested, congested, clear]))).toBe(false);
    expect(push(b, 2000, peers([congested, congested, clear]))).toBe(false);
    expect(push(b, 4000, peers([congested, congested, clear]))).toBe(true);
    expect(b.scale).toBeCloseTo(0.85);
  });
  it("leaves a link congested alone, or half of them, to their own ladders", () => {
    const one = new UplinkBudget();
    run(one, 0, 20_000, [congested, clear]);
    expect(one.scale).toBeNull();
    const half = new UplinkBudget();
    run(half, 0, 20_000, [congested, congested, clear, clear]);
    expect(half.scale).toBeNull();
  });
  it("does not count an encoder at its cap (bad, but not congested)", () => {
    const b = new UplinkBudget();
    run(b, 0, 20_000, [clear, clear]);
    expect(b.scale).toBeNull();
  });
  it("steps further down only after a longer run, and not below its floor", () => {
    const b = new UplinkBudget();
    run(b, 0, 4000, [congested, congested]);
    expect(b.scale).toBeCloseTo(0.85);
    // The next step needs about 10 seconds more, not 4
    run(b, 6000, 12_000, [congested, congested]);
    expect(b.scale).toBeCloseTo(0.85);
    push(b, 14_000, peers([congested, congested]));
    expect(b.scale).toBeCloseTo(0.85 * 0.85);
    run(b, 16_000, 400_000, [congested, congested]);
    expect(b.scale).toBe(0.25);
  });
  it("judges reports that arrive in different polls together", () => {
    const b = new UplinkBudget();
    // Two links congested, each reporting every 4 seconds, two seconds apart
    for (let at = 0; at <= 4000; at += 2000)
      push(b, at, [
        { ...(at % 4000 === 0 ? congested : pending), key: "a" },
        { ...(at % 4000 === 0 ? pending : congested), key: "b" },
      ]);
    expect(b.scale).toBeCloseTo(0.85);
    // ...and grows back once both report clear, at the same offsets
    for (let at = 6000; at <= 18_000; at += 2000)
      push(b, at, [
        { ...(at % 4000 === 0 ? clear : pending), key: "a" },
        { ...(at % 4000 === 0 ? pending : clear), key: "b" },
      ]);
    expect(b.scale).toBeCloseTo(0.935);
  });
  it("does not scale down on one burst of reports held over the next polls", () => {
    const b = new UplinkBudget();
    push(b, 0, peers([congested, congested]));
    // Both congested once, then nothing new: the held reports do not add up to a run
    run(b, 2000, 20_000, [pending, pending]);
    expect(b.scale).toBeNull();
  });
  it("does not count a held burst while a clear peer keeps reporting", () => {
    const b = new UplinkBudget();
    // A and B report loss once; only C reports after that, clear
    push(b, 0, [
      { ...congested, key: "a" },
      { ...congested, key: "b" },
      { ...clear, key: "c" },
    ]);
    push(b, 2000, [
      { ...pending, key: "a" },
      { ...pending, key: "b" },
      { ...clear, key: "c" },
    ]);
    push(b, 4000, [
      { ...pending, key: "a" },
      { ...pending, key: "b" },
      { ...clear, key: "c" },
    ]);
    run(b, 6000, 20_000, [pending, pending, pending]);
    expect(b.scale).toBeNull();
  });
  it("counts the run only on polls that bring new reports", () => {
    const b = new UplinkBudget();
    // Both report every 4 seconds in the same poll; the polls between keep the run as it is
    push(b, 0, peers([congested, congested]));
    push(b, 2000, peers([pending, pending]));
    push(b, 4000, peers([congested, congested]));
    push(b, 6000, peers([pending, pending]));
    expect(b.scale).toBeNull();
    expect(push(b, 8000, peers([congested, congested]))).toBe(true);
    expect(b.scale).toBeCloseTo(0.85);
  });
  it("drops a peer's evidence after a while, and keeps its runs with none standing", () => {
    const b = new UplinkBudget();
    // An audio-only peer that has not reported yet does not block the budget
    run(b, 0, 4000, [congested, congested, pending]);
    expect(b.scale).toBeCloseTo(0.85);
    // Nothing new for long: the old reports stop counting, and the runs are kept as they are
    run(b, 6000, 30_000, [pending, pending, pending]);
    expect(b.scale).toBeCloseTo(0.85);
    run(b, 32_000, 40_000, [clear, clear]);
    expect(b.scale).toBeCloseTo(0.935);
  });
  it("discards held and in-flight observations from departed peers", () => {
    const b = new UplinkBudget();
    const initial = peers([congested, congested, clear]);
    push(b, 0, initial);
    push(b, 2000, initial);
    b.push(4000, [initial[0], { ...congested, key: 2 }], new Set([2]));
    expect(b.scale).toBeNull();
  });
  it("starts timing the first congestion run when peers are present", () => {
    const b = new UplinkBudget();
    push(b, 0, []);
    push(b, 2000, []);
    run(b, 4000, 6000, [congested, congested]);
    expect(b.scale).toBeNull();
    push(b, 8000, peers([congested, congested]));
    expect(b.scale).toBeCloseTo(0.85);
  });
  it("grows back while a single link stays congested", () => {
    const b = new UplinkBudget();
    run(b, 0, 4000, [congested, congested, congested]);
    expect(b.scale).toBeCloseTo(0.85);
    run(b, 6000, 30_000, [congested, clear, clear]);
    expect(b.scale).toBeNull();
  });
});

describe("ScreenMotion", () => {
  it("reads the input frame rate of the screen track", () => {
    const items = [
      { type: "media-source", kind: "video", trackIdentifier: "cam", framesPerSecond: 15 },
      { type: "media-source", kind: "video", trackIdentifier: "scr", framesPerSecond: 3 },
    ];
    expect(screenInputFps(items, "scr")).toBe(3);
    expect(screenInputFps(items, "none")).toBeNull();
  });
  it("takes the highest rate of the connections not capped below the motion threshold", () => {
    expect(
      pickScreenFps([
        { fps: 2, maxFramerate: 2 },
        { fps: 5, maxFramerate: 5 },
        { fps: 10, maxFramerate: 15 },
        { fps: 9 },
      ]),
    ).toBe(10);
    // Every connection capped: unknown, not still
    expect(
      pickScreenFps([
        { fps: 5, maxFramerate: 5 },
        { fps: 2, maxFramerate: 2 },
      ]),
    ).toBeNull();
    expect(pickScreenFps([{ fps: null, maxFramerate: 15 }])).toBeNull();
  });
  it("reads a frame rate from a track's frame counter", () => {
    const f = new FrameRate();
    expect(f.push(0, 100)).toBeNull();
    expect(f.push(2000, 124)).toBe(12);
    // A missing counter forgets the last value
    expect(f.push(4000, undefined)).toBeNull();
    expect(f.push(6000, 200)).toBeNull();
    expect(f.push(8000, 210)).toBe(5);
  });
  it("turns to motion after about 6 seconds and back after about 10", () => {
    const m = new ScreenMotion();
    const seq = (from: number, fps: number, n: number) => {
      const out: boolean[] = [];
      for (let i = 0; i < n; i++) out.push(m.push(from + i * 2000, fps));
      return out;
    };
    expect(seq(0, 14, 4)).toEqual([false, false, false, true]);
    expect(m.motion).toBe(true);
    expect(seq(8000, 2, 5)).toEqual([false, false, false, false, true]);
    expect(m.motion).toBe(false);
  });
  it("keeps the state when the rate is unknown", () => {
    const m = new ScreenMotion();
    for (let at = 0; at <= 20_000; at += 2000) m.push(at, null);
    expect(m.motion).toBe(false);
  });
});

describe("planEncoding", () => {
  it("reports the level whose resolution is sent and whether the budget lowered it", () => {
    expect(planEncoding("camera", "high", 1)).toMatchObject({ level: "high", budgeted: false });
    expect(planEncoding("camera", "high", 1, false, { budgetScale: 0.75 })).toMatchObject({
      level: "high",
      budgeted: true,
    });
    expect(planEncoding("camera", "high", 1, false, { budgetScale: 0.3 })).toMatchObject({
      level: "low",
      budgeted: true,
    });
    // A level without rungs (the screen at paused) keeps its own encoding
    expect(planEncoding("screen", "paused", 1, false, { budgetScale: 0.5 })).toMatchObject({
      level: "paused",
      budgeted: false,
    });
  });
});

it("ignores stale bandwidth and CPU limits on stopped senders and recovers audio and video", () => {
  const q = new LinkQuality();
  for (let i = 0; i <= 24; i++) {
    const sample = sampleLink(
      [
        { type: "outbound-rtp", kind: "audio", id: "a", packetsSent: 100 * i, bytesSent: 5000 * i },
        {
          type: "remote-inbound-rtp",
          id: "r",
          localId: "a",
          fractionLost: i <= 3 ? 0.15 : 0,
          roundTripTime: 0.03,
          reportsReceived: i,
        },
        {
          type: "outbound-rtp",
          kind: "video",
          active: i <= 3,
          qualityLimitationReason: "bandwidth",
        },
        { type: "outbound-rtp", kind: "video", active: false, qualityLimitationReason: "cpu" },
      ],
      i * 2000,
    );
    q.push(sample);
    if (i === 3) expect(q.sendLevel).toBe("audio");
    if (i > 3) expect(sample.limitation).toBeNull();
  }
  expect(q.sendLevel).toBe("high");
  expect(audioBitrateFor(q.sendLevel)).toBeNull();
  expect(summarizeSendLevels("camera", ["paused"])).toBe("paused");
  expect(summarizeSendLevels("camera", ["paused"], { distinguishPaused: true })).toBe("pausedAll");
  expect(summarizeSendLevels("camera", ["high", "paused"], { distinguishPaused: true })).toBe(
    "paused",
  );
  expect(summarizeSendLevels("screen", ["paused"])).toBe("paused");
});
