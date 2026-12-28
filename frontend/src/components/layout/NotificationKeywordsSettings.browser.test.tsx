import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { NotificationKeywordsSettings } from "./NotificationKeywordsSettings";

const api = vi.hoisted(() => ({
  getNotificationKeywords: vi.fn(),
  updateNotificationKeyword: vi.fn(),
}));
vi.mock("../../lib/api/client", () => ({ createConfiguredApiClient: () => api }));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: {} }),
}));
beforeEach(() => {
  api.getNotificationKeywords.mockReset().mockResolvedValue([]);
  api.updateNotificationKeyword.mockReset();
});

function pendingList() {
  type List = { keyword: string; inAppOnly: boolean }[];
  let resolve!: (rows: List) => void;
  const promise = new Promise<List>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function view(account: string) {
  return (
    <LocaleProvider>
      <NotificationKeywordsSettings key={account} />
    </LocaleProvider>
  );
}

it("coalesces refreshes, keeps drafts after failure and reloads another device's edits", async () => {
  const slow = pendingList();
  api.getNotificationKeywords
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce([{ keyword: "開発", inAppOnly: true }]);
  const { unmount } = render(view("alice"));
  act(() => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(api.getNotificationKeywords).toHaveBeenCalledTimes(1);
  slow.resolve([{ keyword: "古い応答", inAppOnly: true }]);
  expect(await screen.findByText("開発")).toBeVisible();
  expect(api.getNotificationKeywords).toHaveBeenCalledTimes(2);
  const input = await screen.findByRole("textbox", { name: "キーワード" });
  await userEvent.type(input, "Zoo");
  api.updateNotificationKeyword.mockRejectedValueOnce(new Error("offline"));
  await userEvent.click(screen.getByRole("button", { name: "追加" }));
  await screen.findByRole("alert");
  expect(input).toHaveValue("Zoo");
  expect(screen.getByText("開発")).toBeVisible();
  api.getNotificationKeywords.mockResolvedValueOnce([{ keyword: "別端末", inAppOnly: false }]);
  await userEvent.click(screen.getByRole("button", { name: "再読み込み" }));
  expect(await screen.findByText("別端末")).toBeVisible();
  expect(input).toHaveValue("Zoo");
  expect(screen.queryByText("開発")).toBeNull();
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitFor(() => expect(screen.queryByText("別端末")).toBeNull());
  unmount();
  window.dispatchEvent(new Event("online"));
  expect(api.getNotificationKeywords).toHaveBeenCalledTimes(4);
});

it("does not display an earlier account's late response or draft", async () => {
  const pending = pendingList();
  api.updateNotificationKeyword.mockReturnValueOnce(pending.promise);
  const { rerender } = render(view("alice"));
  await userEvent.type(await screen.findByRole("textbox"), "secret");
  await userEvent.click(screen.getByRole("button", { name: "追加" }));
  const signal = api.updateNotificationKeyword.mock.calls[0]![1] as AbortSignal;
  rerender(view("bob"));
  expect(signal.aborted).toBe(true);
  await act(async () => pending.resolve([{ keyword: "secret", inAppOnly: true }]));
  expect(await screen.findByRole("textbox")).toHaveValue("");
  expect(screen.queryByText("secret")).toBeNull();
});

it("refreshes once after a pending save if another device edited while we were away", async () => {
  const save = pendingList();
  api.updateNotificationKeyword.mockReturnValueOnce(save.promise);
  const { unmount } = render(view("alice"));
  await userEvent.type(await screen.findByRole("textbox"), "Zoo");
  await userEvent.click(screen.getByRole("button", { name: "追加" }));
  api.getNotificationKeywords.mockResolvedValueOnce([{ keyword: "別端末", inAppOnly: false }]);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
  });
  expect(api.getNotificationKeywords).toHaveBeenCalledTimes(1);
  save.resolve([{ keyword: "Zoo", inAppOnly: false }]);
  expect(await screen.findByText("別端末")).toBeVisible();
  expect(screen.queryByText("Zoo")).toBeNull();
  expect(api.getNotificationKeywords).toHaveBeenCalledTimes(2);
  expect(api.updateNotificationKeyword).toHaveBeenCalledTimes(1);
  unmount();
});
