// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { useChannelAccess } from "./useRealtime";
import type { ChannelRow } from "../lib/electric/types";

const fixture = vi.hoisted(() => ({
  members: [{ user_id: "other", channel_id: "private" }],
  syncing: true,
  networkSynced: true,
}));
vi.mock("@tanstack/react-db", async (original) => ({
  ...(await original<typeof import("@tanstack/react-db")>()),
  useLiveQuery: () => ({
    data: fixture.members,
    isLoading: fixture.syncing,
    isReady: !fixture.syncing,
    isLoadingError: false,
    isCrashed: false,
    isSyncError: false,
  }),
}));
vi.mock("./useInitialNetworkSync", async (original) => ({
  ...(await original<typeof import("./useInitialNetworkSync")>()),
  useInitialNetworkSync: () => fixture.networkSynced,
}));
vi.mock("./useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "me", isLoading: false, isAdmin: false }),
}));
vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({ channelUsers: {} }),
}));
const channel = { id: "private", is_private: true } as ChannelRow;
beforeEach(() => {
  fixture.members = [{ user_id: "other", channel_id: "private" }];
  fixture.syncing = true;
  fixture.networkSynced = false;
});

it("defers a non-membership decision until the current user's row can arrive", () => {
  const { result, rerender } = renderHook(() => useChannelAccess(channel));
  expect(result.current.isLoading).toBe(true);
  expect(result.current.isMembershipPending).toBe(true);
  expect(result.current.canRead).toBe(false);
  fixture.members = [...fixture.members, { user_id: "me", channel_id: "private" }];
  fixture.syncing = false;
  fixture.networkSynced = true;
  rerender();
  expect(result.current.isMembershipPending).toBe(false);
  expect(result.current.canRead).toBe(true);
});

it("denies access after initial sync confirms the user is not a member", () => {
  fixture.syncing = false;
  fixture.networkSynced = true;
  const { result } = renderHook(() => useChannelAccess(channel));
  expect(result.current.isMembershipPending).toBe(false);
  expect(result.current.canRead).toBe(false);
});

it("shows a cached membership before initial sync finishes", () => {
  fixture.members = [...fixture.members, { user_id: "me", channel_id: "private" }];
  const { result } = renderHook(() => useChannelAccess(channel));
  expect(result.current.isMembershipPending).toBe(false);
  expect(result.current.canRead).toBe(true);
});

it("keeps membership sync pending while only cached rows are available", () => {
  fixture.members = [...fixture.members, { user_id: "me", channel_id: "private" }];
  // networkTimeoutMs=0 では保存済み行から isLoading が落ちる。それだけでは
  // 「未参加」と断定できず、allUsers の購読を始めない。
  fixture.syncing = false;
  fixture.networkSynced = false;
  const { result } = renderHook(() => useChannelAccess(channel));
  expect(result.current.isLoading).toBe(false);
  expect(result.current.isSyncing).toBe(true);
});
