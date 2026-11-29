import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  legacyFeedCacheDatabaseName,
  loadLegacyFeedCache,
} from "../lib/offline/legacyFeedCacheInterim";
import { useActiveChannels, useMessageFeed, useMyChannelMemberships } from "./useRealtime";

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
  listSynced: false,
  catchupSynced: false,
  demandKeys: [] as string[],
  isOnline: true,
  persistenceStatus: "ready" as "ready" | "unavailable",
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

function deleteLegacyDatabase() {
  return new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(legacyFeedCacheDatabaseName(legacyNamespace));
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

/** 旧控えを置いてテストを実行し、必ずデータベースを消す。 */
async function withLegacyEntry(rows: unknown[], run: () => Promise<void>) {
  await putLegacyEntry(rows);
  try {
    await run();
  } finally {
    await deleteLegacyDatabase();
  }
}

vi.mock("@tanstack/react-db", async (original) => ({
  ...(await original<typeof import("@tanstack/react-db")>()),
  useLiveInfiniteQuery: () => state.query,
  useLiveQuery: () => state.query,
}));

vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({
    messages: () => ({}),
    users: {},
    channels: {},
    channelUsers: {},
    namespace: legacyNamespace,
  }),
}));

vi.mock("./useOptimisticDisplay", () => ({
  useOptimisticDisplay: (_channelId: string, rows: unknown) => rows,
}));

vi.mock("./useInitialNetworkSync", async (original) => ({
  ...(await original<typeof import("./useInitialNetworkSync")>()),
  useInitialNetworkSync: (_collection: unknown, demand: { key: string } | null) => {
    if (!demand) return false;
    state.demandKeys.push(demand.key);
    if (demand.key.includes(`:${legacyChannel}:root:150`)) return state.catchupSynced;
    if (demand.key.includes(`:${legacyChannel}:root:50`)) return state.listSynced;
    return state.networkSynced;
  },
}));

vi.mock("../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({
    isOnline: state.isOnline,
    persistenceStatus: state.persistenceStatus,
    namespace: legacyNamespace,
  }),
}));

vi.mock("./useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "u1", isAdmin: false, isLoading: false }),
}));

function makeRow(id: string, content: string) {
  return {
    id,
    channel_id: legacyChannel,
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

beforeEach(() => {
  state.networkSynced = false;
  state.listSynced = false;
  state.catchupSynced = false;
  state.demandKeys = [];
  state.isOnline = true;
  state.persistenceStatus = "ready";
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

describe("useMessageFeed", () => {
  it("最初のページが届くまで loading のままにする (保存済みでない要求)", () => {
    const { result } = renderHook(() => useMessageFeed(legacyChannel));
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
    const { result } = renderHook(() => useMessageFeed(legacyChannel));
    expect(result.current.data?.map((row) => row.id)).toEqual(["older", "newer"]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.hasOlder).toBe(true);
    expect(result.current.loadOlder).toBe(state.query.fetchNextPage);
  });

  it("保存済み行は表示するが、この要求の初回ネットワーク同期までは同期待ちを維持する", () => {
    state.query = {
      ...state.query,
      data: [makeRow("saved", "cached body")],
      isLoading: false,
      isReady: true,
    };
    const { result } = renderHook(() => useMessageFeed(legacyChannel));
    // 表示は保存済み行。isLoading は RC の network-first で落ちている。
    expect(result.current.data?.map((row) => row.id)).toEqual(["saved"]);
    expect(result.current.isLoading).toBe(false);
    // 投稿先の消去・既読境界の確定はまだしない。
    expect(result.current.isInitialSyncLoading).toBe(true);

    state.listSynced = true;
    const synced = renderHook(() => useMessageFeed(legacyChannel));
    expect(synced.result.current.isInitialSyncLoading).toBe(false);
  });

  it("通常一覧 50 件の同期ではキャッチアップ 150 件の既読境界を確定しない", () => {
    state.query = {
      ...state.query,
      data: [makeRow("saved", "cached body")],
      isLoading: false,
      isReady: true,
    };
    state.listSynced = true;
    const list = renderHook(() => useMessageFeed(legacyChannel));
    const catchup = renderHook(() => useMessageFeed(legacyChannel, { pageSize: 150 }));
    expect(list.result.current.isInitialSyncLoading).toBe(false);
    expect(catchup.result.current.isInitialSyncLoading).toBe(true);
    expect(state.demandKeys).toContain(`messages:${legacyNamespace}:${legacyChannel}:root:50`);
    expect(state.demandKeys).toContain(`messages:${legacyNamespace}:${legacyChannel}:root:150`);

    state.catchupSynced = true;
    const synced = renderHook(() => useMessageFeed(legacyChannel, { pageSize: 150 }));
    expect(synced.result.current.isInitialSyncLoading).toBe(false);
  });

  it("旧 IndexedDB の控えはオフラインで新形式にデータが無いときだけ読み、同期後に消す", async () => {
    const legacyRow = makeRow("legacy", "old cached body");
    await withLegacyEntry([legacyRow], async () => {
      expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).not.toBeNull();
      state.isOnline = false;
      const { result, rerender } = renderHook(() => useMessageFeed(legacyChannel));
      await waitFor(() => expect(result.current.data?.map((row) => row.id)).toEqual(["legacy"]));
      // 表示はされるが、既読境界の確定は初回ネットワーク同期まで保留する。
      expect(result.current.isInitialSyncLoading).toBe(true);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.hasOlder).toBe(false);

      state.isOnline = true;
      state.listSynced = true;
      rerender();
      await waitFor(async () =>
        expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).toBeNull(),
      );
    });
  });

  it("キャッチアップ 150 件だけが成功しても旧控えは消さない", async () => {
    await withLegacyEntry([makeRow("legacy", "old cached body")], async () => {
      state.isOnline = false;
      const feed = renderHook(() => useMessageFeed(legacyChannel, { pageSize: 150 }));
      await waitFor(() =>
        expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
      );

      state.isOnline = true;
      state.catchupSynced = true;
      feed.rerender();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).not.toBeNull();

      // キャッチアップのインスタンスは pageSize が違うので削除しない。
      state.listSynced = true;
      feed.rerender();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).not.toBeNull();

      // 通常一覧 50 件を開いて同期して初めて消える。
      const list = renderHook(() => useMessageFeed(legacyChannel));
      await waitFor(async () =>
        expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).toBeNull(),
      );
      list.unmount();
    });
  });

  it("OPFS が使えない (メモリのみ) ときは旧控えを残す", async () => {
    await withLegacyEntry([makeRow("legacy", "old cached body")], async () => {
      state.persistenceStatus = "unavailable";
      const feed = renderHook(() => useMessageFeed(legacyChannel));
      state.listSynced = true;
      feed.rerender();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await loadLegacyFeedCache(legacyNamespace, legacyChannel)).not.toBeNull();
    });
  });

  it("Wi-Fi は接続されているがサーバーに届かないときも旧控えを表示する", async () => {
    await withLegacyEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, isLoading: false, isLoadingError: true, isReady: false };
      const feed = renderHook(() => useMessageFeed(legacyChannel));
      await waitFor(() =>
        expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
      );
      expect(feed.result.current.isLoading).toBe(false);
      // エラーで同期待ちを解除して既読境界を確定しない。
      expect(feed.result.current.isInitialSyncLoading).toBe(true);
      // 最新ページが届いたら新しい形式へ切り替える。
      state.query = {
        ...state.query,
        isLoadingError: false,
        isLoading: false,
        isReady: true,
        data: [makeRow("fresh", "new body")],
      };
      state.listSynced = true;
      feed.rerender();
      await waitFor(() =>
        expect(feed.result.current.data?.map((row) => row.id)).toEqual(["fresh"]),
      );
    });
  });

  it("応答が 1.5 秒を超えたら旧控えを表示し、タイマーは unmount で止まる", async () => {
    await withLegacyEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, isLoading: true, isReady: false };
      const feed = renderHook(() => useMessageFeed(legacyChannel));
      expect(feed.result.current.data).toEqual([]);
      // 期限前は読み込み待ちのまま。
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(feed.result.current.data).toEqual([]);

      await waitFor(
        () => expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
        { timeout: 3_000 },
      );
      feed.unmount();
      // タイマーが cleanup されていれば、unmount 後に状態を更新しない。
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  });

  it("RC の状態フラグをそのまま公開する (isError に依存しない)", () => {
    state.query = {
      ...state.query,
      isLoading: false,
      isReady: true,
      isSyncError: true,
    };
    const { result } = renderHook(() => useMessageFeed(legacyChannel));
    expect(result.current.isSyncError).toBe(true);
    expect(result.current.isLoadingError).toBe(false);
    expect(result.current.isCrashed).toBe(false);
  });
});

describe("初回同期が失敗しても投稿先を消さない", () => {
  it("useActiveChannels と useMyChannelMemberships は取得失敗で同期待ちを解除しない", () => {
    state.query = {
      ...state.query,
      data: [],
      isLoading: false,
      isLoadingError: true,
    };
    const channels = renderHook(() => useActiveChannels());
    const memberships = renderHook(() => useMyChannelMemberships());
    expect(channels.result.current.isInitialSyncLoading).toBe(true);
    expect(memberships.result.current.isInitialSyncLoading).toBe(true);

    state.query = { ...state.query, isLoadingError: false, isCrashed: true };
    const crashed = renderHook(() => useActiveChannels());
    expect(crashed.result.current.isInitialSyncLoading).toBe(true);

    state.networkSynced = true;
    const synced = renderHook(() => useActiveChannels());
    expect(synced.result.current.isInitialSyncLoading).toBe(false);
  });
});
