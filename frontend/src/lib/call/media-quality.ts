/**
 * Adapts the video a mesh peer sends to the state of that peer's link (docs/calls.md「通信状況に応じた調整」).
 *
 * The browser's congestion control (GCC) already sizes the bitrate. This decides what to give up first:
 * the camera before the screen, frame rate before resolution on the screen. Each peer has its own
 * connection, so a slow peer gets less without lowering what the others receive.
 *
 * On a link bad enough to put the audio at risk, it stops the video to this peer altogether (the
 * `audio` level, docs/calls.md「音声の保護」) and caps the Opus bitrate, so the voice still gets through.
 *
 * The stats are read as differences between two samples. The diagnostics panel (call-diagnostics.ts)
 * shows totals since the call began, which never recover once a burst of loss is in them.
 */
import type { VideoEncoding, VideoSlot } from "./rtc-video";

/**
 * What is sent to one peer. `high` to `paused` is the video ladder. `audio` sends no video at all, to
 * keep the audio going; only the audio guard of `LinkQuality` sets it, never a step of the ladder.
 */
export type QualityLevel = "high" | "medium" | "low" | "paused" | "audio";
const LEVELS: readonly QualityLevel[] = ["high", "medium", "low", "paused", "audio"];

export const QUALITY_POLL_MS = 2000;
/**
 * The hysteresis counts time, not polls, so the poll interval can change without changing how fast the
 * level moves. Each sample counts for the time since the previous one, at most one poll interval (a
 * sample after a long gap, a throttled tab say, is one observation, not a long run). The thresholds are
 * fixed times, written as `n` 2-second polls less half of one (`polls`), so timer jitter neither adds nor
 * drops a sample at the 2-second poll. They do not follow `QUALITY_POLL_MS`: a shorter poll only
 * samples the same times more finely. What is fixed is the threshold, not the wall time it takes: each
 * sample counts for at most one poll, so when the intervals wobble (1.5 s, 2.5 s, ...) the time cut off
 * the long ones is not counted, and it can take one more sample to cross a threshold.
 */
const MAX_SAMPLE_MS = QUALITY_POLL_MS;
/** The poll the thresholds are written in. A fixed unit, not the timer's interval. */
const THRESHOLD_POLL_MS = 2000;
function polls(n: number): number {
  return n * THRESHOLD_POLL_MS - THRESHOLD_POLL_MS / 2;
}
/** Bad time before stepping down (about 4 seconds, two polls). */
const DOWN_MS = polls(2);
/** Good polls' worth of time before stepping up (about 10 seconds), doubled after a step up that failed. */
const UP_POLLS = 5;
const MAX_UP_POLLS = 40;
/** A step down this soon (about 6 seconds) after a step up means the step up failed. */
const FAILED_UP_MS = polls(3) + THRESHOLD_POLL_MS;

/** Same thresholds as `assessQuality` in call-diagnostics.ts, so the panel and the adaptation agree. */
const LOSS_BAD = 0.03;
const LOSS_SEVERE = 0.1;
/** RTT is compared with the lowest RTT seen on the link, so a far or relayed peer is not always "bad". */
const RTT_RISE_BAD_MS = 150;
const RTT_RISE_SEVERE_MS = 400;
/**
 * The lowest RTT is taken over this window (3 minutes), not the whole call. A link that moves (Wi-Fi to
 * mobile, or onto a TURN relay) has a new normal RTT, and a minimum kept forever would grade it `bad`.
 */
const MIN_RTT_WINDOW_MS = 180_000;
/** Stepping up needs about half of the step-down thresholds. */
const LOSS_GOOD = 0.015;
const RTT_RISE_GOOD_MS = 75;

/**
 * Severe samples in a row before the video to a peer stops to keep the audio (about 6 seconds). One
 * more than the ladder's step down, so a short burst only lowers the video.
 */
const GUARD_MS = polls(3);
/** Good polls' worth of time before the video comes back (about 10 seconds), doubled after a return that failed. */
const RELEASE_POLLS = 5;
const MAX_RELEASE_POLLS = 40;
/** The guard coming back this soon (about 30 seconds) after a release means the release failed. */
const FAILED_RELEASE_MS = polls(15) + THRESHOLD_POLL_MS;

export interface LinkSample {
  at: number;
  packetsSent: number;
  rttMs: number | null;
  /** Chromium only. */
  availableOutgoingBitrate: number | null;
  /**
   * The id of the candidate pair in use; a change means the connection moved to another path (ICE
   * restart, a relay). From the transport's `selectedCandidatePairId`, else the pair marked `selected`
   * (Firefox), else the last nominated pair that succeeded.
   */
  pathId?: string | null;
  /** Bytes sent on every outbound stream, to measure the actual send rate. */
  bytesSent: number;
  /**
   * Each remote report's loss for its own report interval (`fractionLost`) and a value that grows with
   * each new report (`seq`: `reportsReceived`, else the time the report arrived, `timestamp`; not
   * `roundTripTimeMeasurements`, which skips reports without a valid RTT), by remote stream id. The
   * local `packetsSent` moves on its own clock while `packetsLost` only moves when a receiver report
   * arrives, so comparing the two splits one interval's loss across polls; loss is read only from the
   * reports. Empty where the browser gives no `fractionLost`.
   */
  reports: Record<string, { seq: number; fractionLost: number }>;
  /**
   * Each remote report's latest RTT and a value that grows with each new measurement (`seq`:
   * `roundTripTimeMeasurements`, else `reportsReceived`, else `timestamp`), by remote stream id. A
   * stream that stopped (a video sender set inactive) keeps its last RTT in the stats, so only the RTTs
   * measured since the last poll are judged. Absent in hand-made samples, which use `rttMs`.
   */
  rtts?: Record<string, { seq: number; rttMs: number; byValue?: boolean }>;
  /** Chromium and Safari. When the streams differ, `cpu` wins (it caps every peer). */
  limitation: "none" | "bandwidth" | "cpu" | "other" | null;
  /**
   * Some video stream is held back by bandwidth, even when another one reports `cpu` and `limitation`
   * says `cpu`. Absent in hand-made samples, which use `limitation`.
   */
  bandwidthLimited?: boolean;
}

/** Reads the totals of every RTP stream this connection sends (audio included, so a paused camera still measures). */
export function sampleLink(items: Record<string, unknown>[], at: number): LinkSample {
  let packetsSent = 0;
  let bytesSent = 0;
  // The remote reports' RTT is the one to judge; the candidate pair's is only a fallback.
  let remoteRttMs: number | null = null;
  let pairRttMs: number | null = null;
  // The STUN responses received on the pair, which grow with each new RTT measurement on it
  let pairSeq: number | null = null;
  let available: number | null = null;
  // The pair in use: the transport's selected pair, else a pair marked `selected` (Firefox), else the
  // last nominated pair that succeeded
  let transportPairId: string | null = null;
  let selectedPairId: string | null = null;
  let nominatedPairId: string | null = null;
  let limitation: LinkSample["limitation"] = null;
  let bandwidthLimited = false;
  const reports: LinkSample["reports"] = {};
  const rtts: NonNullable<LinkSample["rtts"]> = {};
  const byId = new Map<string, Record<string, unknown>>();
  for (const s of items) if (typeof s.id === "string") byId.set(s.id, s);
  for (const s of items) {
    if (s.type === "remote-inbound-rtp") {
      const local = typeof s.localId === "string" ? byId.get(s.localId) : undefined;
      const sent = typeof local?.packetsSent === "number" ? local.packetsSent : null;
      if (sent !== null) packetsSent += sent;
      if (typeof s.id === "string" && typeof s.fractionLost === "number") {
        const seq =
          typeof s.reportsReceived === "number"
            ? s.reportsReceived
            : typeof s.timestamp === "number"
              ? s.timestamp
              : null;
        if (seq !== null) reports[s.id] = { seq, fractionLost: s.fractionLost };
      }
      if (typeof s.roundTripTime === "number") {
        const ms = s.roundTripTime * 1000;
        remoteRttMs = remoteRttMs === null ? ms : Math.max(remoteRttMs, ms);
        const seq =
          typeof s.roundTripTimeMeasurements === "number"
            ? s.roundTripTimeMeasurements
            : typeof s.reportsReceived === "number"
              ? s.reportsReceived
              : typeof s.timestamp === "number"
                ? s.timestamp
                : null;
        if (typeof s.id === "string" && seq !== null) rtts[s.id] = { seq, rttMs: ms };
      }
    } else if (s.type === "outbound-rtp") {
      if (typeof s.bytesSent === "number") bytesSent += s.bytesSent;
      if (s.kind !== "video") continue;
      const reason = s.qualityLimitationReason;
      if (reason === "bandwidth") bandwidthLimited = true;
      if (reason === "cpu" || (reason === "bandwidth" && limitation !== "cpu")) limitation = reason;
      else if (limitation === null && typeof reason === "string")
        limitation = reason === "none" ? "none" : "other";
    } else if (s.type === "transport" && typeof s.selectedCandidatePairId === "string") {
      transportPairId ??= s.selectedCandidatePairId;
    } else if (s.type === "candidate-pair" && typeof s.id === "string") {
      if (s.selected === true) selectedPairId ??= s.id;
      if (s.nominated && s.state === "succeeded") nominatedPairId = s.id;
    }
  }
  // Decide the pair first, whatever the order of the stats, then read everything from that one pair:
  // after a path change the old pair can stay nominated and succeeded, and its estimate and RTT are
  // not the new path's
  const pathId = transportPairId ?? selectedPairId ?? nominatedPairId;
  const pair = pathId !== null ? byId.get(pathId) : undefined;
  if (pair) {
    if (typeof pair.availableOutgoingBitrate === "number")
      available = pair.availableOutgoingBitrate;
    if (typeof pair.currentRoundTripTime === "number") {
      pairRttMs = pair.currentRoundTripTime * 1000;
      if (typeof pair.responsesReceived === "number") pairSeq = pair.responsesReceived;
    }
  }
  // Without a remote report's RTT, the candidate pair's, counted only when a new STUN response came in.
  // Without `responsesReceived`, a value that changed is taken as a new measurement (`byValue`); the
  // same value repeated may be the same measurement and is not counted again
  if (Object.keys(rtts).length === 0 && pairRttMs !== null)
    rtts["candidate-pair"] =
      pairSeq !== null
        ? { seq: pairSeq, rttMs: pairRttMs }
        : { seq: 0, rttMs: pairRttMs, byValue: true };
  return {
    at,
    packetsSent,
    rttMs: remoteRttMs ?? pairRttMs,
    availableOutgoingBitrate: available,
    pathId,
    bytesSent,
    reports,
    // Absent only when there is no RTT at all (and in hand-made samples, which use `rttMs`)
    ...(Object.keys(rtts).length > 0 ? { rtts } : {}),
    limitation,
    bandwidthLimited,
  };
}

/**
 * The RTT over the poll: the highest RTT among the remote reports measured since the last sample (a
 * stream seen for the first time counts). `null` when no report brought a new measurement. Samples
 * without per-report RTTs use their `rttMs`.
 */
export function freshRtt(prev: LinkSample | null, next: LinkSample): number | null {
  if (!next.rtts) return next.rttMs;
  let rtt: number | null = null;
  for (const [id, r] of Object.entries(next.rtts)) {
    const before = prev?.rtts?.[id];
    if (before !== undefined && (r.byValue ? r.rttMs === before.rttMs : r.seq <= before.seq))
      continue;
    rtt = rtt === null ? r.rttMs : Math.max(rtt, r.rttMs);
  }
  return rtt;
}

/**
 * The loss over the poll, from the reports that came in since the last one: their mean `fractionLost`.
 * A stream's first report is only a baseline, and `null` means no new report came in (a report is never
 * read twice). `undefined` when the browser gives no `fractionLost` at all (loss unknown).
 */
function reportedLoss(prev: LinkSample, next: LinkSample): number | null | undefined {
  const ids = Object.keys(next.reports);
  if (ids.length === 0) return undefined;
  const fresh = ids.filter((id) => {
    const before = prev.reports[id];
    return before !== undefined && next.reports[id].seq > before.seq;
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
  /**
   * Nothing new was observed: no new loss report (`lossPending`), or, where the loss is not read at all
   * (no `fractionLost`), no new RTT measurement either; and nothing bad was seen. The hysteresis keeps its runs as they are, so a
   * link whose reports come slower than the polls still steps down (or guards) on a steady problem.
   */
  pending: boolean;
  /** A new loss report or a new RTT measurement came in (the bandwidth estimate does not count). */
  observed: boolean;
  /**
   * The grade is severe on evidence that is new in this poll: the loss, or an RTT whose measurement can
   * be told apart as new (hand-made samples with only `rttMs` cannot); the audio guard counts only these.
   */
  severeEvidence: boolean;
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
  // Too few packets (a muted, paused link) says nothing about loss. Loss is read only from each report's
  // own interval (fractionLost); without it the loss stays unknown (the deltas of the local packets
  // sent and the reported losses split one interval's loss across polls and overstate it).
  const fromReports = reportedLoss(prev, next);
  const lossRatio = sent < 20 ? null : (fromReports ?? null);
  const rtt = freshRtt(prev, next);
  const rttRiseMs = rtt !== null && minRttMs !== null ? Math.max(0, rtt - minRttMs) : null;
  // The estimate follows what is actually sent, so compare it with the measured send rate, not the
  // encoder caps (a still screen share sends far less than its cap). And only when the encoder itself
  // says it is held back (not "none").
  const seconds = (next.at - prev.at) / 1000;
  const sendingBps = seconds > 0 ? ((next.bytesSent - prev.bytesSent) * 8) / seconds : 0;
  // A CPU-limited encoder is held back by the machine, not the network: not a reason to grade the link bad
  const bandwidth = next.bandwidthLimited ?? next.limitation === "bandwidth";
  const starved =
    (bandwidth || (next.limitation !== "none" && next.limitation !== "cpu")) &&
    next.availableOutgoingBitrate !== null &&
    sendingBps > 0 &&
    next.availableOutgoingBitrate < sendingBps * 0.8;
  const loss = lossRatio ?? 0;
  const rise = rttRiseMs ?? 0;
  let grade: LinkGrade;
  if (loss >= LOSS_SEVERE || rise >= RTT_RISE_SEVERE_MS) grade = "severe";
  else if (loss >= LOSS_BAD || rise >= RTT_RISE_BAD_MS || bandwidth || starved) grade = "bad";
  else if (loss < LOSS_GOOD && rise < RTT_RISE_GOOD_MS) grade = "good";
  else grade = "ok";
  const lossPending = sent >= 20 && fromReports === null;
  const lossFresh = sent >= 20 && typeof fromReports === "number";
  // A sample with per-report RTTs and none measured since the last poll says nothing about the RTT
  const rttPending = next.rtts !== undefined && rtt === null;
  return {
    grade,
    lossRatio,
    lossPending,
    // A bad or severe grade is itself an observation (the bandwidth estimate, say), never pending
    pending: (grade === "good" || grade === "ok") && (lossPending || (rttPending && !lossFresh)),
    observed: lossFresh || rtt !== null,
    severeEvidence:
      (lossRatio ?? 0) >= LOSS_SEVERE || (next.rtts !== undefined && rise >= RTT_RISE_SEVERE_MS),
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
 * The level of one peer's link, with hysteresis: down after about 4 seconds of bad samples in a row, up
 * one step after about 10 seconds of good ones. A step up that is followed by a step down soon after doubles the wait for the
 * next step up, so the level does not swing on a link that sits near a threshold.
 */
export class LinkQuality {
  /** The video ladder (`high` to `paused`). */
  level: QualityLevel = "high";
  /**
   * The audio guard: the link has been severe long enough that the video to this peer is stopped
   * and the audio bitrate capped. While it is on, the ladder stays at `paused` and does not step up
   * (the link looks better only because the video is off).
   */
  audioOnly = false;
  /** The latest reading, for the CPU cap that applies to every peer. */
  reading: LinkReading | null = null;
  private prev: LinkSample | null = null;
  private rttWindow: { at: number; rttMs: number }[] = [];
  private pathId: string | null = null;
  /** The runs are in milliseconds (see `polls`). */
  private badRun = 0;
  private goodRun = 0;
  private upPolls = UP_POLLS;
  private upAt = -Infinity;
  private severeRun = 0;
  private calmRun = 0;
  private releasePolls = RELEASE_POLLS;
  private releaseAt = -Infinity;

  /** What is sent: `audio` while the guard is on, else the ladder's level. */
  get sendLevel(): QualityLevel {
    return this.audioOnly ? "audio" : this.level;
  }

  /** Feeds a sample. Returns the new send level when it changed. */
  push(sample: LinkSample): { level: QualityLevel; reading: LinkReading } | null {
    // The same snapshot again (stats shared with other readers, stats-cache.ts) says nothing new
    if (this.prev && sample.at <= this.prev.at) return null;
    const prev = this.prev;
    this.prev = sample;
    // A new path has its own normal RTT: forget the old minimum. The RTT of the poll that sees the
    // change may still be the old path's (a report measured before the switch), so the new minimum
    // starts from the next measurement; this poll only sets the report baseline (`prev`)
    let switched = false;
    if (sample.pathId != null) {
      switched = this.pathId !== null && this.pathId !== sample.pathId;
      if (switched) this.rttWindow = [];
      this.pathId = sample.pathId;
    }
    const rtt = freshRtt(prev, sample);
    if (rtt !== null && !switched) this.rttWindow.push({ at: sample.at, rttMs: rtt });
    while (this.rttWindow.length > 0 && this.rttWindow[0].at < sample.at - MIN_RTT_WINDOW_MS)
      this.rttWindow.shift();
    const minRttMs = this.rttWindow.length ? Math.min(...this.rttWindow.map((r) => r.rttMs)) : null;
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
        // Plain "bad" keeps a little video; only a severe link pauses the camera.
        this.level = step(this.level, 1, reading.grade === "severe" ? "paused" : "low");
        if (this.level !== before && sample.at - this.upAt <= FAILED_UP_MS) {
          this.upPolls = Math.min(MAX_UP_POLLS, this.upPolls * 2);
          // One failed step up is counted once, however many steps down follow it in the window
          this.upAt = -Infinity;
        }
      }
    } else if (reading.pending) {
      // No new loss report and nothing else is bad: neither break a bad run nor extend a good one,
      // so a link whose reports come slower than the polls still steps down on steady loss.
    } else {
      this.badRun = 0;
      this.goodRun = reading.grade === "good" ? this.goodRun + dt : 0;
      if (this.audioOnly) {
        this.goodRun = 0;
      } else if (this.goodRun >= polls(this.upPolls) && this.level !== "high") {
        this.goodRun = 0;
        this.level = step(this.level, -1);
        this.upAt = sample.at;
      } else if (this.goodRun >= polls(MAX_UP_POLLS)) {
        // A long stable run at the top forgets earlier failed attempts.
        this.upPolls = UP_POLLS;
      }
    }
    return this.sendLevel === before ? null : { level: this.sendLevel, reading };
  }

  /** The audio guard's own hysteresis, on the same readings as the ladder. */
  private guard(reading: LinkReading, at: number, dt: number) {
    if (reading.grade === "severe" && !reading.severeEvidence) {
      // Severe only on an RTT that cannot be told apart as new: not counted toward the guard (it may be
      // the same measurement as before), but not good either
      this.calmRun = 0;
    } else if (reading.grade === "severe") {
      this.calmRun = 0;
      this.severeRun += dt;
      if (!this.audioOnly && this.severeRun >= GUARD_MS) {
        this.audioOnly = true;
        this.severeRun = 0;
        // The video comes back from the bottom of the ladder
        this.level = "paused";
        this.goodRun = 0;
        if (at - this.releaseAt <= FAILED_RELEASE_MS) {
          this.releasePolls = Math.min(MAX_RELEASE_POLLS, this.releasePolls * 2);
          this.releaseAt = -Infinity;
        }
      }
    } else if (reading.pending) {
      // No new loss report: keep both runs, as the ladder does
    } else {
      // A bad poll that brought no new loss or RTT (only the bandwidth estimate) says nothing about the
      // loss or delay that made the earlier polls severe: it keeps the severe run, but breaks the calm one
      if (reading.grade !== "bad" || reading.observed) this.severeRun = 0;
      this.calmRun = reading.grade === "good" ? this.calmRun + dt : 0;
      if (this.audioOnly && this.calmRun >= polls(this.releasePolls)) {
        this.audioOnly = false;
        this.calmRun = 0;
        this.releaseAt = at;
      } else if (!this.audioOnly && this.calmRun >= polls(MAX_RELEASE_POLLS)) {
        // A long calm run forgets earlier failed releases.
        this.releasePolls = RELEASE_POLLS;
      }
    }
  }
}

/**
 * What the sender's own tile shows: the lowest level sent to any peer, or `audioSome` when the audio
 * guard stopped the video to some peers only (the others still receive it).
 */
export type TileQuality = QualityLevel | "audioSome";

export function summarizeSendLevels(
  slot: VideoSlot,
  levels: readonly QualityLevel[],
): TileQuality | null {
  if (levels.length === 0) return null;
  const worst = levels.reduce(lowerLevel);
  if (worst !== "audio") return worst;
  // `audioSome` only while some peer still receives this kind of video (a paused camera does not)
  return levels.some((l) => ENCODINGS[slot][l].active) ? "audioSome" : "audio";
}

/** Peers above which every sender is capped, since each peer runs its own encoder. */
const CROWD_PEERS = 3;

/** Whether this many peers puts every sender under the crowd cap (`medium`, or `low` with the CPU cap). */
export function isCrowded(peerCount: number): boolean {
  return peerCount >= CROWD_PEERS;
}

const ENCODINGS: Record<VideoSlot, Record<QualityLevel, VideoEncoding>> = {
  camera: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 400_000 },
    medium: { active: true, scaleResolutionDownBy: 2, maxFramerate: 12, maxBitrate: 200_000 },
    low: { active: true, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
    paused: { active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
    audio: { active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000 },
  },
  // The screen keeps its resolution (text stays readable) and gives up frame rate first.
  screen: {
    high: { active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 1_500_000 },
    medium: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 5, maxBitrate: 800_000 },
    low: { active: true, scaleResolutionDownBy: 1.5, maxFramerate: 2, maxBitrate: 400_000 },
    paused: { active: true, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000 },
    // Only the audio guard stops the screen.
    audio: { active: false, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000 },
  },
};

/**
 * Whether the slot is encoded at this send level (the camera stops at `paused` and `audio`, the screen
 * only at `audio`). The caps for the number of peers and the CPU never change it, so counting the peers
 * by it does not loop.
 */
export function sendsVideo(slot: VideoSlot, level: QualityLevel): boolean {
  return ENCODINGS[slot][level].active;
}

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

/** Why a slot is sent below `high`: the link's level, the number of peers, or the CPU. */
export type SendReason = "link" | "crowd" | "cpu";

/**
 * The level actually sent and what lowered it, for the status panel. Each cause has its own cap (the
 * link's level; `medium` with three or more peers; one more step when the CPU is short), the level sent
 * is the lowest of them (as `effectiveLevel`), and every cause whose cap reaches that level is a reason.
 */
export function explainSendLevel(
  level: QualityLevel,
  peerCount: number,
  cpuLimited = false,
): { level: QualityLevel; reasons: SendReason[] } {
  const crowded = peerCount >= CROWD_PEERS;
  const caps: [SendReason, QualityLevel][] = [
    ["link", level],
    ["crowd", crowded ? "medium" : "high"],
    ["cpu", cpuLimited ? (crowded ? "low" : "medium") : "high"],
  ];
  const effective = effectiveLevel(level, peerCount, cpuLimited);
  const reasons =
    effective === "high"
      ? []
      : caps.filter(([, cap]) => cap === effective).map(([reason]) => reason);
  return { level: effective, reasons };
}

/**
 * The Opus cap on a bad link, in bits per second: wideband speech and in-band FEC still fit. The Android
 * engine (audio-media.ts) and the web mesh's audio guard use the same value.
 */
export const REDUCED_AUDIO_BITRATE = 2 ** 14;

/**
 * The Opus bitrate cap for a level: `REDUCED_AUDIO_BITRATE` while the audio guard is on, the same cap
 * as the Android engine (audio-media.ts). `null` leaves the browser's own bitrate.
 */
export function audioBitrateFor(level: QualityLevel): number | null {
  return level === "audio" ? REDUCED_AUDIO_BITRATE : null;
}
