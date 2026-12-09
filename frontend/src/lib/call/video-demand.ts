/**
 * Which of a peer's videos this side wants to receive (docs/calls.md「受信側からの停止の依頼」).
 *
 * The sender adapts to its own uplink (media-quality.ts) but cannot see the receiver: a tile scrolled
 * out of view, a hidden tab, or a link or CPU too weak to decode. The receiver asks the sender to stop
 * the video it does not use with a `video_pause` signal, and the sender sets `active = false` on that
 * peer's sender only. Nothing is renegotiated; resuming is the same signal with the slot set to false.
 */
import type { VideoSlot } from "./rtc-video";

export const VIDEO_PAUSE = "video_pause";

/**
 * The receiver's whole wish, not a toggle: a lost or reordered signal is corrected by the next one.
 * `seq` grows for the receiver's whole call, so the sender drops an older wish that arrives late.
 */
export interface VideoPauseSignal {
  type: typeof VIDEO_PAUSE;
  seq: number;
  camera: boolean;
  screen: boolean;
}

export type VideoPause = Record<VideoSlot, boolean>;

export function readVideoPause(signal: unknown): { seq: number; pause: VideoPause } | null {
  if (!signal || typeof signal !== "object") return null;
  const s = signal as Record<string, unknown>;
  if (s.type !== VIDEO_PAUSE || typeof s.seq !== "number" || !Number.isFinite(s.seq)) return null;
  return { seq: s.seq, pause: { camera: s.camera === true, screen: s.screen === true } };
}

export interface DemandInputs {
  /** The tile of this slot is on screen (mounted, not collapsed, not scrolled out). */
  visible: Record<VideoSlot, boolean>;
  /** `document.visibilityState === "visible"`. */
  documentVisible: boolean;
  /** The receive link or the decoder cannot keep up with this peer's camera (ReceiveHealth). */
  cameraUnhealthy: boolean;
}

/** What to ask the sender to pause. The screen is never paused for health: it is low frame rate already. */
export function desiredPause({
  visible,
  documentVisible,
  cameraUnhealthy,
}: DemandInputs): VideoPause {
  return {
    camera: !documentVisible || !visible.camera || cameraUnhealthy,
    screen: !documentVisible || !visible.screen,
  };
}

export function samePause(a: VideoPause | undefined, b: VideoPause) {
  return !!a && a.camera === b.camera && a.screen === b.screen;
}

/** Totals of what this connection receives, read from `getStats`. */
export interface ReceiveSample {
  packetsReceived: number;
  packetsLost: number;
  framesDecoded: number;
  framesDropped: number;
}

/**
 * Loss counts every inbound stream of the connection (it is one link). Frames count only the camera
 * (`camera`: its transceiver's mid and receiving track id), so a screen share dropping frames does not
 * pause a camera that plays fine, and a smooth screen share does not hide a camera that does not.
 */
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
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  for (const s of items) {
    if (s.type !== "inbound-rtp") continue;
    // Audio counts too: while the camera is paused, its loss still tells how the link is doing.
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

/** Same severe loss as media-quality.ts: what the receiver can no longer watch. */
const LOSS_PAUSE = 0.1;
/** Loss low enough to try the camera again. */
const LOSS_RESUME = 0.03;
/** Share of frames the decoder dropped (CPU) that makes the camera not worth receiving. */
const DROP_PAUSE = 0.3;
/** Fewer packets than this in a sample say nothing about the link. */
const MIN_PACKETS = 20;
const MIN_FRAMES = 10;
const PAUSE_SAMPLES = 2;
const RESUME_SAMPLES = 5;
const MAX_RESUME_SAMPLES = 40;
/** A pause this soon after resuming means resuming did not help: wait twice as long next time. */
const FAILED_RESUME_WINDOW = 3;

/**
 * Judges, from samples taken every QUALITY_POLL_MS, whether the camera of one peer should be paused
 * on the receive side. Pausing after two bad samples and resuming after a run of good ones, doubled
 * after a resume that failed, keeps it from flapping.
 */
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
    this.sinceResume++;
    const received = sample.packetsReceived - prev.packetsReceived;
    const lost = sample.packetsLost - prev.packetsLost;
    const decoded = sample.framesDecoded - prev.framesDecoded;
    const dropped = sample.framesDropped - prev.framesDropped;
    // A counter went back (a rebuilt connection): start over from this sample.
    if (received < 0 || lost < 0 || decoded < 0 || dropped < 0) return null;
    if (received + lost < MIN_PACKETS) return null;
    const loss = lost / (received + lost);
    const frames = decoded + dropped;
    const dropRatio = frames >= MIN_FRAMES ? dropped / frames : 0;
    if (!this.paused) {
      if (loss >= LOSS_PAUSE || dropRatio >= DROP_PAUSE) this.bad++;
      else this.bad = 0;
      if (this.bad < PAUSE_SAMPLES) return null;
      this.bad = 0;
      this.good = 0;
      if (this.sinceResume <= FAILED_RESUME_WINDOW)
        this.resumeSamples = Math.min(this.resumeSamples * 2, MAX_RESUME_SAMPLES);
      this.paused = true;
      return true;
    }
    if (loss < LOSS_RESUME) this.good++;
    else this.good = 0;
    if (this.good < this.resumeSamples) return null;
    this.good = 0;
    this.sinceResume = 0;
    this.paused = false;
    return false;
  }
}
