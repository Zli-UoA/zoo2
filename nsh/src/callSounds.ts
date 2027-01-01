/**
 * Pure synthesis of the short call sounds used by the NSH client. The same
 * notes, envelopes and waveforms as the Web client's Web Audio call sounds are
 * rendered into 16 kHz mono 16-bit WAV bytes so NSH's Sound API can decode and
 * play them on every platform without bundling audio files.
 */
export type CallSoundKind = "join" | "leave" | "mute" | "unmute" | "ring" | "ringback";

export const CALL_SOUNDS_KEY = "zoo.nsh.callSounds";
export const RINGTONE_INTERVAL_MS = 1200;
export const RINGBACK_INTERVAL_MS = 2900;

interface SoundSpec {
  notes: number[];
  step: number;
  length: number;
  wave?: "sine" | "triangle";
  peak?: number;
}

const PEAK_GAIN = 0.28;

const SOUND_SPECS: Record<CallSoundKind, SoundSpec> = {
  join: { notes: [587.33, 880], step: 0.11, length: 0.18 },
  leave: { notes: [698.46, 440], step: 0.11, length: 0.18 },
  mute: { notes: [523.25, 349.23], step: 0.07, length: 0.12 },
  unmute: { notes: [349.23, 523.25], step: 0.07, length: 0.12 },
  ring: {
    notes: [783.99, 659.25, 783.99, 659.25],
    step: 0.15,
    length: 0.2,
    wave: "triangle",
    peak: 0.5,
  },
  ringback: { notes: [440, 480], step: 0, length: 0.9, peak: 0.14 },
};

export const CALL_SOUND_KINDS: readonly CallSoundKind[] = [
  "join",
  "leave",
  "mute",
  "unmute",
  "ring",
  "ringback",
];

const SAMPLE_RATE = 16_000;

export function callSoundDuration(kind: CallSoundKind): number {
  const spec = SOUND_SPECS[kind];
  return spec.step * Math.max(0, spec.notes.length - 1) + spec.length;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function envelope(local: number, length: number, peak: number): number {
  const attack = Math.min(0.015, length / 2);
  if (local < attack) {
    return 0.0001 * Math.pow(peak / 0.0001, local / attack);
  }
  const decay = length - attack;
  if (decay <= 0) return 0;
  return peak * Math.pow(0.0001 / peak, (local - attack) / decay);
}

/** Synthesizes the sound as a 16 kHz mono 16-bit PCM WAV file. */
export function callSoundWav(kind: CallSoundKind): Uint8Array {
  const spec = SOUND_SPECS[kind];
  const duration = callSoundDuration(kind);
  const sampleCount = Math.max(1, Math.ceil(duration * SAMPLE_RATE));
  const dataSize = sampleCount * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);
  const peak = spec.peak ?? PEAK_GAIN;
  const wave = spec.wave ?? "sine";
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const t = sample / SAMPLE_RATE;
    let value = 0;
    for (let i = 0; i < spec.notes.length; i += 1) {
      const start = i * spec.step;
      const local = t - start;
      if (local < 0 || local >= spec.length) continue;
      const phase = 2 * Math.PI * spec.notes[i] * local;
      const osc =
        wave === "triangle"
          ? (2 / Math.PI) * Math.asin(Math.sin(phase))
          : Math.sin(phase);
      value += osc * envelope(local, spec.length, peak);
    }
    const clamped = Math.max(-1, Math.min(1, value));
    view.setInt16(44 + sample * 2, Math.round(clamped * 32767), true);
  }
  return bytes;
}

export function parseCallSoundsEnabled(raw: string | null | undefined): boolean {
  return raw !== "off";
}

export function callSoundsStorageValue(enabled: boolean): string {
  return enabled ? "on" : "off";
}

/** Whether another participant joining should play the join sound. */
export function shouldPlayRemoteJoin(
  sessionId: string,
  mySessionId: string,
  currentSessionIds: Iterable<string>,
  leftSessionIds: ReadonlySet<string>,
): boolean {
  if (sessionId === mySessionId) return false;
  if (leftSessionIds.has(sessionId)) return false;
  for (const id of currentSessionIds) {
    if (id === sessionId) return false;
  }
  return true;
}

/** Whether another participant leaving should play the leave sound. */
export function shouldPlayRemoteLeave(
  sessionId: string,
  mySessionId: string,
  currentSessionIds: Iterable<string>,
): boolean {
  if (sessionId === mySessionId) return false;
  for (const id of currentSessionIds) {
    if (id === sessionId) return true;
  }
  return false;
}
