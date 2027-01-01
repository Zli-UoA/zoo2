export const OMIKUJI_RANKS = [
  "daikichi",
  "chukichi",
  "shokichi",
  "kichi",
  "suekichi",
  "kyo",
  "daikyo",
] as const;

export type OmikujiRank = (typeof OMIKUJI_RANKS)[number];

/** 関数ごとの既定の下限。`hash % 100` がこの値より小さければ、その結果。 */
const RANK_LIMITS: readonly (readonly [number, OmikujiRank])[] = [
  [20, "daikichi"],
  [40, "chukichi"],
  [55, "shokichi"],
  [70, "kichi"],
  [80, "suekichi"],
  [95, "kyo"],
  [100, "daikyo"],
];

/** FNV-1a の 32 ビットハッシュを入力の UTF-8 バイト列に対して計算する。 */
export function omikujiHash(input: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(input)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 同じユーザーと年では、いつ・どの端末で開いても同じ結果を返す。 */
export function omikujiRank(userId: string, year: number): OmikujiRank {
  const bucket = omikujiHash(`${userId}:${year}`) % 100;
  return RANK_LIMITS.find(([limit]) => bucket < limit)![1];
}

/** 端末のタイムゾーンで元日ならその年、そうでなければ null。 */
export function omikujiNewYear(date: Date): number | null {
  return date.getMonth() === 0 && date.getDate() === 1 ? date.getFullYear() : null;
}

export function omikujiStorageKey(userId: string): string {
  return `zoo:omikuji:v1:${userId}`;
}

const ZODIAC_EMOJI = ["🐭", "🐮", "🐯", "🐰", "🐲", "🐍", "🐴", "🐑", "🐵", "🐔", "🐶", "🐷"];

/** その年の干支の絵文字。飾りとして使う。 */
export function omikujiZodiacEmoji(year: number): string {
  return ZODIAC_EMOJI[(((year - 4) % 12) + 12) % 12]!;
}
