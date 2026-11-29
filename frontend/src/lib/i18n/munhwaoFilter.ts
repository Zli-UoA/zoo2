export type MunhwaoNoticeKind = "default" | "oppa";

export interface MunhwaoRule {
  readonly source: string;
  readonly target: string;
  /** Special toast notice kind (e.g. iconic North Korean smartphone warning for "오빠"). */
  readonly notice?: MunhwaoNoticeKind;
  /** Allow Sino-Korean verbal/adjectival stems (하다 / 되다 / 중) immediately after the term. */
  readonly allowVerbalSuffix?: boolean;
}

export interface MunhwaoReplacement {
  readonly source: string;
  readonly target: string;
  readonly notice: MunhwaoNoticeKind;
  /** Character offset of the converted word in the output text. */
  readonly index: number;
  /** Original matched span in the input text (word + adjusted suffix). */
  readonly rawStart: number;
  readonly rawEnd: number;
  /** End offset of the converted span (word + adjusted suffix) in the output text. */
  readonly end: number;
}

export interface MunhwaoFilterOptions {
  /**
   * When false (default, real-time typing), only convert words followed by a completed
   * boundary (whitespace, punctuation, emoji, etc.) so ongoing typing and particles are
   * never disturbed mid-word.
   * When true (paste / submit / blur), also convert words at the very end of the string.
   */
  readonly finalize?: boolean;
  /**
   * Optional maximum Unicode code-point length for the output text. Any replacement that
   * would expand the text past `maxLength` is skipped so user input is never truncated.
   */
  readonly maxLength?: number;
  /** Rule sources explicitly undone by the user in the current draft and skipped on re-runs. */
  readonly ignoredSources?: ReadonlySet<string>;
}

export interface MunhwaoFilterResult {
  readonly value: string;
  readonly caret: number;
  readonly replacements: readonly MunhwaoReplacement[];
}

/**
 * South Korean -> North Korean Munhwaŏ (문화어) replacement rules used when the UI locale
 * is set to `ko-KP`. Grounded in the ROK Ministry of Unification South–North language & IT
 * dictionaries and the DPRK orthography standard (`조선말규범집`).
 */
export const MUNHWAO_RULES: readonly MunhwaoRule[] = [
  // Iconic North Korean smartphone & daily Munhwaŏ vocabulary
  { source: "오빠", target: "동지", notice: "oppa" },
  { source: "자기야", target: "동지" },
  { source: "남친", target: "남자동무" },
  { source: "여친", target: "녀자동무" },
  { source: "아이스크림", target: "얼음보숭이" },
  { source: "도넛", target: "가락지빵" },
  { source: "주스", target: "과일단물" },
  { source: "햄버거", target: "고기겹빵" },
  { source: "케이크", target: "단설기" },
  { source: "도시락", target: "곽밥" },
  { source: "옥수수", target: "강냉이" },
  { source: "핸드폰", target: "손전화기" },
  { source: "휴대폰", target: "손전화기" },
  { source: "스마트폰", target: "지능전화" },
  { source: "화장실", target: "위생실" },
  { source: "동아리", target: "소조" },
  { source: "펭귄", target: "펭긴새" },
  { source: "압정", target: "납작못" },
  { source: "전구", target: "전기알" },
  { source: "스패너", target: "나사틀개" },
  { source: "헤드폰", target: "머리수화기" },
  { source: "로봇", target: "로보트" },
  { source: "로켓", target: "로케트" },
  { source: "나침반", target: "라침반" },
  { source: "노크", target: "손기척", allowVerbalSuffix: true },
  { source: "원피스", target: "달린옷" },
  { source: "선글라스", target: "검은빛보안경" },
  { source: "핸드백", target: "손가방" },
  { source: "파마", target: "볶음머리" },
  { source: "샴푸", target: "머리물비누" },
  { source: "버스", target: "뻐스" },
  { source: "택시", target: "택씨" },
  { source: "에스컬레이터", target: "계단승강기" },
  { source: "신호등", target: "신호등불" },
  { source: "횡단보도", target: "건늠길" },
  { source: "전자레인지", target: "전자가마" },
  { source: "에어컨", target: "자동랭풍장치" },
  { source: "헬리콥터", target: "직승기" },
  { source: "볼펜", target: "원주필" },

  // IT & chat terminology aligned with Ministry of Unification IT dictionary and ko-KP.json
  { source: "컴퓨터", target: "콤퓨터" },
  { source: "프로그램", target: "프로그람" },
  { source: "서버", target: "봉사기" },
  { source: "파일", target: "화일" },
  { source: "브라우저", target: "열람기" },
  { source: "채널", target: "통로" },
  { source: "메시지", target: "통보문" },
  { source: "스레드", target: "타래" },
  { source: "폴더", target: "등록부" },
  { source: "다운로드", target: "내리적재", allowVerbalSuffix: true },
  { source: "업로드", target: "올리적재", allowVerbalSuffix: true },
  { source: "비밀번호", target: "통과암호" },
  { source: "패스워드", target: "통과암호" },
  { source: "키보드", target: "건반" },
  { source: "단축키", target: "지름건" },
  { source: "아이콘", target: "그림기호" },
  { source: "이모티콘", target: "표정기호" },
  { source: "웹사이트", target: "웨브싸이트" },
  { source: "홈페이지", target: "홈페지" },
  { source: "페이지", target: "페지" },
  { source: "인터넷", target: "인터네트" },
  { source: "이메일", target: "전자우편" },
  { source: "오프라인", target: "비직결" },
  { source: "백업", target: "여벌" },
  { source: "마이크로폰", target: "미크로폰" },
  { source: "마이크", target: "미크로폰" },
  { source: "스피커", target: "확성기" },
  { source: "카메라", target: "촬영기" },
  { source: "네트워크", target: "통신망" },
  { source: "클라이언트", target: "의뢰기" },
  { source: "데스크톱", target: "탁상용" },
  { source: "버튼", target: "단추" },

  // Core North Korean orthography & initial-consonant preservation (두음법칙 미적용)
  { source: "날짜", target: "날자" },
  { source: "오류", target: "오유" },
  { source: "폐기", target: "페기", allowVerbalSuffix: true },
  { source: "연결", target: "련결", allowVerbalSuffix: true },
  { source: "연동", target: "련동", allowVerbalSuffix: true },
  { source: "연락", target: "련락", allowVerbalSuffix: true },
  { source: "연습", target: "련습", allowVerbalSuffix: true },
  { source: "여자", target: "녀자" },
  { source: "노동", target: "로동", allowVerbalSuffix: true },
  { source: "노인", target: "로인" },
  { source: "이유", target: "리유" },
  { source: "이해", target: "리해", allowVerbalSuffix: true },
  { source: "여행", target: "려행", allowVerbalSuffix: true },
  { source: "유행", target: "류행", allowVerbalSuffix: true },
];

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface BatchimParticlePair {
  /** Form used after a syllable WITH a final consonant (받침). */
  readonly consonant: string;
  /** Form used after an open syllable WITHOUT a final consonant. */
  readonly vowel: string;
  /** True for `으로`/`로` family where `ㄹ` 받침 behaves like an open syllable (`로`). */
  readonly rieulUsesVowel?: boolean;
  /** When true, keep `consonant` form even after an open syllable (e.g. `이다` in Munhwaŏ). */
  readonly preserveConsonantForm?: boolean;
}

const BATCHIM_PARTICLES: readonly BatchimParticlePair[] = [
  { consonant: "으로부터", vowel: "로부터", rieulUsesVowel: true },
  { consonant: "으로는", vowel: "로는", rieulUsesVowel: true },
  { consonant: "으로도", vowel: "로도", rieulUsesVowel: true },
  { consonant: "으로서", vowel: "로서", rieulUsesVowel: true },
  { consonant: "으로써", vowel: "로써", rieulUsesVowel: true },
  { consonant: "으로", vowel: "로", rieulUsesVowel: true },
  { consonant: "이든지", vowel: "든지" },
  { consonant: "이라서", vowel: "라서" },
  { consonant: "이라고", vowel: "라고" },
  { consonant: "이라는", vowel: "라는" },
  { consonant: "이라면", vowel: "라면" },
  { consonant: "이에요", vowel: "예요" },
  { consonant: "이네요", vowel: "네요" },
  { consonant: "이나마", vowel: "나마" },
  { consonant: "이랑", vowel: "랑" },
  { consonant: "이나", vowel: "나" },
  { consonant: "이든", vowel: "든" },
  { consonant: "이란", vowel: "란" },
  { consonant: "이야", vowel: "야" },
  { consonant: "이요", vowel: "요" },
  { consonant: "이죠", vowel: "죠" },
  { consonant: "이네", vowel: "네" },
  { consonant: "이다", vowel: "다", preserveConsonantForm: true },
  { consonant: "아", vowel: "야" },
  { consonant: "은", vowel: "는" },
  { consonant: "이", vowel: "가" },
  { consonant: "을", vowel: "를" },
  { consonant: "과", vowel: "와" },
];

const INVARIANT_PARTICLES: readonly string[] = [
  "들에게서",
  "들한테서",
  "들로부터",
  "들에게",
  "들한테",
  "들에서",
  "들로서",
  "들로써",
  "들로는",
  "들로도",
  "들까지",
  "들부터",
  "들처럼",
  "들같이",
  "들보다",
  "들밖에",
  "들마다",
  "들조차",
  "들마저",
  "에게서는",
  "에게서도",
  "한테서는",
  "한테서도",
  "에서부터",
  "에서까지",
  "에게서",
  "에게로",
  "에게는",
  "에게도",
  "한테서",
  "한테는",
  "한테도",
  "께서는",
  "께서도",
  "에서는",
  "에서도",
  "까지는",
  "까지도",
  "부터는",
  "부터도",
  "마저도",
  "조차도",
  "밖에는",
  "보다는",
  "보다도",
  "만으로",
  "뿐이다",
  "입니다",
  "입니까",
  "인가요",
  "들은",
  "들이",
  "들을",
  "들과",
  "들로",
  "들에",
  "들의",
  "들도",
  "들만",
  "에게",
  "한테",
  "께서",
  "에서",
  "에는",
  "에도",
  "만은",
  "만이",
  "만을",
  "만도",
  "까지",
  "부터",
  "마저",
  "조차",
  "밖에",
  "처럼",
  "같이",
  "보다",
  "마다",
  "인가",
  "인지",
  "인데",
  "님께",
  "님은",
  "님이",
  "님을",
  "님과",
  "님도",
  "님의",
  "께는",
  "께도",
  "들",
  "에",
  "의",
  "도",
  "만",
  "께",
  "뿐",
  "님",
  "인",
];

const VERBAL_SUFFIX_STARTERS = new Set([
  "하",
  "해",
  "했",
  "합",
  "할",
  "한",
  "함",
  "되",
  "돼",
  "됐",
  "됩",
  "된",
  "될",
  "됨",
  "중",
]);

const WORD_CHAR_RE = /[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9_]/;
const HANGUL_SYLLABLE_RE = /[가-힣]/;
const BACKTICK_RE = /(?<!\\)`+/g;
const LEADING_COMMAND_RE = /^\/[^\s]*/;
const URL_START_RE = /https?:\/\//g;
const URL_STOP_CHAR_RE = /[\s<>[\]{}"'「」『』《》、。！？]/;
const URL_TRAILING_PUNCT_RE = /[.,!?;:]/;
// Keep opener boundaries aligned with mentions.ts and composerSuggestions.ts (including full-width （).
const MENTION_RE =
  /(?:^|[\s([{<（「『"'。、])(@[^\s@.,!?<>()[\]{}（）「」『』、。！？"'。、]+(?:@[^\s@.,!?<>()[\]{}（）「」『』、。！？"'。、]+)?)/gu;
const CHANNEL_RE = /(?:^|[\s([{（「『])(#[^\s#.,!?<>()[\]{}（）「」『』、。！？]+)/gu;
const MFM_HEAD_RE = /\$\[[^\s\]]+/g;
const RIEUL_JONGSEONG = 8;

const SORTED_RULES: readonly MunhwaoRule[] = [...MUNHWAO_RULES].sort(
  (a, b) => b.source.length - a.source.length,
);

const RULE_MAP = new Map<string, MunhwaoRule>(SORTED_RULES.map((rule) => [rule.source, rule]));

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SOURCE_PATTERN = new RegExp(
  SORTED_RULES.map((rule) => escapeRegExp(rule.source)).join("|"),
  "g",
);

function lastJongseong(word: string): number {
  const code = word.charCodeAt(word.length - 1);
  if (code < 0xac00 || code > 0xd7a3) return -1;
  return (code - 0xac00) % 28;
}

function usesConsonantForm(jong: number, rieulUsesVowel: boolean): boolean {
  if (jong <= 0) return false;
  if (rieulUsesVowel && jong === RIEUL_JONGSEONG) return false;
  return true;
}

function isWordBoundary(text: string, index: number, finalize: boolean): boolean {
  if (index >= text.length) return finalize;
  return !WORD_CHAR_RE.test(text[index]!);
}

/** Scan URLs while keeping balanced half-width `()` and full-width `（）` parentheses in paths. */
function collectUrlRanges(text: string, ranges: TextRange[]): void {
  for (const match of text.matchAll(URL_START_RE)) {
    const start = match.index;
    let end = start + match[0].length;
    let asciiParenDepth = 0;
    let fullwidthParenDepth = 0;
    while (end < text.length) {
      const ch = text[end]!;
      if (URL_STOP_CHAR_RE.test(ch)) break;
      if (ch === "(") {
        asciiParenDepth++;
        end++;
        continue;
      }
      if (ch === ")") {
        if (asciiParenDepth === 0) break;
        asciiParenDepth--;
        end++;
        continue;
      }
      if (ch === "（") {
        fullwidthParenDepth++;
        end++;
        continue;
      }
      if (ch === "）") {
        if (fullwidthParenDepth === 0) break;
        fullwidthParenDepth--;
        end++;
        continue;
      }
      end++;
    }
    while (end > start + match[0].length && URL_TRAILING_PUNCT_RE.test(text[end - 1]!)) {
      end--;
    }
    if (end > start + match[0].length) {
      ranges.push({ start, end });
    }
  }
}

/** Collect spans (code, URLs, mentions, channels, commands, MFM heads) to leave untouched. */
function collectProtectedRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];

  // 1. Fenced code blocks and inline code spans (matching suggestionContext.ts backtick rules)
  let delimiter = 0;
  let codeStart = -1;
  for (const match of text.matchAll(BACKTICK_RE)) {
    const pos = match.index;
    const len = match[0].length;
    if (!delimiter) {
      delimiter = len;
      codeStart = pos;
    } else if (len === delimiter || (delimiter >= 3 && len >= delimiter)) {
      ranges.push({ start: codeStart, end: pos + len });
      delimiter = 0;
      codeStart = -1;
    }
  }
  if (delimiter && codeStart >= 0) {
    ranges.push({ start: codeStart, end: text.length });
  }

  // 2. Leading slash command token (`/command`)
  const commandMatch = LEADING_COMMAND_RE.exec(text);
  if (commandMatch) {
    ranges.push({ start: 0, end: commandMatch[0].length });
  }

  // 3. URLs (preserving balanced parentheses such as /wiki/문서(서버))
  collectUrlRanges(text, ranges);

  // 4. Mentions (`@user` / `@user@host`) and channel references (`#channel`)
  for (const match of text.matchAll(MENTION_RE)) {
    const token = match[1]!;
    const tokenStart = match.index + match[0].length - token.length;
    ranges.push({ start: tokenStart, end: tokenStart + token.length });
  }
  for (const match of text.matchAll(CHANNEL_RE)) {
    const token = match[1]!;
    const tokenStart = match.index + match[0].length - token.length;
    ranges.push({ start: tokenStart, end: tokenStart + token.length });
  }

  // 5. MFM function openers (`$[tada`, `$[x2`, etc.)
  for (const match of text.matchAll(MFM_HEAD_RE)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  if (ranges.length <= 1) return ranges;

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = ranges[i]!;
    if (curr.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, curr.end) };
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function isProtected(ranges: readonly TextRange[], start: number, end: number): boolean {
  for (const range of ranges) {
    if (range.start >= end) break;
    if (range.end > start) return true;
  }
  return false;
}

interface SuffixMatch {
  readonly rawLength: number;
  readonly replacement: string;
}

function matchSuffix(
  text: string,
  afterIndex: number,
  rule: MunhwaoRule,
  finalize: boolean,
): SuffixMatch | null {
  // Bare word followed directly by a boundary (whitespace, punctuation, emoji, or EOS on finalize)
  if (isWordBoundary(text, afterIndex, finalize)) {
    return { rawLength: 0, replacement: "" };
  }

  const sourceJong = lastJongseong(rule.source);
  const targetJong = lastJongseong(rule.target);

  // 1. Batchim-sensitive Korean particles (only accepted if compatible with source 받침)
  for (const pair of BATCHIM_PARTICLES) {
    const rieulUsesVowel = pair.rieulUsesVowel ?? false;
    const sourceExpectsConsonant = usesConsonantForm(sourceJong, rieulUsesVowel);
    const expectedRaw = sourceExpectsConsonant ? pair.consonant : pair.vowel;
    if (
      text.startsWith(expectedRaw, afterIndex) &&
      isWordBoundary(text, afterIndex + expectedRaw.length, finalize)
    ) {
      const targetUsesConsonant = usesConsonantForm(targetJong, rieulUsesVowel);
      const nextParticle =
        pair.preserveConsonantForm && sourceExpectsConsonant
          ? pair.consonant
          : targetUsesConsonant
            ? pair.consonant
            : pair.vowel;
      return { rawLength: expectedRaw.length, replacement: nextParticle };
    }
  }

  // 2. Invariant Korean particles / plural markers
  for (const particle of INVARIANT_PARTICLES) {
    if (
      text.startsWith(particle, afterIndex) &&
      isWordBoundary(text, afterIndex + particle.length, finalize)
    ) {
      return { rawLength: particle.length, replacement: particle };
    }
  }

  // 3. Verbal/adjectival suffix for Sino-Korean verbal nouns (e.g. 연결하다, 다운로드했습니다)
  if (rule.allowVerbalSuffix && afterIndex < text.length) {
    const starter = text[afterIndex]!;
    if (VERBAL_SUFFIX_STARTERS.has(starter)) {
      let end = afterIndex + 1;
      while (end < text.length && HANGUL_SYLLABLE_RE.test(text[end]!)) {
        end++;
      }
      if (isWordBoundary(text, end, finalize)) {
        return { rawLength: end - afterIndex, replacement: text.slice(afterIndex, end) };
      }
    }
  }

  return null;
}

/**
 * Replace South Korean terms and orthography in `text` with North Korean Munhwaŏ equivalents,
 * automatically adjusting following Korean particles (은/는, 이/가, 을/를, 과/와, 으로/로, etc.)
 * and updating `caret` to stay aligned with the user's cursor.
 */
export function applyMunhwaoFilter(
  text: string,
  caret = text.length,
  options: MunhwaoFilterOptions = {},
): MunhwaoFilterResult {
  if (!text) {
    return { value: text, caret, replacements: [] };
  }

  const finalize = options.finalize ?? false;
  const maxLength = options.maxLength;
  const ignoredSources = options.ignoredSources;
  const protectedRanges = collectProtectedRanges(text);
  const replacements: MunhwaoReplacement[] = [];

  let result = "";
  let cursor = 0;
  let nextCaret = caret;
  let currentCodePoints = maxLength !== undefined ? Array.from(text).length : 0;

  SOURCE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SOURCE_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const rawSource = match[0];
    const sourceEnd = start + rawSource.length;

    if (start < cursor) continue;
    if (start > 0 && WORD_CHAR_RE.test(text[start - 1]!)) continue;
    if (isProtected(protectedRanges, start, sourceEnd)) continue;

    const rule = RULE_MAP.get(rawSource);
    if (!rule) continue;
    if (ignoredSources?.has(rule.source)) continue;

    const suffix = matchSuffix(text, sourceEnd, rule, finalize);
    if (!suffix) continue;

    const totalEnd = sourceEnd + suffix.rawLength;
    if (isProtected(protectedRanges, start, totalEnd)) continue;

    const replacementText = rule.target + suffix.replacement;
    if (maxLength !== undefined) {
      const codePointDelta =
        Array.from(replacementText).length - Array.from(text.slice(start, totalEnd)).length;
      if (codePointDelta > 0 && currentCodePoints + codePointDelta > maxLength) {
        continue;
      }
      currentCodePoints += codePointDelta;
    }

    result += text.slice(cursor, start);
    const outIndex = result.length;
    result += replacementText;

    const originalLen = totalEnd - start;
    const delta = replacementText.length - originalLen;
    if (caret >= totalEnd) {
      nextCaret += delta;
    } else if (caret > start) {
      nextCaret = outIndex + replacementText.length;
    }

    const rawSuffix = text.slice(sourceEnd, totalEnd);
    const suffixChanged = rawSuffix !== suffix.replacement;
    replacements.push({
      source: rule.source,
      target: rule.target,
      notice: rule.notice ?? "default",
      index: outIndex,
      rawStart: start,
      rawEnd: suffixChanged ? totalEnd : sourceEnd,
      end: outIndex + (suffixChanged ? replacementText.length : rule.target.length),
    });

    cursor = totalEnd;
    SOURCE_PATTERN.lastIndex = totalEnd;
  }

  if (replacements.length === 0) {
    return { value: text, caret, replacements };
  }

  result += text.slice(cursor);
  const clampedCaret = Math.max(0, Math.min(result.length, nextCaret));
  return { value: result, caret: clampedCaret, replacements };
}

/** Format deduplicated `source → target` pairs for toast feedback. */
export function formatMunhwaoPairs(
  replacements: readonly MunhwaoReplacement[],
  maxPairs = 3,
): string {
  const seen = new Set<string>();
  const pairs: string[] = [];
  for (const item of replacements) {
    const key = `${item.source}→${item.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push(`${item.source} → ${item.target}`);
  }
  if (pairs.length <= maxPairs) return pairs.join(", ");
  return `${pairs.slice(0, maxPairs).join(", ")} (+${pairs.length - maxPairs})`;
}

export interface MunhwaoUndoState {
  readonly lastText: string;
  readonly start: number;
  readonly end: number;
  readonly rawSegment: string;
  readonly convertedSegment: string;
}

/**
 * Create an exact tracked span covering the full replaced token range from `replacements`
 * (including length-shrinking conversions like `페이지 → 페지` or `오류 → 오유`).
 */
export function createMunhwaoUndoState(
  previousValue: string,
  convertedValue: string,
  replacements?: readonly MunhwaoReplacement[],
): MunhwaoUndoState | null {
  if (previousValue === convertedValue) return null;
  if (replacements && replacements.length > 0) {
    const first = replacements[0]!;
    const last = replacements[replacements.length - 1]!;
    const rawSegment = previousValue.slice(first.rawStart, last.rawEnd);
    const convertedSegment = convertedValue.slice(first.index, last.end);
    if (!convertedSegment) return null;
    return {
      lastText: convertedValue,
      start: first.index,
      end: last.end,
      rawSegment,
      convertedSegment,
    };
  }

  let prefixLen = 0;
  const minLen = Math.min(previousValue.length, convertedValue.length);
  while (prefixLen < minLen && previousValue[prefixLen] === convertedValue[prefixLen]) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    previousValue[previousValue.length - 1 - suffixLen] ===
      convertedValue[convertedValue.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const end = convertedValue.length - suffixLen;
  const rawSegment = previousValue.slice(prefixLen, previousValue.length - suffixLen);
  const convertedSegment = convertedValue.slice(prefixLen, end);
  if (!convertedSegment) return null;
  return {
    lastText: convertedValue,
    start: prefixLen,
    end,
    rawSegment,
    convertedSegment,
  };
}

function shiftSpanForEdit(
  start: number,
  end: number,
  editStart: number,
  prevEditEnd: number,
  nextEditEnd: number,
): { start: number; end: number } | null {
  if (editStart >= end) {
    return { start, end };
  }
  if (prevEditEnd <= start) {
    const delta = nextEditEnd - prevEditEnd;
    return { start: start + delta, end: end + delta };
  }
  return null;
}

/**
 * Update a tracked Undo span across an edit from `state.lastText` to `nextText`.
 * Computes BOTH the left-biased and right-biased minimal edits and only keeps the span
 * when both agree unambiguously and neither overlaps the converted range.
 */
export function trackMunhwaoUndoState(
  state: MunhwaoUndoState,
  nextText: string,
): MunhwaoUndoState | null {
  const prevText = state.lastText;
  if (nextText === prevText) return state;

  const minLen = Math.min(prevText.length, nextText.length);

  // Left-biased minimal edit (maximize common prefix first)
  let leftPrefix = 0;
  while (leftPrefix < minLen && prevText[leftPrefix] === nextText[leftPrefix]) {
    leftPrefix++;
  }
  let leftSuffix = 0;
  while (
    leftSuffix < minLen - leftPrefix &&
    prevText[prevText.length - 1 - leftSuffix] === nextText[nextText.length - 1 - leftSuffix]
  ) {
    leftSuffix++;
  }
  const leftShifted = shiftSpanForEdit(
    state.start,
    state.end,
    leftPrefix,
    prevText.length - leftSuffix,
    nextText.length - leftSuffix,
  );
  if (!leftShifted) return null;

  // Right-biased minimal edit (maximize common suffix first)
  let rightSuffix = 0;
  while (
    rightSuffix < minLen &&
    prevText[prevText.length - 1 - rightSuffix] === nextText[nextText.length - 1 - rightSuffix]
  ) {
    rightSuffix++;
  }
  let rightPrefix = 0;
  while (rightPrefix < minLen - rightSuffix && prevText[rightPrefix] === nextText[rightPrefix]) {
    rightPrefix++;
  }
  const rightShifted = shiftSpanForEdit(
    state.start,
    state.end,
    rightPrefix,
    prevText.length - rightSuffix,
    nextText.length - rightSuffix,
  );
  if (!rightShifted) return null;

  if (leftShifted.start !== rightShifted.start || leftShifted.end !== rightShifted.end) {
    return null;
  }

  const { start: nextStart, end: nextEnd } = leftShifted;
  if (nextStart < 0 || nextEnd > nextText.length) return null;
  if (nextText.slice(nextStart, nextEnd) !== state.convertedSegment) return null;

  return {
    ...state,
    lastText: nextText,
    start: nextStart,
    end: nextEnd,
  };
}

/** Apply a tracked Undo span to `currentValue`, returning `null` if no longer valid. */
export function applyMunhwaoUndoState(
  state: MunhwaoUndoState,
  currentValue: string,
): string | null {
  const tracked = trackMunhwaoUndoState(state, currentValue);
  if (!tracked) return null;
  return (
    currentValue.slice(0, tracked.start) + tracked.rawSegment + currentValue.slice(tracked.end)
  );
}
