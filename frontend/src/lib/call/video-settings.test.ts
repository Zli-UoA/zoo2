import { expect, it } from "vite-plus/test";
import {
  defaultVideoSettings,
  screenConstraints,
  screenEncoding,
  preferMotion,
} from "./video-settings";
import { acquireScreen } from "./rtc-video";
import { encodingFor } from "./media-quality";

it("applies resolution and fps separately, preserving automatic defaults and protection", () => {
  const settings = { ...defaultVideoSettings, height: 720, fps: 30 };
  expect(screenConstraints(settings)).toEqual({
    width: { max: 1280 },
    height: { max: 720 },
    frameRate: { ideal: 30, max: 30 },
  });
  expect(screenConstraints({ ...settings, fps: 0 }).frameRate).toEqual({ ideal: 15, max: 15 });
  expect(screenConstraints({ ...settings, height: 0 }).width).toEqual({ max: 1920 });
  const base = encodingFor("screen", "high", 1);
  expect(screenEncoding(base, settings, false).maxFramerate).toBe(30);
  expect(screenEncoding(base, { ...settings, fps: 5 }, true).maxFramerate).toBe(5);
  expect(screenEncoding(base, defaultVideoSettings, false)).toEqual(base);
  for (const level of ["low", "paused", "audio"] as const) {
    const protectedBase = encodingFor("screen", level, 1);
    expect(screenEncoding(protectedBase, settings, true)).toEqual(protectedBase);
  }
  expect(preferMotion({ ...settings, priority: "detail" }, true)).toBe(false);
  expect(preferMotion({ ...settings, priority: "motion" }, false)).toBe(true);
  expect(preferMotion(settings, true)).toBe(true);
});

it("passes the selected limits to the display picker without capturing system audio", async () => {
  const track = { contentHint: "" };
  const settings = { ...defaultVideoSettings, height: 540, fps: 24 };
  const devices = {
    async getDisplayMedia(options: DisplayMediaStreamOptions) {
      expect(options.video).toEqual(screenConstraints(settings));
      expect(options.audio).toBe(false);
      return { getVideoTracks: () => [track] };
    },
  } as unknown as MediaDevices;
  expect(await acquireScreen(devices, settings)).toBe(track);
});
