import { expect, test } from "nsh/test";
import {
  CALL_SOUND_KINDS,
  CALL_SOUNDS_KEY,
  RINGBACK_INTERVAL_MS,
  RINGTONE_INTERVAL_MS,
  callSoundDuration,
  callSoundWav,
  callSoundsStorageValue,
  parseCallSoundsEnabled,
  shouldPlayRemoteJoin,
  shouldPlayRemoteLeave,
} from "./callSounds";

test("synthesizes valid 16 kHz mono WAV files for every call sound", () => {
  for (const kind of CALL_SOUND_KINDS) {
    const bytes = callSoundWav(kind);
    const view = new DataView(bytes.buffer);
    const ascii = (offset: number, length: number) =>
      String.fromCharCode(...bytes.subarray(offset, offset + length));
    expect(ascii(0, 4)).toBe("RIFF");
    expect(ascii(8, 8)).toBe("WAVEfmt ");
    expect(ascii(36, 4)).toBe("data");
    expect(view.getUint32(4, true)).toBe(bytes.length - 8);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(bytes.length - 44);
    const duration = callSoundDuration(kind);
    const samples = (bytes.length - 44) / 2;
    expect(samples).toBe(Math.ceil(duration * 16_000));
    let peak = 0;
    for (let offset = 44; offset < bytes.length; offset += 2) {
      peak = Math.max(peak, Math.abs(view.getInt16(offset, true)));
    }
    expect(peak).toBeGreaterThan(300);
    expect(peak).toBeLessThan(32767);
  }
  expect(callSoundDuration("join")).toBeCloseTo(0.29, 5);
  expect(callSoundDuration("mute")).toBeCloseTo(0.19, 5);
  expect(callSoundDuration("ring")).toBeCloseTo(0.65, 5);
  expect(callSoundDuration("ringback")).toBeCloseTo(0.9, 5);
  expect(RINGTONE_INTERVAL_MS).toBe(1200);
  expect(RINGBACK_INTERVAL_MS).toBe(2900);
});

test("parses the call sounds setting and decides remote join/leave sounds", () => {
  expect(CALL_SOUNDS_KEY).toBe("zoo.nsh.callSounds");
  expect(parseCallSoundsEnabled(null)).toBe(true);
  expect(parseCallSoundsEnabled("on")).toBe(true);
  expect(parseCallSoundsEnabled("off")).toBe(false);
  expect(callSoundsStorageValue(true)).toBe("on");
  expect(callSoundsStorageValue(false)).toBe("off");
  expect(shouldPlayRemoteJoin("p2", "me", ["me", "p1"], new Set())).toBe(true);
  expect(shouldPlayRemoteJoin("me", "me", ["me"], new Set())).toBe(false);
  expect(shouldPlayRemoteJoin("p1", "me", ["me", "p1"], new Set())).toBe(false);
  expect(shouldPlayRemoteJoin("p1", "me", ["me"], new Set(["p1"]))).toBe(false);
  expect(shouldPlayRemoteLeave("p1", "me", ["me", "p1"])).toBe(true);
  expect(shouldPlayRemoteLeave("me", "me", ["me", "p1"])).toBe(false);
  expect(shouldPlayRemoteLeave("p2", "me", ["me", "p1"])).toBe(false);
});
