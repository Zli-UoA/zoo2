// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { MUTED_SETTINGS_TIMEOUT_MS, useMutedChannelIds } from "./useMutedChannelIds";

type QueryState = {
  data: Array<{ user_id: string; channel_id: string; notification_level: string }>;
  isReady: boolean;
  isLoadingError: boolean;
  isCrashed: boolean;
};

const mocks = vi.hoisted(() => ({
  query: {} as QueryState,
}));

vi.mock("@tanstack/react-db", () => ({ useLiveQuery: () => mocks.query }));
vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({ channelNotificationSettings: () => ({ id: "settings:me" }) }),
}));
vi.mock("./useCurrentUser", () => ({ useCurrentUser: () => ({ currentUserId: "me" }) }));

const loading = (): QueryState => ({
  data: [],
  isReady: false,
  isLoadingError: false,
  isCrashed: false,
});

afterEach(() => {
  vi.useRealTimers();
});

it("returns only the current user's muted channels once ready", () => {
  mocks.query = {
    ...loading(),
    isReady: true,
    data: [
      { user_id: "me", channel_id: "a", notification_level: "mute" },
      { user_id: "me", channel_id: "b", notification_level: "all" },
      { user_id: "other", channel_id: "c", notification_level: "mute" },
    ],
  };
  const { result } = renderHook(() => useMutedChannelIds());
  expect([...result.current.mutedChannelIds]).toEqual(["a"]);
  expect(result.current.isSettled).toBe(true);
});

it("settles when the local collection crashes", () => {
  mocks.query = { ...loading(), isCrashed: true };
  const { result } = renderHook(() => useMutedChannelIds());
  expect(result.current.isSettled).toBe(true);
  expect(result.current.mutedChannelIds.size).toBe(0);
});

it("settles after the timeout while the shape keeps retrying", () => {
  vi.useFakeTimers();
  mocks.query = loading();
  const { result, rerender } = renderHook(() => useMutedChannelIds());
  expect(result.current.isSettled).toBe(false);
  act(() => {
    vi.advanceTimersByTime(MUTED_SETTINGS_TIMEOUT_MS - 1);
  });
  expect(result.current.isSettled).toBe(false);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current.isSettled).toBe(true);

  // Rows that arrive later replace the empty set.
  mocks.query = {
    ...loading(),
    isReady: true,
    data: [{ user_id: "me", channel_id: "a", notification_level: "mute" }],
  };
  rerender();
  expect([...result.current.mutedChannelIds]).toEqual(["a"]);
  expect(result.current.isSettled).toBe(true);
});
