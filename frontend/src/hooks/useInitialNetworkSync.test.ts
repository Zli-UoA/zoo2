// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  collectionDemand,
  messageFeedDemand,
  networkSyncProgress,
  useInitialNetworkSync,
} from "./useInitialNetworkSync";

const mocks = vi.hoisted(() => ({
  calls: [] as Array<(message: unknown) => boolean>,
  pending: [] as Array<{
    resolve: (value: boolean) => void;
    reject: (reason?: unknown) => void;
  }>,
}));

function makeCollection() {
  return {
    utils: {
      awaitMatch: (match: (message: unknown) => boolean) => {
        mocks.calls.push(match);
        return new Promise<boolean>((resolve, reject) => {
          mocks.pending.push({ resolve, reject });
        });
      },
    },
  };
}

afterEach(() => {
  mocks.calls = [];
  mocks.pending = [];
  vi.useRealTimers();
});

it("保存済み行だけでは同期完了にせず、ネットワーク由来の change で完了にする", async () => {
  const collection = makeCollection();
  const demand = collectionDemand("test-1", "channels");
  const { result, unmount } = renderHook(() => useInitialNetworkSync(collection, demand));
  expect(result.current).toBe(false);

  // 復元された行や楽観更新は match に載らない。
  expect(mocks.calls[0]!({ headers: undefined })).toBe(false);
  expect(mocks.calls[0]!({ headers: { operation: "insert" } })).toBe(true);
  expect(mocks.calls[0]!({ headers: { control: "up-to-date" } })).toBe(true);

  await act(async () => {
    mocks.pending[0]!.resolve(true);
  });
  expect(result.current).toBe(true);
  unmount();

  // 同じ要求を開き直しても、もう待たない。
  const again = renderHook(() => useInitialNetworkSync(collection, demand));
  expect(again.result.current).toBe(true);
  expect(mocks.calls).toHaveLength(1);
  again.unmount();
});

it("待機が切れても再待機し、オンライン復帰後の up-to-date で完了にする", async () => {
  vi.useFakeTimers();
  const collection = makeCollection();
  const demand = collectionDemand("test-2", "channels");
  const { result, unmount } = renderHook(() => useInitialNetworkSync(collection, demand));
  expect(result.current).toBe(false);

  await act(async () => {
    mocks.pending[0]!.reject(new Error("offline"));
  });
  expect(result.current).toBe(false);
  expect(mocks.pending).toHaveLength(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(mocks.pending).toHaveLength(2);
  await act(async () => {
    mocks.pending[1]!.resolve(true);
  });
  expect(result.current).toBe(true);
  unmount();
});

it("awaitMatch を持たない fixture コレクションでは同期待ちのままにする", () => {
  const { result, unmount } = renderHook(() =>
    useInitialNetworkSync({}, collectionDemand("test-3", "channels")),
  );
  expect(result.current).toBe(false);
  unmount();
});

/**
 * 通常一覧 (50) の subset-end は届いても、キャッチアップ (150) の要求は未同期のまま。
 * Electric の `subset-end` control message は headers に where / params / limit を載せる。
 */
it("要求 (parentId + pageSize) 単位に同期済みを記録し、50 件で 150 件を同期済みにしない", async () => {
  const collection = makeCollection();
  const listDemand = messageFeedDemand("test-4", "c1", null, 50);
  const catchupDemand = messageFeedDemand("test-4", "c1", null, 150);
  const list = renderHook(() => useInitialNetworkSync(collection, listDemand));
  const catchup = renderHook(() => useInitialNetworkSync(collection, catchupDemand));
  expect(list.result.current).toBe(false);
  expect(catchup.result.current).toBe(false);
  expect(mocks.calls).toHaveLength(2);

  const listEnd = {
    headers: {
      control: "subset-end",
      where: '"parent_id" IS NULL AND "deleted_at" IS NULL AND "created_at" < $1',
      params: { "1": "2026-01-01 00:00:00.000" },
      limit: 51,
    },
  };
  const catchupEnd = { ...listEnd, headers: { ...listEnd.headers, limit: 151 } };
  // 同じコレクションでも matcher は要求ごとに異なる。
  expect(mocks.calls[0]!(listEnd)).toBe(true);
  expect(mocks.calls[1]!(listEnd)).toBe(false);
  expect(mocks.calls[1]!(catchupEnd)).toBe(true);

  await act(async () => {
    mocks.pending[0]!.resolve(true);
  });
  expect(list.result.current).toBe(true);
  expect(catchup.result.current).toBe(false);

  list.unmount();
  catchup.unmount();

  // 150 件の応答は別キーとして記録され、開き直しても 50 件側に影響しない。
  const again = renderHook(() => useInitialNetworkSync(collection, catchupDemand));
  expect(again.result.current).toBe(false);
  again.unmount();
});

it("スレッドの返信要求は parent_id と pageSize の両方で照合する", async () => {
  const demand = messageFeedDemand("test-5", "c1", "root-1", 50);
  const rootDemand = messageFeedDemand("test-5", "c1", null, 50);
  expect(demand.key).not.toBe(rootDemand.key);

  const collection = makeCollection();
  const thread = renderHook(() => useInitialNetworkSync(collection, demand));
  const root = renderHook(() => useInitialNetworkSync(collection, rootDemand));
  const threadEnd = {
    headers: {
      control: "subset-end",
      where: '"parent_id" = $1 AND "deleted_at" IS NULL',
      params: { "1": "root-1" },
      limit: 50,
    },
  };
  expect(mocks.calls[0]!(threadEnd)).toBe(true);
  expect(mocks.calls[1]!(threadEnd)).toBe(false);
  expect(
    mocks.calls[0]!({
      headers: { ...threadEnd.headers, params: { "1": "other-root" } },
    }),
  ).toBe(false);
  await act(async () => {
    mocks.pending[0]!.resolve(true);
  });
  expect(thread.result.current).toBe(true);
  expect(root.result.current).toBe(false);
  thread.unmount();
  root.unmount();
});

it("初回同期の後も同じコレクションで新しい snapshot とライブの位置を記録する", async () => {
  const collection = makeCollection();
  const demand = messageFeedDemand("feed", "c1", null, 50);
  const { result, unmount } = renderHook(() => useInitialNetworkSync(collection, demand, true));
  const snapshot = (position: string) => ({
    headers: { control: "snapshot-end", database_lsn: position },
  });
  const subset = { headers: { control: "subset-end", where: '"parent_id" IS NULL', limit: 51 } };
  expect(mocks.calls[0]!(snapshot("9007199254740992"))).toBe(false);
  expect(mocks.calls[0]!(subset)).toBe(true);
  await act(async () => {
    mocks.pending[0]!.resolve(true);
  });
  expect(result.current).toBe(true);
  expect(networkSyncProgress(collection, demand.key)?.position).toBe(9007199254740992n);
  unmount();

  const reopened = renderHook(() => useInitialNetworkSync(collection, demand, true));
  expect(reopened.result.current).toBe(true);
  expect(mocks.calls[2]!(snapshot("9007199254740993"))).toBe(false);
  expect(mocks.calls[2]!(subset)).toBe(true);
  await act(async () => {
    mocks.pending[2]!.resolve(true);
  });
  expect(networkSyncProgress(collection, demand.key)?.position).toBe(9007199254740993n);
  expect(
    mocks.calls[3]!({
      headers: { control: "up-to-date", global_last_seen_lsn: "9007199254740994" },
    }),
  ).toBe(false);
  expect(mocks.calls[3]!({ headers: { operation: "insert" } })).toBe(false);
  expect(
    mocks.calls[3]!({
      headers: { control: "up-to-date", global_last_seen_lsn: "9007199254740994" },
    }),
  ).toBe(true);
  await act(async () => {
    mocks.pending[3]!.resolve(true);
  });
  expect(networkSyncProgress(collection, demand.key)?.position).toBe(9007199254740994n);
});

it("WAL 位置がない最新ページでは、応答を待ち始めた時刻より実際の要求開始時刻を使う", async () => {
  let requestStart = 10;
  const collection = makeCollection();
  Object.assign(collection.utils, { messageSnapshotStartedAt: () => requestStart });
  const demand = messageFeedDemand("feed", "c1", null, 50);
  const { result } = renderHook(() => useInitialNetworkSync(collection, demand, true));
  const subset = { headers: { control: "subset-end", where: '"parent_id" IS NULL', limit: 51 } };

  expect(mocks.calls[0]!(subset)).toBe(true);
  await act(async () => {
    mocks.pending[0]!.resolve(true);
  });
  expect(networkSyncProgress(collection, demand.key)?.startedAt).toBe(10);

  requestStart = 20;
  expect(
    mocks.calls[1]!({
      headers: { ...subset.headers, where: '"parent_id" IS NULL AND "created_at" < $1' },
    }),
  ).toBe(false);
  expect(networkSyncProgress(collection, demand.key)?.startedAt).toBe(10);

  expect(mocks.calls[1]!(subset)).toBe(true);
  await act(async () => {
    mocks.pending[1]!.resolve(true);
  });
  expect(result.current).toBe(true);
  expect(networkSyncProgress(collection, demand.key)).toMatchObject({
    startedAt: 20,
    position: undefined,
  });
});
