// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { CatchUpButton } from "./CatchUpButton";

const mocks = vi.hoisted(() => ({
  muted: new Set<string>(),
  settled: true,
  rail: vi.fn(),
}));

vi.mock("../../hooks/useUnread", () => ({
  catchUpConversations: (
    states: Array<{ channel_id: string; has_unread: boolean }>,
    muted: ReadonlySet<string>,
  ) => states.filter((state) => state.has_unread && !muted.has(state.channel_id)),
  useUnread: () => ({
    states: [
      { channel_id: "a", has_unread: true },
      { channel_id: "b", has_unread: true },
    ],
  }),
}));
vi.mock("../../hooks/useMutedChannelIds", () => ({
  useMutedChannelIds: () => ({ mutedChannelIds: mocks.muted, isSettled: mocks.settled }),
}));
vi.mock("../layout/RailNavigation", () => ({
  CatchUpRailLink: (props: { unreadCount?: number }) => {
    mocks.rail(props);
    return null;
  },
}));

afterEach(() => {
  cleanup();
  mocks.rail.mockReset();
  mocks.muted = new Set();
  mocks.settled = true;
});

const lastCount = () => mocks.rail.mock.calls.at(-1)?.[0].unreadCount;

it("leaves muted conversations out of the badge", () => {
  mocks.muted = new Set(["a"]);
  render(createElement(CatchUpButton));
  expect(lastCount()).toBe(1);
});

it("hides only the badge while the mute settings are loading", () => {
  mocks.muted = new Set();
  mocks.settled = false;
  render(createElement(CatchUpButton));
  // 0 keeps the link enabled (undefined would disable it) and shows no badge.
  expect(lastCount()).toBe(0);
});
