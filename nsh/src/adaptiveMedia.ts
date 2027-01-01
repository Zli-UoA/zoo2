/**
 * Connection-driven adaptation for mesh calls, mirroring the Web and Android rules
 * (docs/calls.md「通信状況に応じた調整」and「受信側からの停止の依頼」):
 * - `LinkQuality` steps outgoing video down on a bad peer link and pauses it to
 *   protect audio on a severe one.
 * - `ReceiveHealth` asks the sender to pause a peer's camera when what we receive
 *   is too lossy or the decoder cannot keep up.
 */
import type { MeshVideoQuality } from "./meshMedia";

export type AdaptiveQualityLevel =
  | "high"
  | "medium"
  | "low"
  | "paused"
  | "audio";

export type AdaptiveVideoSlot = "camera" | "screen";

export const ADAPTIVE_POLL_MS = 2_000;
export const REDUCED_AUDIO_BITRATE = 2 ** 14;

const LEVELS: readonly AdaptiveQualityLevel[] = [
  "high",
  "medium",
  "low",
  "paused",
  "audio",
];

/** The poll thresholds are fixed times in the same 2-second poll units as the Web client. */
const MAX_SAMPLE_MS = ADAPTIVE_POLL_MS;
const THRESHOLD_POLL_MS = 2_000;
function polls(n: number): number {
  return n * THRESHOLD_POLL_MS - THRESHOLD_POLL_MS / 2;
}
const DOWN_MS = polls(2);
const UP_POLLS = 5;
const MAX_UP_POLLS = 40;
const FAILED_UP_MS = polls(3) + THRESHOLD_POLL_MS;
const LOSS_BAD = 0.03;
const LOSS_SEVERE = 0.1;
const RTT_RISE_BAD_MS = 150;
const RTT_RISE_SEVERE_MS = 400;
const MIN_RTT_WINDOW_MS = 180_000;
const LOSS_GOOD = 0.015;
const RTT_RISE_GOOD_MS = 75;
const GUARD_MS = polls(3);
const RELEASE_POLLS = 5;
const MAX_RELEASE_POLLS = 40;
const FAILED_RELEASE_MS = polls(15) + THRESHOLD_POLL_MS;

const CROWD_PEERS = 3;

export interface LinkSample {
  at: number;
  packetsSent: number;
  rttMs: number | null;
  availableOutgoingBitrate: number | null;
  pathId?: string | null;
  bytesSent: number;
  reports: Record<string, { seq: number; fractionLost: number }>;
  rtts?: Record<string, { seq: number; rttMs: number; byValue?: boolean }>;
  limitation: "none" | "bandwidth" | "cpu" | "other" | null;
  bandwidthLimited?: boolean;
}

function statNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Normalizes an RTCStatsReport (a Map-like object) or a plain list into stat entries. */
export function statsItems(report: unknown): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  const push = (value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      items.push(value as Record<string, unknown>);
    }
  };
  if (Array.isArray(report)) {
    for (const value of report) push(value);
    return items;
  }
  const maybe = report as { forEach?: unknown; values?: unknown } | null;
  if (maybe && typeof maybe.forEach === "function") {
    (maybe as { forEach(callback: (value: unknown) => void): void }).forEach(push);
    return items;
  }
  if (maybe && typeof maybe.values === "function") {
    for (const value of (maybe as { values(): Iterable<unknown> }).values()) push(value);
    return items;
  }
  if (maybe && typeof maybe === "object") {
    for (const value of Object.values(maybe)) push(value);
  }
  return items;
}

function selectedPath(items: Record<string, unknown>[]): string | null {
  for (const s of items) {
    if (s.type === "transport" && typeof s.selectedCandidatePairId === "string") {
      return s.selectedCandidatePairId;
    }
  }
  let fallback: string | null = null;
  for (const s of items) {
    if (s.type !== "candidate-pair" || typeof s.id !== "string") continue;
    if (s.selected === true) return s.id;
    if (s.state === "succeeded" && s.nominated === true) fallback = s.id;
  }
  return fallback;
}

export function sampleLink(items: Record<string, unknown>[], at: number): LinkSample {
  let packetsSent = 0;
  let bytesSent = 0;
  let remoteRttMs: number | null = null;
  let pairRttMs: number | null = null;
  let pairSeq: number | null = null;
  let available: number | null = null;
  let limitation: LinkSample["limitation"] = null;
  let bandwidthLimited = false;
  const reports: LinkSample["reports"] = {};
  const rtts: NonNullable<LinkSample["rtts"]> = {};
  const byId = new Map<string, Record<string, unknown>>();
  for (const s of items) if (typeof s.id === "string") byId.set(s.id, s);
  for (const s of items) {
    if (s.type === "remote-inbound-rtp") {
      const local = typeof s.localId === "string" ? byId.get(s.localId) : undefined;
      const sent = statNumber(local?.packetsSent);
      if (sent !== null) packetsSent += sent;
      if (typeof s.id === "string" && typeof s.fractionLost === "number") {
        const seq =
          statNumber(s.reportsReceived) ??
          statNumber(s.timestamp) ??
          null;
        if (seq !== null) reports[s.id] = { seq, fractionLost: s.fractionLost };
      }
      if (typeof s.roundTripTime === "number") {
        const ms = s.roundTripTime * 1000;
        remoteRttMs = remoteRttMs === null ? ms : Math.max(remoteRttMs, ms);
        const seq =
          statNumber(s.roundTripTimeMeasurements) ??
          statNumber(s.reportsReceived) ??
          statNumber(s.timestamp) ??
          null;
        if (typeof s.id === "string" && seq !== null) rtts[s.id] = { seq, rttMs: ms };
      }
    } else if (s.type === "outbound-rtp") {
      if (typeof s.bytesSent === "number") bytesSent += s.bytesSent;
      if (s.kind !== "video" || s.active === false) continue;
      const reason = s.qualityLimitationReason;
      if (reason === "bandwidth") bandwidthLimited = true;
      if (reason === "cpu" || (reason === "bandwidth" && limitation !== "cpu")) {
        limitation = reason;
      } else if (limitation === null && typeof reason === "string") {
        limitation = reason === "none" ? "none" : "other";
      }
    }
  }
  const pathId = selectedPath(items);
  const pair = pathId !== null ? byId.get(pathId) : undefined;
  if (pair) {
    available = statNumber(pair.availableOutgoingBitrate);
    const rtt = statNumber(pair.currentRoundTripTime);
    if (rtt !== null) {
      pairRttMs = rtt * 1000;
      pairSeq = statNumber(pair.responsesReceived);
    }
  }
  if (Object.keys(rtts).length === 0 && pairRttMs !== null) {
    rtts["candidate-pair"] =
      pairSeq !== null
        ? { seq: pairSeq, rttMs: pairRttMs }
        : { seq: 0, rttMs: pairRttMs, byValue: true };
  }
  return {
    at,
    packetsSent,
    rttMs: remoteRttMs ?? pairRttMs,
    availableOutgoingBitrate: available,
    pathId,
    bytesSent,
    reports,
    ...(Object.keys(rtts).length > 0 ? { rtts } : {}),
    limitation,
    bandwidthLimited,
  };
}

export function freshRtt(prev: LinkSample | null, next: LinkSample): number | null {
  if (!next.rtts) return next.rttMs;
  let rtt: number | null = null;
  for (const [id, r] of Object.entries(next.rtts)) {
    const before = prev?.rtts?.[id];
    if (
      before !== undefined &&
      (r.byValue ? r.rttMs === before.rttMs : r.seq <= before.seq)
    ) {
      continue;
    }
    rtt = rtt === null ? r.rttMs : Math.max(rtt, r.rttMs);
  }
  return rtt;
}

function reportedLoss(
  prev: LinkSample,
  next: LinkSample,
): number | null | undefined {
  const ids = Object.keys(next.reports);
  if (ids.length === 0) return undefined;
  const fresh = ids.filter((id) => {
    const before = prev.reports[id];
    return before !== undefined && next.reports[id].seq > before.seq;
  });
  if (fresh.length === 0) return null;
  return (
    fresh.reduce((sum, id) => sum + next.reports[id].fractionLost, 0) /
    fresh.length
  );
}

export type LinkGrade = "good" | "ok" | "bad" | "severe";

export interface LinkReading {
  grade: LinkGrade;
  lossRatio: number | null;
  pending: boolean;
  observed: boolean;
  severeEvidence: boolean;
  rttRiseMs: number | null;
  cpuLimited: boolean;
  congested: boolean;
}

export function gradeLink(
  prev: LinkSample,
  next: LinkSample,
  minRttMs: number | null,
): LinkReading {
  const sent = next.packetsSent - prev.packetsSent;
  const fromReports = reportedLoss(prev, next);
  const lossRatio = sent < 20 ? null : (fromReports ?? null);
  const rtt = freshRtt(prev, next);
  const rttRiseMs =
    rtt !== null && minRttMs !== null ? Math.max(0, rtt - minRttMs) : null;
  const seconds = (next.at - prev.at) / 1000;
  const sendingBps =
    seconds > 0 ? ((next.bytesSent - prev.bytesSent) * 8) / seconds : 0;
  const bandwidth =
    next.bandwidthLimited ?? next.limitation === "bandwidth";
  const starved =
    (bandwidth || (next.limitation !== "none" && next.limitation !== "cpu")) &&
    next.availableOutgoingBitrate !== null &&
    sendingBps > 0 &&
    next.availableOutgoingBitrate < sendingBps * 0.8;
  const loss = lossRatio ?? 0;
  const rise = rttRiseMs ?? 0;
  let grade: LinkGrade;
  if (loss >= LOSS_SEVERE || rise >= RTT_RISE_SEVERE_MS) grade = "severe";
  else if (loss >= LOSS_BAD || rise >= RTT_RISE_BAD_MS || bandwidth || starved) {
    grade = "bad";
  } else if (loss < LOSS_GOOD && rise < RTT_RISE_GOOD_MS) grade = "good";
  else grade = "ok";
  const lossPending = sent >= 20 && fromReports === null;
  const lossFresh = sent >= 20 && typeof fromReports === "number";
  const rttPending = next.rtts !== undefined && rtt === null;
  return {
    grade,
    lossRatio,
    pending:
      (grade === "good" || grade === "ok") &&
      (lossPending || (rttPending && !lossFresh)),
    observed: lossFresh || rtt !== null,
    severeEvidence:
      (lossRatio ?? 0) >= LOSS_SEVERE ||
      (next.rtts !== undefined && rise >= RTT_RISE_SEVERE_MS),
    rttRiseMs,
    cpuLimited: next.limitation === "cpu",
    congested: loss >= LOSS_BAD || rise >= RTT_RISE_BAD_MS || starved,
  };
}

export function lowerLevel(
  a: AdaptiveQualityLevel,
  b: AdaptiveQualityLevel,
): AdaptiveQualityLevel {
  return LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b;
}

function stepLevel(
  level: AdaptiveQualityLevel,
  by: 1 | -1,
  floor: AdaptiveQualityLevel = "paused",
): AdaptiveQualityLevel {
  const current = LEVELS.indexOf(level);
  const i = Math.min(LEVELS.length - 1, Math.max(0, current + by));
  if (by === 1 && i > LEVELS.indexOf(floor)) {
    return LEVELS[Math.max(current, LEVELS.indexOf(floor))];
  }
  return LEVELS[i];
}

/** Per-peer link adaptation with hysteresis and the audio guard. */
export class LinkQuality {
  level: AdaptiveQualityLevel = "high";
  audioOnly = false;
  reading: LinkReading | null = null;
  private prev: LinkSample | null = null;
  private rttWindow: { at: number; rttMs: number }[] = [];
  private pathId: string | null = null;
  private badRun = 0;
  private goodRun = 0;
  private upPolls = UP_POLLS;
  private upAt = -Infinity;
  private severeRun = 0;
  private calmRun = 0;
  private releasePolls = RELEASE_POLLS;
  private releaseAt = -Infinity;

  get sendLevel(): AdaptiveQualityLevel {
    return this.audioOnly ? "audio" : this.level;
  }

  /** Returns the new send level when it changed, else null; reading updates every sample. */
  push(sample: LinkSample): AdaptiveQualityLevel | null {
    if (this.prev && sample.at <= this.prev.at) return null;
    const prev = this.prev;
    this.prev = sample;
    let switched = false;
    if (sample.pathId != null) {
      switched = this.pathId !== null && this.pathId !== sample.pathId;
      if (switched) this.rttWindow = [];
      this.pathId = sample.pathId;
    }
    const rtt = freshRtt(prev, sample);
    if (rtt !== null && !switched) {
      this.rttWindow.push({ at: sample.at, rttMs: rtt });
    }
    while (
      this.rttWindow.length > 0 &&
      this.rttWindow[0].at < sample.at - MIN_RTT_WINDOW_MS
    ) {
      this.rttWindow.shift();
    }
    const minRttMs =
      this.rttWindow.length > 0
        ? Math.min(...this.rttWindow.map((entry) => entry.rttMs))
        : null;
    if (!prev) return null;
    const reading = gradeLink(prev, sample, minRttMs);
    this.reading = reading;
    const dt = Math.min(sample.at - prev.at, MAX_SAMPLE_MS);
    const before = this.sendLevel;
    this.guard(reading, sample.at, dt);
    if (reading.grade === "bad" || reading.grade === "severe") {
      this.goodRun = 0;
      this.badRun += dt;
      if (this.badRun >= DOWN_MS) {
        this.badRun = 0;
        this.level = stepLevel(
          this.level,
          1,
          reading.grade === "severe" ? "paused" : "low",
        );
        if (this.level !== before && sample.at - this.upAt <= FAILED_UP_MS) {
          this.upPolls = Math.min(MAX_UP_POLLS, this.upPolls * 2);
          this.upAt = -Infinity;
        }
      }
    } else if (reading.pending) {
      // Keep the runs: no new loss or RTT evidence this poll.
    } else {
      this.badRun = 0;
      this.goodRun = reading.grade === "good" ? this.goodRun + dt : 0;
      if (this.audioOnly) {
        this.goodRun = 0;
      } else if (
        this.goodRun >= polls(this.upPolls) &&
        this.level !== "high"
      ) {
        this.goodRun = 0;
        this.level = stepLevel(this.level, -1);
        this.upAt = sample.at;
      } else if (this.goodRun >= polls(MAX_UP_POLLS)) {
        this.upPolls = UP_POLLS;
      }
    }
    return this.sendLevel === before ? null : this.sendLevel;
  }

  private guard(reading: LinkReading, at: number, dt: number): void {
    if (reading.grade === "severe" && !reading.severeEvidence) {
      this.calmRun = 0;
    } else if (reading.grade === "severe") {
      this.calmRun = 0;
      this.severeRun += dt;
      if (!this.audioOnly && this.severeRun >= GUARD_MS) {
        this.audioOnly = true;
        this.severeRun = 0;
        this.level = "paused";
        this.goodRun = 0;
        if (at - this.releaseAt <= FAILED_RELEASE_MS) {
          this.releasePolls = Math.min(MAX_RELEASE_POLLS, this.releasePolls * 2);
          this.releaseAt = -Infinity;
        }
      }
    } else if (reading.pending) {
      // Keep both runs while waiting for a fresh report.
    } else {
      if (reading.grade !== "bad" || reading.observed) this.severeRun = 0;
      this.calmRun = reading.grade === "good" ? this.calmRun + dt : 0;
      if (this.audioOnly && this.calmRun >= polls(this.releasePolls)) {
        this.audioOnly = false;
        this.calmRun = 0;
        this.releaseAt = at;
      } else if (!this.audioOnly && this.calmRun >= polls(MAX_RELEASE_POLLS)) {
        this.releasePolls = RELEASE_POLLS;
      }
    }
  }
}

export interface ReceiveSample {
  packetsReceived: number;
  packetsLost: number;
  framesDecoded: number;
  framesDropped: number;
}

export function sampleReceive(
  items: Record<string, unknown>[],
  camera: { mid?: string | null; trackId?: string | null },
): ReceiveSample {
  const out: ReceiveSample = {
    packetsReceived: 0,
    packetsLost: 0,
    framesDecoded: 0,
    framesDropped: 0,
  };
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  for (const s of items) {
    if (s.type !== "inbound-rtp") continue;
    out.packetsReceived += num(s.packetsReceived);
    out.packetsLost += Math.max(0, num(s.packetsLost));
    const isCamera =
      s.kind === "video" &&
      ((!!camera.mid && s.mid === camera.mid) ||
        (!!camera.trackId && s.trackIdentifier === camera.trackId));
    if (isCamera) {
      out.framesDecoded += num(s.framesDecoded);
      out.framesDropped += num(s.framesDropped);
    }
  }
  return out;
}

const LOSS_PAUSE = 0.1;
const LOSS_RESUME = 0.03;
const DROP_PAUSE = 0.3;
const MIN_PACKETS = 20;
const MIN_FRAMES = 10;
const PAUSE_SAMPLES = 2;
const RESUME_SAMPLES = 5;
const MAX_RESUME_SAMPLES = 40;
const FAILED_RESUME_WINDOW = 3;

export class ReceiveHealth {
  paused = false;
  private prev: ReceiveSample | null = null;
  private bad = 0;
  private good = 0;
  private resumeSamples = RESUME_SAMPLES;
  private sinceResume = Infinity;

  /** Returns the new state when it changes, null otherwise. */
  push(sample: ReceiveSample): boolean | null {
    const prev = this.prev;
    this.prev = sample;
    if (!prev) return null;
    this.sinceResume += 1;
    const received = sample.packetsReceived - prev.packetsReceived;
    const lost = sample.packetsLost - prev.packetsLost;
    const decoded = sample.framesDecoded - prev.framesDecoded;
    const dropped = sample.framesDropped - prev.framesDropped;
    if (received < 0 || lost < 0 || decoded < 0 || dropped < 0) return null;
    if (received + lost < MIN_PACKETS) return null;
    const loss = lost / (received + lost);
    const frames = decoded + dropped;
    const dropRatio = frames >= MIN_FRAMES ? dropped / frames : 0;
    if (!this.paused) {
      if (loss >= LOSS_PAUSE || dropRatio >= DROP_PAUSE) this.bad += 1;
      else this.bad = 0;
      if (this.bad < PAUSE_SAMPLES) return null;
      this.bad = 0;
      this.good = 0;
      if (this.sinceResume <= FAILED_RESUME_WINDOW) {
        this.resumeSamples = Math.min(this.resumeSamples * 2, MAX_RESUME_SAMPLES);
      }
      this.paused = true;
      return true;
    }
    if (loss < LOSS_RESUME) this.good += 1;
    else this.good = 0;
    if (this.good < this.resumeSamples) return null;
    this.good = 0;
    this.sinceResume = 0;
    this.paused = false;
    return false;
  }
}

export interface AdaptiveEncoding {
  active: boolean;
  scaleResolutionDownBy: number;
  maxFramerate: number;
  maxBitrate: number;
}

const ENCODINGS: Record<
  AdaptiveVideoSlot,
  Record<AdaptiveQualityLevel, AdaptiveEncoding>
> = {
  camera: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 400_000 },
    medium: { active: true, scaleResolutionDownBy: 2, maxFramerate: 12, maxBitrate: 200_000 },
    low: { active: true, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
    paused: { active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
    audio: { active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
  },
  screen: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 1_500_000 },
    medium: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 5, maxBitrate: 800_000 },
    low: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 2, maxBitrate: 400_000 },
    paused: { active: true, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000 },
    audio: { active: false, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000 },
  },
};

export function preferenceLevel(
  preference: MeshVideoQuality,
): AdaptiveQualityLevel {
  if (preference === "save") return "medium";
  if (preference === "voice") return "low";
  return "high";
}

export function effectiveLevel(
  level: AdaptiveQualityLevel,
  preference: MeshVideoQuality,
  peerCount: number,
  cpuLimited: boolean,
): AdaptiveQualityLevel {
  let effective = lowerLevel(level, preferenceLevel(preference));
  if (peerCount >= CROWD_PEERS) effective = lowerLevel(effective, "medium");
  if (cpuLimited) {
    effective = lowerLevel(effective, peerCount >= CROWD_PEERS ? "low" : "medium");
  }
  return effective;
}

export function encodingFor(
  slot: AdaptiveVideoSlot,
  level: AdaptiveQualityLevel,
  preference: MeshVideoQuality,
  peerCount: number,
  cpuLimited: boolean,
  pausedByRemote: boolean,
): { encoding: AdaptiveEncoding; level: AdaptiveQualityLevel } {
  const effective = effectiveLevel(level, preference, peerCount, cpuLimited);
  const base = ENCODINGS[slot][effective];
  const encoding: AdaptiveEncoding = {
    ...base,
    active: base.active && !pausedByRemote,
  };
  return { encoding, level: effective };
}

export function audioBitrateFor(
  level: AdaptiveQualityLevel,
): number | null {
  return level === "audio" ? REDUCED_AUDIO_BITRATE : null;
}

export interface SendQuality {
  camera: AdaptiveQualityLevel | null;
  screen: AdaptiveQualityLevel | null;
}

/** Summarizes what is sent below high for the UI; null means nothing is lowered. */
export function summarizeSendQuality(
  entries: readonly {
    cameraTrack: boolean;
    screenTrack: boolean;
    cameraPaused: boolean;
    screenPaused: boolean;
    cameraLevel: AdaptiveQualityLevel;
    screenLevel: AdaptiveQualityLevel;
  }[],
): SendQuality {
  const cameraLevels: AdaptiveQualityLevel[] = [];
  const screenLevels: AdaptiveQualityLevel[] = [];
  for (const entry of entries) {
    if (entry.cameraTrack && !entry.cameraPaused) cameraLevels.push(entry.cameraLevel);
    if (entry.screenTrack && !entry.screenPaused) screenLevels.push(entry.screenLevel);
  }
  const worst = (levels: AdaptiveQualityLevel[]) => {
    if (levels.length === 0) return null;
    const value = levels.reduce(lowerLevel);
    return value === "high" ? null : value;
  };
  return {
    camera: worst(cameraLevels),
    screen: worst(screenLevels),
  };
}
