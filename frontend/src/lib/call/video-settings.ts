import type { VideoEncoding } from "./rtc-video";

/** Per call. A zero target leaves that axis under automatic control. */
export interface VideoSettings {
  mode: "auto" | "save" | "voice";
  priority: "auto" | "detail" | "motion";
  height: number;
  fps: number;
}

export const defaultVideoSettings: VideoSettings = {
  mode: "auto",
  priority: "auto",
  height: 0,
  fps: 0,
};
export const screenHeights = [360, 540, 720, 1080];
export const screenRates = [5, 10, 15, 24, 30, 60];

export function screenConstraints({ height, fps }: VideoSettings): MediaTrackConstraints {
  const rate = fps || 15;
  return {
    width: { max: Math.round(((height || 1080) * 16) / 9) },
    height: { max: height || 1080 },
    frameRate: { ideal: rate, max: rate },
  };
}

export function preferMotion(settings: VideoSettings, detected: boolean) {
  return settings.priority === "auto" ? detected : settings.priority === "motion";
}

/** Capture already limits resolution. Keep automatic limits on a stressed link. */
export function screenEncoding(
  base: VideoEncoding,
  settings: VideoSettings,
  limited: boolean,
): VideoEncoding {
  if (!base.active) return base;
  if (limited || settings.mode !== "auto") {
    return settings.fps && settings.fps < base.maxFramerate
      ? { ...base, maxFramerate: settings.fps }
      : base;
  }
  return {
    ...base,
    scaleResolutionDownBy: settings.height ? 1 : base.scaleResolutionDownBy,
    maxFramerate: settings.fps || base.maxFramerate,
    maxBitrate:
      settings.fps > 15
        ? Math.min(4_000_000, (base.maxBitrate * settings.fps) / 15)
        : base.maxBitrate,
  };
}
