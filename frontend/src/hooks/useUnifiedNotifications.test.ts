// @vitest-environment happy-dom
import { observeMessageReads, usePostNotificationReads } from "./useMessageNotificationReads";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { NotificationsProvider, useUnifiedNotifications } from "./useUnifiedNotifications";
import type { NotificationRow } from "../lib/electric/types";
import type { ActivityPubNotification } from "./useActivityPubNotifications";
const mocks = vi.hoisted(() => ({
  config: { apiBaseUrl: "", devUserId: "me" },
  post: vi.fn(),
  acknowledge: vi.fn(),
  localRead: vi.fn(),
  remoteRead: vi.fn(),
  rows: [] as NotificationRow[],
  items: [] as ActivityPubNotification[],
}));
vi.mock("../lib/api/client", () => ({ createConfiguredApiClient: () => ({ post: mocks.post }) }));
vi.mock("./useCurrentUser", () => ({ useCurrentUser: () => ({ currentUserId: "me" }) }));
vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: mocks.config }),
}));
vi.mock("./useNotifications", () => ({
  useNotifications: () => ({
    notifications: mocks.rows,
    unreadCount: 1,
    markRead: mocks.localRead,
  }),
}));
vi.mock("./useActivityPubNotifications", () => ({
  useActivityPubNotifications: () => ({
    acknowledge: mocks.acknowledge,
    items: mocks.items,
    unread_count: 2,
    markRead: mocks.remoteRead,
  }),
}));
it("uses one unread count and fans out selected or all reads to both stores without read-all for a selection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.rows = [
    {
      id: "local",
      user_id: "me",
      actor_id: "alice",
      channel_id: "channel",
      message_id: "post",
      notification_type: "reaction",
      is_read: false,
      created_at: "2026-11-01T10:00:00Z",
    },
  ];
  const remote: ActivityPubNotification = {
    id: "mirror",
    actor_id: "local:alice",
    display_name: "Alice",
    kind: "like",
    activity_id: "activity",
    post_id: "post",
    content: null,
    is_read: false,
    pending: false,
    created_at: "2026-11-01T10:00:00Z",
  };
  mocks.items = [remote, { ...remote, id: "peer", actor_id: "https://peer/alice" }];
  mocks.localRead.mockResolvedValue(undefined);
  mocks.remoteRead.mockResolvedValue(undefined);
  let result!: ReturnType<typeof useUnifiedNotifications>;
  function Probe() {
    result = useUnifiedNotifications();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
    expect(result.unreadCount).toBe(2);
    expect(result.entries).toHaveLength(2);
    await act(async () => result.markRead(["local", "activitypub:peer"]));
    expect(mocks.localRead).toHaveBeenLastCalledWith(["local"]);
    expect(mocks.remoteRead).toHaveBeenLastCalledWith(["peer", "mirror"]);
    await act(async () => result.markRead());
    expect(mocks.localRead).toHaveBeenLastCalledWith();
    expect(mocks.remoteRead).toHaveBeenLastCalledWith();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shares pending and in-flight ActivityPub IDs between the inbox and Home in both directions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let feed!: ReturnType<typeof useUnifiedNotifications>;
  function Probe() {
    feed = useUnifiedNotifications();
    return null;
  }
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  mocks.post.mockReset().mockReturnValue(promise);
  mocks.remoteRead.mockReset().mockReturnValue(promise);
  try {
    await act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
    feed.enqueue(["home"]);
    const inbox = feed.markRead(["activitypub:home", "activitypub:inbox"]);
    await Promise.resolve();
    const joined = feed.markRead(["activitypub:home"]);
    feed.enqueue(["inbox"]);
    resolve();
    await Promise.all([inbox, joined]);
    expect(mocks.remoteRead.mock.calls).toEqual([[["inbox"]]]);
    expect(mocks.post.mock.calls).toEqual([["/api/notifications/read", { ids: ["home"] }]]);
  } finally {
    resolve();
    mocks.post.mockReset();
    mocks.acknowledge.mockClear();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("reports a failed Home POST to pending and in-flight inbox readers and allows a retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let feed!: ReturnType<typeof useUnifiedNotifications>;
  function Probe() {
    feed = useUnifiedNotifications();
    return null;
  }
  let fail!: (error: Error) => void;
  const slow = new Promise<void>((_, reject) => {
    fail = reject;
  });
  mocks.post.mockReset().mockReturnValueOnce(slow);
  mocks.remoteRead.mockReset().mockResolvedValue(undefined);
  try {
    await act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
    feed.enqueue(["home"]);
    const queued = feed.markRead(["activitypub:home"]);
    await Promise.resolve();
    const writing = feed.markRead(["activitypub:home"]);
    fail(new Error("offline"));
    await Promise.all([
      expect(queued).rejects.toThrow("offline"),
      expect(writing).rejects.toThrow("offline"),
    ]);
    expect(mocks.remoteRead).not.toHaveBeenCalled();
    await feed.markRead(["activitypub:home"]);
    expect(mocks.remoteRead.mock.calls).toEqual([[["home"]]]);
  } finally {
    mocks.post.mockReset();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("serializes exact selections across panes and discards queued work on unmount", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let enqueue!: ReturnType<typeof useUnifiedNotifications>["enqueue"];
  function Probe() {
    enqueue = useUnifiedNotifications().enqueue;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  let resolve!: () => void;
  const first = new Promise<void>((done) => {
    resolve = done;
  });
  mocks.post.mockReturnValueOnce(first);
  try {
    await act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
    const ids = Array.from({ length: 500 }, (_, i) => String(i));
    enqueue(ids);
    enqueue(["0", "mirror"]);
    await Promise.resolve();
    enqueue(["0", "mirror", "later"]);
    await Promise.resolve();
    expect(mocks.post.mock.calls).toEqual([["/api/notifications/read", { ids }]]);
    await act(async () => root.unmount());
    resolve();
    await Promise.resolve();
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.acknowledge).not.toHaveBeenCalled();
  } finally {
    resolve();
    vi.unstubAllGlobals();
  }
});

it("retries a failed selection only after another 400ms exposure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  mocks.post.mockReset().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const viewport = document.createElement("div");
  viewport.innerHTML = '<div data-readable-message="m"><div data-readable-content></div></div>';
  document.body.append(viewport);
  const row = viewport.firstElementChild!;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "elementFromPoint").mockReturnValue(row);
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
  const rect = vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 500, 100));
  let enqueue!: ReturnType<typeof useUnifiedNotifications>["enqueue"];
  function Probe() {
    enqueue = useUnifiedNotifications().enqueue;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  let watch: ReturnType<typeof observeMessageReads> | undefined;
  try {
    await act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
    watch = observeMessageReads(viewport, new Map([["m", ["failed"]]]), enqueue);
    await vi.advanceTimersByTimeAsync(800);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    for (const top of [500, 20]) {
      rect.mockReturnValue(new DOMRect(0, top, 500, 100));
      window.dispatchEvent(new Event("scroll"));
    }
    await vi.advanceTimersByTimeAsync(399);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.acknowledge).toHaveBeenCalledWith(["failed"]);
  } finally {
    watch?.close();
    viewport.remove();
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("reads only exposed Home posts, restarting after hiding and timing new boosts independently", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  mocks.post.mockReset().mockResolvedValue(undefined);
  const viewport = document.createElement("div");
  viewport.innerHTML =
    '<article data-readable-message="p"><div data-readable-content></div></article>';
  document.body.append(viewport);
  const ref = { current: viewport };
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "elementFromPoint").mockReturnValue(viewport.firstElementChild);
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
  vi.spyOn(viewport.firstElementChild!, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 20, 500, 100),
  );
  const like: ActivityPubNotification = {
    id: "like",
    kind: "like",
    post_id: "p",
    actor_id: "local:a",
    display_name: "A",
    activity_id: "a",
    content: null,
    is_read: false,
    pending: false,
    created_at: "2026-11-01T10:00:00Z",
  };
  mocks.items = [
    like,
    { ...like, id: "reply", kind: "reply", post_id: "child" },
    { ...like, id: "follow", kind: "follow_request" },
  ];
  mocks.rows = [
    {
      id: "mirror",
      user_id: "me",
      actor_id: "a",
      channel_id: "c",
      message_id: "p",
      notification_type: "reaction",
      is_read: false,
      created_at: like.created_at,
    },
  ];
  mocks.rows.push(
    { ...mocks.rows[0], id: "second" },
    { ...mocks.rows[0], id: "old", is_read: true, created_at: "2026-10-30T10:00:00Z" },
  );
  function Probe() {
    usePostNotificationReads(ref, true, "home");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () =>
    act(async () =>
      root.render(createElement(NotificationsProvider, { children: createElement(Probe) })),
    );
  try {
    await render();
    await vi.advanceTimersByTimeAsync(350);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(500);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(300);
    mocks.items = [...mocks.items, { ...like, kind: "repost", id: "boost" }];
    await render();
    expect(mocks.post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.post.mock.calls).toEqual([
      ["/api/notifications/read", { ids: expect.arrayContaining(["mirror", "second", "like"]) }],
    ]);
    expect(mocks.post.mock.calls[0][1].ids).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.post).toHaveBeenLastCalledWith("/api/notifications/read", { ids: ["boost"] });
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
