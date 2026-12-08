import { subscribeAuthSessionEnded } from "./auth";
import type { Locale } from "./i18n/locale";

/**
 * メッセージ本文の言語を、文字の種類だけで大まかに見分ける（ライブラリも通信も使わない）。
 * 受信メッセージに「翻訳する」を自動で出すかを決めるためのもので、訳先は決めない（docs/translation.md）。
 *
 * - `latin`: ラテン文字が 7 割以上。英語かどうかは見分けない（かなが少し混ざっていてもこちら）。
 * - `ja`: かなを含む（漢字だけの文に中国語の字があるときは、かなが 2 文字以上）。
 * - `ko`: ハングルが多い。
 * - `zh`: 漢字が多く、中国語にしかない字を含む（簡体字と繁体字は区別しない）。
 * - `null`: 決めきれない（短い、混ざっている、漢字だけで中国語の字がない、ほかの文字など）。
 */
export type DetectedScript = "ja" | "ko" | "zh" | "latin";

/** 比べる文字が、この数より少ない投稿は判定しない。 */
export const MIN_DETECT_LETTERS = 8;
/** かなが文字のこの割合以上なら日本語。漢字の多い日本語でも、助詞・送りがなでこの程度はある。 */
export const KANA_RATIO = 0.05;
/**
 * 中国語の字を含む文を日本語とするのに要る、かなの文字数。中国語の文に「の」を 1 字混ぜた
 * 書き方を日本語としないため。中国語の字がなければ、かな 1 字でも日本語とする（`丸の内一丁目`）。
 */
export const KANA_MIN_WITH_ZH = 2;
/** ハングルが文字のこの割合以上なら朝鮮語。 */
export const HANGUL_RATIO = 0.3;
/** 漢字が文字のこの割合以上（かなを含まない）なら中国語。 */
export const HAN_RATIO = 0.5;
/** ラテン文字が文字のこの割合以上ならラテン文字の言語。 */
export const LATIN_RATIO = 0.7;

// 訳さない部分（backend の `protect` と同じ考え方）。判定の前に取り除く。
const LINK_DESTINATION = /\]\(https?:\/\/[^\s)]*\)/g;
const URL = /https?:\/\/[A-Za-z0-9._,/:%#@$&?!~=+\-()[\]]+/g;
const MENTION = /(^|[\s([{<（「『"'。、*>])@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?/g;
// リモートの絵文字（`:name@host:`）も含める。
const CUSTOM_EMOJI = /:[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:/g;
// MFM の関数 `$[name.args text]`。関数名と引数は除き、中身の文字は残す。`unixtime` は中身が整数の
// ときだけ日時として表示するので、そのときだけまるごと除く。整数でなければ原文のまま表示するので、
// 中身は判定に残す（MfmContent.tsx の `unixtime`、client-types/src/mfm.rs の `function`）。
const MFM_UNIXTIME = /\$\[unixtime(?:\.[^\s\]]*)? *-?\d+ *\]/g;
const MFM_FUNCTION = /\$\[[^\s\]]+ ?/g;
// 装飾のタグ（MfmContent.tsx と backend/src/translate.rs の `OPENERS` にあるもの）。中身は残す。
const MFM_TAG = /<\/?(?:center|small|b|i|s)>/g;
// コード（ブロック・インライン）と `<plain>` は、本文の先頭から出現順に見る。先に始まった区間の内側では、
// もう一方の記法を解釈しない（`` `<plain>x</plain>` `` はコード）。コードは判定から除き、`<plain>` の中は
// MFM を解析せず記法も文字のまま表示する（MfmContent.tsx の `plain`）ので、中身をそのまま判定に使う。
const CODE_OR_PLAIN = /```[\s\S]*?```|`[^`\n]+`|<plain>([\s\S]*?)<\/plain>/g;
// ユーザーのアイコンを出す `:@user:`（client-types/src/mfm.rs）。
const USER_EMOJI = /:@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?:/g;

/**
 * 判定に使う本文。コード・URL・メンション・カスタム絵文字・MFM の関数名と装飾のタグを除く。
 * `<plain>` の中身は、表示と同じく文字のまま残す。
 */
export function detectableText(text: string): string {
  let result = "";
  let last = 0;
  for (const match of text.matchAll(CODE_OR_PLAIN)) {
    const plain = match[1];
    result += `${stripMarkup(text.slice(last, match.index))} ${plain ?? ""} `;
    last = match.index + match[0].length;
  }
  return result + stripMarkup(text.slice(last));
}

function stripMarkup(text: string): string {
  return text
    .replace(MFM_UNIXTIME, " ")
    .replace(MFM_FUNCTION, " ")
    .replace(MFM_TAG, " ")
    .replace(USER_EMOJI, " ")
    .replace(LINK_DESTINATION, "] ")
    .replace(URL, " ")
    .replace(MENTION, "$1 ")
    .replace(CUSTOM_EMOJI, " ");
}

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL = /\p{Script=Hangul}/u;
const HAN = /\p{Script=Han}/u;
const LATIN = /\p{Script=Latin}/u;
const LETTER = /\p{L}/u;
/**
 * 中国語にしか使わない字。漢字だけの文は日本語の地名や見出し（`東京都千代田区永田町`）とも
 * 見分けられないので、この字があるときだけ中国語とする。日本語でも使う字（的・了・是・会・来・点・
 * 個・没・後など）は入れない。
 * - 簡体字だけの字形で、よく使う字: 们・这・个・么・吗・说・时・开・从・请・议・对・发・东・车・问・
 *   门・见・过・还・进・为・话・语。日本の字体（時・開・対・東・見など）とは別の符号位置になる。
 * - 繁体字で、日本では使わない字・字形: 們・嗎・麼・說（日本は説）・從（日本は従）・沒（日本は没）。
 *   「這」は日本語でも「這う」「腹這い」で使うので入れない。
 * - 日本語の文では使わない、中国語でよく使う字: 你・她・呢・吧・很・啊。
 */
const ZH_ONLY = new Set("们这个么吗说时开从请议对发东车问门见过还进为话语們嗎麼說從沒你她呢吧很啊");
// 長音記号「ー」「ｰ」は Script=Common だが文字（\p{L}）で、かなと一緒に使う。
const KANA_COMMON = /[ーｰ]/u;

export function detectScript(text: string): DetectedScript | null {
  let letters = 0;
  let kana = 0;
  let hangul = 0;
  let han = 0;
  let latin = 0;
  let zhOnly = false;
  for (const ch of detectableText(text)) {
    // 文字（`\p{L}`）だけを数える。ローマ数字（Ⅳ）や単独の濁点「゛」などの記号は数えない。
    if (!LETTER.test(ch)) continue;
    if (KANA.test(ch) || KANA_COMMON.test(ch)) kana += 1;
    else if (HANGUL.test(ch)) hangul += 1;
    else if (HAN.test(ch)) {
      han += 1;
      if (ZH_ONLY.has(ch)) zhOnly = true;
    } else if (LATIN.test(ch)) latin += 1;
    letters += 1;
  }
  if (letters < MIN_DETECT_LETTERS) return null;
  // ラテン文字が主の文は、かなが少し混ざっていても（`the の particle`）ラテン文字とする。
  if (latin / letters >= LATIN_RATIO) return "latin";
  if (kana / letters >= KANA_RATIO && (kana >= KANA_MIN_WITH_ZH || !zhOnly)) return "ja";
  if (hangul / letters >= HANGUL_RATIO) return "ko";
  if (zhOnly && kana < KANA_MIN_WITH_ZH && han / letters >= HAN_RATIO) return "zh";
  return null;
}

/** UI のロケールの系統（訳先の対応と同じまとめ方）。 */
const FAMILY_BY_LOCALE: Record<Locale, DetectedScript> = {
  ja: "ja",
  en: "latin",
  "zh-Hans": "zh",
  "zh-Hant": "zh",
  yue: "zh",
  "ko-KR": "ko",
  "ko-KP": "ko",
};

const MEMO_LIMIT = 1000;
const memo = new Map<string, DetectedScript | null>();
// 本文をキーに持つので、ログアウトなどでセッションが終わったら捨てる（訳文のキャッシュと同じ）。
subscribeAuthSessionEnded(() => memo.clear());

/** テスト用。覚えている判定の件数。 */
export function detectionCacheSize(): number {
  return memo.size;
}

/** `detectScript` をメッセージ ID と本文ごとに覚えておく（行の再描画・再マウントで数え直さない）。 */
export function detectMessageScript(messageId: string, content: string): DetectedScript | null {
  const key = `${messageId}\0${content}`;
  if (memo.has(key)) return memo.get(key) ?? null;
  const detected = detectScript(content);
  if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value as string);
  memo.set(key, detected);
  return detected;
}

/**
 * 本文の判定と UI の言語が違う系統なら、翻訳を勧める。決めきれないとき、同じ系統のときは勧めない。
 * en の UI では、英語以外のラテン文字の言語を見分けられないので、ラテン文字の投稿には勧めない。
 */
export function shouldSuggestTranslation(detected: DetectedScript | null, locale: Locale): boolean {
  return detected !== null && detected !== FAMILY_BY_LOCALE[locale];
}
