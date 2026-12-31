import type { TextStyle, ViewStyle } from "nsh";

/** One `$[name.args ...]` wrapper from the shared Rust MFM parser. */
export interface MfmEffectData {
  id: number;
  name: string;
  args: Record<string, string>;
}

export interface MfmKeyframe {
  offset: number;
  value: number;
}

export type MfmMotionDirection = "normal" | "reverse" | "alternate" | "alternate-reverse";

export interface MfmMotionSpec {
  keyframes: Record<string, MfmKeyframe[]>;
  durationMs: number;
  delayMs: number;
  easing: "linear" | "ease";
  direction: MfmMotionDirection;
}

export interface MfmRainbowSpec {
  durationMs: number;
  delayMs: number;
  colors: string[];
}

export interface MfmSparkleSpec {
  durationMs: number;
  delayMs: number;
}

export interface MfmEffectPresentation {
  viewStyle: ViewStyle | null;
  textStyle: TextStyle | null;
  motion: MfmMotionSpec | null;
  rainbow: MfmRainbowSpec | null;
  sparkle: MfmSparkleSpec | null;
  blur: boolean;
  clickable: boolean;
  nextScale: number;
  nextFontScale: number;
}

const ANIMATION_DURATIONS: Record<string, number> = {
  tada: 1,
  jelly: 1,
  twitch: 0.5,
  shake: 0.5,
  spin: 1.5,
  jump: 0.75,
  bounce: 0.75,
  rainbow: 1,
  sparkle: 1.5,
};

const FONTS = ["serif", "monospace", "cursive", "fantasy", "emoji", "math"] as const;
const BORDERS = [
  "hidden",
  "dotted",
  "dashed",
  "solid",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
] as const;

export const MFM_RAINBOW_COLORS = [
  "#dc2626",
  "#ea580c",
  "#eab308",
  "#16a34a",
  "#2563eb",
  "#7c3aed",
  "#dc2626",
];

/** Base font size of the message body, in points (for em-like translations). */
const EM = 16;

const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const duration = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:ms|s)$/;
const hex = /^(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;

export function effectNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "string" || !decimal.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

export function effectSeconds(
  value: string | undefined,
  fallback: number,
  delay = false,
): number {
  if (typeof value !== "string" || !duration.test(value)) return fallback;
  const milliseconds = value.endsWith("ms");
  const number = Number(value.slice(0, milliseconds ? -2 : -1));
  if (!Number.isFinite(number)) return fallback;
  const seconds = number / (milliseconds ? 1000 : 1);
  return Math.max(delay ? -86400 : 0.5, Math.min(86400, seconds));
}

export function effectColor(value: string | undefined, fallback: string): string {
  return typeof value === "string" && hex.test(value) ? `#${value}` : fallback;
}

export interface MfmUnixTimePresentation {
  label: string;
  iso: string;
}

/** Web の `$[unixtime]` と同じ、端末のタイムゾーン・ロケールの日時と元の時点の UTC ISO。 */
export function mfmUnixTime(seconds: number): MfmUnixTimePresentation | null {
  const milliseconds = seconds * 1000;
  if (!Number.isFinite(milliseconds)) return null;
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return {
      label: date.toLocaleString(undefined, { timeZoneName: "short" }),
      iso: date.toISOString(),
    };
  } catch {
    return null;
  }
}

function has(args: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key) && Boolean(args[key]);
}

function frames(...pairs: [number, number][]): MfmKeyframe[] {
  return pairs.map(([offset, value]) => ({ offset, value }));
}

function motion(
  name: string,
  args: Record<string, string>,
  fontScale: number,
  keyframes: Record<string, MfmKeyframe[]>,
): MfmMotionSpec {
  const durationSeconds = effectSeconds(args.speed, ANIMATION_DURATIONS[name] ?? 1);
  const delaySeconds = effectSeconds(args.delay, 0, true);
  const direction: MfmMotionDirection =
    name === "spin"
      ? has(args, "left")
        ? "reverse"
        : has(args, "alternate")
          ? "alternate"
          : "normal"
      : "normal";
  const em = EM * fontScale;
  const translate = (emValue: number) => emValue * em;
  let channels: Record<string, MfmKeyframe[]>;
  switch (name) {
    case "jelly":
      channels = {
        scaleX: frames([0, 1], [0.3, 1.25], [0.6, 0.85], [0.8, 1.05], [1, 1]),
        scaleY: frames([0, 1], [0.3, 0.75], [0.6, 1.15], [0.8, 0.95], [1, 1]),
      };
      break;
    case "tada":
      channels = {
        rotate: frames([0, 0], [0.2, -10], [0.4, 10], [0.6, -10], [0.8, 10], [1, 0]),
        scale: frames([0, 1], [0.2, 1.1], [0.4, 1.1], [0.6, 1.1], [0.8, 1.1], [1, 1]),
      };
      break;
    case "bounce":
      channels = {
        translateY: frames([0, 0], [0.5, translate(-0.35)], [1, 0]),
        scaleX: frames([0, 1.1], [0.5, 0.95], [1, 1.1]),
        scaleY: frames([0, 0.9], [0.5, 1.05], [1, 0.9]),
      };
      break;
    case "shake":
      channels = {
        translateX: frames(
          [0, 0],
          [0.25, translate(-0.08)],
          [0.5, translate(0.08)],
          [0.75, translate(-0.08)],
          [1, 0],
        ),
      };
      break;
    case "jump":
      channels = {
        translateY: frames([0, 0], [0.5, translate(-0.5)], [1, 0]),
      };
      break;
    case "twitch":
      channels = {
        translateX: frames(
          [0, 0],
          [0.05, translate(0.08)],
          [0.1, translate(-0.08)],
          [0.15, translate(0.08)],
          [0.2, translate(-0.08)],
          [0.25, 0],
          [1, 0],
        ),
        translateY: frames(
          [0, 0],
          [0.05, translate(-0.04)],
          [0.1, translate(0.04)],
          [0.15, translate(-0.04)],
          [0.2, translate(0.04)],
          [0.25, 0],
          [1, 0],
        ),
      };
      break;
    case "spin": {
      const channel = has(args, "x")
        ? "rotateX"
        : has(args, "y")
          ? "rotateY"
          : "rotate";
      channels = { [channel]: keyframes[channel] ?? frames([0, 0], [1, 360]) };
      break;
    }
    default:
      channels = keyframes;
  }
  return {
    keyframes: channels,
    durationMs: durationSeconds * 1000,
    delayMs: delaySeconds * 1000,
    easing: name === "spin" ? "linear" : "ease",
    direction,
  };
}

/** Validate and compute the presentation of one MFM function (never arbitrary CSS). */
export function mfmEffectPresentation(
  effect: MfmEffectData,
  inheritedScale = 1,
  fontScale = 1,
): MfmEffectPresentation {
  const { name, args } = effect;
  let viewStyle: ViewStyle = {};
  let textStyle: TextStyle = {};
  let hasViewStyle = false;
  let hasTextStyle = false;
  let nextScale = inheritedScale;
  let nextFontScale = fontScale;
  const result: MfmEffectPresentation = {
    viewStyle: null,
    textStyle: null,
    motion: null,
    rainbow: null,
    sparkle: null,
    blur: false,
    clickable: name === "clickable",
    nextScale,
    nextFontScale,
  };

  if (Object.prototype.hasOwnProperty.call(ANIMATION_DURATIONS, name)) {
    if (name === "rainbow") {
      const durationSeconds = effectSeconds(args.speed, ANIMATION_DURATIONS.rainbow);
      const delaySeconds = effectSeconds(args.delay, 0, true);
      return {
        ...result,
        rainbow: {
          durationMs: durationSeconds * 1000,
          delayMs: delaySeconds * 1000,
          colors: MFM_RAINBOW_COLORS,
        },
      };
    }
    if (name === "sparkle") {
      const durationSeconds = effectSeconds(args.speed, ANIMATION_DURATIONS.sparkle);
      const delaySeconds = effectSeconds(args.delay, 0, true);
      return {
        ...result,
        sparkle: {
          durationMs: durationSeconds * 1000,
          delayMs: delaySeconds * 1000,
        },
      };
    }
    return {
      ...result,
      motion: motion(name, args, fontScale, {}),
    };
  }

  switch (name) {
    case "flip": {
      const scaleX = has(args, "h") || !has(args, "v") ? -1 : 1;
      const scaleY = has(args, "v") ? -1 : 1;
      viewStyle = { ...viewStyle, transform: [{ scaleX }, { scaleY }] };
      hasViewStyle = true;
      break;
    }
    case "x2":
    case "x3":
    case "x4": {
      const factor = Math.min(Number(name.slice(1)), 8 / inheritedScale);
      textStyle = { ...textStyle, fontSize: `${factor}em` };
      hasTextStyle = true;
      nextScale = inheritedScale * factor;
      nextFontScale = fontScale * factor;
      break;
    }
    case "scale": {
      const x = effectNumber(args.x, 1, -5, 5);
      const y = effectNumber(args.y, 1, -5, 5);
      const magnitude = Math.max(1, Math.abs(x), Math.abs(y));
      const correction = Math.min(1, 8 / inheritedScale / magnitude);
      viewStyle = {
        ...viewStyle,
        transform: [{ scaleX: x * correction }, { scaleY: y * correction }],
      };
      hasViewStyle = true;
      nextScale = inheritedScale * Math.max(1, magnitude * correction);
      break;
    }
    case "position": {
      const x = effectNumber(args.x, 0, -2, 2);
      const y = effectNumber(args.y, 0, -2, 2);
      viewStyle = {
        ...viewStyle,
        transform: [
          { translateX: x * EM * fontScale },
          { translateY: y * EM * fontScale },
        ],
      };
      hasViewStyle = true;
      break;
    }
    case "rotate": {
      const deg = effectNumber(args.deg, 90, -36000, 36000);
      viewStyle = { ...viewStyle, transform: [{ rotate: deg }] };
      hasViewStyle = true;
      break;
    }
    case "fg":
      textStyle = { ...textStyle, color: effectColor(args.color, "#f00") };
      hasTextStyle = true;
      break;
    case "bg":
      textStyle = { ...textStyle, backgroundColor: effectColor(args.color, "#f00") };
      hasTextStyle = true;
      break;
    case "border": {
      const border = BORDERS.find((value) => args.style === value) ?? "solid";
      const borderStyle =
        border === "hidden"
          ? "none"
          : border === "dotted" || border === "dashed"
            ? border
            : "solid";
      viewStyle = {
        ...viewStyle,
        borderColor: effectColor(args.color, "#626262"),
        borderStyle,
        borderWidth: effectNumber(args.width, 1, 0, 100),
        borderRadius: effectNumber(args.radius, 0, 0, 1000),
        ...(has(args, "noclip") ? {} : { overflow: "hidden" as const }),
      };
      hasViewStyle = true;
      break;
    }
    case "font": {
      const font = FONTS.find((value) => has(args, value));
      const family =
        font === "serif"
          ? "serif"
          : font === "monospace"
            ? "monospace"
            : font === "cursive"
              ? "cursive"
              : font === "fantasy"
                ? "fantasy"
                : font === "math"
                  ? "serif"
                  : undefined;
      if (family) {
        textStyle = { ...textStyle, fontFamily: family };
        hasTextStyle = true;
      }
      break;
    }
    case "blur":
      viewStyle = { ...viewStyle, filter: "blur(6px)" };
      hasViewStyle = true;
      result.blur = true;
      break;
    case "clickable":
      break;
  }

  result.nextScale = nextScale;
  result.nextFontScale = nextFontScale;
  if (hasViewStyle) result.viewStyle = viewStyle;
  if (hasTextStyle) result.textStyle = textStyle;
  return result;
}
