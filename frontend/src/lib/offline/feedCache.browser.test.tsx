import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ENCRYPTED_CHANNEL_STORAGE_PREFIX,
  resetSeenEncryptedChannels,
} from "../e2ee/encryptionGuard";
import {
  blockFeedCache,
  checkFeedCacheHasCiphertext,
  clearFeedCache,
  deleteFeedCache,
  enableFeedCache,
  loadFeedCache,
  saveFeedCache,
} from "./feedCache";

const NAMESPACE = "user-feed-cache-test";
const OTHER = "user-feed-cache-other";

function clearEncryptedChannelMarkers() {
  resetSeenEncryptedChannels();
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(ENCRYPTED_CHANNEL_STORAGE_PREFIX)) {
      localStorage.removeItem(key);
    }
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  enableFeedCache(NAMESPACE);
  clearEncryptedChannelMarkers();
  await deleteFeedCache(NAMESPACE);
  await deleteFeedCache(OTHER);
});

describe("feed cache", () => {
  it("returns the newest rows that were saved for a channel", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({ id: `m${index}` }));
    await saveFeedCache(NAMESPACE, "general", rows, 3);
    const entry = await loadFeedCache<{ id: string }>(NAMESPACE, "general");
    expect(entry?.rows.map((row) => row.id)).toEqual(["m2", "m3", "m4"]);
    expect(await loadFeedCache(NAMESPACE, "random")).toBeNull();
  });

  it("keeps each user's cache separate and removes it on logout", async () => {
    await saveFeedCache(NAMESPACE, "general", [{ id: "a" }], 50);
    expect(await loadFeedCache(OTHER, "general")).toBeNull();
    await deleteFeedCache(NAMESPACE);
    expect(await loadFeedCache(NAMESPACE, "general")).toBeNull();
  });

  it("drops a channel's cache when it is cleared (all messages deleted)", async () => {
    await saveFeedCache(NAMESPACE, "general", [{ id: "a" }], 50);
    await saveFeedCache(NAMESPACE, "random", [{ id: "b" }], 50);
    await clearFeedCache(NAMESPACE, "general");
    expect(await loadFeedCache(NAMESPACE, "general")).toBeNull();
    expect((await loadFeedCache<{ id: string }>(NAMESPACE, "random"))?.rows).toEqual([{ id: "b" }]);
  });

  it("does not recreate a deleted cache when a pending save runs after logout", async () => {
    blockFeedCache(NAMESPACE);
    await deleteFeedCache(NAMESPACE);
    await saveFeedCache(NAMESPACE, "general", [{ id: "late" }], 50);
    expect(await loadFeedCache(NAMESPACE, "general")).toBeNull();
    enableFeedCache(NAMESPACE);
    await saveFeedCache(NAMESPACE, "general", [{ id: "again" }], 50);
    expect(await loadFeedCache(NAMESPACE, "general")).not.toBeNull();
  });

  it("does not store an empty page", async () => {
    await saveFeedCache(NAMESPACE, "general", [], 50);
    expect(await loadFeedCache(NAMESPACE, "general")).toBeNull();
  });

  it("checkFeedCacheHasCiphertext distinguishes missing, plaintext, ciphertext, and IndexedDB errors", async () => {
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "missing")).toEqual({
      status: "ok",
      hasCiphertext: false,
    });

    await saveFeedCache(NAMESPACE, "plain", [{ id: "m1", ciphertext: null }], 50);
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "plain")).toEqual({
      status: "ok",
      hasCiphertext: false,
    });
    expect(localStorage.getItem(`${ENCRYPTED_CHANNEL_STORAGE_PREFIX}plain`)).toBeNull();

    await saveFeedCache(NAMESPACE, "secret", [{ id: "m2", ciphertext: "megolm-blob" }], 50);
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "secret")).toEqual({
      status: "ok",
      hasCiphertext: true,
    });
    expect(localStorage.getItem(`${ENCRYPTED_CHANNEL_STORAGE_PREFIX}secret`)).toBe("1");

    vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "plain")).toEqual({ status: "error" });

    blockFeedCache(NAMESPACE);
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "plain")).toEqual({ status: "error" });
  });

  it("persists body-less seenCiphertext in IndexedDB across localStorage failure and reload when overwriting or clearing ciphertext", async () => {
    await saveFeedCache(NAMESPACE, "overwritten", [{ id: "m1", ciphertext: "megolm-blob" }], 50);
    await saveFeedCache(NAMESPACE, "cleared", [{ id: "m3", ciphertext: "megolm-blob" }], 50);
    clearEncryptedChannelMarkers();

    // localStorage が容量上限で書けない環境を再現する。
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    });

    await saveFeedCache(NAMESPACE, "overwritten", [{ id: "m2", ciphertext: null }], 50);
    await clearFeedCache(NAMESPACE, "cleared");

    // ページ再読み込みに相当するメモリー初期化を行っても、IndexedDB の履歴から暗号化を検知できる。
    resetSeenEncryptedChannels();
    expect(localStorage.getItem(`${ENCRYPTED_CHANNEL_STORAGE_PREFIX}overwritten`)).toBeNull();
    expect(localStorage.getItem(`${ENCRYPTED_CHANNEL_STORAGE_PREFIX}cleared`)).toBeNull();

    expect((await loadFeedCache<{ id: string }>(NAMESPACE, "overwritten"))?.rows).toEqual([
      { id: "m2", ciphertext: null },
    ]);
    expect(await loadFeedCache(NAMESPACE, "cleared")).toBeNull();

    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "overwritten")).toEqual({
      status: "ok",
      hasCiphertext: true,
    });
    expect(await checkFeedCacheHasCiphertext(NAMESPACE, "cleared")).toEqual({
      status: "ok",
      hasCiphertext: true,
    });
  });
});
