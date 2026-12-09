/**
 * Adapts the video a mesh peer sends to the state of that peer's link (docs/calls.md「通信状況に応じた調整」).
 *
 * The browser's congestion control (GCC) already sizes the bitrate. This decides what to give up first:
 * the camera before the screen, frame rate before resolution on the screen. Each peer has its own
 * connection, so a slow peer gets less without lowering what the others receive.
 *
 * The stats are read as differences between two samples. The diagnostics panel (call-diagnostics.ts)
 * shows totals since the call began, which never recover once a burst of loss is in them.
 */
import type { VideoEncoding, VideoSlot } from "./rtc-video";

export type QualityLevel = "high" | "medium" | "low" | "paused";
const LEVELS: readonly QualityLevel[] = ["high", "medium", "low", "paused"];

export const QUALITY_POLL_MS = 2000;
/** Consecutive bad samples before stepping down (about 4 seconds). */
const DOWN_SAMPLES = 2;
/** Good samples before stepping up (about 10 seconds), doubled after a step up that failed. */
const UP_SAMPLES = 5;
const MAX_UP_SAMPLES = 40;
/** A step down this soon after a step up means the step up failed. */
const FAILED_UP_WINDOW = 3;

/** Same thresholds as `assessQuality` in call-diagnostics.ts, so the panel and the adaptation agree. */
const LOSS_BAD = 0.03;
const LOSS_SEVERE = 0.1;
/** RTT is compared with the lowest RTT seen on the link, so a far or relayed peer is not always "bad". */
const RTT_RISE_BAD_MS = 150;
const RTT_RISE_SEVERE_MS = 400;
/** Stepping up needs about half of the step-down thresholds. */
const LOSS_GOOD = 0.015;
const RTT_RISE_GOOD_MS = 75;

export interface LinkSample {
  at: number;
  packetsSent: number;
  packetsLost: number;
  rttMs: number | null;
  /** Chromium only. */
  availableOutgoingBitrate: number | null;
  /** Bytes sent on every outbound stream, to measure the actual send rate. */
  bytesSent: number;
  /**
   * Each remote report's loss for its own report interval (`fractionLost`) and how many reports came
   * in (`reportsReceived`, or else the standard `roundTripTimeMeasurements`; `null` when the browser
   * gives neither), by remote stream id. The local `packetsSent` moves on its own clock while
   * `packetsLost` only moves when a receiver report arrives, so comparing the two splits one interval's
   * loss across polls. Empty where the browser gives no `fractionLost`.
   */
  reports: Record<string, { count: number | null; fractionLost: number }>;
  /** Chromium and Safari. */
  limitation: "none" | "bandwidth" | "cpu" | "other" | null;
}

/** Reads the totals of every RTP stream this connection sends (audio included, so a paused camera still measures). */
export function sampleLink(items: Record<string, unknown>[], at: number): LinkSample {
  let packetsSent = 0;
  let packetsLost = 0;
  let bytesSent = 0;
  // The remote reports' RTT is the one to judge; the candidate pair's is only a fallback.
  let remoteRttMs: number | null = null;
  let pairRttMs: number | null = null;
  let available: number | null = null;
  let limitation: LinkSample["limitation"] = null;
  const reports: LinkSample["reports"] = {};
  const byId = new Map<string, Record<string, unknown>>();
  for (const s of items) if (typeof s.id === "string") byId.set(s.id, s);
  for (const s of items) {
    if (s.type === "remote-inbound-rtp") {
      const local = typeof s.localId === "string" ? byId.get(s.localId) : undefined;
      const sent = typeof local?.packetsSent === "number" ? local.packetsSent : null;
      if (sent !== null) {
        packetsSent += sent;
        if (typeof s.packetsLost === "number") packetsLost += Math.max(0, s.packetsLost);
      }
      if (typeof s.id === "string" && typeof s.fractionLost === "number") {
        const count =
          typeof s.reportsReceived === "number"
            ? s.reportsReceived
            : typeof s.roundTripTimeMeasurements === "number"
              ? s.roundTripTimeMeasurements
              : null;
        reports[s.id] = { count, fractionLost: s.fractionLost };
      }
      if (typeof s.roundTripTime === "number") {
        const ms = s.roundTripTime * 1000;
        remoteRttMs = remoteRttMs === null ? ms : Math.max(remoteRttMs, ms);
      }
    } else if (s.type === "outbound-rtp") {
      if (typeof s.bytesSent === "number") bytesSent += s.bytesSent;
      if (s.kind !== "video") continue;
      const reason = s.qualityLimitationReason;
      if (reason === "cpu" || (reason === "bandwidth" && limitation !== "cpu")) limitation = reason;
      else if (limitation === null && typeof reason === "string")
        limitation = reason === "none" ? "none" : "other";
    } else if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") {
      if (typeof s.availableOutgoingBitrate === "number") available = s.availableOutgoingBitrate;
      if (typeof s.currentRoundTripTime === "number") pairRttMs = s.currentRoundTripTime * 1000;
    }
  }
  return {
    at,
    packetsSent,
    packetsLost,
    rttMs: remoteRttMs ?? pairRttMs,
    availableOutgoingBitrate: available,
    bytesSent,
    reports,
    limitation,
  };
}

/**
 * The loss over the poll, from the reports that came in since the last one: their mean `fractionLost`.
 * A stream's first report is only a baseline, and `null` means no new report came in. Where the browser
 * does not count its reports, the latest report's `fractionLost` is used as it stands (it is the loss of
 * that report's own interval, so reading it twice does not inflate it). `undefined` when the browser
 * gives no `fractionLost` at all.
 */
function reportedLoss(prev: LinkSample, next: LinkSample): number | null | undefined {
  const ids = Object.keys(next.reports);
  if (ids.length === 0) return undefined;
  if (ids.some((id) => next.reports[id].count === null))
    return ids.reduce((sum, id) => sum + next.reports[id].fractionLost, 0) / ids.length;
  const fresh = ids.filter((id) => {
    const before = prev.reports[id];
    const count = next.reports[id].count;
    return before?.count != null && count !== null && count > before.count;
  });
  if (fresh.length === 0) return null;
  return fresh.reduce((sum, id) => sum + next.reports[id].fractionLost, 0) / fresh.length;
}

export type LinkGrade = "good" | "ok" | "bad" | "severe";

export interface LinkReading {
  grade: LinkGrade;
  lossRatio: number | null;
  /**
   * Enough was sent, but no new receiver report came in, so this poll says nothing about loss. The
   * hysteresis keeps its runs as they are instead of counting the poll as good.
   */
  lossPending: boolean;
  rttRiseMs: number | null;
  cpuLimited: boolean;
}

/** Grades the link between two samples. `minRttMs` is the lowest RTT seen on this link so far. */
export function gradeLink(
  prev: LinkSample,
  next: LinkSample,
  minRttMs: number | null,
): LinkReading {
  const sent = next.packetsSent - prev.packetsSent;
  const lost = next.packetsLost - prev.packetsLost;
  // Too few packets (a muted, paused link) says nothing about loss. Prefer each report's own interval
  // (fractionLost); otherwise the deltas, where the packets sent include the lost ones.
  const fromReports = reportedLoss(prev, next);
  const lossRatio =
    sent < 20
      ? null
      : fromReports !== undefined
        ? fromReports
        : lost >= 0
          ? Math.min(1, lost / sent)
          : null;
  const rttRiseMs =
    next.rttMs !== null && minRttMs !== null ? Math.max(0, next.rttMs - minRttMs) : null;
  // The estimate follows what is actually sent, so compare it with the measured send rate, not the
  // encoder caps (a still screen share sends far less than its cap). And only when the encoder itself
  // says it is held back (not "none").
  const seconds = (next.at - prev.at) / 1000;
  const sendingBps = seconds > 0 ? ((next.bytesSent - prev.bytesSent) * 8) / seconds : 0;
  const starved =
    next.limitation !== "none" &&
    next.availableOutgoingBitrate !== null &&
    sendingBps > 0 &&
    next.availableOutgoingBitrate < sendingBps * 0.8;
  const loss = lossRatio ?? 0;
  const rise = rttRiseMs ?? 0;
  let grade: LinkGrade;
  if (loss >= LOSS_SEVERE || rise >= RTT_RISE_SEVERE_MS) grade = "severe";
  else if (
    loss >= LOSS_BAD ||
    rise >= RTT_RISE_BAD_MS ||
    next.limitation === "bandwidth" ||
    starved
  )
    grade = "bad";
  else if (loss < LOSS_GOOD && rise < RTT_RISE_GOOD_MS) grade = "good";
  else grade = "ok";
  return {
    grade,
    lossRatio,
    lossPending: sent >= 20 && fromReports === null,
    rttRiseMs,
    cpuLimited: next.limitation === "cpu",
  };
}

export function lowerLevel(a: QualityLevel, b: QualityLevel): QualityLevel {
  return LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b;
}

function step(level: QualityLevel, by: 1 | -1, floor: QualityLevel = "paused"): QualityLevel {
  const current = LEVELS.indexOf(level);
  const i = Math.min(LEVELS.length - 1, Math.max(0, current + by));
  // Stepping down never goes past `floor`, and never raises a level that is already below it.
  if (by === 1 && i > LEVELS.indexOf(floor))
    return LEVELS[Math.max(current, LEVELS.indexOf(floor))];
  return LEVELS[i];
}

/**
 * The level of one peer's link, with hysteresis: down after two bad samples in a row, up one step after
 * a run of good samples. A step up that is followed by a step down soon after doubles the wait for the
 * next step up, so the level does not swing on a link that sits near a threshold.
 */
export class LinkQuality {
  level: QualityLevel = "high";
  /** The latest reading, for the CPU cap that applies to every peer. */
  reading: LinkReading | null = null;
  private prev: LinkSample | null = null;
  private minRttMs: number | null = null;
  private badRun = 0;
  private goodRun = 0;
  private upSamples = UP_SAMPLES;
  private sinceUp = Infinity;

  /** Feeds a sample. Returns the new level when it changed. */
  push(sample: LinkSample): { level: QualityLevel; reading: LinkReading } | null {
    const prev = this.prev;
    this.prev = sample;
    if (sample.rttMs !== null)
      this.minRttMs = this.minRttMs === null ? sample.rttMs : Math.min(this.minRttMs, sample.rttMs);
    if (!prev) return null;
    const reading = gradeLink(prev, sample, this.minRttMs);
    this.reading = reading;
    this.sinceUp++;
    const before = this.level;
    if (reading.grade === "bad" || reading.grade === "severe") {
      this.goodRun = 0;
      this.badRun++;
      if (this.badRun >= DOWN_SAMPLES) {
        this.badRun = 0;
        // Plain "bad" keeps a little video; only a severe link pauses the camera.
        this.level = step(this.level, 1, reading.grade === "severe" ? "paused" : "low");
        if (this.level !== before && this.sinceUp <= FAILED_UP_WINDOW)
          this.upSamples = Math.min(MAX_UP_SAMPLES, this.upSamples * 2);
      }
    } else if (reading.lossPending) {
      // No new loss report and nothing else is bad: neither break a bad run nor extend a good one,
      // so a link whose reports come slower than the polls still steps down on steady loss.
    } else {
      this.badRun = 0;
      this.goodRun = reading.grade === "good" ? this.goodRun + 1 : 0;
      if (this.goodRun >= this.upSamples && this.level !== "high") {
        this.goodRun = 0;
        this.level = step(this.level, -1);
        this.sinceUp = 0;
      } else if (this.goodRun >= MAX_UP_SAMPLES) {
        // A long stable run at the top forgets earlier failed attempts.
        this.upSamples = UP_SAMPLES;
      }
    }
    return this.level === before ? null : { level: this.level, reading };
  }
}

/** Peers above which every sender is capped, since each peer runs its own encoder. */
const CROWD_PEERS = 3;

const ENCODINGS: Record<VideoSlot, Record<QualityLevel, VideoEncoding>> = {
  camera: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 400_000 },
    medium: { active: true, scaleResolutionDownBy: 2, maxFramerate: 12, maxBitrate: 200_000 },
    low: { active: true, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
    paused: { active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
  },
  // The screen keeps its resolution (text stays readable) and gives up frame rate first.
  screen: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 1_500_000 },
    medium: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 5, maxBitrate: 800_000 },
    low: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 2, maxBitrate: 400_000 },
    paused: { active: true, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000 },
  },
};

/**
 * The encoding for a slot. `peerCount` caps the level at `medium` with three or more peers, and
 * `cpuLimited` caps it one more step: every peer has its own encoder.
 */
export function encodingFor(
  slot: VideoSlot,
  level: QualityLevel,
  peerCount: number,
  cpuLimited = false,
): VideoEncoding {
  return ENCODINGS[slot][effectiveLevel(level, peerCount, cpuLimited)];
}

/** The level actually sent: the link's level, capped by the number of peers and by the CPU. */
export function effectiveLevel(
  level: QualityLevel,
  peerCount: number,
  cpuLimited = false,
): QualityLevel {
  let effective = level;
  if (peerCount >= CROWD_PEERS) effective = lowerLevel(effective, "medium");
  if (cpuLimited) effective = lowerLevel(effective, peerCount >= CROWD_PEERS ? "low" : "medium");
  return effective;
}
