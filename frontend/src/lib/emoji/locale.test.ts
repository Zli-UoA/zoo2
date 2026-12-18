import { describe, expect, it } from "vite-plus/test";

import { resolveEmojiDataLocale } from "./locale";

describe("emoji data locale", () => {
  it.each([
    ["ja", "ja"],
    ["en", "en"],
    ["zh-Hant", "zh-hant"],
    ["zh-Hans", "zh-hant"],
    ["yue", "zh-hant"],
  ])("resolves %s to %s", (locale, expected) => {
    expect(resolveEmojiDataLocale(locale)).toBe(expected);
  });

  it("falls back to English for unsupported locales", () => {
    expect(resolveEmojiDataLocale("fr")).toBe("en");
  });
});
