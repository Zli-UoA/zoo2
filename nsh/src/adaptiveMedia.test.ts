import { expect, test } from "nsh/test";
import {
  LinkQuality,
  ReceiveHealth,
  audioBitrateFor,
  effectiveLevel,
  encodingFor,
  gradeLink,
  sampleLink,
  sampleReceive,
  statsItems,
  summarizeSendQuality,
  type LinkSample,
} from "./adaptiveMedia";

function linkSample(overrides: Partial<LinkSample> = {}): LinkSample {
  return {
    at: 0,
    packetsSent: 100,
    rttMs: 50,
    availableOutgoingBitrate: null,
    pathId: "pair-1",
    bytesSent: 10_000,
    reports: { r1: { seq: 1, fractionLost: 0 } },
    rtts: { r1: { seq: 1, rttMs: 50 } },
    limitation: "none",
    bandwidthLimited: false,
    ...overrides,
  };
}

test("samples link and receive stats and grades bad, severe, and pending links", () => {
  const items = [
    {
      id: "out-audio",
      type: "outbound-rtp",
      kind: "audio",
      packetsSent: 120,
      bytesSent: 24_000,
    },
    {
      id: "out-video",
      type: "outbound-rtp",
      kind: "video",
      packetsSent: 80,
      bytesSent: 60_000,
      qualityLimitationReason: "bandwidth",
    },
    {
      type: "remote-inbound-rtp",
      localId: "out-audio",
      id: "r1",
      fractionLost: 0.04,
      reportsReceived: 3,
      roundTripTime: 0.25,
      roundTripTimeMeasurements: 2,
    },
    {
      id: "pair",
      type: "candidate-pair",
      selected: true,
      state: "succeeded",
      availableOutgoingBitrate: 150_000,
      currentRoundTripTime: 0.1,
      responsesReceived: 5,
    },
  ];
  const report = new Map(items.map((item) => [item.id, item]));
  expect(statsItems(report)).toEqual(items);
  expect(statsItems(items)).toEqual(items);
  const sample = sampleLink(statsItems(report), 2_000);
  expect(sample).toMatchObject({
    at: 2_000,
    packetsSent: 120,
    bytesSent: 84_000,
    rttMs: 250,
    availableOutgoingBitrate: 150_000,
    pathId: "pair",
    limitation: "bandwidth",
    bandwidthLimited: true,
  });
  expect(sample.reports.r1).toEqual({ seq: 3, fractionLost: 0.04 });
  expect(sample.rtts?.r1).toEqual({ seq: 2, rttMs: 250 });

  const prev = linkSample({ at: 0, packetsSent: 100, reports: { r1: { seq: 1, fractionLost: 0 } }, rtts: { r1: { seq: 1, rttMs: 50 } } });
  const bad = linkSample({ at: 2_000, packetsSent: 200, bytesSent: 20_000, reports: { r1: { seq: 2, fractionLost: 0.05 } }, rtts: { r1: { seq: 2, rttMs: 50 } } });
  expect(gradeLink(prev, bad, 50).grade).toBe("bad");
  expect(gradeLink(prev, bad, 50).lossRatio).toBe(0.05);
  const severe = linkSample({ at: 2_000, packetsSent: 200, bytesSent: 20_000, reports: { r1: { seq: 2, fractionLost: 0.2 } }, rtts: { r1: { seq: 2, rttMs: 50 } } });
  expect(gradeLink(prev, severe, 50).grade).toBe("severe");
  expect(gradeLink(prev, severe, 50).severeEvidence).toBe(true);
  const pendingSample = linkSample({ at: 2_000, packetsSent: 200, bytesSent: 20_000, reports: { r1: { seq: 1, fractionLost: 0.05 } }, rtts: { r1: { seq: 1, rttMs: 50 } } });
  expect(gradeLink(prev, pendingSample, 50)).toMatchObject({
    grade: "good",
    lossRatio: null,
    pending: true,
    observed: false,
  });
});

test("steps outgoing video down after bad time, guards audio on severe loss, and recovers", () => {
  const quality = new LinkQuality();
  const pushAt = (at: number, loss: number, rttMs = 50) => {
    const seq = at / 2_000 + 1;
    return quality.push(
      linkSample({
        at,
        packetsSent: 100 + at / 10,
        bytesSent: 10_000 + at * 5,
        rttMs,
        reports: { r1: { seq, fractionLost: loss } },
        rtts: { r1: { seq, rttMs } },
      }),
    );
  };
  pushAt(0, 0);
  pushAt(2_000, 0.05);
  expect(pushAt(4_000, 0.05)).toBe("medium");
  expect(quality.sendLevel).toBe("medium");
  pushAt(6_000, 0.2);
  pushAt(8_000, 0.2);
  expect(quality.sendLevel).toBe("low");
  expect(pushAt(10_000, 0.2)).toBe("audio");
  expect(quality.audioOnly).toBe(true);
  expect(audioBitrateFor(quality.sendLevel)).toBe(16_384);
  for (let at = 12_000; at <= 22_000; at += 2_000) {
    pushAt(at, 0, 50);
  }
  expect(quality.audioOnly).toBe(false);
  expect(quality.sendLevel).not.toBe("audio");
  expect(audioBitrateFor(quality.sendLevel)).toBeNull();
});

test("pauses a remote camera on sustained receive loss or frame drops and resumes gradually", () => {
  const health = new ReceiveHealth();
  const sample = (received: number, lost: number, decoded: number, dropped: number) => ({
    packetsReceived: received,
    packetsLost: lost,
    framesDecoded: decoded,
    framesDropped: dropped,
  });
  expect(health.push(sample(100, 0, 50, 0))).toBeNull();
  expect(health.push(sample(180, 20, 100, 0))).toBeNull();
  expect(health.push(sample(260, 40, 150, 0))).toBe(true);
  expect(health.paused).toBe(true);
  for (let i = 1; i <= 4; i += 1) {
    expect(health.push(sample(260 + i * 100, 40, 150 + i * 50, 0))).toBeNull();
  }
  expect(health.push(sample(800, 40, 400, 0))).toBe(false);
  expect(health.paused).toBe(false);

  const drops = new ReceiveHealth();
  drops.push(sample(100, 0, 50, 0));
  drops.push(sample(200, 0, 55, 5));
  expect(drops.push(sample(300, 0, 60, 10))).toBe(true);

  const receiving = sampleReceive(
    [
      { type: "inbound-rtp", kind: "audio", mid: "a", packetsReceived: 30, packetsLost: 1 },
      {
        type: "inbound-rtp",
        kind: "video",
        mid: "cam",
        packetsReceived: 50,
        packetsLost: 2,
        framesDecoded: 20,
        framesDropped: 3,
      },
      {
        type: "inbound-rtp",
        kind: "video",
        mid: "scr",
        packetsReceived: 10,
        packetsLost: 0,
        framesDecoded: 5,
        framesDropped: 4,
      },
    ],
    { mid: "cam", trackId: null },
  );
  expect(receiving).toEqual({
    packetsReceived: 90,
    packetsLost: 3,
    framesDecoded: 20,
    framesDropped: 3,
  });
});

test("plans encodings from preference, adaptive level, crowd, CPU, and remote pause", () => {
  expect(effectiveLevel("high", "auto", 1, false)).toBe("high");
  expect(effectiveLevel("high", "save", 1, false)).toBe("medium");
  expect(effectiveLevel("high", "voice", 1, false)).toBe("low");
  expect(effectiveLevel("high", "auto", 3, false)).toBe("medium");
  expect(effectiveLevel("high", "auto", 1, true)).toBe("medium");
  expect(effectiveLevel("high", "auto", 3, true)).toBe("low");
  expect(effectiveLevel("medium", "voice", 1, false)).toBe("low");

  const autoCamera = encodingFor("camera", "high", "auto", 1, false, false);
  expect(autoCamera).toEqual({
    level: "high",
    encoding: {
      active: true,
      scaleResolutionDownBy: 1,
      maxFramerate: 15,
      maxBitrate: 400_000,
    },
  });
  expect(encodingFor("camera", "high", "save", 1, false, false).encoding).toMatchObject({
    maxBitrate: 200_000,
    maxFramerate: 12,
    scaleResolutionDownBy: 2,
  });
  expect(encodingFor("camera", "paused", "auto", 1, false, false).encoding.active).toBe(false);
  const pausedScreen = encodingFor("screen", "paused", "auto", 1, false, false);
  expect(pausedScreen.encoding).toMatchObject({
    active: true,
    maxFramerate: 1,
    maxBitrate: 200_000,
    scaleResolutionDownBy: 2,
  });
  expect(encodingFor("screen", "audio", "auto", 1, false, false).encoding.active).toBe(false);
  expect(encodingFor("camera", "high", "auto", 1, false, true).encoding.active).toBe(false);

  expect(
    summarizeSendQuality([
      {
        cameraTrack: true,
        screenTrack: false,
        cameraPaused: false,
        screenPaused: false,
        cameraLevel: "high",
        screenLevel: "high",
      },
    ]),
  ).toEqual({ camera: null, screen: null });
  expect(
    summarizeSendQuality([
      {
        cameraTrack: true,
        screenTrack: true,
        cameraPaused: false,
        screenPaused: false,
        cameraLevel: "medium",
        screenLevel: "low",
      },
      {
        cameraTrack: true,
        screenTrack: false,
        cameraPaused: false,
        screenPaused: true,
        cameraLevel: "audio",
        screenLevel: "high",
      },
    ]),
  ).toEqual({ camera: "audio", screen: "low" });
});
