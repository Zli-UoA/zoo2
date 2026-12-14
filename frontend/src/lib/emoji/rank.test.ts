import { describe, expect, it } from "vite-plus/test";

import { rankStandardEmojis } from "./rank";

const e = (emoji: string, label: string, tags: string[] = []) => ({ emoji, label, tags });

describe("rankStandardEmojis", () => {
  it("orders exact, prefix, substring, then tag matches", () => {
    const entries = [
      e("a", "big smile"),
      e("b", "smiley face"),
      e("c", "grin", ["smile"]),
      e("d", "smile"),
      e("e", "smiles", ["x"]),
      e("f", "other"),
    ];
    expect(rankStandardEmojis(entries, "smile").map((x) => x.emoji)).toEqual([
      "d", // exact
      "e", // prefix, shorter
      "b", // prefix, longer
      "a", // substring
      "c", // tag exact
    ]);
  });

  it("ranks tags by exact, prefix, substring and falls back to the original order", () => {
    const entries = [e("a", "x1", ["bigkusa"]), e("b", "x2", ["kusaa"]), e("c", "x3", ["kusa"])];
    expect(rankStandardEmojis(entries, "kusa").map((x) => x.emoji)).toEqual(["c", "b", "a"]);
    const same = [e("a", "ab"), e("b", "ab")];
    expect(rankStandardEmojis(same, "ab").map((x) => x.emoji)).toEqual(["a", "b"]);
  });

  it("normalizes width and case, and keeps the original order for an empty query", () => {
    const entries = [e("a", "Smile"), e("b", "frown")];
    expect(rankStandardEmojis(entries, "ＳＭＩＬＥ").map((x) => x.emoji)).toEqual(["a"]);
    expect(rankStandardEmojis(entries, "  ")).toBe(entries);
  });
});
