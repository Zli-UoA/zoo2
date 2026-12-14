import { parse, toString } from "mfm-js";
import { describe, expect, it } from "vite-plus/test";

import { notifyAuthSessionEnded } from "./auth";

import {
  charsetTables,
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
    ["明天的會議從十點開始，我們請大家準時參加。", "zh"],
    ["The meeting starts at ten tomorrow.", "latin"],
    ["La réunion commence à dix heures demain.", "latin"],
    ["Привет, как дела сегодня?", "other"],
  ] as const)("%s → %s", (text, expected) => {
    expect(detectScript(text)).toBe(expected);
  });

  it("decides kanji-only text by the character set tables", () => {
    // 3 つの表すべてにある字だけの文は、日本語か中国語か決めない。
    expect(detectScript("東京都千代田区永田町")).toBeNull();
    // JIS X 0208 にだけある字（日本の新字体・国字）があれば日本語。
    expect(detectScript("本日休業、明日営業再開予定")).toBe("ja");
    expect(detectScript("会議室予約済")).toBe("ja");
    expect(detectScript("駅前広場集合")).toBe("ja");
    // GB2312 にだけある字（简体字）、Big5 にだけある字（繁体字）があれば中国語。
    expect(detectScript("服务器已经重启")).toBe("zh");
    // 「歷」「鄉」は Big5 にだけある。
    expect(detectScript("經歷鄉鎮")).toBe("zh");
    // 「經」「發」は JIS X 0208 にもあるが、日本語では新字体（経・発）で書く旧字体。機能語・口語の語・句読点と
    // 一緒にあれば中国語の手がかりにする。旧字体だけ（固有名詞にもある）では決めない。
    expect(detectScript("經濟發展報告")).toBeNull();
    expect(detectScript("經濟發展報告已經寄出")).toBe("zh");
    expect(detectScript("我們明天見")).toBe("zh");
    expect(detectScript("我覺得還不錯")).toBe("zh");
    expect(detectScript("有空的時候聯絡我")).toBe("zh");
    expect(detectScript("收到，謝謝")).toBe("zh");
    // 人名に出る旧字体（德・邊・齋 など）は手がかりにしない。
    expect(detectScript("德永課長不在")).toBeNull();
    // 旧字体だけの固有名詞は、機能語や句読点がなければ決めない。
    expect(detectScript("氣志團万博")).toBeNull();
    // 中国語の口語の 2 字の語（今天・已經 など）は 1 点の機能語と同じに数える。
    expect(detectScript("今天天氣真好")).toBe("zh");
    expect(detectScript("報告已經寄出")).toBe("zh");
    // 日本語でも使う「不用」「大家」は数えない。
    expect(detectScript("不用品，回収予約")).not.toBe("zh");
    expect(detectScript("大家不在")).not.toBe("zh");
    // 日本語と中国語の手がかりが両方ある（気 と 们）なら決めない。
    expect(detectScript("天気预报们说")).toBeNull();
    // 全角の「，」「“”」は日本語でも使うので、それだけでは中国語にしない（「！」「？」は数えない）。
    expect(detectScript("東京大学，京都大学")).toBeNull();
    expect(detectScript("東京，大阪，名古屋")).toBeNull();
    expect(detectScript("“重要”連絡事項")).toBeNull();
    expect(detectScript("東京大学！京都大学？")).toBeNull();
    // 句読点と中国語の機能語が合わせて 2 点以上あれば中国語。
    expect(detectScript("你們明天來嗎，大家一起")).toBe("zh");
    // 「這」は日本語でも使う。
    expect(detectScript("腹這い姿勢保持訓練")).toBe("ja");
    // 中国語にしかない字があれば中国語。
    expect(detectScript("我们明天开会讨论这个问题")).toBe("zh");
    expect(detectScript("你今天晚上有空嗎？我們一起吃飯吧")).toBe("zh");
  });

  it("does not take a few kana as Japanese", () => {
    // ラテン文字が主でかなが 1 字なら、英文か、英語の用語の多い日本語か決めない。
    expect(detectScript("the の particle is hard")).toBeNull();
    expect(detectScript("PR#12を3件merge")).toBeNull();
    // かなが 2 字以上あれば、ラテン文字が多くても日本語。
    expect(detectScript("Docker image を rebuild して push した")).toBe("ja");
    // 中国語の字がある文に「の」が 1 字だけ混ざっても、中国語のまま。
    expect(detectScript("我们明天の会议从十点开始")).toBe("zh");
    // かなが 2 字以上あれば日本語。
    expect(detectScript("这个のデザインです")).toBe("ja");
  });

  it("decides short posts only by kana or hangul", () => {
    expect(detectScript("了解です")).toBe("ja");
    expect(detectScript("안녕하세요")).toBe("ko");
    // ラテン文字・ほかの文字は 8 文字未満なら判定しない。
    expect(detectScript("ok thx")).toBeNull();
    expect(detectScript("Привет")).toBeNull();
    expect(detectScript("👍👍👍👍👍👍👍👍👍")).toBeNull();
    // 漢字が 3 字以下なら、中国語の手がかりがあっても判定しない。
    expect(detectScript("谢谢你")).toBeNull();
  });

  it("does not take kanji-only Japanese with shared function words as Chinese", () => {
    // 不・在・有・要 は中国語の機能語だが、日本語の熟語にも多い。漢字だけの日本語は中国語にしない。
    expect(detectScript("担当者不在時連絡先")).not.toBe("zh");
    expect(detectScript("在庫不足確認")).not.toBe("zh");
    expect(detectScript("有給休暇申請")).not.toBe("zh");
    // 踊り字「々」は手がかりにしない（ブラウザーの big5 は HKSCS も復号する）。
    expect(detectScript("佐々木部長")).not.toBe("zh");
    // かなが 1 字あれば、日本語の熟語にも多い機能語の点数だけでは中国語にしない。
    expect(detectScript("不在時の個別連絡不要")).toBe("ja");
    expect(detectScript("東京都内の在庫有無不明")).toBe("ja");
    expect(detectScript("有給休暇は不要")).toBe("ja");
    // 日本語の熟語にも多い機能語（0.5 点）と句読点だけでは、何種類あっても中国語にしない。
    for (const text of [
      "担当者不在，要連絡",
      "有給休暇取得不要",
      "本日不在，明日出社",
      "“不要”“必要”分類",
      "他社製品在庫有無要確認",
      "什器備品在庫有無",
      "日没時刻不在有無",
    ])
      expect(detectScript(text), text).not.toBe("zh");
  });

  it("does not count kana in kaomoji", () => {
    expect(detectScript("Great job everyone (ノ◕ヮ◕)ノ")).toBe("latin");
    expect(detectScript("Thanks for the quick fix ヽ(・∀・)ノ")).toBe("latin");
    // 空白に挟まれたかな、括弧の中の日本語は数える。
    expect(detectScript("Docker image を rebuild して push した")).toBe("ja");
    expect(detectScript("(ノートを見て)")).toBe("ja");
    // 数字・ASCII の句読点に接するかなも数える。
    expect(detectScript("Zoomは10時、Teamsは11時")).toBe("ja");
    expect(detectScript("1つ、2つ、3つ")).toBe("ja");
    expect(detectScript("え? な?")).toBe("ja");
    // 括弧で補足する本文のかなも数える。
    expect(detectScript("Zoomは（月）、Teamsは（火）")).toBe("ja");
    expect(detectScript("Zoomは(月)、Teamsは(火)")).toBe("ja");
    // 括弧の外のかなは、離れた位置の絵文字があっても数える。
    expect(detectScript("Zoomは？Teamsは？🤔")).toBe("ja");
    // 記号を含まない顔（`ω`・`Д`）と、括弧の外側の腕のかなも顔文字として除く。
    expect(detectScript("Great job everyone ヽ(・ω・)ノ")).toBe("latin");
    expect(detectScript("Bye everyone, see you (・ω・)ノシ")).toBe("latin");
    expect(detectScript("So tired today (´Д｀)ﾊｧ…")).toBe("latin");
    // 顔文字の後ろに続く日本語は残す。
    expect(detectScript("(^^)ありがとう")).toBe("ja");
    // 顔文字に接した挨拶は残す。腕にするのは、腕に使うかなと半角カタカナだけ。
    expect(detectScript("おはよう(^^)")).toBe("ja");
    // 語を記号でつないだ括弧（曜日の範囲など）は顔文字にしない。
    expect(detectScript("9:00-18:00 (월~금)")).toBe("ko");
    // ラテン文字を目に使う顔文字は、腕と一緒に除く。
    expect(detectScript("Good night (T_T)ノ")).toBe("latin");
    // 単位の括弧は顔文字にしない。ラテン文字を口に使う顔文字は除く。
    expect(detectScript("Celsius (°C)")).toBe("latin");
    expect(detectScript("Too cold (0°C)")).toBe("latin");
    expect(detectScript("Too cold (-5 °F)")).toBe("latin");
    expect(detectScript("Good night (^o^)ノ")).toBe("latin");
  });

  it("does not let shared function words or a few kana decide the language", () => {
    // 「都」「在」は中国語の機能語だが、日本語の熟語にも出る。かな 1 字の文では日本語のまま。
    expect(detectScript("東京都内の在庫状況")).toBe("ja");
    // かなが 2 字でも 5% 未満の中国語の長文は、日本語とも中国語とも決めない。
    expect(
      detectScript(
        "今天我们在会上讨论了下周的发布计划。请大家在明天下午之前确认日文版产品名称「ゆき」的最终写法。",
      ),
    ).toBeNull();
  });

  it("uses Chinese function words and punctuation", () => {
    expect(detectScript("服务器已经重启了，麻烦大家确认一下。")).toBe("zh");
    // 繁体字の文は、機能語が 2 種類以上あれば中国語（的・了）。
    expect(detectScript("我已經吃飽了，你們先走吧")).toBe("zh");
    // 機能語 1 種類だけの漢字だけの文は、日本語の見出しにもある（了）。
    expect(detectScript("作業完了報告書提出")).toBeNull();
  });

  it("does not decide mixed scripts", () => {
    // キリル文字とラテン文字が半々。
    expect(detectScript("Привет hello мир world")).toBeNull();
    // ラテン文字の用語が多くても、ハングルが 3 割あれば朝鮮語。
    expect(detectScript("release 배포 deploy 완료 merge 승인 대기")).toBe("ko");
  });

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

  it("does not suggest translation for hashtags only", () => {
    // ハッシュタグ（チャンネルへのリンク）は訳さないので、判定から除く。
    expect(detectScript("#s_academic")).toBeNull();
    expect(detectScript("#general #random")).toBeNull();
    expect(detectScript("#日本語のタグ")).toBeNull();
    expect(detectScript("#s_academic 見てね")).toBe("ja");
    expect(detectScript("See #s_academic for details")).toBe("latin");
  });

  it("removes the same hashtags as the MFM parser", () => {
    // mfm-js（MfmContent.tsx）がハッシュタグとして表示するものだけを除く。
    const cases = [
      "#s_academic",
      "#general #random",
      "#日本語 のタグ",
      "see #tag(nested) and #tag[x] and #タグ「かぎ」",
      "#tag(open",
      "issue#123 and abc#tag",
      "#123 is a number",
      "#a#b",
      "tags: #one, #two. #three! #four?",
      "（#全角括弧）と「#かぎ」",
      "#tag（全角）続き",
    ];
    for (const text of cases) {
      const expected = parse(text)
        .map((node) => (node.type === "hashtag" ? " " : toString(node)))
        .join("");
      const letters = (value: string) => value.replace(/\s+/gu, "");
      expect(letters(detectableText(text)), text).toBe(letters(expected));
    }
  });

  it("keeps the email-like text and labels of links", () => {
    expect(detectableText("[label](https://x.test/a) mail a@b.test")).toBe(
      "[label]  mail a@b.test",
    );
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
