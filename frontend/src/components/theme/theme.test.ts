import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  applyThemeClass,
  readStoredTheme,
  resolveTheme,
  themeInitScript,
  type ThemeRoot,
} from "./theme";

function fakeStorage(value: string | null): Pick<Storage, "getItem"> {
  return { getItem: () => value };
}

function fakeRoot(): ThemeRoot & { classes: Set<string> } {
  const classes = new Set<string>();
  return {
    classList: {
      toggle: (token, force) => {
        if (force) {
          classes.add(token);
        } else {
          classes.delete(token);
        }
      },
    },
    style: { colorScheme: "" },
    classes,
  };
}

describe("readStoredTheme", () => {
  it("returns the default when storage is unavailable", () => {
    expect(readStoredTheme(null)).toBe(DEFAULT_THEME);
    expect(readStoredTheme(undefined)).toBe(DEFAULT_THEME);
  });

  it("reads a stored theme", () => {
    expect(readStoredTheme(fakeStorage("dark"))).toBe("dark");
    expect(readStoredTheme(fakeStorage("light"))).toBe("light");
  });

  it("falls back to the default for missing or invalid values", () => {
    expect(readStoredTheme(fakeStorage(null))).toBe(DEFAULT_THEME);
    expect(readStoredTheme(fakeStorage("nope"))).toBe(DEFAULT_THEME);
  });

  it("falls back when getItem throws", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readStoredTheme(throwing)).toBe(DEFAULT_THEME);
  });
});

describe("themeInitScript", () => {
  it("reads the shared storage key", () => {
    expect(themeInitScript).toContain(THEME_STORAGE_KEY);
  });

  // スクリプトは isTheme / resolveTheme を文字列で書き直しているため、
  // applyThemeClass と同じ結果になることを実行して確認する（ドリフト検知）。
  const cases: Array<{ stored: string | null; prefersDark: boolean }> = [
    { stored: "dark", prefersDark: false },
    { stored: "dark", prefersDark: true },
    { stored: "light", prefersDark: true },
    { stored: "light", prefersDark: false },
    { stored: "system", prefersDark: true },
    { stored: "system", prefersDark: false },
    { stored: null, prefersDark: true },
    { stored: null, prefersDark: false },
    { stored: "bogus", prefersDark: true },
  ];

  for (const testCase of cases) {
    const { stored, prefersDark } = testCase;
    it(`matches applyThemeClass for stored=${String(stored)} prefersDark=${prefersDark}`, () => {
      const expected = fakeRoot();
      applyThemeClass(expected, resolveTheme(readStoredTheme(fakeStorage(stored)), prefersDark));

      const root = fakeRoot();
      runInNewContext(themeInitScript, {
        localStorage: fakeStorage(stored),
        window: { matchMedia: () => ({ matches: prefersDark }) },
        document: { documentElement: root },
      });

      expect(root.style.colorScheme).toBe(expected.style.colorScheme);
      expect([...root.classes]).toEqual([...expected.classes]);
    });
  }
});
