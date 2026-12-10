/** ピッカーが検索対象にする標準絵文字（Emojibase の 1 件）。 */
export type RankableEmoji = {
  emoji: string;
  label: string;
  tags: string[];
};

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}

/**
 * 小さいほど上位。0 名前の完全一致、1 名前の前方一致、2 名前の部分一致。
 * 続けてタグで同じ 3 段階（3 完全一致、4 前方一致、5 部分一致）。一致しなければ null。
 */
function rankOf(entry: RankableEmoji, needle: string): number | null {
  const label = normalize(entry.label);
  if (label === needle) return 0;
  if (label.startsWith(needle)) return 1;
  if (label.includes(needle)) return 2;
  const tags = entry.tags.map(normalize);
  if (tags.includes(needle)) return 3;
  if (tags.some((tag) => tag.startsWith(needle))) return 4;
  if (tags.some((tag) => tag.includes(needle))) return 5;
  return null;
}

/**
 * 標準絵文字を検索語で絞り、完全一致 → 前方一致 → 部分一致の順に並べる。
 * 同じ段階では名前の短い方、さらに同じなら元の並び（Emojibase の順）を保つ。
 * 検索語が空のときは元の並びのまま返す。
 */
export function rankStandardEmojis<T extends RankableEmoji>(entries: T[], query: string): T[] {
  const needle = normalize(query);
  if (needle === "") return entries;
  return entries
    .map((entry, index) => ({ entry, index, rank: rankOf(entry, needle) }))
    .filter((x): x is { entry: T; index: number; rank: number } => x.rank !== null)
    .sort(
      (a, b) => a.rank - b.rank || a.entry.label.length - b.entry.label.length || a.index - b.index,
    )
    .map((x) => x.entry);
}
