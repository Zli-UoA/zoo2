import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
}));

vi.mock("@tanstack/react-db", async (original) => ({
  ...(await original<typeof import("@tanstack/react-db")>()),
  useLiveInfiniteQuery: () => state.query,
}));

vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({
    messages: () => ({}),
    users: {},
  }),
}));

vi.mock("./useOptimisticDisplay", () => ({
  useOptimisticDisplay: (_channelId: string, rows: unknown) => rows,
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
