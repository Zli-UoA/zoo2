import { subscribeAuthSessionEnded } from "./auth";
import type { Locale } from "./i18n/locale";

/**
 * メッセージ本文の言語を、文字の種類だけで大まかに見分ける（ライブラリも通信も使わない）。
 * 受信メッセージに「翻訳する」を自動で出すかを決めるためのもので、訳先は決めない（docs/translation.md）。
 * 規則の良し悪しは、例文集（client-types/fixtures/translation-detect-corpus.json）の合計で見る。
 *
 * - `ko`: ハングルが 2 字以上、かつ 3 割以上。
 * - `other`: かな・ハングル・漢字・ラテン文字以外の文字（キリル文字・アラビア文字など）が半分以上。
 * - `ja`: かなが 2 字以上、かつ 5% 以上（ラテン文字が多くても）。中国語の手がかりがなければ、かな 1 字でも
 *   （ラテン文字が 7 割未満のとき）。顔文字（`(ノ◕ヮ◕)ノ`・`ヽ(・ω・)ノ`）のかなは数えない。
 * - 漢字が半分以上で 4 字以上（かなが 2 字未満）の文は、文字コードの表による漢字の手がかりで決める。
 *   日本語の手がかりだけなら `ja`、中国語の手がかりだけなら `zh`（簡体字と繁体字は区別しない）。
 * - `latin`: ラテン文字が 7 割以上で 8 文字以上。英語かどうかは見分けない。
 * - `null`: 決めきれない（短い、混ざっている、漢字の手がかりがない・両方ある、など）。
 */
export type DetectedScript = "ja" | "ko" | "zh" | "latin" | "other";

/** ラテン文字・ほかの文字の投稿は、比べる文字がこの数より少なければ判定しない（`ok thx` など）。 */
export const MIN_DETECT_LETTERS = 8;
/** かなが文字のこの割合以上なら日本語。漢字の多い日本語でも、助詞・送りがなでこの程度はある。 */
export const KANA_RATIO = 0.05;
/**
 * この数以上のかながあれば、中国語の手がかりやラテン文字の多さにかかわらず日本語とする
 * （`Docker image を rebuild して push した`）。中国語の文に「の」を 1 字混ぜた書き方は日本語にしない。
 */
export const KANA_MIN = 2;
/** ハングルが文字のこの割合以上（2 字以上）なら朝鮮語。短い挨拶（`안녕하세요`）も判定する。 */
export const HANGUL_RATIO = 0.3;
export const HANGUL_MIN = 2;
/** 漢字が文字のこの割合以上なら中国語の候補。 */
export const HAN_RATIO = 0.5;
/** 漢字が主の文を決めるのに要る漢字の数。`谢谢你` のような 3 字以下は、手がかりがあっても決めない。 */
export const HAN_MIN = 4;
/** ラテン文字が文字のこの割合以上ならラテン文字の言語。 */
export const LATIN_RATIO = 0.7;
/** かな・ハングル・漢字・ラテン文字以外の文字がこの割合以上なら、ほかの言語。 */
export const OTHER_RATIO = 0.5;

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
// MFM のハッシュタグ（チャンネルへのリンクとして表示する。MfmContent.tsx の `hashtag`）。mfm-js 0.28 の
// `hashtag` と同じ条件: 前が英数字でない `#` に続き、空白・`.,!?'"#:/[]【】()「」（）<>` 以外の字が並ぶ。
// 対応する括弧（`()`・`[]`・`「」`・`（）`）は 1 段まで中に含む。数字だけのもの（`#1`）はハッシュタグにしない。
const HASHTAG_CHAR = `[^\\s\\u3000.,!?'"#:/\\[\\]【】()「」（）<>]`;
const HASHTAG = new RegExp(
  `(?<![A-Za-z0-9])#(?:${HASHTAG_CHAR}|\\(${HASHTAG_CHAR}*\\)|\\[${HASHTAG_CHAR}*\\]|「${HASHTAG_CHAR}*」|（${HASHTAG_CHAR}*）)+`,
  "gu",
);
const DIGITS_TAG = /^#[0-9]+$/;
// ユーザーのアイコンを出す `:@user:`（client-types/src/mfm.rs）。
const USER_EMOJI = /:@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?:/g;

/**
 * 判定に使う本文。コード・URL・メンション・ハッシュタグ・カスタム絵文字・MFM の関数名と装飾のタグを除く。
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
    .replace(HASHTAG, (tag) => (DIGITS_TAG.test(tag) ? tag : " "))
    .replace(MENTION, "$1 ")
    .replace(CUSTOM_EMOJI, " ");
}

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL = /\p{Script=Hangul}/u;
const HAN = /\p{Script=Han}/u;
const LATIN = /\p{Script=Latin}/u;
const LETTER = /\p{L}/u;
/** 文字コードの表から作る、漢字の集合。 */
export type CharsetTables = {
  /** JIS X 0208 の第 1・第 2 水準の漢字。 */
  jis: Set<string>;
  /** GB2312 の漢字（簡体字）。 */
  gb2312: Set<string>;
  /** Big5 の漢字（繁体字）。 */
  big5: Set<string>;
};

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/** `leads` × `trails` の 2 バイトの符号のうち、`from` 以上 `to` 以下のもの（`0xA440` のように書く）。 */
function codes(leads: number[], trails: number[], from = 0, to = 0xffff): number[] {
  const result: number[] = [];
  for (const lead of leads)
    for (const trail of trails) {
      const code = (lead << 8) | trail;
      if (code >= from && code <= to) result.push(code);
    }
  return result;
}

/**
 * 表に入っていても、日中の手がかりにしない字。踊り字・しめ・同の字点・漢数字のゼロ（々〆仝〇）は日中どちらの文でも
 * 使い、「々」などは Big5 の拡張の範囲にもあるので、表に入ると中国語の手がかりになってしまう（`佐々木部長`）。
 * 德 は JIS X 0208 にないが、日本の人名に旧字体で出る（`德永課長不在`）。
 */
const NEUTRAL_KANJI = new Set("々〆仝〇德");

/** `encoding` で、2 バイトの符号を 1 字ずつ復号し、漢字だけを集める。 */
function decodeKanji(encoding: string, codes: number[]): Set<string> {
  // 1 字ずつ改行で区切って 1 回で復号する（未定義のバイトは U+FFFD になり、漢字ではないので捨てる）。
  const bytes: number[] = [];
  for (const code of codes) bytes.push(code >> 8, code & 0xff, 0x0a);
  const decoded = new TextDecoder(encoding).decode(new Uint8Array(bytes));
  const kanji = new Set<string>();
  for (const line of decoded.split("\n"))
    if ([...line].length === 1 && HAN.test(line) && !NEUTRAL_KANJI.has(line)) kanji.add(line);
  return kanji;
}

const BIG5_TRAILS = [...range(0x40, 0x7e), ...range(0xa1, 0xfe)];

let tables: CharsetTables | null | undefined;
/**
 * 漢字の日中の手がかりに使う、文字コードの表。バンドルには入れず、最初に要るときにブラウザーの
 * `TextDecoder`（WHATWG Encoding の標準の shift_jis・gbk・big5）で 1 回だけ作る。
 * どれかを復号できない環境では `null`（表を使わない規則で判定する）。
 */
export function charsetTables(): CharsetTables | null {
  if (tables !== undefined) return tables;
  try {
    tables = {
      // Shift_JIS の漢字: 先頭 0x88–0x9F・0xE0–0xEA、2 バイト目 0x40–0x7E・0x80–0xFC。
      jis: decodeKanji(
        "shift_jis",
        codes(
          [...range(0x88, 0x9f), ...range(0xe0, 0xea)],
          [...range(0x40, 0x7e), ...range(0x80, 0xfc)],
        ),
      ),
      // GB2312 の漢字: gbk の先頭 0xB0–0xF7、2 バイト目 0xA1–0xFE。
      gb2312: decodeKanji("gbk", codes(range(0xb0, 0xf7), range(0xa1, 0xfe))),
      // Big5 の漢字: 常用字 0xA440–0xC67E と次常用字 0xC940–0xF9D5 だけ（2 バイト目 0x40–0x7E・0xA1–0xFE）。
      // WHATWG の big5 は HKSCS を含むので、ほかの範囲（ETEN の拡張・HKSCS）は使わない。
      big5: decodeKanji("big5", [
        ...codes(range(0xa4, 0xc6), BIG5_TRAILS, 0xa440, 0xc67e),
        ...codes(range(0xc9, 0xf9), BIG5_TRAILS, 0xc940, 0xf9d5),
      ]),
    };
  } catch {
    tables = null;
  }
  return tables;
}

/**
 * 漢字 1 字の手がかり。
 * - `ja`: JIS X 0208 にだけある字（済・駅・気・込 など、日本の新字体と国字）。
 * - `zh`: JIS X 0208 になく、GB2312 か Big5 にある字（们・这・务 は簡体字、歷・鄉 は繁体字）。
 *   繁体字でも、們・這・經 のように JIS X 0208（第 2 水準）にある字は手がかりにならない。
 * - `null`: 3 つともにある字、どれにもない字など。手がかりにしない。
 * 簡体字（GB2312 にだけある）と繁体字（Big5 にだけある）も区別できるが、訳先の系統は同じ zh なので分けない。
 */
export function kanjiSign(ch: string, t: CharsetTables): "ja" | "zh" | null {
  const jis = t.jis.has(ch);
  const zh = t.gb2312.has(ch) || t.big5.has(ch);
  if (jis && !zh) return "ja";
  if (!jis && zh) return "zh";
  return null;
}

/**
 * 中国語の機能語。日本語の熟語にほとんど出ない字（你・們・嗎・呢 など）は 1 点、日本語の熟語にも多い字
 * （不・在・有・要・的・了・什・没 など。`担当者不在時連絡先`・`有給休暇申請`・`什器`・`日没`）は 0.5 点とし、
 * 中国語の句読点（1 点）と合わせて `ZH_CUE_SCORE` 点以上で、1 点の機能語が 1 つ以上あるときだけ、中国語の
 * 手がかりにする。0.5 点の字と句読点だけでは、何種類あっても決め手にしない（`担当者不在，要連絡`・
 * `有給休暇取得不要`）。同じ字は 1 回だけ数える。表を使えない環境でも使う。
 */
const ZH_FUNCTION_WORDS = new Set("你她們们這这嗎吗呢吧啊很沒麼么怎讓让");
const ZH_COMMON_FUNCTION_WORDS = new Set("的了是我他那哪不在有也都就要個对對謝谢還给給过過什没");
const ZH_CUE_SCORE = 2;
/**
 * 中国語の口語に多く、日本語ではまず使わない 2 字の語（日本語では 今日・明日・午後・一緒 などと書く）。
 * 1 点の機能語と同じに数える（同じ語は 1 回だけ）。日本語でも使う語（大家＝家主、不用＝不用品）は入れない。
 */
const ZH_WORDS = [
  "今天",
  "明天",
  "昨天",
  "已經",
  "已经",
  "下午",
  "上午",
  "時候",
  "时候",
  "沒有",
  "没有",
  "可以",
  "知道",
  "一下",
  "一起",
  "開會",
  "开会",
  "請假",
  "请假",
  "謝謝",
  "谢谢",
  "麻煩",
  "麻烦",
];
/**
 * 日本語では新字体で書く、繁体字の旧字体（會→会、經→経、說→説 など）。JIS X 0208 にもあるので表では
 * 手がかりにならないが、日本語の文には固有名詞（`氣志團万博`）のほかほとんど出ない。旧字体に加えて、中国語の
 * 機能語か句読点（`ZH_FUNCTION_WORDS`・`ZH_COMMON_FUNCTION_WORDS`・`ZH_PUNCTUATION`）が 1 つ以上あるときに、
 * 中国語の手がかりにする（`我們明天見`・`收到，謝謝`）。日本語でも使う字（現・還・幾 など）と、人名に旧字体で
 * 出る字（邊・齋・廣・國・學・德・應・與・實・關 など）は入れない。かなが 1 字ある文では決め手にしない（`腹這い`）。
 */
const ZH_TRADITIONAL_FORMS = new Set(
  "會經說點氣來對覺聯們這從寫處號聽讀錢歲樣體傳發變圖團斷擔據裡舊單收",
);
/**
 * 中国語の句読点。日本語でも横書きの `，` や `“”` を使うので、これだけでは決め手にしない。
 * `！`・`？`・`：` は数えない。
 */
const ZH_PUNCTUATION = /[，；“”]/u;
/**
 * 顔文字。括弧（半角・全角）で囲んだ 12 字までの顔と、その外側に付く腕（`ヽ(・ω・)ノ`・`(・ω・)ノシ`・
 * `(´Д｀)ﾊｧ`）。腕は、腕に使う全角のかな（ヽ・ヾ・ノ・シ・っ・ゞ・ヘ）2 字までか、半角カタカナ 4 字までで、外側が
 * 文字・数字でないときだけ含める。挨拶など普通のかな（`おはよう(^^)`、`Zoomは(^^)` の「は」）は腕にしない。
 * 中身が顔かどうかは `isKaomojiFace` で決める。
 */
const KAOMOJI =
  /(?:(?<![\p{L}\p{N}])(?:[ヽヾノシっゞヘ]{1,2}|[\uFF66-\uFF9F]{1,4}))?[(（]([^()（）\n]{1,12})[)）](?:(?:[ヽヾノシっゞヘ]{1,2}|[\uFF66-\uFF9F]{1,4})(?![\p{L}\p{N}]))?/gu;
/**
 * 顔の部品になる字（記号 `\p{S}` と、`ω`・`Д`・`ﾟ`・`_` など文字や句読点に分類される部品）。語をつなぐ記号
 * （`~`・`〜`・`-`・`+`・`=`・`/` など。`(월~금)`・`(A+B)`）は入れない。
 */
const KAOMOJI_PART = /(?![~〜～\-+=<>|/$%&＋＝＜＞｜])[\p{S}ωДﾟﾞ゜゛｡_]/u;
/**
 * 顔に出ない文字（ハングル）。中身にあれば顔にしない（`(월~금)`）。ラテン文字は目や口に使う（`(T_T)`・`(^o^)`）
 * ので入れない（2 字以上続けば語として顔にしない）。
 */
const NOT_KAOMOJI_LETTER = /\p{Script=Hangul}/u;
/**
 * 括弧で添える温度・角度などの単位。数値付きも含む（`(°C)`・`(0°C)`・`(-5 °F)`・`(20~25℃)`・`(90°)`）。顔の部品
 * （`°`・`℃`）があっても顔にしない。
 */
const UNIT = /^\s*[-+−]?[\d.,~〜～\-–\s]*(?:[°º]\s*[A-Za-z]?|[℃℉])\s*$/u;
/** 2 字続けば語とみなす文字（顔の部品を除く）。 */
const WORD_LETTER = /[\p{L}\p{N}]/u;

/** 括弧の中身が顔なら true。顔の部品があり、2 字以上続く語（`月曜`・`要確認`・`#12`）がない。 */
function isKaomojiFace(inner: string): boolean {
  if (!KAOMOJI_PART.test(inner) || NOT_KAOMOJI_LETTER.test(inner) || UNIT.test(inner)) return false;
  let run = 0;
  for (const ch of inner) {
    run = WORD_LETTER.test(ch) && !KAOMOJI_PART.test(ch) ? run + 1 : 0;
    if (run >= 2) return false;
  }
  return true;
}

/**
 * 顔文字を除く（`(ノ◕ヮ◕)ノ` のかなを日本語として数えない）。顔文字でない括弧（`Zoomは（月）`・`PR(#12)`・
 * `(一旦)`）と、括弧の外のかな（`Zoomは？Teamsは？🤔`）は残す。正規表現の 1 回の走査で、本文の長さに比例する。
 */
function stripKaomoji(text: string): string {
  return text.replace(KAOMOJI, (match: string, inner: string) =>
    isKaomojiFace(inner) ? " " : match,
  );
}
// 長音記号「ー」「ｰ」は Script=Common だが文字（\p{L}）で、かなと一緒に使う。
const KANA_COMMON = /[ーｰ]/u;

export function detectScript(text: string): DetectedScript | null {
  let letters = 0;
  let kana = 0;
  let hangul = 0;
  let han = 0;
  let latin = 0;
  let other = 0;
  let zhPunctuation = false;
  const kanji: string[] = [];
  // 顔文字は文字として数えない。
  const body = stripKaomoji(detectableText(text));
  for (const ch of body) {
    if (ZH_PUNCTUATION.test(ch)) zhPunctuation = true;
    // 文字（`\p{L}`）だけを数える。ローマ数字（Ⅳ）や単独の濁点「゛」などの記号は数えない。
    if (!LETTER.test(ch)) continue;
    letters += 1;
    if (KANA.test(ch) || KANA_COMMON.test(ch)) kana += 1;
    else if (HANGUL.test(ch)) hangul += 1;
    else if (HAN.test(ch)) {
      han += 1;
      kanji.push(ch);
    } else if (LATIN.test(ch)) latin += 1;
    else other += 1;
  }
  if (letters === 0) return null;
  // 漢字の手がかりは、かなが 2 字未満のときだけ要る。かなの多い日本語では表を作らない。
  let jaSign = false;
  // 文字コードの表による中国語の手がかり（1 字でも決め手になる）。
  let zhSign = false;
  // 中国語の機能語と句読点の点数が `ZH_CUE_SCORE` 以上。句読点や機能語 1 つだけでは決め手にしない。
  let zhFunctionWords = false;
  // 上のうち、日本語の熟語にも多い機能語（0.5 点）を除いた点数で `ZH_CUE_SCORE` 以上。
  let zhStrongFunctionWords = false;
  // 日本語では新字体で書く旧字体がある（漢字が主の文でだけ使う）。
  let zhTraditionalForm = false;
  if (kana < KANA_MIN && kanji.length > 0) {
    const t = charsetTables();
    const functionWords = new Set<string>();
    let score = zhPunctuation ? 1 : 0;
    let strongScore = score;
    for (const word of ZH_WORDS)
      if (body.includes(word)) {
        score += 1;
        strongScore += 1;
      }
    for (const ch of kanji) {
      const sign = t ? kanjiSign(ch, t) : null;
      if (sign === "ja") jaSign = true;
      else if (sign === "zh") zhSign = true;
      if (ZH_TRADITIONAL_FORMS.has(ch)) zhTraditionalForm = true;
      if (functionWords.has(ch)) continue;
      functionWords.add(ch);
      if (ZH_FUNCTION_WORDS.has(ch)) {
        score += 1;
        strongScore += 1;
      } else if (ZH_COMMON_FUNCTION_WORDS.has(ch)) score += 0.5;
    }
    // 1 点の機能語が 1 つ以上要る（0.5 点の字と句読点だけでは決めない）。
    zhFunctionWords = score >= ZH_CUE_SCORE && strongScore > (zhPunctuation ? 1 : 0);
    zhStrongFunctionWords = strongScore >= ZH_CUE_SCORE;
    // 旧字体だけ（固有名詞）では決めない。機能語か句読点が 1 つ以上要る。
    zhTraditionalForm &&= score > 0;
  }
  if (hangul >= HANGUL_MIN && hangul / letters >= HANGUL_RATIO) return "ko";
  if (letters >= MIN_DETECT_LETTERS && other / letters >= OTHER_RATIO) return "other";
  // かなが 2 字以上あれば、ラテン文字が多くても日本語（技術用語の多い日本語）。
  if (kana >= KANA_MIN && kana / letters >= KANA_RATIO) return "ja";
  const latinText = letters >= MIN_DETECT_LETTERS && latin / letters >= LATIN_RATIO;
  // かなが 2 字以上でも 5% 未満の文は、日本語とも中国語とも決めない（中国語の長文に「ゆき」を混ぜたなど。
  // 漢字の手がかりも調べていない）。ラテン文字が主ならラテン文字。
  if (kana >= KANA_MIN) return latinText ? "latin" : null;
  // かな 1 字は、表か、日本語の熟語に出ない機能語・句読点による中国語の手がかりがなく、ラテン文字が主でなければ
  // 日本語（`丸の内一丁目`）。日本語の熟語にも多い機能語（都・在・有・不 など）の点数だけでは覆さない
  // （`東京都内の在庫有無不明`、`不在時の個別連絡不要`）。
  if (kana === 1 && !zhSign && !zhStrongFunctionWords && latin / letters < LATIN_RATIO) return "ja";
  // ラテン文字が主でかなが 1 字の文は、英文に日本語を 1 語混ぜたもの（`the の particle is hard`）か、英語の用語の
  // 多い日本語（`PR#12を3件merge`）か見分けられないので、決めない。
  if (kana === 1 && latinText) return null;
  if (han / letters >= HAN_RATIO) {
    // 漢字が主の文は、日本語か中国語の片方の手がかりだけがあるときに決める。どちらもない、または両方ある
    // （`東京都千代田区永田町`）ときは決めない。
    if (han < HAN_MIN) return null;
    const zh = zhSign || zhTraditionalForm || zhFunctionWords;
    if (jaSign && !zh) return "ja";
    if (zh && !jaSign) return "zh";
    return null;
  }
  return latinText ? "latin" : null;
}

/** UI のロケールの系統（訳先の対応と同じまとめ方）。 */
const FAMILY_BY_LOCALE: Record<Locale, Exclude<DetectedScript, "other">> = {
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
 * 本文の判定と UI の言語が違う系統なら、翻訳を勧める。決めきれないとき、同じ系統のとき、ほかの文字の
 * 言語のときは勧めない。
 * en の UI では、英語以外のラテン文字の言語を見分けられないので、ラテン文字の投稿には勧めない。
 */
export function shouldSuggestTranslation(detected: DetectedScript | null, locale: Locale): boolean {
  // ほかの文字の言語は、翻訳モデル（PLaMo 3 Translate）が入力として受けるかを確かめていないので、
  // 自動では勧めない（メニューの「翻訳」は使える）。
  if (detected === null || detected === "other") return false;
  return detected !== FAMILY_BY_LOCALE[locale];
}
