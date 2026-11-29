export type MunhwaoNoticeKind = "default" | "oppa";

export interface MunhwaoRule {
  readonly source: string;
  readonly target: string;
  /** Special toast notice kind (e.g. iconic North Korean smartphone warning for "오빠"). */
  readonly notice?: MunhwaoNoticeKind;
  /** Allow Sino-Korean verbal/adjectival stems (하다 / 되다 / 중) immediately after the term. */
  readonly allowVerbalSuffix?: boolean;
  /**
   * Allow matching inside concatenated or compound words (e.g. `통보문메시지`, `첨부파일`,
   * `딸기아이스크림`, `오빠오빠`) once the enclosing token has reached a boundary.
   * Keep false for short/homograph-prone words like `전구`, `마이크`, `버스`, `여자`.
   */
  readonly matchInsideCompound?: boolean;
  /**
   * When true alongside `matchInsideCompound`, still require a word boundary on the left
   * (e.g. `이미지` allows `이미지파일` while avoiding glued prose like `그이미지쳤어`).
   */
  readonly requireLeftBoundary?: boolean;
  /** Preceding prefixes that exempt this rule anywhere inside a token (e.g. `친` -> `친오빠`, `내친오빠`). */
  readonly blockedLeftPrefixes?: readonly string[];
  /**
   * Preceding prefixes that exempt this rule only when the prefix starts a token
   * (e.g. `인`/`컨`/`다이` before `버전` protects `인버전`/`컨버전`/`다이버전스` while still
   * converting `온라인버전`/`에어컨버전`).
   */
  readonly blockedLeftWordPrefixes?: readonly string[];
  /** Following prefixes that exempt this rule from matching (e.g. `럿` after `파일` -> `파일럿`). */
  readonly blockedRightPrefixes?: readonly string[];
  /**
   * Pairs of `[left, right]` strings that exempt this rule only when both immediately surround it
   * (e.g. `["컨", "티브"]` around `서버` protects `컨서버티브`/`네오컨서버티브` while still
   * converting `비컨서버`, `비컨서버토큰`, and `비컨서버티켓`).
   */
  readonly blockedCircumfixes?: readonly (readonly [string, string])[];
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
  {
    source: "오빠",
    target: "동지",
    notice: "oppa",
    matchInsideCompound: true,
    blockedLeftPrefixes: ["친", "큰", "작은", "사촌"],
  },
  { source: "자기야", target: "동지", matchInsideCompound: true, requireLeftBoundary: true },
  { source: "여자친구", target: "녀자동무", matchInsideCompound: true },
  { source: "남자친구", target: "남자동무", matchInsideCompound: true },
  { source: "남친", target: "남자동무", matchInsideCompound: true },
  { source: "여친", target: "녀자동무", matchInsideCompound: true },
  { source: "여학생", target: "녀학생", matchInsideCompound: true },
  { source: "여동생", target: "녀동생", matchInsideCompound: true },
  { source: "여직원", target: "녀직원", matchInsideCompound: true },
  { source: "여자아이", target: "녀자아이", matchInsideCompound: true },
  { source: "여성", target: "녀성" },
  { source: "아이스크림", target: "얼음보숭이", matchInsideCompound: true },
  { source: "도넛", target: "가락지빵", matchInsideCompound: true },
  { source: "주스", target: "과일단물", matchInsideCompound: true, blockedLeftPrefixes: ["우"] },
  { source: "햄버거", target: "고기겹빵", matchInsideCompound: true },
  { source: "케이크", target: "단설기", matchInsideCompound: true },
  { source: "초콜릿", target: "쵸콜레트", matchInsideCompound: true },
  { source: "요구르트", target: "젖산유", matchInsideCompound: true },
  { source: "스파게티", target: "스빠게띠", matchInsideCompound: true },
  { source: "소시지", target: "고기순대", matchInsideCompound: true },
  { source: "토마토", target: "도마도", matchInsideCompound: true },
  { source: "어묵", target: "고기떡", matchInsideCompound: true },
  { source: "양파", target: "둥글파" },
  { source: "도시락", target: "곽밥", matchInsideCompound: true },
  { source: "옥수수", target: "강냉이", matchInsideCompound: true },
  { source: "핸드폰", target: "손전화기", matchInsideCompound: true },
  { source: "휴대폰", target: "손전화기", matchInsideCompound: true },
  { source: "스마트폰", target: "지능전화", matchInsideCompound: true },
  { source: "화장실", target: "위생실", matchInsideCompound: true },
  { source: "동아리", target: "소조", matchInsideCompound: true },
  { source: "펭귄", target: "펭긴새", matchInsideCompound: true },
  { source: "압정", target: "납작못" },
  { source: "전구", target: "전기알" },
  { source: "스패너", target: "나사틀개", matchInsideCompound: true },
  { source: "헤드폰", target: "머리수화기", matchInsideCompound: true },
  { source: "로봇", target: "로보트", matchInsideCompound: true },
  { source: "로켓", target: "로케트", matchInsideCompound: true },
  { source: "나침반", target: "라침반", matchInsideCompound: true },
  { source: "노크", target: "손기척", allowVerbalSuffix: true },
  { source: "원피스", target: "달린옷", matchInsideCompound: true },
  { source: "선글라스", target: "검은빛보안경", matchInsideCompound: true },
  { source: "핸드백", target: "손가방", matchInsideCompound: true },
  { source: "넥타이", target: "서양댕기", matchInsideCompound: true },
  { source: "파마", target: "볶음머리" },
  { source: "샴푸", target: "머리물비누", matchInsideCompound: true },
  { source: "칫솔", target: "이솔", matchInsideCompound: true },
  { source: "화장품", target: "화장료", matchInsideCompound: true },
  { source: "버스", target: "뻐스" },
  { source: "택시", target: "택씨" },
  { source: "에스컬레이터", target: "계단승강기", matchInsideCompound: true },
  { source: "신호등", target: "신호등불" },
  { source: "횡단보도", target: "건늠길", matchInsideCompound: true },
  { source: "주차장", target: "차마당", matchInsideCompound: true },
  { source: "전자레인지", target: "전자가마", matchInsideCompound: true },
  { source: "에어컨", target: "자동랭풍장치", matchInsideCompound: true },
  { source: "라디오", target: "라지오", matchInsideCompound: true },
  { source: "헬리콥터", target: "직승기", matchInsideCompound: true },
  { source: "볼펜", target: "원주필", matchInsideCompound: true },
  { source: "영수증", target: "령수증", matchInsideCompound: true },
  { source: "농구", target: "롱구" },
  { source: "스케이트", target: "스케트", matchInsideCompound: true },
  { source: "코너킥", target: "모서리공", matchInsideCompound: true },
  { source: "골키퍼", target: "문지기", matchInsideCompound: true },
  { source: "오프사이드", target: "공격어김", matchInsideCompound: true },
  { source: "홈런", target: "본진치기", matchInsideCompound: true },

  // IT & chat terminology aligned with Ministry of Unification IT dictionary and ko-KP.json
  { source: "컴퓨터", target: "콤퓨터", matchInsideCompound: true },
  { source: "프로그램", target: "프로그람", matchInsideCompound: true },
  { source: "소프트웨어", target: "쏘프트웨어", matchInsideCompound: true },
  { source: "데이터베이스", target: "자료묶음체계", matchInsideCompound: true },
  { source: "바이러스", target: "비루스", matchInsideCompound: true },
  {
    source: "서버",
    target: "봉사기",
    matchInsideCompound: true,
    blockedLeftPrefixes: ["옵"],
    blockedCircumfixes: [
      ["컨", "티브"],
      ["컨", "티즘"],
      ["컨", "토리"],
      ["컨", "토와르"],
    ],
  },
  {
    source: "파일",
    target: "화일",
    matchInsideCompound: true,
    blockedLeftPrefixes: ["컴", "프로"],
    blockedRightPrefixes: ["럿"],
  },
  { source: "브라우저", target: "열람기", matchInsideCompound: true },
  { source: "채널", target: "통로", matchInsideCompound: true },
  { source: "메시지", target: "통보문", matchInsideCompound: true },
  { source: "스레드", target: "타래", matchInsideCompound: true },
  { source: "폴더", target: "등록부", matchInsideCompound: true },
  { source: "다운로드", target: "내리적재", allowVerbalSuffix: true, matchInsideCompound: true },
  { source: "업로드", target: "올리적재", allowVerbalSuffix: true, matchInsideCompound: true },
  { source: "비밀번호", target: "통과암호", matchInsideCompound: true },
  { source: "패스워드", target: "통과암호", matchInsideCompound: true },
  { source: "키보드", target: "건반", matchInsideCompound: true },
  { source: "단축키", target: "지름건", matchInsideCompound: true },
  { source: "아이콘", target: "그림기호", matchInsideCompound: true },
  { source: "이모티콘", target: "표정기호", matchInsideCompound: true },
  { source: "이모지", target: "그림글자", matchInsideCompound: true },
  { source: "멘션", target: "언급", allowVerbalSuffix: true },
  { source: "메뉴", target: "차림표", matchInsideCompound: true, blockedRightPrefixes: ["얼"] },
  { source: "캐시", target: "림시기억" },
  { source: "팝업창", target: "돌출창", matchInsideCompound: true },
  { source: "팝업", target: "돌출창" },
  {
    source: "버전",
    target: "판본",
    matchInsideCompound: true,
    blockedLeftPrefixes: ["컨", "다이"],
    blockedLeftWordPrefixes: ["인"],
  },
  { source: "서비스", target: "봉사", matchInsideCompound: true },
  { source: "이미지", target: "화상", matchInsideCompound: true, requireLeftBoundary: true },
  { source: "음소거", target: "소리끄기", allowVerbalSuffix: true, matchInsideCompound: true },
  { source: "새로고침", target: "갱신", allowVerbalSuffix: true, matchInsideCompound: true },
  {
    source: "메모리",
    target: "기억장치",
    matchInsideCompound: true,
    blockedRightPrefixes: ["얼"],
  },
  { source: "도메인", target: "령역", matchInsideCompound: true },
  { source: "답글", target: "회답", matchInsideCompound: true },
  { source: "답장", target: "회답", allowVerbalSuffix: true, matchInsideCompound: true },
  { source: "스팸메일", target: "쓰레기우편", matchInsideCompound: true },
  { source: "스크롤바", target: "흘림띠", matchInsideCompound: true },
  { source: "하이퍼링크", target: "하이퍼련결", matchInsideCompound: true },
  { source: "웹사이트", target: "웨브싸이트", matchInsideCompound: true },
  { source: "홈페이지", target: "홈페지", matchInsideCompound: true },
  { source: "페이지", target: "페지", matchInsideCompound: true },
  { source: "인터넷", target: "인터네트", matchInsideCompound: true },
  { source: "이메일", target: "전자우편", matchInsideCompound: true },
  { source: "오프라인", target: "비직결", matchInsideCompound: true },
  { source: "백업", target: "여벌", matchInsideCompound: true },
  { source: "마이크로폰", target: "미크로폰", matchInsideCompound: true },
  { source: "마이크", target: "미크로폰" },
  { source: "스피커", target: "확성기", matchInsideCompound: true },
  { source: "카메라", target: "촬영기", matchInsideCompound: true },
  { source: "네트워크", target: "통신망", matchInsideCompound: true },
  { source: "클라이언트", target: "의뢰기", matchInsideCompound: true },
  { source: "데스크톱", target: "탁상용", matchInsideCompound: true },
  { source: "버튼", target: "단추", matchInsideCompound: true },

  // Core North Korean orthography & initial-consonant preservation (두음법칙 미적용)
  { source: "날짜", target: "날자", matchInsideCompound: true },
  { source: "숫자", target: "수자", matchInsideCompound: true },
  { source: "깃발", target: "기발", matchInsideCompound: true },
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

type ParticleStackMode = "ro" | "comitative" | "extent" | "quote" | "polite";

interface BatchimParticlePair {
  /** Form used after a syllable WITH a final consonant (받침). */
  readonly consonant: string;
  /** Form used after an open syllable WITHOUT a final consonant. */
  readonly vowel: string;
  /** True for `으로`/`로` family where `ㄹ` 받침 behaves like an open syllable (`로`). */
  readonly rieulUsesVowel?: boolean;
  /** When true, keep `consonant` form even after an open syllable (e.g. `이다` in Munhwaŏ). */
  readonly preserveConsonantForm?: boolean;
  /** Controls which trailing Korean particles can stack after this head particle. */
  readonly stackMode?: ParticleStackMode;
}

const BATCHIM_PARTICLES: readonly BatchimParticlePair[] = [
  { consonant: "으로", vowel: "로", rieulUsesVowel: true, stackMode: "ro" },
  { consonant: "이든지", vowel: "든지", stackMode: "polite" },
  { consonant: "이든가", vowel: "든가", stackMode: "polite" },
  { consonant: "이라든지", vowel: "라든지", stackMode: "polite" },
  { consonant: "이라든가", vowel: "라든가", stackMode: "polite" },
  { consonant: "이야말로", vowel: "야말로" },
  { consonant: "이더라고요", vowel: "더라고요" },
  { consonant: "이잖아", vowel: "잖아", stackMode: "polite" },
  { consonant: "이더라", vowel: "더라", stackMode: "polite" },
  { consonant: "이던데", vowel: "던데", stackMode: "polite" },
  { consonant: "이거든", vowel: "거든", stackMode: "polite" },
  { consonant: "이구나", vowel: "구나" },
  { consonant: "이군요", vowel: "군요" },
  { consonant: "이지요", vowel: "지요" },
  { consonant: "이지만", vowel: "지만", stackMode: "polite" },
  { consonant: "이니까", vowel: "니까", stackMode: "polite" },
  { consonant: "이어서", vowel: "여서", stackMode: "polite" },
  { consonant: "이어도", vowel: "여도", stackMode: "polite" },
  { consonant: "이야지", vowel: "야지", stackMode: "polite" },
  { consonant: "이라서", vowel: "라서", stackMode: "quote" },
  { consonant: "이라고", vowel: "라고", stackMode: "quote" },
  { consonant: "이라는", vowel: "라는" },
  { consonant: "이라면", vowel: "라면", stackMode: "quote" },
  { consonant: "이라도", vowel: "라도", stackMode: "polite" },
  { consonant: "이라야", vowel: "라야", stackMode: "quote" },
  { consonant: "이에요", vowel: "예요" },
  { consonant: "이네요", vowel: "네요" },
  { consonant: "이나마", vowel: "나마", stackMode: "polite" },
  { consonant: "이랑", vowel: "랑", stackMode: "comitative" },
  { consonant: "이면", vowel: "면", stackMode: "quote" },
  { consonant: "이나", vowel: "나", stackMode: "polite" },
  { consonant: "이든", vowel: "든", stackMode: "polite" },
  { consonant: "이란", vowel: "란", stackMode: "polite" },
  { consonant: "이래", vowel: "래", stackMode: "polite" },
  { consonant: "이야", vowel: "야" },
  { consonant: "이요", vowel: "요" },
  { consonant: "이죠", vowel: "죠" },
  { consonant: "이지", vowel: "지" },
  { consonant: "이네", vowel: "네" },
  { consonant: "이다", vowel: "다", preserveConsonantForm: true },
  { consonant: "아", vowel: "야" },
  { consonant: "은", vowel: "는", stackMode: "polite" },
  { consonant: "이", vowel: "가", stackMode: "polite" },
  { consonant: "을", vowel: "를", stackMode: "polite" },
  { consonant: "과", vowel: "와", stackMode: "comitative" },
];

// Conjugated endings that follow the past-tense copula stem (`이었-` / `였-`), longest-first.
const PAST_COPULA_ENDINGS: readonly string[] = [
  "더라고요",
  "습니다",
  "습니까",
  "으니까",
  "는데요",
  "지만요",
  "던데요",
  "잖아요",
  "거든요",
  "을지도",
  "을텐데",
  "는데",
  "지만",
  "으면",
  "잖아",
  "거든",
  "구나",
  "군요",
  "더라",
  "던데",
  "던가",
  "나요",
  "는지",
  "는가",
  "으니",
  "어서",
  "어도",
  "어요",
  "네요",
  "지요",
  "다고",
  "다는",
  "다면",
  "다니",
  "대요",
  "기에",
  "을지",
  "을걸",
  "다",
  "어",
  "던",
  "을",
  "네",
  "지",
  "죠",
  "고",
  "기",
  "음",
  "대",
  "단",
];

// Slot 1 extensions directly following `으로`/`로` (e.g. `으로부터`, `으로까지`, `으로서`, `으로보다`).
const RO_EXTENSIONS: readonly string[] = ["부터", "까지", "보다", "처럼", "같이", "서", "써"];

// Slot 2 restrictive / additive extent particles (e.g. `으로만`, `으로밖에`, `으로조차`, `으로뿐만`).
const STACKED_EXTENT_PARTICLES: readonly string[] = [
  "뿐만",
  "뿐이다",
  "뿐인가",
  "뿐인지",
  "뿐인데",
  "밖에",
  "조차",
  "마저",
  "만",
  "뿐",
];

// Slot 3 particles compatible with any preceding syllable (e.g. `으로든`, `으로든지`, `으로도`, `으로의`).
const STACKED_FINAL_INVARIANT: readonly string[] = ["든지", "든가", "든", "도", "의"];

// Slot 3 particles requiring a preceding final consonant (받침), e.g. `으로만은`, `으로만이라도`, `이랑은`.
const STACKED_FINAL_CONSONANT: readonly string[] = [
  "이야말로",
  "이라든지",
  "이라든가",
  "이라고",
  "이라는",
  "이라면",
  "이라서",
  "이라도",
  "이라야",
  "이나마",
  "이든지",
  "이든가",
  "이든",
  "이나",
  "이란",
  "이야",
  "은",
];

// Slot 3 particles requiring a preceding open syllable (no 받침), e.g. `으로는`, `으로라도`, `으로나마`.
const STACKED_FINAL_VOWEL: readonly string[] = [
  "야말로",
  "라든지",
  "라든가",
  "라고",
  "라는",
  "라면",
  "라서",
  "라도",
  "라야",
  "나마",
  "나",
  "란",
  "야",
  "는",
];

interface InvariantParticleSpec {
  readonly head: string;
  readonly stackMode?: ParticleStackMode;
}

const INVARIANT_PARTICLES: readonly InvariantParticleSpec[] = [
  { head: "들에게서", stackMode: "comitative" },
  { head: "들한테서", stackMode: "comitative" },
  { head: "들로부터", stackMode: "comitative" },
  { head: "들에게", stackMode: "comitative" },
  { head: "들한테", stackMode: "comitative" },
  { head: "들에서", stackMode: "comitative" },
  { head: "들로서", stackMode: "comitative" },
  { head: "들로써", stackMode: "comitative" },
  { head: "들까지", stackMode: "comitative" },
  { head: "들부터", stackMode: "comitative" },
  { head: "들처럼", stackMode: "comitative" },
  { head: "들같이", stackMode: "comitative" },
  { head: "들보다", stackMode: "comitative" },
  { head: "들밖에", stackMode: "extent" },
  { head: "들마다", stackMode: "comitative" },
  { head: "들조차", stackMode: "extent" },
  { head: "들마저", stackMode: "extent" },
  { head: "에게서", stackMode: "comitative" },
  { head: "한테서", stackMode: "comitative" },
  { head: "에서부터", stackMode: "comitative" },
  { head: "에서까지", stackMode: "comitative" },
  { head: "에게로", stackMode: "ro" },
  { head: "만으로", stackMode: "ro" },
  { head: "뿐만", stackMode: "extent" },
  { head: "뿐이다" },
  { head: "뿐인가", stackMode: "polite" },
  { head: "뿐인지", stackMode: "polite" },
  { head: "뿐인데", stackMode: "polite" },
  { head: "입니다" },
  { head: "입니까" },
  { head: "인가요" },
  { head: "들은", stackMode: "polite" },
  { head: "들이", stackMode: "polite" },
  { head: "들을", stackMode: "polite" },
  { head: "들과", stackMode: "comitative" },
  { head: "들로", stackMode: "ro" },
  { head: "들에", stackMode: "comitative" },
  { head: "들의" },
  { head: "들도", stackMode: "polite" },
  { head: "들만", stackMode: "extent" },
  { head: "에게", stackMode: "comitative" },
  { head: "한테", stackMode: "comitative" },
  { head: "께서", stackMode: "comitative" },
  { head: "에서", stackMode: "comitative" },
  { head: "까지", stackMode: "comitative" },
  { head: "부터", stackMode: "comitative" },
  { head: "마저", stackMode: "extent" },
  { head: "조차", stackMode: "extent" },
  { head: "밖에", stackMode: "extent" },
  { head: "처럼", stackMode: "comitative" },
  { head: "같이", stackMode: "comitative" },
  { head: "보다", stackMode: "comitative" },
  { head: "마다", stackMode: "comitative" },
  { head: "인가", stackMode: "polite" },
  { head: "인지", stackMode: "polite" },
  { head: "인데", stackMode: "polite" },
  { head: "님께", stackMode: "comitative" },
  { head: "님은", stackMode: "polite" },
  { head: "님이", stackMode: "polite" },
  { head: "님을", stackMode: "polite" },
  { head: "님과", stackMode: "comitative" },
  { head: "님도", stackMode: "polite" },
  { head: "님의" },
  { head: "들" },
  { head: "에", stackMode: "comitative" },
  { head: "의" },
  { head: "도", stackMode: "polite" },
  { head: "만", stackMode: "extent" },
  { head: "께", stackMode: "comitative" },
  { head: "뿐", stackMode: "extent" },
  { head: "님" },
  { head: "인" },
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
// Keep URL scheme & bracket handling aligned with messageFormat.ts (case-insensitive + IPv6 []).
const URL_START_RE = /\bhttps?:\/\//gi;
const URL_HOST_START_RE = /[^\s<>"'`/.?#]/;
const URL_STOP_CHAR_RE = /[\s<>"'`「」『』《》【】〔〕、。！？]/;
const URL_TRAILING_PUNCT_RE = /[.,!?;:、。！？…]/;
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

const COMPOUND_NEXT_TERMS = Array.from(
  new Set(
    MUNHWAO_RULES.filter((rule) => rule.matchInsideCompound).flatMap((rule) => [
      rule.source,
      rule.target,
    ]),
  ),
).sort((a, b) => b.length - a.length);

const COMPOUND_NEXT_TERM_RE = new RegExp(COMPOUND_NEXT_TERMS.map(escapeRegExp).join("|"), "y");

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

function hasSameBatchimClass(source: string, target: string): boolean {
  const sourceJong = lastJongseong(source);
  const targetJong = lastJongseong(target);
  if (sourceJong > 0 !== targetJong > 0) return false;
  return (sourceJong === RIEUL_JONGSEONG) === (targetJong === RIEUL_JONGSEONG);
}

function startsWithCompoundTerm(text: string, index: number): boolean {
  COMPOUND_NEXT_TERM_RE.lastIndex = index;
  return COMPOUND_NEXT_TERM_RE.test(text);
}

function isWordBoundary(text: string, index: number, finalize: boolean): boolean {
  if (index >= text.length) return finalize;
  return !WORD_CHAR_RE.test(text[index]!);
}

/**
 * Scan URLs while keeping case-insensitive schemes, IPv6 `[...]` literals, and balanced
 * `()`, `[]`, `{}`, `（）` brackets aligned with `messageFormat.ts`.
 */
function collectUrlRanges(text: string, ranges: TextRange[]): void {
  for (const match of text.matchAll(URL_START_RE)) {
    const start = match.index;
    const hostStart = start + match[0].length;
    if (hostStart >= text.length || !URL_HOST_START_RE.test(text[hostStart]!)) {
      continue;
    }
    let end = hostStart;
    let asciiParenDepth = 0;
    let squareBracketDepth = 0;
    let curlyBraceDepth = 0;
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
      if (ch === "[") {
        squareBracketDepth++;
        end++;
        continue;
      }
      if (ch === "]") {
        if (squareBracketDepth === 0) break;
        squareBracketDepth--;
        end++;
        continue;
      }
      if (ch === "{") {
        curlyBraceDepth++;
        end++;
        continue;
      }
      if (ch === "}") {
        if (curlyBraceDepth === 0) break;
        curlyBraceDepth--;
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
    while (end > hostStart && URL_TRAILING_PUNCT_RE.test(text[end - 1]!)) {
      end--;
    }
    if (end > hostStart) {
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

interface TokenBoundaryCache {
  wordStart: number;
  wordEnd: number;
  hangulStart: number;
  hangulEnd: number;
}

function createTokenBoundaryCache(): TokenBoundaryCache {
  return { wordStart: -1, wordEnd: -1, hangulStart: -1, hangulEnd: -1 };
}

function enclosingWordBounds(
  text: string,
  index: number,
  cache: TokenBoundaryCache,
): { readonly start: number; readonly end: number } {
  if (index < cache.wordStart || index > cache.wordEnd) {
    let start = index;
    while (start > 0 && WORD_CHAR_RE.test(text[start - 1]!)) {
      start--;
    }
    let end = index;
    while (end < text.length && WORD_CHAR_RE.test(text[end]!)) {
      end++;
    }
    cache.wordStart = start;
    cache.wordEnd = end;
  }
  return { start: cache.wordStart, end: cache.wordEnd };
}

function enclosingHangulEnd(text: string, afterIndex: number, cache: TokenBoundaryCache): number {
  if (afterIndex < cache.hangulStart || afterIndex > cache.hangulEnd) {
    let idx = afterIndex;
    while (idx < text.length && HANGUL_SYLLABLE_RE.test(text[idx]!)) {
      idx++;
    }
    cache.hangulStart = afterIndex;
    cache.hangulEnd = idx;
  }
  return cache.hangulEnd;
}

function isCaretInsideEnclosingToken(
  text: string,
  index: number,
  caret: number,
  cache: TokenBoundaryCache,
): boolean {
  const { start, end } = enclosingWordBounds(text, index, cache);
  return caret >= start && caret <= end;
}

function isEnclosingTokenCompleted(
  text: string,
  afterIndex: number,
  caret: number,
  finalize: boolean,
  cache: TokenBoundaryCache,
): boolean {
  if (finalize) return true;
  const { start, end } = enclosingWordBounds(text, afterIndex, cache);
  if (end >= text.length) return false;
  // Wait while the caret is still inside or touching the enclosing token so mid-sentence
  // insertions (e.g. typing `채널을 ` before `확인해줘 부탁해`) never split before the particle.
  if (caret >= start && caret <= end) return false;
  return true;
}

function isBlockedByLeftPrefix(
  text: string,
  start: number,
  cursor: number,
  blockedLeftPrefixes?: readonly string[],
): boolean {
  if (!blockedLeftPrefixes || start === 0) return false;
  return blockedLeftPrefixes.some((prefix) => {
    const prefixStart = start - prefix.length;
    return prefixStart >= cursor && prefixStart >= 0 && text.slice(prefixStart, start) === prefix;
  });
}

function isBlockedByLeftWordPrefix(
  text: string,
  start: number,
  blockedLeftWordPrefixes?: readonly string[],
): boolean {
  if (!blockedLeftWordPrefixes || start === 0) return false;
  return blockedLeftWordPrefixes.some((prefix) => {
    const prefixStart = start - prefix.length;
    if (prefixStart < 0 || text.slice(prefixStart, start) !== prefix) return false;
    return prefixStart === 0 || !WORD_CHAR_RE.test(text[prefixStart - 1]!);
  });
}

function isBlockedByRightPrefix(
  text: string,
  afterIndex: number,
  blockedRightPrefixes?: readonly string[],
): boolean {
  if (!blockedRightPrefixes || afterIndex >= text.length) return false;
  return blockedRightPrefixes.some((prefix) => text.startsWith(prefix, afterIndex));
}

function isBlockedByCircumfix(
  text: string,
  start: number,
  afterIndex: number,
  cursor: number,
  blockedCircumfixes?: readonly (readonly [string, string])[],
): boolean {
  if (!blockedCircumfixes || start === 0 || afterIndex >= text.length) return false;
  return blockedCircumfixes.some(([left, right]) => {
    const leftStart = start - left.length;
    return (
      leftStart >= cursor &&
      leftStart >= 0 &&
      text.slice(leftStart, start) === left &&
      text.startsWith(right, afterIndex)
    );
  });
}

function matchFirstPrefix(
  text: string,
  index: number,
  candidates: readonly string[],
): string | null {
  for (const candidate of candidates) {
    if (text.startsWith(candidate, index)) return candidate;
  }
  return null;
}

/**
 * Match stacked trailing Korean particles after a head particle up to a word boundary
 * (e.g. `로` + `든`, `로` + `까지도`, `로` + `만은`, `와` + `든`, `에서` + `든`).
 */
function matchStackedTail(
  text: string,
  start: number,
  headText: string,
  mode: ParticleStackMode | undefined,
  finalize: boolean,
): string | null {
  if (isWordBoundary(text, start, finalize)) {
    return "";
  }
  if (!mode) return null;

  if (mode === "polite") {
    if (text.startsWith("요", start) && isWordBoundary(text, start + 1, finalize)) {
      return "요";
    }
    return null;
  }

  let pos = start;
  let lastSegment = headText;

  if (mode === "quote") {
    if (text.startsWith("만", pos)) {
      pos += 1;
      lastSegment = "만";
    }
    const prevHasBatchim = lastJongseong(lastSegment) > 0;
    const finalPart = matchFirstPrefix(
      text,
      pos,
      prevHasBatchim ? ["은", "도", "야"] : ["는", "도", "야"],
    );
    if (finalPart) {
      pos += finalPart.length;
    }
    if (text.startsWith("요", pos)) {
      pos += 1;
    }
    return isWordBoundary(text, pos, finalize) ? text.slice(start, pos) : null;
  }

  let allowNomAcc =
    mode === "ro" ||
    headText === "만" ||
    headText === "들만" ||
    headText === "뿐만" ||
    headText === "뿐" ||
    headText.endsWith("까지") ||
    headText.endsWith("부터");

  if (mode === "ro") {
    const ext = matchFirstPrefix(text, pos, RO_EXTENSIONS);
    if (ext) {
      pos += ext.length;
      lastSegment = ext;
      if (isWordBoundary(text, pos, finalize)) {
        return text.slice(start, pos);
      }
    }
  }

  if (mode !== "extent") {
    const extent = matchFirstPrefix(text, pos, STACKED_EXTENT_PARTICLES);
    if (extent) {
      pos += extent.length;
      lastSegment = extent;
      if (
        extent === "뿐이다" ||
        extent === "뿐인가" ||
        extent === "뿐인지" ||
        extent === "뿐인데"
      ) {
        if (extent !== "뿐이다" && text.startsWith("요", pos)) {
          pos += 1;
        }
        return isWordBoundary(text, pos, finalize) ? text.slice(start, pos) : null;
      }
      if (extent === "만" || extent === "뿐" || extent === "뿐만") {
        allowNomAcc = true;
      }
      if (isWordBoundary(text, pos, finalize)) {
        return text.slice(start, pos);
      }
    }
  }

  const prevHasBatchim = lastJongseong(lastSegment) > 0;
  const finalPart =
    matchFirstPrefix(text, pos, prevHasBatchim ? STACKED_FINAL_CONSONANT : STACKED_FINAL_VOWEL) ??
    matchFirstPrefix(text, pos, STACKED_FINAL_INVARIANT) ??
    (allowNomAcc
      ? matchFirstPrefix(text, pos, prevHasBatchim ? ["이", "을"] : ["가", "를"])
      : null);
  if (finalPart) {
    pos += finalPart.length;
  }

  if (text.startsWith("요", pos)) {
    pos += 1;
  }

  return isWordBoundary(text, pos, finalize) ? text.slice(start, pos) : null;
}

function matchSuffix(
  text: string,
  afterIndex: number,
  rule: MunhwaoRule,
  caret: number,
  finalize: boolean,
  cache: TokenBoundaryCache,
): SuffixMatch | null {
  // Bare word followed directly by a boundary (whitespace, punctuation, emoji, or EOS on finalize)
  if (isWordBoundary(text, afterIndex, finalize)) {
    return { rawLength: 0, replacement: "" };
  }

  const sourceJong = lastJongseong(rule.source);
  const targetJong = lastJongseong(rule.target);

  // 1a. Past-tense copula stem (`이었-` / `였-`, e.g. `메시지였다.` -> `통보문이었다.`)
  const rawPastStem = sourceJong > 0 ? "이었" : "였";
  if (text.startsWith(rawPastStem, afterIndex)) {
    const endingStart = afterIndex + rawPastStem.length;
    const ending = matchFirstPrefix(text, endingStart, PAST_COPULA_ENDINGS);
    if (ending && isWordBoundary(text, endingStart + ending.length, finalize)) {
      const nextPastStem = targetJong > 0 ? "이었" : "였";
      return {
        rawLength: rawPastStem.length + ending.length,
        replacement: nextPastStem + ending,
      };
    }
  }

  // 1b. Batchim-sensitive Korean particles & copulas (including stacked auxiliary/case tails)
  for (const pair of BATCHIM_PARTICLES) {
    const rieulUsesVowel = pair.rieulUsesVowel ?? false;
    const sourceExpectsConsonant = usesConsonantForm(sourceJong, rieulUsesVowel);
    const expectedRaw = sourceExpectsConsonant ? pair.consonant : pair.vowel;
    if (!text.startsWith(expectedRaw, afterIndex)) continue;

    const tail = matchStackedTail(
      text,
      afterIndex + expectedRaw.length,
      expectedRaw,
      pair.stackMode,
      finalize,
    );
    if (tail !== null) {
      const targetUsesConsonant = usesConsonantForm(targetJong, rieulUsesVowel);
      const nextHead =
        pair.preserveConsonantForm && sourceExpectsConsonant
          ? pair.consonant
          : targetUsesConsonant
            ? pair.consonant
            : pair.vowel;
      return { rawLength: expectedRaw.length + tail.length, replacement: nextHead + tail };
    }
  }

  // 2. Invariant Korean particles / plural markers (including stacked auxiliary tails)
  for (const spec of INVARIANT_PARTICLES) {
    if (!text.startsWith(spec.head, afterIndex)) continue;
    const tail = matchStackedTail(
      text,
      afterIndex + spec.head.length,
      spec.head,
      spec.stackMode,
      finalize,
    );
    if (tail !== null) {
      const full = spec.head + tail;
      return { rawLength: full.length, replacement: full };
    }
  }

  // 3. Verbal/adjectival suffix for Sino-Korean verbal nouns (e.g. 연결하다, 다운로드했습니다)
  // Return rawLength: 0 so the scanner continues immediately after the stem and still catches
  // dictionary terms concatenated after the verbal ending (e.g. 답장한메시지 -> 회답한통보문).
  if (rule.allowVerbalSuffix && afterIndex < text.length) {
    const starter = text[afterIndex]!;
    if (VERBAL_SUFFIX_STARTERS.has(starter)) {
      const end = enclosingHangulEnd(text, afterIndex + 1, cache);
      if (
        isWordBoundary(text, end, finalize) &&
        (finalize || !isCaretInsideEnclosingToken(text, afterIndex, caret, cache))
      ) {
        return { rawLength: 0, replacement: "" };
      }
    }
  }

  // 4. Unambiguous terms inside concatenated/compound tokens (e.g. 통보문메시지, 첨부파일명)
  // Wait until the enclosing token reaches a delimiter and the caret leaves it so particles are
  // never split mid-word. When `source` and `target` differ in 받침 class (e.g. 메시지 -> 통보문),
  // only allow right-side compound matching before another compound dictionary term so unlisted
  // vowel-contracted Korean endings can never become ungrammatical.
  if (
    rule.matchInsideCompound &&
    afterIndex < text.length &&
    WORD_CHAR_RE.test(text[afterIndex]!) &&
    isEnclosingTokenCompleted(text, afterIndex, caret, finalize, cache) &&
    (hasSameBatchimClass(rule.source, rule.target) || startsWithCompoundTerm(text, afterIndex))
  ) {
    return { rawLength: 0, replacement: "" };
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
  const tokenCache = createTokenBoundaryCache();
  const replacements: MunhwaoReplacement[] = [];

  let result = "";
  let cursor = 0;
  let lastReplacedEnd = -1;
  let lastReplacedSource: string | null = null;
  let nextCaret = caret;
  let currentCodePoints = maxLength !== undefined ? Array.from(text).length : 0;

  SOURCE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SOURCE_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const rawSource = match[0];
    const sourceEnd = start + rawSource.length;

    if (start < cursor) continue;
    if (isProtected(protectedRanges, start, sourceEnd)) continue;

    const rule = RULE_MAP.get(rawSource);
    if (!rule) continue;
    if (ignoredSources?.has(rule.source)) continue;
    const continuesSameRule = start === lastReplacedEnd && lastReplacedSource === rule.source;
    if (
      (!rule.matchInsideCompound || (rule.requireLeftBoundary && !continuesSameRule)) &&
      start > 0 &&
      WORD_CHAR_RE.test(text[start - 1]!)
    ) {
      SOURCE_PATTERN.lastIndex = start + 1;
      continue;
    }
    if (
      isBlockedByLeftPrefix(text, start, cursor, rule.blockedLeftPrefixes) ||
      isBlockedByLeftWordPrefix(text, start, rule.blockedLeftWordPrefixes) ||
      isBlockedByRightPrefix(text, sourceEnd, rule.blockedRightPrefixes) ||
      isBlockedByCircumfix(text, start, sourceEnd, cursor, rule.blockedCircumfixes)
    ) {
      SOURCE_PATTERN.lastIndex = start + 1;
      continue;
    }

    const suffix = matchSuffix(text, sourceEnd, rule, caret, finalize, tokenCache);
    if (!suffix) {
      SOURCE_PATTERN.lastIndex = start + 1;
      continue;
    }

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
    lastReplacedEnd = totalEnd;
    lastReplacedSource = rule.source;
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
