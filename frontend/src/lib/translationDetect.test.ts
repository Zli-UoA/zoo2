import { describe, expect, it } from "vite-plus/test";

import { notifyAuthSessionEnded } from "./auth";

import {
  charsetTables,
  detectionCacheSize,
  detectMessageScript,
  detectScript,
  shouldSuggestTranslation,
} from "./translationDetect";

describe("detectScript", () => {
  it("ignores code, URLs, mentions and custom emoji", () => {
    // 除いた残りはかなだけ（ラテン文字の URL などは数えない）。
    expect(
      detectScript(
        "@alice.smith https://example.com/some/long/path?query=value `npm install` :party_parrot: を見てね",
      ),
    ).toBe("ja");
    expect(
      detectScript("@alice.smith https://example.com/some/long/path `npm install` :party_parrot:"),
    ).toBeNull();
    expect(
      detectScript(
        "@alice https://example.com/some/long/path `const value = 1` これを見てください、お願いします",
      ),
    ).toBe("ja");
    expect(
      detectScript(
        "```\nconst value = compute();\nreturn value;\n```\n修正しました、確認お願いします",
      ),
    ).toBe("ja");
    expect(
      detectScript("[記事](https://example.com/very/long/english/path) を読んでおいてください"),
    ).toBe("ja");
  });
});

describe("charsetTables", () => {
  it("builds the kanji of JIS X 0208, GB2312 and Big5", () => {
    const tables = charsetTables();
    expect(tables?.jis.size).toBe(6355);
    // GB2312 の 6763 字から「仝」「德」を除く（日中の手がかりにしない。「〇」は漢字の範囲の外にある）。
    expect(tables?.gb2312.size).toBe(6761);
    // Big5 の常用字 5401 字と次常用字 7652 字（重複の 2 字を含む）。HKSCS などの拡張は入れない。
    expect(tables?.big5.size).toBeGreaterThan(13000);
    expect(tables?.big5.size).toBeLessThan(13060);
    expect(tables?.big5.has("々")).toBe(false);
    expect(tables?.jis.has("駅")).toBe(true);
    expect(tables?.gb2312.has("们")).toBe(true);
    expect(tables?.big5.has("們")).toBe(true);
  });
});

describe("shouldSuggestTranslation", () => {
  it("suggests only for a different family", () => {
    expect(shouldSuggestTranslation("latin", "ja")).toBe(true);
    expect(shouldSuggestTranslation("ja", "en")).toBe(true);
    expect(shouldSuggestTranslation("ko", "zh-Hans")).toBe(true);
    expect(shouldSuggestTranslation("ja", "ja")).toBe(false);
    expect(shouldSuggestTranslation(null, "ja")).toBe(false);
    // ほかの文字の言語は、翻訳モデルが受けるか確かめていないので勧めない。
    expect(shouldSuggestTranslation("other", "ja")).toBe(false);
  });
});

describe("detectMessageScript", () => {
  it("returns the same result for the same message and content", () => {
    const text = "The meeting starts at ten tomorrow.";
    expect(detectMessageScript("m1", text)).toBe("latin");
    expect(detectMessageScript("m1", text)).toBe("latin");
    expect(detectMessageScript("m1", "明日の会議は十時からです。")).toBe("ja");
  });
});

describe("detectMessageScript cache", () => {
  it("is cleared when the auth session ends", () => {
    expect(detectMessageScript("m-session", "The meeting starts at ten tomorrow.")).toBe("latin");
    expect(detectionCacheSize()).toBeGreaterThan(0);
    notifyAuthSessionEnded("reset");
    expect(detectionCacheSize()).toBe(0);
  });
});
