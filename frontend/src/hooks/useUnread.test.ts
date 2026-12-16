// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { hashedDatabaseName } from "../lib/offline/identity";
import { clearReadPositions, readPositionsNamespace } from "../lib/offline/readPositions";
import { loadReadStates, resumeReadStates, saveReadStates } from "../lib/offline/readStatesCache";
import { READ_STATE_CHANGED, UnreadProvider, catchUpConversations, useUnread } from "./useUnread";

const api = vi.hoisted(() => ({ get: vi.fn() }));
const user = vi.hoisted(() => ({ id: "alice" }));
vi.mock("../lib/api/client", () => ({ createConfiguredApiClient: () => api }));
vi.mock("../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: { apiBaseUrl: "", devUserId: user.id } }),
}));
vi.mock("./useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: user.id }),
}));

const state = (channelId: string, first: string | null, count = 1) => ({
  channel_id: channelId,
  last_read_at: null,
  has_unread: true,
  unread_count: count,
  unread_count_truncated: false,
  first_unread_at: first,
});

it("shares one fetch, orders by oldest unread and reflects local reads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.get.mockReset();
  const root = createRoot(document.createElement("div"));
  let value!: ReturnType<typeof useUnread>;
  function Test() {
    value = useUnread();
    return null;
  }
  api.get.mockResolvedValue([state("newer", "2026-01-02"), state("older", "2026-01-01", 3)]);
  try {
    await act(async () => root.render(createElement(UnreadProvider, null, createElement(Test))));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(value.unreadStates.map((s) => s.channel_id)).toEqual(["older", "newer"]);
    expect(value.unreadConversationCount).toBe(2);

    // Concurrent notifications collapse into one trailing fetch.
    let release!: (value: unknown) => void;
    api.get.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    await act(async () => {
      window.dispatchEvent(new Event(READ_STATE_CHANGED));
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.get).toHaveBeenCalledTimes(2);
    api.get.mockResolvedValue([state("fourth", "2026-01-04")]);
    await act(async () => {
      release([state("third", "2026-01-03")]);
      await Promise.resolve();
    });
    expect(api.get).toHaveBeenCalledTimes(3);
    expect(value.unreadStates.map((s) => s.channel_id)).toEqual(["fourth"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(api.get).toHaveBeenCalledTimes(4);

    await act(async () => {
      value.applyRead({ ...state("fourth", "2026-01-04"), has_unread: false });
    });
    expect(value.unreadConversationCount).toBe(0);

    api.get.mockImplementation(() => new Promise(() => {}));
    user.id = "bob";
    await act(async () => root.render(createElement(UnreadProvider, null, createElement(Test))));
    expect(value.unreadConversationCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    user.id = "alice";
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("does not fetch while the tab is hidden and refreshes on return", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.get.mockReset();
  const root = createRoot(document.createElement("div"));
  function Test() {
    useUnread();
    return null;
  }
  api.get.mockResolvedValue([]);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden" as DocumentVisibilityState);
  try {
    await act(async () => root.render(createElement(UnreadProvider, null, createElement(Test))));
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(api.get).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(api.get).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("shows the saved unread list before the response, then replaces and re-saves it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  api.get.mockReset();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: user.id }, user.id);
  saveReadStates(namespace, [state("cached", "2026-01-01")]);
  let respond!: (value: unknown) => void;
  api.get.mockImplementation(() => new Promise((resolve) => (respond = resolve)));
  const root = createRoot(document.createElement("div"));
  let value!: ReturnType<typeof useUnread>;
  function Test() {
    value = useUnread();
    return null;
  }
  try {
    await act(async () => root.render(createElement(UnreadProvider, null, createElement(Test))));
    // The network has not answered yet; the previous badges are already visible.
    expect(value.unreadStates.map((s) => s.channel_id)).toEqual(["cached"]);
    expect(value.isStale).toBe(true);
    await act(async () => {
      respond([state("fresh", "2026-01-02")]);
      await Promise.resolve();
    });
    expect(value.unreadStates.map((s) => s.channel_id)).toEqual(["fresh"]);
    expect(value.isStale).toBe(false);
    expect(loadReadStates(namespace)?.map((s) => s.channel_id)).toEqual(["fresh"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("drops the saved list when read positions are cleared (logout / account switch)", () => {
  window.localStorage.clear();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: user.id }, user.id);
  saveReadStates(namespace, [state("cached", "2026-01-01")]);
  expect(loadReadStates(namespace)).not.toBeNull();
  clearReadPositions(namespace);
  expect(loadReadStates(namespace)).toBeNull();
});

it("ignores a saved list for another account", () => {
  window.localStorage.clear();
  const mine = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "alice");
  const other = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "bob");
  saveReadStates(mine, [state("cached", "2026-01-01")]);
  expect(loadReadStates(other)).toBeNull();
});

it("does not re-save the list after logout cleared it, until a new session resumes", () => {
  window.localStorage.clear();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "carol");
  clearReadPositions(namespace);
  saveReadStates(namespace, [state("stale", "2026-01-01")]);
  expect(loadReadStates(namespace)).toBeNull();
  resumeReadStates(namespace);
  saveReadStates(namespace, [state("fresh", "2026-01-01")]);
  expect(loadReadStates(namespace)?.map((s) => s.channel_id)).toEqual(["fresh"]);
});

it("keeps unread rows first when trimming the saved list", () => {
  window.localStorage.clear();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "dave");
  const read = Array.from({ length: 600 }, (_, i) => ({
    ...state(`read-${i}`, null, 0),
    has_unread: false,
  }));
  saveReadStates(namespace, [...read, state("only-unread", "2026-01-01")]);
  expect(loadReadStates(namespace)?.some((s) => s.channel_id === "only-unread")).toBe(true);
});

it("refuses to save after another tab cleared the list, until this tab resumes", () => {
  window.localStorage.clear();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "erin");
  resumeReadStates(namespace);
  saveReadStates(namespace, [state("mine", "2026-01-01")]);
  expect(loadReadStates(namespace)).not.toBeNull();
  // Another tab logs out: it clears the shared storage and advances the shared generation.
  window.localStorage.setItem(
    `${hashedDatabaseName("zoo.read-states.v1.", namespace)}.generation`,
    "7",
  );
  window.localStorage.removeItem(hashedDatabaseName("zoo.read-states.v1.", namespace));
  saveReadStates(namespace, [state("stale", "2026-01-01")]);
  expect(loadReadStates(namespace)).toBeNull();
  resumeReadStates(namespace);
  saveReadStates(namespace, [state("fresh", "2026-01-01")]);
  expect(loadReadStates(namespace)?.map((s) => s.channel_id)).toEqual(["fresh"]);
});

it("removes what it wrote when another tab clears between the generation check and the write", () => {
  window.localStorage.clear();
  const namespace = readPositionsNamespace({ apiBaseUrl: "", devUserId: null }, "frank");
  const key = hashedDatabaseName("zoo.read-states.v1.", namespace);
  resumeReadStates(namespace);
  const storage = window.localStorage;
  const original = storage.setItem.bind(storage);
  const spy = vi.spyOn(storage, "setItem").mockImplementation((name: string, value: string) => {
    original(name, value);
    // 別のタブが、この書き込みの直後 (確認の後) にログアウトして世代を進める。
    if (name === key) original(`${key}.generation`, "9");
  });
  try {
    saveReadStates(namespace, [state("stale", "2026-01-01")]);
  } finally {
    spy.mockRestore();
  }
  expect(loadReadStates(namespace)).toBeNull();
});

it("does not roll back a read applied while a slower GET was in flight", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.get.mockReset();
  window.localStorage.clear();
  const root = createRoot(document.createElement("div"));
  let value!: ReturnType<typeof useUnread>;
  function Test() {
    value = useUnread();
    return null;
  }
  let release!: (value: unknown) => void;
  api.get.mockImplementation(() => new Promise((resolve) => (release = resolve)));
  try {
    await act(async () => root.render(createElement(UnreadProvider, null, createElement(Test))));
    // GET の通信中に、Catch Up が既読を確定する。
    await act(async () => {
      value.applyRead({
        ...state("a", null),
        last_read_at: "2026-02-01T00:00:00Z",
        has_unread: false,
      });
    });
    await act(async () => {
      release([{ ...state("a", "2026-01-01"), last_read_at: "2026-01-01T00:00:00Z" }]);
      await Promise.resolve();
    });
    expect(value.unreadStates.map((s) => s.channel_id)).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("leaves muted channels out of the catch-up conversations", () => {
  const read = { ...state("read", null), has_unread: false };
  const states = [state("b", "2026-01-02T00:00:00Z"), state("muted", "2026-01-01T00:00:00Z"), read];
  expect(catchUpConversations(states, new Set()).map((s) => s.channel_id)).toEqual(["muted", "b"]);
  expect(catchUpConversations(states, new Set(["muted"])).map((s) => s.channel_id)).toEqual(["b"]);
});
