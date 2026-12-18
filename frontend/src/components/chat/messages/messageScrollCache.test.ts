import { afterEach, describe, expect, it } from "vite-plus/test";
import type { VirtualItem } from "@tanstack/react-virtual";

import {
  buildChannelScrollKey,
  clearChannelMeasurementCache,
  computeInitialScrollPlan,
  getChannelMeasurementCache,
  getChannelMeasurementCacheGeneration,
  saveChannelMeasurementCache,
} from "./messageScroll";

function snapshotItem(key: string, index: number, size: number, start = 0): VirtualItem {
  return {
    key,
    index,
    size,
    start,
    end: start + size,
    lane: 0,
  };
}

describe("channel scroll measurement cache & initial plan", () => {
  afterEach(() => {
    clearChannelMeasurementCache();
  });

  it("stores measured heights per channel/user, reuses them for initial plan, and invalidates on width change", () => {
    const key = buildChannelScrollKey("general", "u1");
    saveChannelMeasurementCache({
      key,
      containerWidth: 800,
      viewportHeight: 650,
      snapshotItems: [snapshotItem("m-0", 0, 100, 0), snapshotItem("m-1", 1, 140, 100)],
      fallbackRowHeight: 64,
    });

    const cached = getChannelMeasurementCache(key);
    expect(cached).toBeDefined();
    expect(cached?.estimatedRowHeight).toBe(120);

    const plan = computeInitialScrollPlan({
      itemIds: ["m-0", "m-1", "m-2"],
      cached,
      defaultRowHeight: 64,
      defaultViewportHeight: 600,
      targetIndex: -1,
      unreadIndex: -1,
    });
    expect(plan.initialMeasurementsCache).toEqual([
      snapshotItem("m-0", 0, 100, 0),
      snapshotItem("m-1", 1, 140, 100),
    ]);
    // 2 cached rows (240px) + 1 unseen row (learned mean 120px) = 360px (< viewport 650) -> offset 0
    expect(plan.initialOffset).toBe(0);
    expect(plan.estimatedRowHeight).toBe(120);

    // Resaving with a different container width discards stale wrapped heights cleanly.
    saveChannelMeasurementCache({
      key,
      containerWidth: 390,
      viewportHeight: 650,
      snapshotItems: [snapshotItem("m-1", 1, 180, 0)],
      fallbackRowHeight: 64,
    });
    const resized = getChannelMeasurementCache(key);
    expect(resized?.sizes.has("m-0")).toBe(false);
    expect(resized?.sizes.get("m-1")).toBe(180);
  });

  it("bounds cached row sizes per channel and channel count via LRU", () => {
    for (let c = 0; c < 40; c += 1) {
      const k = buildChannelScrollKey(`c-${c}`, "u1");
      saveChannelMeasurementCache({
        key: k,
        containerWidth: 700,
        viewportHeight: 500,
        snapshotItems: Array.from({ length: 220 }, (_, i) => snapshotItem(`m-${i}`, i, 80, i * 80)),
        fallbackRowHeight: 64,
      });
    }

    // Oldest channels evicted past MAX_CHANNEL_SCROLL_CACHE (32).
    expect(getChannelMeasurementCache(buildChannelScrollKey("c-0", "u1"))).toBeUndefined();
    const newest = getChannelMeasurementCache(buildChannelScrollKey("c-39", "u1"));
    expect(newest?.sizes.size).toBe(200);
    // Most recent rows retained (indices 20..219).
    expect(newest?.sizes.has("m-0")).toBe(false);
    expect(newest?.sizes.has("m-219")).toBe(true);
  });

  it("isolates measurement cache entries per user and advances generation on clear", () => {
    const aliceKey = buildChannelScrollKey("general", "u1");
    const bobKey = buildChannelScrollKey("general", "u2");
    expect(aliceKey).not.toBe(bobKey);

    saveChannelMeasurementCache({
      key: aliceKey,
      containerWidth: 700,
      viewportHeight: 500,
      snapshotItems: [snapshotItem("m-0", 0, 120, 0)],
      fallbackRowHeight: 64,
    });
    expect(getChannelMeasurementCache(aliceKey)?.sizes.get("m-0")).toBe(120);
    expect(getChannelMeasurementCache(bobKey)).toBeUndefined();

    saveChannelMeasurementCache({
      key: bobKey,
      containerWidth: 700,
      viewportHeight: 500,
      snapshotItems: [snapshotItem("m-0", 0, 180, 0)],
      fallbackRowHeight: 64,
    });
    expect(getChannelMeasurementCache(aliceKey)?.sizes.get("m-0")).toBe(120);
    expect(getChannelMeasurementCache(bobKey)?.sizes.get("m-0")).toBe(180);

    const beforeClear = getChannelMeasurementCacheGeneration();
    clearChannelMeasurementCache();
    expect(getChannelMeasurementCacheGeneration()).toBe(beforeClear + 1);
    expect(getChannelMeasurementCache(aliceKey)).toBeUndefined();
    expect(getChannelMeasurementCache(bobKey)).toBeUndefined();
  });
});
