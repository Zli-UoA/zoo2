import { describe, expect, it } from "vite-plus/test";

import type { Locale } from "./i18n/locale";
import {
  type DetectedScript,
  MIN_DETECT_LETTERS,
  detectableText,
  detectScript,
  shouldSuggestTranslation,
} from "./translationDetect";
import corpusJson from "../../../client-types/fixtures/translation-detect-corpus.json";

/**
 * 例文集（client-types/fixtures/translation-detect-corpus.json）で、判定の規則を合計の数字で確かめる。
 * 境界の例がレビューで出たら、規則を 1 件ずつ足すのではなく、例文集に足してここの数字で見る
 * （docs/translation.md）。
 */
type CorpusRow = {
  text: string;
  /** 人が読んだときの系統。`null` は訳す対象がない（絵文字・コード・URL だけなど）。 */
  expected: DetectedScript | null;
  category: string;
};

const corpus = corpusJson as CorpusRow[];

// 英語以外のラテン文字の言語。en の UI では勧めるべきだが、文字の種類では見分けられない。
const NON_ENGLISH_LATIN = new Set(["fr", "de", "es", "latin-other"]);

const UIS: { locale: Locale; family: DetectedScript }[] = [
  { locale: "ja", family: "ja" },
  { locale: "en", family: "latin" },
  { locale: "zh-Hans", family: "zh" },
  { locale: "ko-KR", family: "ko" },
];

function letterCount(text: string): number {
  let n = 0;
  for (const ch of detectableText(text)) if (/\p{L}/u.test(ch)) n += 1;
  return n;
}

/** 比べる文字が `MIN_DETECT_LETTERS` 以上の文を「長い文」とする（Fable の計測と同じ）。 */
function isLong(row: CorpusRow): boolean {
  return letterCount(row.text) >= MIN_DETECT_LETTERS;
}

function shouldOffer(row: CorpusRow, family: DetectedScript): boolean {
  if (row.expected === null) return false;
  if (family === "latin" && NON_ENGLISH_LATIN.has(row.category)) return true;
  return row.expected !== family;
}

type Counts = { falseOffer: number; missed: number; falseOfferLong: number; missedLong: number };

function measure(locale: Locale, family: DetectedScript): { counts: Counts; errors: string[] } {
  const counts: Counts = { falseOffer: 0, missed: 0, falseOfferLong: 0, missedLong: 0 };
  const errors: string[] = [];
  for (const row of corpus) {
    const detected = detectScript(row.text);
    const offered = shouldSuggestTranslation(detected, locale);
    const truth = shouldOffer(row, family);
    if (offered === truth) continue;
    const long = isLong(row);
    if (offered) {
      counts.falseOffer += 1;
      if (long) counts.falseOfferLong += 1;
    } else {
      counts.missed += 1;
      if (long) counts.missedLong += 1;
    }
    errors.push(
      `${locale} ${offered ? "誤って出す" : "出し漏れ"} [${row.expected}→${detected}] ${row.text}`,
    );
  }
  return { counts, errors };
}

/**
 * 例文集のテスト。Node（unit）とブラウザー（browser）の両方で回す。文字コードの表は `TextDecoder` で作るので、
 * 実行環境の big5 などの実装が違っても、同じ上限に収まることを確かめる。
 */
export function describeCorpus(environment: string): void {
  describe(`translation detection corpus (${environment})`, () => {
    it("has well-formed rows", () => {
      expect(corpus.length).toBeGreaterThanOrEqual(508);
      for (const row of corpus) {
        expect(typeof row.text).toBe("string");
        expect(["ja", "latin", "zh", "ko", "other", null]).toContain(row.expected);
        expect(typeof row.category).toBe("string");
      }
    });

    /**
     * 上限は、規則を直した後（この PR）の実測値。数字が増えたら規則か例文集を見直す。減ったら上限も下げる。
     * 分類名に `heldout` を含む例文は、規則の調整に使わない（その組の結果を見て規則を変えない）。ほかの例文は
     * 規則の調整にも使ったので、実際の投稿より甘めに出る。
     * - ja の UI で誤って出すのは 0 件（日本語の利用者に、日本語の投稿へ「翻訳する」を出さない）。
     * - ja の UI の出し漏れ（42 件、長い文 20 件）: 表・旧字体・機能語・口語の語でも手がかりのない中国語
     *   （`我現在在公司`、`大家注意安全`。旧字体だけの `氣志團万博` も決めない）、3 字以下の中国語、8 文字未満のラテン文字（`ok thx`）、かな 2 字以上を
     *   含む英文と括弧の外にかなの多い顔文字（`What does よろしく mean`、`ｷﾀ━(ﾟ∀ﾟ)━!`）、かな 1 字を含む英文
     *   （決めない）、ほかの文字の言語（自動では勧めない）、かなを 2 字含むが 5% 未満の中国語。
     * - en の UI の誤って出す 4 件: かな 2 字以上を含む英文と、括弧の外にかなの多い顔文字（`ｷﾀ━(ﾟ∀ﾟ)━!`）を
     *   日本語とみなすため。出し漏れ 144 件の多くは、英語以外のラテン文字の言語（文字の種類では見分けない）と、
     *   漢字だけの文。
     * - zh・ko の UI の出し漏れ: 手がかりのない漢字だけの日本語（`東京都千代田区永田町`・`担当者不在時連絡先`・
     *   `ja-kanji-heldout` の業務用語・人名・地名）と、英語の用語が 7 割以上でかな 1 字の日本語（`PR#12を3件merge`）。
     *   漢字だけの日本語は、中国語と取り違えるより、判定しない（出さない）側に倒す。
     */
    const LIMITS: Record<string, Counts> = {
      ja: { falseOffer: 0, missed: 42, falseOfferLong: 0, missedLong: 20 },
      en: { falseOffer: 4, missed: 144, falseOfferLong: 3, missedLong: 57 },
      "zh-Hans": { falseOffer: 0, missed: 123, falseOfferLong: 0, missedLong: 39 },
      "ko-KR": { falseOffer: 0, missed: 141, falseOfferLong: 0, missedLong: 45 },
    };
    /** 系統の正解数の下限（495 件中）。 */
    const MIN_CORRECT = 353;

    it("keeps the family accuracy", () => {
      const correct = corpus.filter(
        (row) => row.expected !== null && detectScript(row.text) === row.expected,
      ).length;
      expect(correct).toBeGreaterThanOrEqual(MIN_CORRECT);
    });

    it.each(UIS)(
      "keeps false offers and misses within the limits in the $locale UI",
      ({ locale, family }) => {
        const { counts, errors } = measure(locale, family);
        const limit = LIMITS[locale];
        // 失敗したときに、どの例文で外れたかを出す。
        const context = errors.join("\n");
        expect(counts.falseOfferLong, context).toBeLessThanOrEqual(limit.falseOfferLong);
        expect(counts.falseOffer, context).toBeLessThanOrEqual(limit.falseOffer);
        expect(counts.missedLong, context).toBeLessThanOrEqual(limit.missedLong);
        expect(counts.missed, context).toBeLessThanOrEqual(limit.missed);
      },
    );
  });
}
