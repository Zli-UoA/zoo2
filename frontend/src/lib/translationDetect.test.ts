import { describe, expect, it } from "vite-plus/test";

import { notifyAuthSessionEnded } from "./auth";

import {
  detectableText,
  detectionCacheSize,
  detectMessageScript,
  detectScript,
  shouldSuggestTranslation,
} from "./translationDetect";

describe("detectScript", () => {
  it.each([
    ["明日の会議は十時からです。", "ja"],
    ["東京都千代田区丸の内一丁目", "ja"],
    ["コーヒーブレイクにしよう", "ja"],
    ["내일 회의는 열 시부터입니다.", "ko"],
    ["明天的会议从十点开始，请准时参加。", "zh"],
    ["明天的會議從十點開始，請準時參加。", "zh"],
    ["The meeting starts at ten tomorrow.", "latin"],
    ["La réunion commence à dix heures demain.", "latin"],
  ] as const)("%s → %s", (text, expected) => {
    expect(detectScript(text)).toBe(expected);
  });

  it("does not decide kanji-only text without Chinese-only characters", () => {
    // 日本語の地名・見出しは、漢字だけでは中国語と見分けられない。
    expect(detectScript("東京都千代田区永田町")).toBeNull();
    expect(detectScript("本日休業、明日営業再開予定")).toBeNull();
    // 「這」は日本語でも使う。
    expect(detectScript("腹這い姿勢保持訓練")).toBe("ja");
    // 中国語にしかない字があれば中国語。
    expect(detectScript("我们明天开会讨论这个问题")).toBe("zh");
    expect(detectScript("你今天晚上有空嗎？我們一起吃飯吧")).toBe("zh");
  });

  it("does not take a few kana as Japanese", () => {
    // ラテン文字が主なら、かなが混ざっていてもラテン文字。
    expect(detectScript("the の particle is hard")).toBe("latin");
    // 中国語の字がある文に「の」が 1 字だけ混ざっても、中国語のまま。
    expect(detectScript("我们明天の会议从十点开始")).toBe("zh");
    // かなが 2 字以上あれば日本語。
    expect(detectScript("这个のデザインです")).toBe("ja");
  });

  it("does not decide short posts", () => {
    expect(detectScript("了解です")).toBeNull();
    expect(detectScript("ok thx")).toBeNull();
    expect(detectScript("👍👍👍👍👍👍👍👍👍")).toBeNull();
  });

  it("does not decide mixed or other scripts", () => {
    expect(detectScript("Привет, как дела сегодня?")).toBeNull();
    // キリル文字とラテン文字が半々。
    expect(detectScript("Привет hello мир world")).toBeNull();
    // ラテン文字の用語が多くても、ハングルが 3 割あれば朝鮮語。
    expect(detectScript("release 배포 deploy 완료 merge 승인 대기")).toBe("ko");
  });

  it("ignores code, URLs, mentions and custom emoji", () => {
    // 除いた残りは日本語だけ。
    expect(
      detectScript(
        "@alice.smith https://example.com/some/long/path?query=value `npm install` :party_parrot: を見てね",
      ),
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

  it("ignores MFM decoration tags and user icons", () => {
    expect(detectScript("<center>明日休業</center>")).toBeNull();
    expect(detectScript("<small><b>明日</b>休業</small>")).toBeNull();
    expect(detectScript(":@alicewonder:")).toBeNull();
    expect(detectScript(":@alicewonder@social.example: :@bob:")).toBeNull();
    // タグの中身は判定に使う。
    expect(detectScript("<center>The release is done today</center>")).toBe("latin");
    // `<plain>` の中は記法も文字のまま表示するので、判定に使う。
    expect(detectScript("<plain>Use <small></small></plain>")).toBe("latin");
    // コードの中の `<plain>` は記法ではない。`<plain>` の中のバッククォートも文字のまま。
    expect(detectScript("`<plain>Hello world</plain>`")).toBeNull();
    expect(detectScript("```\n<plain>Hello world</plain>\n```")).toBeNull();
    expect(detectScript("<plain>`Hello` world again</plain>")).toBe("latin");
    expect(
      detectableText("<b>x</b> <plain>:@bob: <b></plain> `y`").replace(/\s+/g, " ").trim(),
    ).toBe("x :@bob: <b>");
  });

  it("ignores remote emoji and MFM function names", () => {
    expect(detectScript(":party@social.example:")).toBeNull();
    expect(detectScript(":party@social.example: :blobcat@misskey.example:")).toBeNull();
    expect(detectScript("$[unixtime 1700000000]")).toBeNull();
    expect(detectScript("$[unixtime.format=long 1700000000]")).toBeNull();
    expect(detectScript("$[x2 $[spin.speed=2s ok]]")).toBeNull();
    // 関数の中身は判定に使う。
    expect(detectScript("$[tada The release is done today]")).toBe("latin");
    // 日時に変換できない `unixtime` は原文のまま表示されるので、中身を判定に使う。
    expect(detectScript("$[unixtime tomorrow morning]")).toBe("latin");
    expect(detectScript("$[unixtime.format=long see you tomorrow]")).toBe("latin");
  });

  it("counts only letters toward the minimum", () => {
    // `Ⅳ` は Script=Latin だが文字（\p{L}）ではない。
    expect(detectScript("Chapter Ⅳ")).toBeNull();
    expect(detectScript("Chapters Ⅳ")).toBe("latin");
    // 単独の濁点・半濁点も文字ではない。
    expect(detectScript("Chapter゛")).toBeNull();
    expect(detectScript("Chapter゜")).toBeNull();
  });

  it("keeps the email-like text and labels of links", () => {
    expect(detectableText("[label](https://x.test/a) mail a@b.test")).toBe(
      "[label]  mail a@b.test",
    );
  });
});

describe("shouldSuggestTranslation", () => {
  it("suggests only for a different family", () => {
    expect(shouldSuggestTranslation("latin", "ja")).toBe(true);
    expect(shouldSuggestTranslation("ja", "en")).toBe(true);
    expect(shouldSuggestTranslation("ko", "zh-Hans")).toBe(true);
    expect(shouldSuggestTranslation("ja", "ja")).toBe(false);
    expect(shouldSuggestTranslation(null, "ja")).toBe(false);
  });

  it("groups Chinese and Korean locales", () => {
    for (const locale of ["zh-Hans", "zh-Hant", "yue"] as const) {
      expect(shouldSuggestTranslation("zh", locale)).toBe(false);
    }
    for (const locale of ["ko-KR", "ko-KP"] as const) {
      expect(shouldSuggestTranslation("ko", locale)).toBe(false);
    }
  });

  it("does not suggest Latin-script posts in the English UI", () => {
    expect(shouldSuggestTranslation("latin", "en")).toBe(false);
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
