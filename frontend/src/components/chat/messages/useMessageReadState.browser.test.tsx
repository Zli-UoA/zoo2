import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DEFAULT_CONFIG } from "../../../lib/config";
import {
  clearReadPositions,
  loadReadPosition,
  READ_POSITIONS_TTL_MS,
  readPositionsNamespace,
  saveReadPosition,
} from "../../../lib/offline/readPositions";
import { useMessageReadState } from "./useMessageReadState";

const { requests } = vi.hoisted(() => ({ requests: { get: vi.fn(), post: vi.fn() } }));
vi.mock("../../../lib/api/client", () => ({ createConfiguredApiClient: () => requests }));
vi.mock("../../../lib/electric/collections", async () => {
  const { DEFAULT_CONFIG } = await import("../../../lib/config");
  const bundle = { config: DEFAULT_CONFIG };
  return { getCollections: () => bundle };
});

const channel = "read-position-test";
const user = "account-a";
const scope = readPositionsNamespace(DEFAULT_CONFIG, user);
const otherUser = "account-b";
const otherScope = readPositionsNamespace(DEFAULT_CONFIG, otherUser);
const first = "2026-10-23T00:00:01Z";
const last = "2026-10-23T00:00:02Z";
const messages = [
  { id: "first", user_id: "other", content: "", created_at: first, parent_id: null },
  { id: "last", user_id: "other", content: "", created_at: last, parent_id: null },
];
const cursor = (last_read_at: string | null) => ({ last_read_at });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

interface Conversation {
  channelId: string | undefined;
  userId: string | null;
}

function openConversation() {
  const initialProps: Conversation = { channelId: channel, userId: user };
  return renderHook(
    ({ channelId, userId }: Conversation) =>
      useMessageReadState(channelId, userId, messages, false),
    { initialProps },
  );
}

beforeEach(() => {
  clearReadPositions(scope);
  clearReadPositions(otherScope);
  requests.get.mockReset().mockResolvedValue(cursor(first));
  requests.post.mockReset();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => vi.restoreAllMocks());

it("uses the saved boundary on a fresh switch and revalidates once on an expired switch", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { result, rerender } = openConversation();
  await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));
  expect(requests.get).toHaveBeenCalledTimes(1);

  rerender({ channelId: "another", userId: user });
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(2));
  rerender({ channelId: channel, userId: user });
  expect(result.current.firstUnreadId).toBe("last");
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(requests.get).toHaveBeenCalledTimes(2);

  rerender({ channelId: "another", userId: user });
  clock.mockReturnValue(now + READ_POSITIONS_TTL_MS);
  const response = deferred<ReturnType<typeof cursor>>();
  requests.get.mockReturnValueOnce(response.promise);
  rerender({ channelId: channel, userId: user });
  expect(result.current.lastRead).toBeNull();
  expect(result.current.firstUnreadId).toBeNull();
  expect(result.current.isLoading).toBe(true);
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(3));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    response.resolve(cursor(last));
  });
  expect(result.current.firstUnreadId).toBeNull();
  expect(requests.get).toHaveBeenCalledTimes(3);
});

it("revalidates on reconnect and preserves an explicit reset without saving from the cached viewport", async () => {
  saveReadPosition(scope, channel, Date.parse(first));
  const connected = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const { result } = openConversation();
  expect(result.current.firstUnreadId).toBe("last");
  act(() => result.current.markRead());
  expect(requests.get).not.toHaveBeenCalled();

  connected.mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  requests.get.mockRejectedValueOnce(new Error("network still unavailable"));
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(requests.get).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(result.current.firstUnreadId).toBe("last");
  act(() => result.current.markRead());
  expect(requests.post).not.toHaveBeenCalled();

  requests.get.mockResolvedValueOnce(cursor(null));
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(result.current.firstUnreadId).toBe("first");
  act(() => result.current.markRead());
  expect(requests.post).not.toHaveBeenCalled();
  expect(loadReadPosition(scope, channel)?.lastReadAt).toBe(0);
  expect(requests.get).toHaveBeenCalledTimes(2);
});

it("confirms a fresh cached cursor before allowing an automatic write", async () => {
  saveReadPosition(scope, channel, Date.parse(first));
  const response = deferred<ReturnType<typeof cursor>>();
  requests.get.mockReturnValueOnce(response.promise);
  const { result } = openConversation();
  act(() => result.current.markRead());
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(1));
  expect(requests.post).not.toHaveBeenCalled();
  await act(async () => response.resolve(cursor(null)));
  expect(result.current.firstUnreadId).toBe("first");
  act(() => result.current.markRead());
  expect(requests.post).not.toHaveBeenCalled();
});

it.each([true, false])(
  "ignores a delayed GET after POST with writable storage=%s",
  async (writable) => {
    const { result } = openConversation();
    await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));

    const delayed = deferred<ReturnType<typeof cursor>>();
    requests.get.mockReturnValueOnce(delayed.promise);
    const otherVisit = openConversation();
    act(() => otherVisit.result.current.markRead());
    await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(2));
    if (!writable) {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    }
    requests.post.mockResolvedValueOnce({ data: cursor(last) });
    await act(async () => result.current.markRead());
    await act(async () => delayed.resolve(cursor(first)));
    expect(loadReadPosition(scope, channel)?.lastReadAt).toBe(Date.parse(writable ? last : first));
    expect(otherVisit.result.current.firstUnreadId).toBeNull();
    expect(requests.post).toHaveBeenCalledTimes(1);
  },
);

it("isolates account switches and discards both GET and POST responses that arrive after logout", async () => {
  const { result, rerender } = openConversation();
  await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));
  const posting = deferred<{ data: ReturnType<typeof cursor> }>();
  requests.post.mockReturnValueOnce(posting.promise);
  act(() => result.current.markRead());
  expect(requests.post).toHaveBeenCalledTimes(1);

  const reading = deferred<ReturnType<typeof cursor>>();
  requests.get.mockReturnValueOnce(reading.promise);
  rerender({ channelId: channel, userId: otherUser });
  expect(result.current.lastRead).toBeNull();
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(2));

  clearReadPositions(scope);
  clearReadPositions(otherScope);
  await act(async () => {
    posting.resolve({ data: cursor(last) });
    reading.resolve(cursor(last));
  });
  expect(loadReadPosition(scope, channel)).toBeNull();
  expect(loadReadPosition(otherScope, channel)).toBeNull();
  rerender({ channelId: undefined, userId: null });
  expect(result.current.lastRead).toBeNull();
  expect(result.current.isLoading).toBe(false);
});

it("falls back to an expired cursor if the online request fails", async () => {
  saveReadPosition(scope, channel, Date.parse(first));
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + READ_POSITIONS_TTL_MS);
  requests.get.mockRejectedValueOnce(new Error("network unavailable"));
  const { result } = openConversation();
  expect(result.current.firstUnreadId).toBeNull();
  await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));
});

it("can verify and advance after a different tab changed the saved cursor", async () => {
  const response = deferred<ReturnType<typeof cursor>>();
  requests.get.mockReturnValueOnce(response.promise);
  const { result } = openConversation();
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(1));
  // localStorage can change independently of the requests tracked by this tab.
  saveReadPosition(scope, channel, Date.parse(first));
  await act(async () => response.resolve(cursor(null)));
  expect(result.current.firstUnreadId).toBe("last");
  await act(async () => result.current.markRead());
  expect(requests.get).toHaveBeenCalledTimes(2);
  requests.post.mockResolvedValueOnce({ data: cursor(last) });
  await act(async () => result.current.markRead());
  expect(requests.post).toHaveBeenCalledOnce();
  expect(loadReadPosition(scope, channel)?.lastReadAt).toBe(Date.parse(last));
});

it("keeps the visit boundary across a failed reconnect and retry after its own write", async () => {
  const { result } = openConversation();
  await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));
  requests.post.mockResolvedValueOnce({ data: cursor(last) });
  await act(async () => result.current.markRead());
  expect(requests.post).toHaveBeenCalledOnce();
  requests.get.mockRejectedValueOnce(new Error("network still unavailable"));
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(requests.get).toHaveBeenCalledTimes(2);
  expect(result.current.firstUnreadId).toBe("last");

  requests.get.mockResolvedValueOnce(cursor(last));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(requests.get).toHaveBeenCalledTimes(3);
  expect(result.current.firstUnreadId).toBe("last");
});

it("suppresses read-state GET and POST while isActive is false and resumes when active again", async () => {
  const { result, rerender } = renderHook(
    ({ isActive }: { isActive: boolean }) =>
      useMessageReadState(channel, user, messages, false, false, isActive),
    { initialProps: { isActive: false } },
  );

  await act(async () => {
    result.current.markRead();
  });
  expect(requests.get).not.toHaveBeenCalled();
  expect(requests.post).not.toHaveBeenCalled();

  rerender({ isActive: true });
  await waitFor(() => expect(requests.get).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(result.current.firstUnreadId).toBe("last"));

  // Automatic markRead advances the saved cursor while keeping the visit's unread boundary
  requests.post.mockResolvedValueOnce({ data: cursor(last) });
  await act(async () => {
    result.current.markRead();
  });
  expect(requests.post).toHaveBeenCalledTimes(1);
  expect(result.current.firstUnreadId).toBe("last");

  // Switching back to inactive (e.g. Notes tab) prevents markRead POST
  rerender({ isActive: false });
  requests.post.mockResolvedValueOnce({ data: cursor(last) });
  await act(async () => {
    result.current.markRead();
  });
  expect(requests.post).toHaveBeenCalledTimes(1);

  // Returning to active preserves the original visit unread boundary instead of clearing it
  rerender({ isActive: true });
  expect(result.current.firstUnreadId).toBe("last");
});
