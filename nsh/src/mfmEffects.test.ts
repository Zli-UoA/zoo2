import { expect, test } from "nsh/test";
import {
  effectColor,
  effectNumber,
  effectSeconds,
  mfmEffectPresentation,
  mfmUnixTime,
  type MfmEffectData,
} from "./mfmEffects";

const effect = (name: string, args: Record<string, string> = {}): MfmEffectData => ({
  id: 1,
  name,
  args,
});

test("MFM effect arguments validate times, numbers and colors like the Web client", () => {
  expect(effectSeconds("0.01s", 1)).toBe(0.5);
  expect(effectSeconds("999999s", 1)).toBe(86400);
  expect(effectSeconds("250ms", 1)).toBe(0.5);
  expect(effectSeconds("1.5s", 1)).toBe(1.5);
  expect(effectSeconds("-2s", 0, true)).toBe(-2);
  expect(effectSeconds("-999999s", 0, true)).toBe(-86400);
  expect(effectSeconds("bad", 1)).toBe(1);
  expect(effectNumber("2", 1, -5, 5)).toBe(2);
  expect(effectNumber("99", 1, -5, 5)).toBe(5);
  expect(effectNumber("ground", 1, -5, 5)).toBe(1);
  expect(effectColor("f00", "#000")).toBe("#f00");
  expect(effectColor("11223344", "#000")).toBe("#11223344");
  expect(effectColor("red;position:fixed", "#000")).toBe("#000");
});

test("MFM static effects apply bounded fonts, colors, borders and transforms", () => {
  expect(mfmEffectPresentation(effect("x2"))).toMatchObject({
    textStyle: { fontSize: "2em" },
    nextScale: 2,
    nextFontScale: 2,
  });
  // Nested enlargement is capped at 8x; shrinking does not restore the budget.
  expect(mfmEffectPresentation(effect("x4"), 5).textStyle).toEqual({ fontSize: "1.6em" });
  expect(mfmEffectPresentation(effect("x4"), 5).nextScale).toBe(8);

  const scale = mfmEffectPresentation(effect("scale", { x: "5", y: "-5" }), 5);
  expect(scale.viewStyle).toEqual({
    transform: [{ scaleX: 1.6 }, { scaleY: -1.6 }],
  });
  expect(scale.nextScale).toBe(8);

  expect(mfmEffectPresentation(effect("flip")).viewStyle).toEqual({
    transform: [{ scaleX: -1 }, { scaleY: 1 }],
  });
  expect(mfmEffectPresentation(effect("flip", { v: "true" })).viewStyle).toEqual({
    transform: [{ scaleX: 1 }, { scaleY: -1 }],
  });
  expect(mfmEffectPresentation(effect("position", { x: "1", y: "-2" })).viewStyle).toEqual({
    transform: [{ translateX: 16 }, { translateY: -32 }],
  });
  expect(mfmEffectPresentation(effect("rotate", { deg: "-45" })).viewStyle).toEqual({
    transform: [{ rotate: -45 }],
  });

  expect(mfmEffectPresentation(effect("fg", { color: "00f" })).textStyle).toEqual({
    color: "#00f",
  });
  expect(mfmEffectPresentation(effect("bg", { color: "zzz" })).textStyle).toEqual({
    backgroundColor: "#f00",
  });
  expect(
    mfmEffectPresentation(
      effect("border", { width: "2", style: "dashed", color: "f00", radius: "4" }),
    ).viewStyle,
  ).toEqual({
    borderColor: "#f00",
    borderStyle: "dashed",
    borderWidth: 2,
    borderRadius: 4,
    overflow: "hidden",
  });
  expect(mfmEffectPresentation(effect("font", { monospace: "true" })).textStyle).toEqual({
    fontFamily: "monospace",
  });
  expect(mfmEffectPresentation(effect("font", { math: "true" })).textStyle).toEqual({
    fontFamily: "serif",
  });
  expect(mfmEffectPresentation(effect("blur")).blur).toBe(true);
  expect(mfmEffectPresentation(effect("blur")).viewStyle).toEqual({ filter: "blur(6px)" });
  expect(mfmEffectPresentation(effect("clickable", { ev: "test" })).clickable).toBe(true);
});

test("MFM unixtime formats a timezone label and keeps the UTC instant", () => {
  expect(mfmUnixTime(0)).toMatchObject({
    iso: "1970-01-01T00:00:00.000Z",
  });
  expect(mfmUnixTime(0)!.label.length).toBeGreaterThan(10);
  expect(mfmUnixTime(0)!.label).not.toBe("0");
  expect(mfmUnixTime(Number.NaN)).toBeNull();
  expect(mfmUnixTime(1e15)).toBeNull();
});

test("MFM animations use bounded durations and native keyframes", () => {
  const jelly = mfmEffectPresentation(effect("jelly", { speed: "2s", delay: "-1s" }));
  expect(jelly.motion).toMatchObject({
    durationMs: 2000,
    delayMs: -1000,
    easing: "ease",
    direction: "normal",
  });
  expect(jelly.motion!.keyframes.scaleX.map((frame) => frame.value)).toEqual([
    1, 1.25, 0.85, 1.05, 1,
  ]);
  expect(jelly.motion!.keyframes.scaleY.map((frame) => frame.value)).toEqual([
    1, 0.75, 1.15, 0.95, 1,
  ]);

  const spin = mfmEffectPresentation(effect("spin", { x: "true", left: "true", speed: "999999s" }));
  expect(spin.motion).toEqual({
    keyframes: { rotateX: [{ offset: 0, value: 0 }, { offset: 1, value: 360 }] },
    durationMs: 86400 * 1000,
    delayMs: 0,
    easing: "linear",
    direction: "reverse",
  });
  expect(mfmEffectPresentation(effect("shake")).motion!.keyframes.translateX[2]).toEqual({
    offset: 0.5,
    value: 16 * 0.08,
  });
  expect(mfmEffectPresentation(effect("bounce"), 1, 2).motion!.keyframes.translateY[1]).toEqual({
    offset: 0.5,
    value: -16 * 2 * 0.35,
  });

  const rainbow = mfmEffectPresentation(effect("rainbow", { speed: "0.01s" }));
  expect(rainbow.rainbow!.durationMs).toBe(500);
  expect(rainbow.rainbow!.colors[0]).toBe("#dc2626");
  expect(rainbow.rainbow!.colors.at(-1)).toBe("#dc2626");
  expect(mfmEffectPresentation(effect("sparkle")).sparkle).toEqual({
    durationMs: 1500,
    delayMs: 0,
  });
});
