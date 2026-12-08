import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  LAB_FEATURES,
  isLabFeatureKey,
  labsStorageKey,
  parseLabFeatures,
  serializeLabFeatures,
  setLabFeature,
} from "./labs";

afterEach(() => vi.unstubAllGlobals());

function stubWindow(setItem?: (key: string, value: string) => void) {
  const values = new Map<string, string>();
  const dispatched: Event[] = [];
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem:
        setItem ??
        ((key: string, value: string) => {
          values.set(key, value);
        }),
    },
    dispatchEvent: (event: Event) => {
      dispatched.push(event);
      return true;
    },
  });
  vi.stubGlobal(
    "CustomEvent",
    class extends Event {
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        super(type);
        this.detail = init?.detail;
      }
    },
  );
  return { values, dispatched };
}

describe("labs", () => {
  it("defines message translation as the only flag", () => {
    expect(LAB_FEATURES.map((feature) => feature.key)).toEqual(["messageTranslation"]);
  });

  it("separates storage keys by server and account", () => {
    expect(labsStorageKey("https://zoo.example", "user-1")).toBe(
      "zoo:labs:v1:https://zoo.example:user-1",
    );
    expect(labsStorageKey("https://zoo.example", "user-2")).not.toBe(
      labsStorageKey("https://other.example", "user-2"),
    );
  });

  it("is off unless the stored value turns a known flag on", () => {
    expect(parseLabFeatures(null).size).toBe(0);
    expect(parseLabFeatures("not json").size).toBe(0);
    expect(parseLabFeatures("[]").size).toBe(0);
    expect(parseLabFeatures('{"messageTranslation":"yes"}').size).toBe(0);
    expect([...parseLabFeatures('{"messageTranslation":true}')]).toEqual(["messageTranslation"]);
  });

  it("treats graduated or removed keys as off", () => {
    expect(isLabFeatureKey("removedFeature")).toBe(false);
    expect([...parseLabFeatures('{"removedFeature":true,"messageTranslation":true}')]).toEqual([
      "messageTranslation",
    ]);
  });

  it("does not write back unknown keys", () => {
    const current = parseLabFeatures('{"removedFeature":true}');
    expect(serializeLabFeatures(current, "messageTranslation", true)).toBe(
      '{"messageTranslation":true}',
    );
    expect(serializeLabFeatures(new Set(["messageTranslation"]), "messageTranslation", false)).toBe(
      "{}",
    );
  });

  it("stores the flag and notifies this tab", () => {
    const { values, dispatched } = stubWindow();
    const key = labsStorageKey("https://zoo.example", "user-1");
    setLabFeature(key, "messageTranslation", true);
    expect(values.get(key)).toBe('{"messageTranslation":true}');
    expect(dispatched).toHaveLength(1);
    setLabFeature(key, "messageTranslation", false);
    expect(values.get(key)).toBe("{}");
  });

  it("keeps the flag in memory when storage is blocked", () => {
    const { dispatched } = stubWindow(() => {
      throw new Error("blocked");
    });
    const key = labsStorageKey("https://zoo.example", "user-blocked");
    expect(() => setLabFeature(key, "messageTranslation", true)).not.toThrow();
    expect(dispatched).toHaveLength(1);
    // localStorage に書けなくても、同じキーで切り替えた値を続けて使える。
    setLabFeature(key, "messageTranslation", false);
    expect(dispatched).toHaveLength(2);
  });
});
