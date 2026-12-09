import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ChannelPrefetcher, UnreadChannelPrefetch } from "./ChannelPrefetch";

const mocks = vi.hoisted(() => ({
  feed: vi.fn(),
  online: true,
  unread: null as { unreadStates: { channel_id: string }[] } | null,
}));

vi.mock("../../hooks/useRealtime", () => ({
  useMessageFeed: (channelId: string, options: { pageSize: number }) =>
    mocks.feed(channelId, options),
}));
vi.mock("../../hooks/useUnread", () => ({ useOptionalUnread: () => mocks.unread }));
vi.mock("../../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: mocks.online }),
}));

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("channel prefetch", () => {
  afterEach(() => {
    cleanup();
    mocks.feed.mockReset();
    mocks.online = true;
    mocks.unread = null;
    setVisibility("visible");
  });

  it("syncs each channel with the requested page size so the real view reuses the same demand", () => {
    render(<ChannelPrefetcher channelIds={["a", "b"]} pageSize={150} />);
    expect(mocks.feed).toHaveBeenCalledWith("a", { pageSize: 150 });
    expect(mocks.feed).toHaveBeenCalledWith("b", { pageSize: 150 });
  });

  it("does not open connections while offline or hidden, and starts when it comes back", () => {
    mocks.online = false;
    const view = render(<ChannelPrefetcher channelIds={["a"]} pageSize={50} />);
    expect(mocks.feed).not.toHaveBeenCalled();
    mocks.online = true;
    act(() => setVisibility("hidden"));
    view.rerender(<ChannelPrefetcher channelIds={["a"]} pageSize={50} />);
    expect(mocks.feed).not.toHaveBeenCalled();
    act(() => setVisibility("visible"));
    expect(mocks.feed).toHaveBeenCalledWith("a", { pageSize: 50 });
  });

  it("prefetches only a few of the oldest unread channels and skips the active one", () => {
    mocks.unread = {
      unreadStates: ["active", "u1", "u2", "u3", "u4"].map((channel_id) => ({ channel_id })),
    };
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    expect(mocks.feed.mock.calls.map(([id]) => id)).toEqual(["u1", "u2", "u3"]);
  });

  it("does nothing outside an UnreadProvider", () => {
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    expect(mocks.feed).not.toHaveBeenCalled();
  });
});
