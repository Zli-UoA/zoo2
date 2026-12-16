// Shared by the locale tests and the lightweight CI validation.
const languageIndependentKeys = new Set([
  "onboarding.progress", // The step counter is an interpolation-only numeric layout.
  "catchUp.progress", // Page positions are an interpolation-only numeric layout.
  "channels.descriptionCounter",
  "auth.errorWithCode",
  "reactions.chip",
  "reactions.kitchen",
  "bubbleChat.title",
  "bubbleChat.navTitle",
  "home.title", // The navigation name is explicitly Home in Japanese too.
  "labs.tab", // The settings tab keeps the feature program's name "Labs" in every locale (#618).
  "reactions.tabKitchen",
  "webhooks.url",
  "dms.moreNames",
  "appConsole.events.websocket", // Protocol and Slack field names stay untranslated.
  "appConsole.events.requestUrl",
  "messages.typingSeparator", // Korean also separates names with a comma and a space.
  "e2ee.deviceName.withOs", // Korean also writes the OS in half-width parentheses.
  // Android's revocation notes: Korean uses the same half-width colon, comma and parentheses as English.
  "android.encryption.revocation.noteLine",
  "android.encryption.revocation.reasonSeparator",
  "android.encryption.revocation.deviceLine",
  "layout.paneWidthPx",
]);

export function englishCopyKeys(
  english: Record<string, string>,
  target: Record<string, string>,
): string[] {
  return Object.entries(target)
    .filter(([key, value]) => value === english[key] && !languageIndependentKeys.has(key))
    .map(([key]) => key);
}

export function translationVariables(value: string): string[] | null {
  // Android substitutes the exact {{name}} token in shared dictionaries.
  const interpolation = /{{(\w+)}}/g;
  if (/{{|}}/.test(value.replace(interpolation, ""))) return null;
  return [...new Set([...value.matchAll(interpolation)].map(([, name]) => name!))].sort();
}

interface KoKpRule {
  readonly pattern: RegExp;
  readonly suggestion: string;
}

/**
 * Guards ko-KP (조선말·문화어) translations against accidental South Korean orthography,
 * speech-level drift, and IT terminology regressions (based on 조선말규범집 and the
 * Ministry of Unification South-North IT/language comparison dictionaries).
 */
const KO_KP_FORBIDDEN_RULES: readonly KoKpRule[] = [
  // Orthography (조선말규범집)
  { pattern: /폐/, suggestion: "use 페 (e.g. 페기)" },
  {
    pattern: /되었|되어|됐|바뀌었|바뀌어|이어야|이었다/,
    suggestion: "use -여/-였 forms (되여/되였다/바뀌였다/이여야)",
  },
  {
    pattern: /(?:하세요|해요|돼요|나요|할까요|볼까요|세요)(?:[.?!]|\s|$)/,
    suggestion: "use 합쇼체 (하십시오/합니다/하겠습니까)",
  },
  { pattern: /[「」“”‘’"']/, suggestion: "use 《 》 quotes" },
  {
    pattern: /(?:연결|연동|연락|연합|연속|이력|유출|나침반|날짜|숫자|오류|깃발)/,
    suggestion:
      "apply North Korean initial ㄹ/ㄴ or spelling (련결/련동/련락/련합/련속/리력/류출/라침반/날자/수자/오유/기발)",
  },
  {
    pattern: /(?:^|[^가-힣])(?:이용|이해|양호)/,
    suggestion: "apply North Korean initial ㄹ (리용/리해/량호)",
  },
  // IT / UI terminology (통일부 남북한 IT용어비교)
  { pattern: /채널/, suggestion: "use 통로" },
  { pattern: /메시지|메쎄지/, suggestion: "use 통보문" },
  { pattern: /서버/, suggestion: "use 봉사기" },
  { pattern: /파일/, suggestion: "use 화일" },
  { pattern: /브라우저/, suggestion: "use 열람기" },
  { pattern: /페이지/, suggestion: "use 페지" },
  { pattern: /이모지/, suggestion: "use 그림글자" },
  { pattern: /스레드/, suggestion: "use 타래" },
  { pattern: /멤버|구성원/, suggestion: "use 성원" },
  { pattern: /(?<!숨)(?<!옮)(?<!넘)(?<!보)(?<!당)(?<!열)(?<!닫)기기/, suggestion: "use 장치" },
  { pattern: /백업/, suggestion: "use 여벌/여벌보관" },
  { pattern: /프로그램/, suggestion: "use 프로그람" },
  { pattern: /폴더/, suggestion: "use 등록부" },
  { pattern: /메뉴/, suggestion: "use 차림표" },
  { pattern: /버튼/, suggestion: "use 단추" },
  { pattern: /스피커/, suggestion: "use 확성기" },
  { pattern: /마이크/, suggestion: "use 미크로폰" },
  { pattern: /카메라/, suggestion: "use 촬영기" },
  { pattern: /스캔/, suggestion: "use 읽기" },
  { pattern: /네트워크/, suggestion: "use 통신망/망" },
  { pattern: /도메인/, suggestion: "use 령역" },
  { pattern: /오프라인/, suggestion: "use 비직결" },
  { pattern: /비밀번호/, suggestion: "use 통과암호" },
  { pattern: /다운로드|내려받/, suggestion: "use 내리적재" },
  { pattern: /업로드/, suggestion: "use 올리적재" },
  { pattern: /아이콘/, suggestion: "use 그림기호" },
  { pattern: /링크/, suggestion: "use 련결/주소" },
  { pattern: /서비스/, suggestion: "use 봉사" },
  { pattern: /이미지/, suggestion: "use 화상" },
  { pattern: /음소거/, suggestion: "use 소리끄기" },
  { pattern: /동아리/, suggestion: "use 소조" },
  { pattern: /로봇/, suggestion: "use 로보트" },
  { pattern: /멘션/, suggestion: "use 언급" },
  { pattern: /새로\s*고침/, suggestion: "use 갱신/다시 읽기" },
  { pattern: /버전/, suggestion: "use 판본/판" },
  { pattern: /캐시/, suggestion: "use 림시기억" },
  { pattern: /답글|답장|답변/, suggestion: "use 회답" },
  { pattern: /참여/, suggestion: "use 참가" },
  { pattern: /(?:^|[^가-힣])웹/, suggestion: "use 웨브" },
  { pattern: /(?:^|[^가-힣])앱/, suggestion: "use 응용프로그람/App" },
  { pattern: /데스크톱/, suggestion: "use 탁상용" },
  { pattern: /클라이언트/, suggestion: "use 의뢰기" },
  { pattern: /팝업/, suggestion: "use 돌출창" },
  { pattern: /메모리/, suggestion: "use 기억장치" },
];

const KO_KP_PARTICLE_NOUNS = [
  "통로",
  "통보문",
  "직접통보문",
  "봉사기",
  "열람기",
  "화일",
  "첨부화일",
  "등록부",
  "성원",
  "장치",
  "열쇠",
  "복구열쇠",
  "암호열쇠",
  "여벌",
  "페기",
  "타래",
  "회답",
  "그림글자",
  "그림기호",
  "단추",
  "차림표",
  "미크로폰",
  "확성기",
  "프로그람",
  "응용프로그람",
  "페지",
  "령역",
  "의뢰기",
  "알림",
  "언급",
  "촬영기",
  "통과암호",
  "로보트",
] as const;

function hangulJongseong(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 : -1;
}

const KO_KP_PARTICLE_RULES = KO_KP_PARTICLE_NOUNS.map((noun) => {
  const jong = hangulJongseong(noun[noun.length - 1]!);
  const pattern =
    jong === 0
      ? new RegExp(`(?:^|[^가-힣])${noun}(은|을|과|으로|이)(?=$|[^가-힣])`, "g")
      : new RegExp(
          `(?:^|[^가-힣])${noun}(${jong === 8 ? "는|를|와|으로|가" : "는|를|와|로|가"})(?=$|[^가-힣])`,
          "g",
        );
  const kind = jong === 0 ? "vowel-ending" : "consonant-ending";
  return { noun, pattern, kind };
});

/** Count-noun suffixes that do not collide with verb -ㄹ endings (e.g. 화일, 첨부화일, 글, 공개글). */
const COMPOUND_COUNT_NOUN_SUFFIXES = ["화일", "파일", "글"] as const;

/** Exact 1-syllable count nouns ending in ㄹ (matched strictly so verbs like 떠날/보낼 are never exempted). */
const EXACT_COUNT_NOUNS = new Set(["줄", "열", "셀", "칸", "달", "날"]);

/** Predicates after " 수(도|가|는|만|밖에)" that mark the bound noun 수 ("can / cannot"). */
const ABILITY_AFTER_SU_RE = /^(?:있|없)/;

function spacedBoundSuViolations(key: string, value: string): string[] {
  const violations: string[] = [];
  for (const match of value.matchAll(/([가-힣]+) 수(도|가|는|만|밖에)?(?=\s|[.,!?]|$)/g)) {
    const word = match[1]!;
    const particle = match[2] ?? "";
    if (hangulJongseong(word[word.length - 1]!) !== 8) continue;
    if (COMPOUND_COUNT_NOUN_SUFFIXES.some((suffix) => word.endsWith(suffix))) continue;
    const afterSu = value.slice(match.index + match[0].length).trimStart();
    if (EXACT_COUNT_NOUNS.has(word) && !ABILITY_AFTER_SU_RE.test(afterSu)) continue;
    violations.push(
      `${key}: "${word} 수${particle}" — attach 의존명사 수 (e.g. ${word}수${particle})`,
    );
  }
  return violations;
}

function particleViolations(key: string, value: string): string[] {
  const violations: string[] = [];
  for (const { noun, pattern, kind } of KO_KP_PARTICLE_RULES) {
    for (const m of value.matchAll(pattern)) {
      violations.push(`${key}: wrong particle "${noun}${m[1]}" (${kind} noun)`);
    }
  }
  return violations;
}

export function koKpPolicyViolations(target: Record<string, string>): string[] {
  const violations: string[] = [];
  for (const [key, value] of Object.entries(target)) {
    for (const rule of KO_KP_FORBIDDEN_RULES) {
      const match = rule.pattern.exec(value);
      if (match) {
        violations.push(`${key}: "${match[0].trim()}" — ${rule.suggestion}`);
      }
    }
    violations.push(...spacedBoundSuViolations(key, value));
    violations.push(...particleViolations(key, value));
  }
  return violations;
}
