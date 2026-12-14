// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EMOJI_CATALOG_FRESH_MS, noteUnknownEmoji, useWorkspaceEmojis } from "./workspace";

const mocks = vi.hoisted(() => ({ config: {} as object, get: vi.fn(), request: vi.fn() }));
vi.mock("../electric/collections-context", () => ({
  useOptionalCollections: () => ({ config: mocks.config }),
}));
vi.mock("../api/client", () => ({
  createConfiguredApiClient: () => ({ get: mocks.get, request: mocks.request }),
}));
vi.mock("./catalogStore", () => ({
  readEmojiCatalog: async () => null,
  writeEmojiCatalog: async () => {},
}));

let root: ReturnType<typeof createRoot>;
let sync: () => Promise<void>;
function Probe() {
  sync = useWorkspaceEmojis().sync;
  return null;
}
const respond = (etag: string, status = 200, body: unknown[] = []) =>
  mocks.get.mockImplementationOnce(async (_path, options) => {
    options.onResponse({ status, etag });
    return status === 304 ? undefined : body;
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.config = { apiBaseUrl: `http://x${Math.random()}`, devUserId: "u" };
  mocks.get.mockReset();
  mocks.request.mockReset().mockResolvedValue({ etag: '"b"' });
  respond('"a"');
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps the catalog for 24 hours without polling, then revalidates with the ETag", async () => {
  await act(async () => root.render(createElement(Probe)));
  await act(async () => root.render(null));
  await act(async () => root.render(createElement(Probe)));
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(EMOJI_CATALOG_FRESH_MS - 1000);
  });
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  respond('"a"', 304);
  await act(async () => root.render(null));
  await act(async () => root.render(createElement(Probe)));
  expect(mocks.get).toHaveBeenCalledTimes(2);
  expect(mocks.get.mock.calls[1]![1].ifNoneMatch).toBe('"a"');
});

it("does not lose an edit made while no picker is mounted", async () => {
  await act(async () => root.render(createElement(Probe)));
  await act(async () => root.render(null));
  // 設定画面など、一覧を購読する部品がないときの編集。
  await act(async () => window.dispatchEvent(new Event("workspace-emojis-changed")));
  expect(mocks.get).toHaveBeenCalledTimes(1);
  respond('"b"', 200, []);
  await act(async () => root.render(createElement(Probe)));
  expect(mocks.get).toHaveBeenCalledTimes(2);
});

it("syncs, revalidates immediately on edits, and retries unknown names once per ETag", async () => {
  await act(async () => root.render(createElement(Probe)));
  respond('"b"', 200, [{ name: "b", url: "/b", category: "", aliases: [] }]);
  await act(async () => sync());
  expect(mocks.request).toHaveBeenCalledWith("/api/emojis/sync", { method: "POST" });
  expect(mocks.get).toHaveBeenCalledTimes(2);
  await act(async () => window.dispatchEvent(new Event("workspace-emojis-changed")));
  expect(mocks.get).toHaveBeenCalledTimes(3);
  respond('"b"', 304);
  await act(async () => noteUnknownEmoji(mocks.config as never, "new"));
  const afterMiss = mocks.get.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
  });
  await act(async () => noteUnknownEmoji(mocks.config as never, "new"));
  expect(mocks.get).toHaveBeenCalledTimes(afterMiss);
});
