import { readStorageValue } from "../storage";

export const RECENT_EMOJIS_STORAGE_KEY = "zoo-recent-emoji";
export const MAX_RECENT_EMOJIS = 16;
export const EMOJI_USAGE_STORAGE_KEY = "zoo-emoji-usage";
/** 回数を保存する絵文字の上限。超えたら回数の少ないものから捨てる。 */
export const MAX_TRACKED_EMOJIS = 200;

type RecentsStorage = Pick<Storage, "getItem" | "setItem">;

/** Reads recents newest-first, dropping malformed entries and duplicates. */
export function loadRecentEmojis(storage?: Pick<Storage, "getItem"> | null): string[] {
  const raw = readStorageValue(RECENT_EMOJIS_STORAGE_KEY, storage);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const recents: string[] = [];
    for (const value of parsed) {
      if (typeof value !== "string" || value === "" || seen.has(value)) continue;
      seen.add(value);
      recents.push(value);
      if (recents.length === MAX_RECENT_EMOJIS) break;
    }
    return recents;
  } catch {
    return [];
  }
}

/**
 * リアクションの識別値を最近の履歴用に作る。
 * 画像 ID のある絵文字は名前だけだと同名の別絵文字と衝突するため、ID と名前の両方を残す。
 */
export function recentReactionValue(reaction: string, emojiId?: string, local = false): string {
  if (!emojiId && !local) return reaction;
  const name = reaction.startsWith(":") && reaction.endsWith(":") ? reaction : `:${reaction}:`;
  // ローカルのワークスペース絵文字は名前で解決できるので、チャットでも使える短縮形を残す。
  if (local) return name;
  return `apub:${emojiId}:${name}`;
}

/** Reads usage counts, dropping malformed entries. */
function loadEmojiUsage(storage?: Pick<Storage, "getItem"> | null): Record<string, number> {
  const raw = readStorageValue(EMOJI_USAGE_STORAGE_KEY, storage);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const usage: Record<string, number> = {};
    for (const [key, count] of Object.entries(parsed)) {
      if (key !== "" && typeof count === "number" && Number.isFinite(count) && count > 0) {
        usage[key] = Math.floor(count);
      }
    }
    return usage;
  } catch {
    return {};
  }
}

/**
 * 使用回数の多い順に返す。同数のときは最近使った方を先にする。
 * 回数を数える前から残っている最近の履歴は 1 回として扱うので、使い始めでも空にならない。
 */
export function loadFrequentEmojis(
  limit = MAX_RECENT_EMOJIS,
  storage?: Pick<Storage, "getItem"> | null,
): string[] {
  const usage = loadEmojiUsage(storage);
  const recents = loadRecentEmojis(storage);
  const counts = new Map(Object.entries(usage));
  for (const emoji of recents) if (!counts.has(emoji)) counts.set(emoji, 1);
  return [...counts]
    .map(([emoji, count]) => {
      const recency = recents.indexOf(emoji);
      return { emoji, count, recency: recency === -1 ? Number.MAX_SAFE_INTEGER : recency };
    })
    .sort((a, b) => b.count - a.count || a.recency - b.recency || a.emoji.localeCompare(b.emoji))
    .slice(0, limit)
    .map((entry) => entry.emoji);
}

/** 上限を超えたら回数の少ないものから捨てる。今回使った絵文字は必ず残す（新しいものが育たなくなるため）。 */
function trimUsage(usage: Record<string, number>, keep: string): Record<string, number> {
  const entries = Object.entries(usage);
  if (entries.length <= MAX_TRACKED_EMOJIS) return usage;
  const others = entries.filter(([emoji]) => emoji !== keep).sort((a, b) => b[1] - a[1]);
  return Object.fromEntries([[keep, usage[keep]!], ...others.slice(0, MAX_TRACKED_EMOJIS - 1)]);
}

/** Moves `emoji` to the front, counts the use, deduplicates and caps the list, then persists it. */
export function addRecentEmoji(emoji: string, storage?: RecentsStorage | null): string[] {
  const recents = [emoji, ...loadRecentEmojis(storage).filter((value) => value !== emoji)].slice(
    0,
    MAX_RECENT_EMOJIS,
  );
  const usage = loadEmojiUsage(storage);
  usage[emoji] = (usage[emoji] ?? 0) + 1;
  try {
    const target = storage === undefined ? window.localStorage : storage;
    target?.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(recents));
    target?.setItem(EMOJI_USAGE_STORAGE_KEY, JSON.stringify(trimUsage(usage, emoji)));
  } catch {
    // Recents are best-effort when storage is unavailable.
  }
  return recents;
}
