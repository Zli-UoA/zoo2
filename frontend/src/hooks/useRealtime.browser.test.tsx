import { act, renderHook, waitFor } from "@testing-library/react";
import type { Transaction } from "@tanstack/react-db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ENCRYPTED_CHANNEL_STORAGE_PREFIX,
  resetSeenEncryptedChannels,
} from "../lib/e2ee/encryptionGuard";
import { feedCacheDatabaseName, loadFeedCache } from "../lib/offline/feedCache";
import {
  useActiveChannels,
  useFeedCacheCiphertextCheck,
  useMessageFeed,
  useMyChannelMemberships,
} from "./useRealtime";
import { useWriteRunner } from "./useWriteRunner";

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
  /** サーバーから届いていない (base に無い) 行。 */
  unconfirmedIds: new Set<string>(),
  /** 楽観更新中 ($hasPendingWrites=true) の行。 */
  pendingIds: new Set<string>(),
  saveFails: false,
  messagesHaveErrors: false,
  progress: { startedAt: 0 },
  saveCalls: [] as Array<{ channelId: string; ids: string[] }>,
}));

const namespace = "feed-cache-test";
const channel = "c-cache";

function stubCollection() {
  return {
    get health() {
      return { hasErrors: state.messagesHaveErrors };
    },
    get: (key: string | number) => {
      const row = state.query.data.find((item) => item.id === key);
      if (!row) return undefined;
      return { ...row, $hasPendingWrites: state.pendingIds.has(String(key)) };
    },
    base: {
      get: (key: string | number) => {
        const id = String(key);
        if (state.pendingIds.has(id) || state.unconfirmedIds.has(id)) return undefined;
        return state.query.data.find((item) => item.id === id) ?? undefined;
      },
    },
  };
}

const messageCollection = stubCollection();

vi.mock("@tanstack/react-db", async (original) => ({
  ...(await original<typeof import("@tanstack/react-db")>()),
  useLiveInfiniteQuery: () => state.query,
  useLiveQuery: () => state.query,
}));

vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({
    messages: () => messageCollection,
    users: {},
    channels: {},
    channelUsers: {},
    namespace,
  }),
}));

vi.mock("./useOptimisticDisplay", () => ({
  useOptimisticDisplay: (_channelId: string, rows: unknown) => rows,
}));

vi.mock("./useInitialNetworkSync", async (original) => ({
  ...(await original<typeof import("./useInitialNetworkSync")>()),
  networkSyncProgress: () => state.progress,
  useInitialNetworkSync: (_collection: unknown, demand: { key: string } | null) => {
    if (!demand) return false;
    state.demandKeys.push(demand.key);
    if (demand.key.includes(`:${channel}:root:150`)) return state.catchupSynced;
    if (demand.key.includes(`:${channel}:root:50`)) return state.listSynced;
    return state.networkSynced;
  },
}));

vi.mock("../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: state.isOnline, namespace }),
}));

vi.mock("../lib/offline/feedCache", async (original) => {
  const actual = await original<typeof import("../lib/offline/feedCache")>();
  return {
    ...actual,
    saveFeedCache: (
      ns: string,
      channelId: string,
      rows: readonly { id: string }[],
      limit: number,
      observation: Parameters<typeof actual.saveFeedCache>[4],
    ) => {
      state.saveCalls.push({ channelId, ids: rows.map((row) => row.id) });
      return state.saveFails
        ? Promise.resolve()
        : actual.saveFeedCache(ns, channelId, rows, limit, observation);
    },
  };
});

vi.mock("./useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "u1", isAdmin: false, isLoading: false }),
}));

async function putFeedEntry(rows: unknown[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(feedCacheDatabaseName(namespace), 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("feeds", { keyPath: "channelId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("feeds", "readwrite");
      tx.objectStore("feeds").put({ channelId: channel, savedAt: Date.now(), rows });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function withFeedEntry(rows: unknown[], run: () => Promise<void>) {
  await putFeedEntry(rows);
  try {
    await run();
  } finally {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(feedCacheDatabaseName(namespace));
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }
}

function makeRow(id: string, content: string, rowChannel = channel) {
  return {
    id,
    channel_id: rowChannel,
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
  state.unconfirmedIds.clear();
  state.pendingIds.clear();
  state.saveFails = false;
  state.messagesHaveErrors = false;
  state.saveCalls = [];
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetSeenEncryptedChannels();
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(ENCRYPTED_CHANNEL_STORAGE_PREFIX)) {
      localStorage.removeItem(key);
    }
  }
});

describe("useMessageFeed", () => {
  it("最初のページが届くまで loading のままにする (保存済みでない要求)", () => {
    const { result } = renderHook(() => useMessageFeed(channel));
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
    const { result } = renderHook(() => useMessageFeed(channel));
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
    const { result } = renderHook(() => useMessageFeed(channel));
    expect(result.current.data?.map((row) => row.id)).toEqual(["saved"]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isInitialSyncLoading).toBe(true);

    state.listSynced = true;
    const synced = renderHook(() => useMessageFeed(channel));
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
    const list = renderHook(() => useMessageFeed(channel));
    const catchup = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
    expect(list.result.current.isInitialSyncLoading).toBe(false);
    expect(catchup.result.current.isInitialSyncLoading).toBe(true);
    expect(state.demandKeys).toContain(`messages:${namespace}:${channel}:root:50`);
    expect(state.demandKeys).toContain(`messages:${namespace}:${channel}:root:150`);

    state.catchupSynced = true;
    const synced = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
    expect(synced.result.current.isInitialSyncLoading).toBe(false);
  });

  it("オフラインでは控えを表示し、控えがある間は既読境界を確定しない", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      expect(await loadFeedCache(namespace, channel)).not.toBeNull();
      state.isOnline = false;
      const { result } = renderHook(() => useMessageFeed(channel));
      await waitFor(() => expect(result.current.data?.map((row) => row.id)).toEqual(["legacy"]));
      expect(result.current.isInitialSyncLoading).toBe(true);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.hasOlder).toBe(false);
    });
  });

  it("Wi-Fi は接続されているがサーバーに届かないときも控えを表示する", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, isLoading: false, isLoadingError: true, isReady: false };
      const feed = renderHook(() => useMessageFeed(channel));
      await waitFor(() =>
        expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
      );
      expect(feed.result.current.isLoading).toBe(false);
      expect(feed.result.current.isInitialSyncLoading).toBe(true);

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

  it("オンラインの応答待ちでも保存済みの控えをすぐ表示する", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, isLoading: true, isReady: false };
      const feed = renderHook(() => useMessageFeed(channel));
      await waitFor(
        () => expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
        { timeout: 500 },
      );
      // 控えを出している間も、この要求の初回ネットワーク同期は待つ。
      expect(feed.result.current.isInitialSyncLoading).toBe(true);
      expect(feed.result.current.isLoading).toBe(false);
      feed.unmount();
    });
  });

  it("RC の状態フラグをそのまま公開する (isError に依存しない)", () => {
    state.query = {
      ...state.query,
      isLoading: false,
      isReady: true,
      isSyncError: true,
    };
    const { result } = renderHook(() => useMessageFeed(channel));
    expect(result.current.isSyncError).toBe(true);
    expect(result.current.isLoadingError).toBe(false);
    expect(result.current.isCrashed).toBe(false);
  });

  it("通常一覧の更新は確定行だけを控えに保存する", async () => {
    state.query = {
      ...state.query,
      data: [makeRow("m1", "one"), makeRow("m2", "two")],
      isLoading: false,
      isReady: true,
    };
    state.listSynced = true;
    renderHook(() => useMessageFeed(channel));
    await waitFor(() => expect(state.saveCalls).toHaveLength(1), { timeout: 3_000 });
    expect(state.saveCalls[0]?.ids).toEqual(["m2", "m1"]);
  });

  it("楽観更新中・未確定の行は控えに保存しない", async () => {
    state.query = {
      ...state.query,
      data: [
        makeRow("confirmed", "confirmed"),
        makeRow("pending", "pending"),
        makeRow("new", "new"),
      ],
      isLoading: false,
      isReady: true,
    };
    state.pendingIds.add("pending");
    state.unconfirmedIds.add("new");
    state.listSynced = true;
    renderHook(() => useMessageFeed(channel));
    await waitFor(() => expect(state.saveCalls).toHaveLength(1), { timeout: 3_000 });
    expect(state.saveCalls[0]?.ids).toEqual(["confirmed"]);
  });

  it("保存に失敗したら旧控えを残す (削除条件に persistenceStatus を使わない)", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = {
        ...state.query,
        data: [makeRow("fresh", "new body")],
        isLoading: false,
        isReady: true,
      };
      state.listSynced = true;
      state.saveFails = true;
      renderHook(() => useMessageFeed(channel));
      await waitFor(() => expect(state.saveCalls).toHaveLength(1), { timeout: 3_000 });
      expect(await loadFeedCache(namespace, channel)).not.toBeNull();
      expect((await loadFeedCache<{ id: string }>(namespace, channel))?.rows).toEqual([
        makeRow("legacy", "old cached body"),
      ]);
    });
  });

  it("削除が同期されて 0 件になったら控えを消す", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, data: [], isLoading: false, isReady: true };
      state.listSynced = true;
      renderHook(() => useMessageFeed(channel));
      await waitFor(async () => expect(await loadFeedCache(namespace, channel)).toBeNull(), {
        timeout: 3_000,
      });
    });
  });

  it("初回取得待ちの 0 件では控えを保持する", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, data: [], isLoading: true, isReady: false };
      renderHook(() => useMessageFeed(channel));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await loadFeedCache(namespace, channel)).not.toBeNull();
    });
  });

  it("キャッチアップが正常に 0 件で同期したら控えを出さず空を反映する", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, data: [], isLoading: false, isReady: true };
      state.catchupSynced = true;
      const catchup = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
      await new Promise((resolve) => setTimeout(resolve, 1_800));
      expect(catchup.result.current.data).toEqual([]);
      expect(catchup.result.current.isInitialSyncLoading).toBe(false);
      expect(await loadFeedCache(namespace, channel)).toBeNull();
    });
  });

  it("削除の応答待ちの間は控えを残し、確定後に消す", async () => {
    await withFeedEntry([makeRow("only", "body")], async () => {
      state.query = {
        ...state.query,
        data: [makeRow("only", "body")],
        isLoading: false,
        isReady: true,
      };
      state.listSynced = true;
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const harness = renderHook(() => ({
        feed: useMessageFeed(channel),
        write: useWriteRunner(channel),
      }));
      await act(async () => {
        void harness.result.current.write.run(() => {
          // 楽観削除は書き込みを保留にしてからクエリに反映される。
          state.query = { ...state.query, data: [] };
          return { when: () => pending } as unknown as Transaction;
        });
      });
      expect(harness.result.current.write.isPending).toBe(true);
      // 1 秒の保存/消去タイマーが回っても、未確定の削除では控えを消さない。
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      expect(await loadFeedCache(namespace, channel)).not.toBeNull();
      await act(async () => {
        settle();
      });
      await waitFor(async () => expect(await loadFeedCache(namespace, channel)).toBeNull(), {
        timeout: 3_000,
      });
      expect(harness.result.current.write.isPending).toBe(false);
    });
  });

  it("初回同期で表示した新着はすぐ保存する", async () => {
    const old = makeRow("old", "保存済みの本文");
    const fresh = makeRow("fresh", "同期で届いた本文");
    await withFeedEntry([old], async () => {
      state.query = {
        ...state.query,
        data: [old],
        isLoading: false,
        isReady: true,
      };
      const feed = renderHook(() => useMessageFeed(channel));
      expect(state.saveCalls).toEqual([]);

      await act(async () => {
        state.query = { ...state.query, data: [fresh, old] };
        state.listSynced = true;
        feed.rerender();
      });
      expect(feed.result.current.data?.at(-1)?.id).toBe(fresh.id);
      feed.unmount();

      await waitFor(async () =>
        expect((await loadFeedCache<{ id: string }>(namespace, channel))?.rows.at(-1)?.id).toBe(
          fresh.id,
        ),
      );
    });
  });

  it("複数件のうち 1 件が削除待ちの間は控えを上書きせず、確定後に更新する", async () => {
    const rows = [makeRow("a", "A"), makeRow("b", "B")];
    await withFeedEntry(rows, async () => {
      state.query = {
        ...state.query,
        data: [...rows].reverse(),
        isLoading: false,
        isReady: true,
      };
      state.listSynced = true;
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const harness = renderHook(() => ({
        feed: useMessageFeed(channel),
        write: useWriteRunner(channel),
      }));
      try {
        await act(async () => {
          void harness.result.current.write.run(() => {
            // 実際の書き込みと同じ順序で、保留を登録してから楽観削除を反映する。
            state.query = { ...state.query, data: rows.slice(0, 1) };
            return { when: () => pending } as unknown as Transaction;
          });
        });
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(
          (await loadFeedCache<{ id: string }>(namespace, channel))?.rows.map((row) => row.id),
        ).toEqual(["a", "b"]);
      } finally {
        await act(async () => settle());
      }
      await waitFor(
        async () =>
          expect(
            (await loadFeedCache<{ id: string }>(namespace, channel))?.rows.map((row) => row.id),
          ).toEqual(["a"]),
        { timeout: 3_000 },
      );
    });
  });

  it("A の書き込み待ち中でも B の最新ページが控えに保存される", async () => {
    await withFeedEntry([], async () => {
      const other = "c-other";
      state.query = {
        ...state.query,
        data: [makeRow("b-fresh", "B の最新本文", other)],
        isLoading: false,
        isReady: true,
      };
      state.networkSynced = true;
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const harness = renderHook(() => ({
        aFeed: useMessageFeed(channel),
        bFeed: useMessageFeed(other),
        aWrite: useWriteRunner(channel),
      }));
      await act(async () => {
        void harness.result.current.aWrite.run(
          () => ({ when: () => pending }) as unknown as Transaction,
        );
      });
      expect(harness.result.current.aWrite.isPending).toBe(true);
      // A の未確定書き込みは A のスコープだけに留まり、B の保存は止めない。
      await waitFor(
        () => expect(state.saveCalls.some((call) => call.channelId === other)).toBe(true),
        { timeout: 3_000 },
      );
      expect(state.saveCalls.find((call) => call.channelId === other)?.ids).toEqual(["b-fresh"]);
      await act(async () => {
        settle();
      });
    });
  });

  it("A と同じチャンネルの削除待ちでは控えが保持される", async () => {
    await withFeedEntry([makeRow("only", "body")], async () => {
      state.query = {
        ...state.query,
        data: [makeRow("only", "body")],
        isLoading: false,
        isReady: true,
      };
      state.listSynced = true;
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const harness = renderHook(() => ({
        feed: useMessageFeed(channel),
        write: useWriteRunner(channel),
      }));
      await act(async () => {
        void harness.result.current.write.run(() => {
          state.query = { ...state.query, data: [] };
          return { when: () => pending } as unknown as Transaction;
        });
      });
      expect(harness.result.current.write.isPending).toBe(true);
      // 同じチャンネルの削除が確定するまでは、直前の控えを消さない。
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      expect(await loadFeedCache(namespace, channel)).not.toBeNull();
      await act(async () => {
        settle();
      });
      await waitFor(async () => expect(await loadFeedCache(namespace, channel)).toBeNull(), {
        timeout: 3_000,
      });
    });
  });

  it("控えを表示している間は既読境界を確定しない", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, data: [], isLoading: false, isReady: true };
      // この要求のネットワーク同期は既に完了しているが、オフラインで控えを見せている。
      state.listSynced = true;
      state.isOnline = false;
      const feed = renderHook(() => useMessageFeed(channel));
      await waitFor(() =>
        expect(feed.result.current.data?.map((row) => row.id)).toEqual(["legacy"]),
      );
      expect(feed.result.current.isInitialSyncLoading).toBe(true);
    });
  });

  it("キャッチアップの空応答後に通信が切れても控えを再表示しない", async () => {
    await withFeedEntry([makeRow("legacy", "old cached body")], async () => {
      state.query = { ...state.query, data: [], isLoading: false, isReady: true };
      state.catchupSynced = true;
      const catchup = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(catchup.result.current.data).toEqual([]);
      expect(catchup.result.current.isInitialSyncLoading).toBe(false);
      await act(async () => {
        state.isOnline = false;
        catchup.rerender();
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      // 正常な空応答を記録済みなので、通信断でも古い控えは復活しない。
      expect(catchup.result.current.data).toEqual([]);
      expect(await loadFeedCache(namespace, channel)).toBeNull();
    });
  });
});

describe("useFeedCacheCiphertextCheck", () => {
  it("ライブ行が先に届いて useMessageFeed がキャッシュ表示を打ち切っても、保存済みページの暗号文を検知する", async () => {
    await withFeedEntry([{ ...makeRow("legacy-enc", ""), ciphertext: "megolm-blob" }], async () => {
      // ライブ行が 1 件すでに届いている（useMessageFeed の wantCache は false）。
      state.query = {
        ...state.query,
        data: [makeRow("live-plain", "plaintext from downgraded server")],
        isLoading: false,
        isReady: true,
      };
      state.listSynced = true;
      const hook = renderHook(() => ({
        feed: useMessageFeed(channel),
        check: useFeedCacheCiphertextCheck(channel, { enabled: true }),
      }));
      expect(hook.result.current.check).toEqual({
        hasCiphertext: false,
        checking: true,
        failed: false,
      });
      await waitFor(() => expect(hook.result.current.check.checking).toBe(false));
      // ライブ行の上書きが先に走った場合でも、暗号文の検知か encryptionGuard への引き継ぎのいずれかが必ず成立する。
      expect(
        hook.result.current.check.hasCiphertext ||
          localStorage.getItem(`${ENCRYPTED_CHANNEL_STORAGE_PREFIX}${channel}`) === "1",
      ).toBe(true);
      expect(hook.result.current.check.failed).toBe(false);
    });
  });

  it("IndexedDB 読み取り失敗時は checking=true・failed=true で保留し、retryNonce の更新で再試行できる", async () => {
    vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    const hook = renderHook(
      ({ retryNonce }: { retryNonce: number }) =>
        useFeedCacheCiphertextCheck(channel, { enabled: true, retryNonce }),
      { initialProps: { retryNonce: 0 } },
    );

    expect(hook.result.current).toEqual({
      hasCiphertext: false,
      checking: true,
      failed: false,
    });
    await waitFor(() =>
      expect(hook.result.current).toEqual({
        hasCiphertext: false,
        checking: true,
        failed: true,
      }),
    );

    hook.rerender({ retryNonce: 1 });
    await waitFor(() =>
      expect(hook.result.current).toEqual({
        hasCiphertext: false,
        checking: false,
        failed: false,
      }),
    );
  });

  it("無効にしてから有効に戻したら、前の結果を使わず確かめ直すまで checking=true にする", async () => {
    const hook = renderHook(
      ({ enabled }: { enabled: boolean }) => useFeedCacheCiphertextCheck(channel, { enabled }),
      { initialProps: { enabled: true } },
    );
    await waitFor(() =>
      expect(hook.result.current).toEqual({ hasCiphertext: false, checking: false, failed: false }),
    );

    hook.rerender({ enabled: false });
    expect(hook.result.current).toEqual({ hasCiphertext: false, checking: false, failed: false });

    hook.rerender({ enabled: true });
    expect(hook.result.current.checking).toBe(true);
    await waitFor(() => expect(hook.result.current.checking).toBe(false));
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

it("キャッチアップで同期した最新50件を、開き直した直後の本文に使う", async () => {
  const old = { ...makeRow("dec06", "old"), created_at: "2026-12-06 12:00:00.000" };
  const latest = { ...makeRow("dec12", "new"), created_at: "2026-12-12 12:00:00.000" };
  const history = Array.from({ length: 50 }, (_, i) => makeRow(`history-${i}`, "history"));
  await withFeedEntry([old], async () => {
    const feed = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
    await waitFor(() => expect(feed.result.current.data?.at(-1)?.id).toBe(old.id));
    state.query = {
      ...state.query,
      data: [latest, ...history, old],
      isLoading: false,
      isReady: true,
    };
    state.catchupSynced = true;
    feed.rerender();
    expect(feed.result.current.data?.at(-1)?.id).toBe(latest.id);
    feed.unmount();
    await waitFor(async () => {
      const entry = await loadFeedCache<{ id: string }>(namespace, channel);
      expect(entry?.rows).toHaveLength(50);
      expect(entry?.rows.at(-1)?.id).toBe(latest.id);
    });

    state.query = { ...state.query, data: [], isLoading: true, isReady: false };
    state.catchupSynced = false;
    const reopened = renderHook(() => useMessageFeed(channel, { pageSize: 150 }));
    await waitFor(() => expect(reopened.result.current.data?.at(-1)?.id).toBe(latest.id));
    expect(reopened.result.current.isInitialSyncLoading).toBe(true);
  });
});

it("通常画面で初回同期後に届いた新着と末尾の削除を、離脱しても保存する", async () => {
  const old = makeRow("old", "old");
  const latest = makeRow("latest", "new");
  await withFeedEntry([old], async () => {
    state.listSynced = true;
    state.query = { ...state.query, data: [old], isLoading: false, isReady: true };
    const feed = renderHook(() => useMessageFeed(channel));
    state.query = { ...state.query, data: [latest, old] };
    feed.rerender();
    expect(feed.result.current.data?.at(-1)?.id).toBe(latest.id);
    feed.unmount();
    await waitFor(async () =>
      expect((await loadFeedCache<{ id: string }>(namespace, channel))?.rows.at(-1)?.id).toBe(
        latest.id,
      ),
    );

    const reopened = renderHook(() => useMessageFeed(channel));
    state.query = { ...state.query, data: [old] };
    reopened.rerender();
    expect(reopened.result.current.data?.at(-1)?.id).toBe(old.id);
    reopened.unmount();
    await waitFor(async () =>
      expect((await loadFeedCache<{ id: string }>(namespace, channel))?.rows.at(-1)?.id).toBe(
        old.id,
      ),
    );
  });
});

it("未同期のコレクションに古い行があっても最新の控えを書き換えない", async () => {
  const saved = makeRow("saved", "saved");
  await withFeedEntry([saved], async () => {
    state.query = {
      ...state.query,
      data: [makeRow("old", "old")],
      isLoading: false,
      isReady: true,
    };
    const feed = renderHook(() => useMessageFeed(channel));
    expect(feed.result.current.isInitialSyncLoading).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(state.saveCalls).toEqual([]);
    expect((await loadFeedCache(namespace, channel))?.rows).toEqual([saved]);
  });
});

it("通常画面の先読みは保存し、キャッチアップの先読みは控えを変更しない", async () => {
  const old = makeRow("old", "old");
  await withFeedEntry([old], async () => {
    state.catchupSynced = true;
    state.query = { ...state.query, data: [], isLoading: false, isReady: true };
    const catchup = renderHook(() => useMessageFeed(channel, { pageSize: 150, prefetch: true }));
    expect(catchup.result.current.isInitialSyncLoading).toBe(false);
    expect(state.saveCalls).toEqual([]);
    expect((await loadFeedCache(namespace, channel))?.rows).toEqual([old]);
    catchup.unmount();

    const latest = makeRow("latest", "new");
    state.listSynced = true;
    state.query = { ...state.query, data: [latest] };
    renderHook(() => useMessageFeed(channel, { prefetch: true }));
    await waitFor(async () =>
      expect((await loadFeedCache(namespace, channel))?.rows).toEqual([latest]),
    );
  });
});

it("投稿者情報の同期エラー中も確定した新着を保存し、空の結果では控えを維持する", async () => {
  const old = makeRow("old", "old");
  const latest = makeRow("new", "new");
  await withFeedEntry([old], async () => {
    state.listSynced = true;
    state.query = { ...state.query, data: [old], isLoading: false, isReady: true };
    const feed = renderHook(() => useMessageFeed(channel));
    state.query = { ...state.query, data: [latest, old], isSyncError: true };
    feed.rerender();
    expect(feed.result.current.data?.at(-1)?.id).toBe(latest.id);
    state.query = { ...state.query, data: [] };
    feed.rerender();
    feed.unmount();
    await waitFor(async () => {
      const cached = await loadFeedCache<{ id: string }>(namespace, channel);
      expect(cached?.rows.at(-1)?.id).toBe(latest.id);
    });
  });
});

it("本文側の同期が回復したら、表示が同じでも最新の控えを保存する", async () => {
  const old = makeRow("old", "old");
  const latest = makeRow("new", "new");
  await withFeedEntry([old], async () => {
    state.listSynced = true;
    state.messagesHaveErrors = true;
    state.query = {
      ...state.query,
      data: [latest],
      isLoading: false,
      isReady: true,
      isSyncError: true,
    };
    const feed = renderHook(() => useMessageFeed(channel));
    expect(state.saveCalls).toEqual([]);

    state.messagesHaveErrors = false;
    state.query = { ...state.query, isSyncError: false };
    feed.rerender();
    await waitFor(async () =>
      expect((await loadFeedCache(namespace, channel))?.rows).toEqual([latest]),
    );
  });
});
