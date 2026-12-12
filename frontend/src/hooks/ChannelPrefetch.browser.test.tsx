import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ChannelPrefetcher,
  prefetchTiming,
  resetPrefetchRecords,
  UnreadChannelPrefetch,
} from "./ChannelPrefetch";

const mocks = vi.hoisted(() => ({
  feed: vi.fn(),
  online: true,
  scope: {} as object,
  persistence: "ready" as string,
  channelsLoading: false,
  syncing: true,
  loadingError: false,
  channels: [] as { id: string; is_private: boolean }[],
  unread: null as {
    isStale?: boolean;
    unreadStates: { channel_id: string; last_read_at: string | null }[];
  } | null,
}));

vi.mock("./useRealtime", () => ({
  useActiveChannels: () => ({ data: mocks.channels, isInitialSyncLoading: mocks.channelsLoading }),
  useMessageFeed: (channelId: string, options: { pageSize: number; prefetch: boolean }) => {
    mocks.feed(channelId, options);
    return {
      isInitialSyncLoading: mocks.syncing,
      isSyncError: false,
      isLoadingError: mocks.loadingError,
      isCrashed: false,
    };
  },
}));
vi.mock("./useRetainChannel", () => ({
  useReleaseChannelOnUnmount: () => {},
  useDiscardChannelOnFailure: () => {},
  useCollectionsScope: () => mocks.scope,
}));
vi.mock("./useUnread", () => ({ useOptionalUnread: () => mocks.unread }));
vi.mock("../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: mocks.online, persistenceStatus: mocks.persistence }),
}));

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("channel prefetch", () => {
  // 遅い環境でも間隔の累積で時間切れにならないよう、待ちを縮める。
  prefetchTiming.staggerMs = 20;
  prefetchTiming.idleTimeoutMs = 20;
  afterEach(() => {
    cleanup();
    resetPrefetchRecords();
    mocks.scope = {};
    mocks.feed.mockReset();
    mocks.online = true;
    mocks.unread = null;
    mocks.channels = [];
    mocks.channelsLoading = false;
    mocks.persistence = "ready";
    mocks.syncing = true;
    mocks.loadingError = false;
    setVisibility("visible");
  });

  it("syncs each channel with the requested page size so the real view reuses the same demand", async () => {
    render(<ChannelPrefetcher channelIds={["a", "b"]} pageSize={150} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("b", { pageSize: 150, prefetch: true }),
      {
        timeout: 5000,
      },
    );
    expect(mocks.feed).toHaveBeenCalledWith("a", { pageSize: 150, prefetch: true });
  });

  it("syncs at most two at a time, and releases a channel once its initial sync is done", async () => {
    const view = render(<ChannelPrefetcher channelIds={["a", "b", "c", "d"]} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("b", { pageSize: 50, prefetch: true }),
      {
        timeout: 5000,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // a・b が同期中の間は、c・d は始まらない。
    expect(mocks.feed.mock.calls.some(([id]) => id === "c")).toBe(false);
    mocks.syncing = false;
    view.rerender(<ChannelPrefetcher channelIds={["a", "b", "c", "d"]} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("d", { pageSize: 50, prefetch: true }),
      {
        timeout: 8000,
      },
    );
  });

  it("frees the slot when the initial load fails, so later channels still start", async () => {
    mocks.loadingError = true;
    render(<ChannelPrefetcher channelIds={["a", "b", "c"]} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("c", { pageSize: 50, prefetch: true }),
      {
        timeout: 8000,
      },
    );
  });

  it("keeps only the nearest channels subscribed after their sync, and closes the rest", async () => {
    mocks.syncing = false;
    const ids = ["a", "b", "c", "d", "e", "f"];
    const view = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("f", { pageSize: 50, prefetch: true }),
      {
        timeout: 10000,
      },
    );
    mocks.feed.mockClear();
    view.rerender(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    expect([...new Set(mocks.feed.mock.calls.map(([id]) => id))]).toEqual(["a", "b", "c", "d"]);
  });

  it("restarts the kept channels with the normal stagger after coming back, and drops failed ones", async () => {
    mocks.syncing = false;
    const ids = ["a", "b", "c", "d"];
    const view = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("d", { pageSize: 50, prefetch: true }),
      {
        timeout: 8000,
      },
    );
    act(() => setVisibility("hidden"));
    view.rerender(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    mocks.feed.mockClear();
    mocks.syncing = true;
    act(() => setVisibility("visible"));
    view.rerender(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    // 復帰直後に一斉には始まらない (1件ずつ)。
    await vi.waitFor(() => expect(mocks.feed.mock.calls.length).toBeGreaterThan(0), {
      timeout: 5000,
    });
    expect(new Set(mocks.feed.mock.calls.map(([id]) => id)).size).toBeLessThanOrEqual(2);
  });

  it("does not refetch the saved tail again when the prefetcher is remounted soon after", async () => {
    mocks.syncing = false;
    const ids = ["a", "b", "c", "d", "e", "f"];
    const first = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("f", { pageSize: 50, prefetch: true }),
      {
        timeout: 10000,
      },
    );
    first.unmount();
    mocks.feed.mockClear();
    render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // 5・6件目 (e・f) は保存済みなので取り直さない。
    const refetched = new Set(mocks.feed.mock.calls.map(([id]) => id));
    expect(refetched.has("e")).toBe(false);
    expect(refetched.has("f")).toBe(false);
  });

  it("resubscribes the kept head at once when the prefetcher is remounted before they are closed", async () => {
    mocks.syncing = false;
    const ids = ["a", "b", "c", "d"];
    const first = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("d", { pageSize: 50, prefetch: true }),
      {
        timeout: 8000,
      },
    );
    first.unmount();
    mocks.feed.mockClear();
    render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    // 開始待ちなしで、4件とも同じ描画で購読が戻る。
    expect(new Set(mocks.feed.mock.calls.map(([id]) => id))).toEqual(new Set(ids));
  });

  it("does not hand over a channel that was still syncing when it was unsubscribed", async () => {
    mocks.syncing = true; // 同期が終わらないまま購読が外れる
    const ids = ["a", "b"];
    const first = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("b", { pageSize: 50, prefetch: true }),
      {
        timeout: 5000,
      },
    );
    first.unmount();
    mocks.feed.mockClear();
    render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    // 引き継ぎにならないので、開始待ちなしでは (同じ描画では) 戻らない。
    expect(mocks.feed.mock.calls.map(([id]) => id)).toEqual([]);
  });

  it("does not reuse the records of another account (another collections bundle)", async () => {
    mocks.syncing = false;
    const ids = ["a", "b", "c", "d", "e", "f"];
    const first = render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("f", { pageSize: 50, prefetch: true }),
      {
        timeout: 10000,
      },
    );
    first.unmount();
    mocks.feed.mockClear();
    mocks.scope = {};
    render(<ChannelPrefetcher channelIds={ids} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("f", { pageSize: 50, prefetch: true }),
      {
        timeout: 10000,
      },
    );
  });

  it("does not open connections while offline or hidden, and starts when it comes back", async () => {
    mocks.online = false;
    const view = render(<ChannelPrefetcher channelIds={["a"]} pageSize={50} />);
    expect(mocks.feed).not.toHaveBeenCalled();
    mocks.online = true;
    act(() => setVisibility("hidden"));
    view.rerender(<ChannelPrefetcher channelIds={["a"]} pageSize={50} />);
    expect(mocks.feed).not.toHaveBeenCalled();
    act(() => setVisibility("visible"));
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("a", { pageSize: 50, prefetch: true }),
      {
        timeout: 5000,
      },
    );
  });

  it("prefetches a limited number of the most recently read unread channels and skips the active one", async () => {
    // `first_unread_at` の無い軽量な取得なので、直近まで読んでいた (既読位置が新しい) 順に先読みし、一度も読んでいないものは最後にする。
    const lastRead: Record<string, string | null> = {
      active: "2026-01-01T00:00:00Z",
      u1: "2026-03-01T00:00:00Z",
      u2: "2026-02-01T00:00:00Z",
      u3: null,
      u4: "2025-12-01T00:00:00Z",
    };
    mocks.unread = {
      unreadStates: ["active", "u1", "u2", "u3", "u4"].map((channel_id) => ({
        channel_id,
        last_read_at: lastRead[channel_id],
      })),
    };
    mocks.syncing = false; // 各チャンネルは同期が済み次第、次へ進む。
    mocks.channels = ["active", "u1", "u2", "u3", "u4"].map((id) => ({ id, is_private: false }));
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    await vi.waitFor(() => expect(new Set(mocks.feed.mock.calls.map(([id]) => id)).size).toBe(4), {
      timeout: 5000,
    });
    expect([...new Set(mocks.feed.mock.calls.map(([id]) => id))]).toEqual(["u1", "u2", "u4", "u3"]);
  });

  it("waits for the channel list to sync before prefetching (cached rows may be stale)", () => {
    mocks.unread = { unreadStates: [{ channel_id: "pub", last_read_at: null }] };
    mocks.channels = [{ id: "pub", is_private: false }];
    mocks.channelsLoading = true;
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    expect(mocks.feed).not.toHaveBeenCalled();
  });

  it("waits while the unread list is still the stale cache", () => {
    mocks.unread = { isStale: true, unreadStates: [{ channel_id: "pub", last_read_at: null }] };
    mocks.channels = [{ id: "pub", is_private: false }];
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    expect(mocks.feed).not.toHaveBeenCalled();
  });

  it("includes private channels and DMs that the server returned, but skips unknown ones", async () => {
    mocks.unread = {
      unreadStates: ["pub", "priv", "dm", "gone"].map((channel_id) => ({
        channel_id,
        last_read_at: null,
      })),
    };
    mocks.channels = [
      { id: "pub", is_private: false },
      { id: "priv", is_private: true },
      { id: "dm", is_private: true },
    ];
    mocks.syncing = false;
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    await vi.waitFor(
      () =>
        expect([...new Set(mocks.feed.mock.calls.map(([id]) => id))].sort()).toEqual([
          "dm",
          "priv",
          "pub",
        ]),
      { timeout: 5000 },
    );
  });

  it("limits to the kept head when local persistence is unavailable", async () => {
    mocks.persistence = "unavailable";
    mocks.syncing = false;
    render(<ChannelPrefetcher channelIds={["a", "b", "c", "d", "e", "f"]} pageSize={50} />);
    await vi.waitFor(
      () => expect(mocks.feed).toHaveBeenCalledWith("d", { pageSize: 50, prefetch: true }),
      {
        timeout: 5000,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(new Set(mocks.feed.mock.calls.map(([id]) => id)).has("e")).toBe(false);
  });

  it("does nothing outside an UnreadProvider", () => {
    render(<UnreadChannelPrefetch activeChannelId="active" />);
    expect(mocks.feed).not.toHaveBeenCalled();
  });
});
