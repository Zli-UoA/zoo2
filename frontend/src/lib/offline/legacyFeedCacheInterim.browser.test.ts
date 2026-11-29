import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  blockFeedCache,
  clearLegacyFeedCache,
  enableFeedCache,
  loadLegacyFeedCache,
  saveFeedCache,
} from "./legacyFeedCacheInterim";

const NAMESPACE = `feed-cache-interim-${crypto.randomUUID()}`;
const OTHER = `feed-cache-interim-other-${crypto.randomUUID()}`;

afterEach(async () => {
  enableFeedCache(NAMESPACE);
  enableFeedCache(OTHER);
  await clearLegacyFeedCache(NAMESPACE, "general");
  await clearLegacyFeedCache(OTHER, "general");
});

describe("interim feed cache", () => {
  it("saves the newest rows of the displayed page", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({ id: `m${index}` }));
    await saveFeedCache(NAMESPACE, "general", rows, 3);
    const entry = await loadLegacyFeedCache<{ id: string }>(NAMESPACE, "general");
    expect(entry?.rows.map((row) => row.id)).toEqual(["m2", "m3", "m4"]);
    expect(await loadLegacyFeedCache(NAMESPACE, "random")).toBeNull();
  });

  it("keeps each user's cache separate", async () => {
    await saveFeedCache(NAMESPACE, "general", [{ id: "a" }], 50);
    expect(await loadLegacyFeedCache(OTHER, "general")).toBeNull();
  });

  it("does not recreate a deleted cache when a pending save runs after logout", async () => {
    blockFeedCache(NAMESPACE);
    await clearLegacyFeedCache(NAMESPACE, "general");
    await saveFeedCache(NAMESPACE, "general", [{ id: "late" }], 50);
    expect(await loadLegacyFeedCache(NAMESPACE, "general")).toBeNull();
    enableFeedCache(NAMESPACE);
    await saveFeedCache(NAMESPACE, "general", [{ id: "again" }], 50);
    expect((await loadLegacyFeedCache<{ id: string }>(NAMESPACE, "general"))?.rows).toEqual([
      { id: "again" },
    ]);
  });

  it("does not store an empty page", async () => {
    await saveFeedCache(NAMESPACE, "general", [], 50);
    expect(await loadLegacyFeedCache(NAMESPACE, "general")).toBeNull();
  });
});
