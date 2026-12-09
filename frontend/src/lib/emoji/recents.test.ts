import { describe, expect, it } from "vite-plus/test";

import {
  EMOJI_USAGE_STORAGE_KEY,
  MAX_RECENT_EMOJIS,
  MAX_TRACKED_EMOJIS,
  RECENT_EMOJIS_STORAGE_KEY,
  addRecentEmoji,
  loadFrequentEmojis,
  loadRecentEmojis,
  recentReactionValue,
} from "./recents";

function fakeStorage(initial: string | null = null) {
  let value = initial;
  return {
    getItem(key: string) {
      return key === RECENT_EMOJIS_STORAGE_KEY ? value : null;
    },
    setItem(key: string, next: string) {
      if (key === RECENT_EMOJIS_STORAGE_KEY) value = next;
    },
    get value() {
      return value;
    },
  };
}

describe("recent emojis", () => {
  it("returns an empty list when storage is empty, malformed or not an array", () => {
    expect(loadRecentEmojis(fakeStorage())).toEqual([]);
    expect(loadRecentEmojis(fakeStorage("not json"))).toEqual([]);
    expect(loadRecentEmojis(fakeStorage('{"emoji":"👍"}'))).toEqual([]);
    expect(loadRecentEmojis(null)).toEqual([]);
  });

  it("keeps only string entries and removes duplicates without reordering", () => {
    const storage = fakeStorage(JSON.stringify(["👍", 42, null, "🎉", "👍", "", "🔥"]));
    expect(loadRecentEmojis(storage)).toEqual(["👍", "🎉", "🔥"]);
  });

  it("moves a selected emoji to the front and persists it", () => {
    const storage = fakeStorage(JSON.stringify(["👍", "🎉"]));
    expect(addRecentEmoji("🎉", storage)).toEqual(["🎉", "👍"]);
    expect(storage.value).toBe(JSON.stringify(["🎉", "👍"]));
    expect(loadRecentEmojis(storage)).toEqual(["🎉", "👍"]);
  });

  it("caps the list at 16 entries, newest first", () => {
    const all = Array.from({ length: 20 }, (_, index) => `emoji-${index}`);
    const storage = fakeStorage(JSON.stringify(all));
    expect(loadRecentEmojis(storage)).toHaveLength(MAX_RECENT_EMOJIS);
    expect(loadRecentEmojis(storage)[0]).toBe("emoji-0");

    const next = addRecentEmoji("newest", storage);
    expect(next).toHaveLength(MAX_RECENT_EMOJIS);
    expect(next[0]).toBe("newest");
    expect(next.at(-1)).toBe("emoji-14");
  });

  it("keeps the image ID with an image-based reaction", () => {
    const hash = "a".repeat(64);
    expect(recentReactionValue("party_parrot")).toBe("party_parrot");
    // ReactionEmoji の形式は apub:<image_id>:<:name:> なので区切りと名前にコロンが並ぶ。
    expect(recentReactionValue("party_parrot", hash)).toBe(`apub:${hash}::party_parrot:`);
    expect(recentReactionValue(":party_parrot:", hash)).toBe(`apub:${hash}::party_parrot:`);
    expect(recentReactionValue("party_parrot", hash, true)).toBe(":party_parrot:");
  });

  it("keeps the in-memory list when writing storage fails", () => {
    const storage = {
      getItem() {
        return JSON.stringify(["👍"]);
      },
      setItem() {
        throw new Error("quota exceeded");
      },
    };
    expect(addRecentEmoji("🎉", storage)).toEqual(["🎉", "👍"]);
  });

  it("lists frequently used emojis by count, newest first on ties", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    };
    for (const emoji of ["🎉", "👍", "👍", "🔥", "🔥", "😂", "👍"]) addRecentEmoji(emoji, storage);
    // 👍 3 回、🔥 2 回、🎉 と 😂 は 1 回（同数なら新しい 😂 が先）。
    expect(loadFrequentEmojis(8, storage)).toEqual(["👍", "🔥", "😂", "🎉"]);
    addRecentEmoji("🎉", storage);
    // 🔥 と 🎉 は同数で、🎉 の方が新しい。
    expect(loadFrequentEmojis(8, storage)).toEqual(["👍", "🎉", "🔥", "😂"]);
    expect(loadFrequentEmojis(1, storage)).toEqual(["👍"]);
  });

  it("treats history from before counting as one use so a new user sees it", () => {
    const map = new Map<string, string>([
      [RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(["🎉", "👍"])],
    ]);
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    };
    expect(loadFrequentEmojis(8, storage)).toEqual(["🎉", "👍"]);
  });

  it("ignores malformed usage data", () => {
    const storage = { getItem: () => '{"a":"x","b":-1,"c":3}' };
    expect(loadFrequentEmojis(8, storage)).toEqual(["c"]);
    expect(loadFrequentEmojis(8, { getItem: () => "[1]" })).toEqual([]);
  });

  it("keeps the emoji just used when more than 200 are tracked", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    };
    const usage = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`e${i}`, 5]));
    map.set(EMOJI_USAGE_STORAGE_KEY, JSON.stringify(usage));
    addRecentEmoji("new", storage);
    addRecentEmoji("new", storage);
    const saved = JSON.parse(map.get(EMOJI_USAGE_STORAGE_KEY)!) as Record<string, number>;
    expect(Object.keys(saved)).toHaveLength(MAX_TRACKED_EMOJIS);
    expect(saved.new).toBe(2);
  });
});
