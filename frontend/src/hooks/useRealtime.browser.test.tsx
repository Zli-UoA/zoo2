import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  legacyFeedCacheDatabaseName,
  loadLegacyFeedCache,
} from "../lib/offline/legacyFeedCacheInterim";
import { useMessageFeed } from "./useRealtime";

const state = vi.hoisted(() => ({
  query: {
    data: [] as Array<Record<string, unknown>>,
    isLoading: true,
    isReady: false,
    isLoadingError: false,
    isCrashed: false,
    isSyncError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  },
  networkSynced: false,
  isOnline: true,
}));

const legacyNamespace = "legacy-migration-test";
const legacyChannel = "c-cache";

async function putLegacyEntry(rows: unknown[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(legacyFeedCacheDatabaseName(legacyNamespace), 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("feeds", { keyPath: "channelId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("feeds", "readwrite");
      tx.objectStore("feeds").put({
        channelId: legacyChannel,
        savedAt: Date.now(),
        rows,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

vi.mock("@tanstack/react-db", async (original) => ({
  ...(await original<typeof import("@tanstack/react-db")>()),
  useLiveInfiniteQuery: () => state.query,
}));

vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({
    messages: () => ({}),
    users: {},
    namespace: legacyNamespace,
  }),
}));

vi.mock("./useOptimisticDisplay", () => ({
  useOptimisticDisplay: (_channelId: string, rows: unknown) => rows,
}));

vi.mock("./useInitialNetworkSync", () => ({
  useInitialNetworkSync: () => state.networkSynced,
}));

vi.mock("../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: state.isOnline, namespace: legacyNamespace }),
}));

function makeRow(id: string, content: string) {
  return {
    id,
    channel_id: "c-cache",
    user_id: "u1",
    parent_id: null,
    message_kind: "message",
    content,
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
    deleted_at: null,
    user_name: "alice",
    display_name: "Alice",
  };
}

describe("useMessageFeed", () => {
  beforeEach(() => {
    state.networkSynced = false;
    state.isOnline = true;
    state.query = {
      data: [],
      isLoading: true,
      isReady: false,
      isLoadingError: false,
      isCrashed: false,
      isSyncError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    };
  });

  it("最初のページが届くまで loading のままにする (保存済みでない要求)", () => {
    const { result } = renderHook(() => useMessageFeed("c-cache"));
    expect(result.current.data).toEqual([]);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.isInitialSyncLoading).toBe(true);
    expect(result.current.hasOlder).toBe(false);
  });

  it("ライブの行を古い順に出し、loadOlder を渡す", () => {
    state.query = {
      ...state.query,
      data: [makeRow("newer", "fresh"), makeRow("older", "old")],
      isLoading: false,
      isReady: true,
      hasNextPage: true,
    };
    const { result } = renderHook(() => useMessageFeed("c-cache"));
    expect(result.current.data?.map((row) => row.id)).toEqual(["older", "newer"]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.hasOlder).toBe(true);
    expect(result.current.loadOlder).toBe(state.query.fetchNextPage);
  });

  it("保存済み行は表示するが、初回ネットワーク同期までは同期待ちを維持する", () => {
    state.query = {
      ...state.query,
      data: [makeRow("saved", "cached body")],
      isLoading: false,
      isReady: true,
    };
    const { result } = renderHook(() => useMessageFeed("c-cache"));
    // 表示は保存済み行。isLoading は RC の network-first で落ちている。
    expect(result.current.data?.map((row) => row.id)).toEqual(["saved"]);
    expect(result.current.isLoading).toBe(false);
    // 投稿先の消去・既読境界の確定はまだしない。
    expect(result.current.isInitialSyncLoading).toBe(true);

    state.networkSynced = true;
    const synced = renderHook(() => useMessageFeed("c-cache"));
    expect(synced.result.current.isInitialSyncLoading).toBe(false);
  });

  it("旧 IndexedDB の控えはオフラインで新形式にデータが無いときだけ読み、同期後に消す", async () => {
    const legacyRow = makeRow("legacy", "old cached body");
    await putLegacyEntry([legacyRow]);
    expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).not.toBeNull();
    try {
      state.isOnline = false;
      const { result, rerender } = renderHook(() => useMessageFeed(legacyChannel));
      await waitFor(() => expect(result.current.data?.map((row) => row.id)).toEqual(["legacy"]));
      // 表示はされるが、既読境界の確定は初回ネットワーク同期まで保留する。
      expect(result.current.isInitialSyncLoading).toBe(true);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.hasOlder).toBe(false);

      state.isOnline = true;
      state.networkSynced = true;
      rerender();
      await waitFor(async () =>
        expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).toBeNull(),
      );
    } finally {
      indexedDB.deleteDatabase(legacyFeedCacheDatabaseName(legacyNamespace));
    }
  });

  it("RC の状態フラグをそのまま公開する (isError に依存しない)", () => {
    state.query = {
      ...state.query,
      isLoading: false,
      isReady: true,
      isSyncError: true,
    };
    const { result } = renderHook(() => useMessageFeed("c-cache"));
    expect(result.current.isSyncError).toBe(true);
    expect(result.current.isLoadingError).toBe(false);
    expect(result.current.isCrashed).toBe(false);
  });
});
