import { afterEach, expect, it, vi } from "vite-plus/test";

import { offlineDatabaseName } from "./identity";
import { removeOfflineDatabase } from "./persistence";

/**
 * 控えの IndexedDB 削除失敗が OPFS の削除を止めず、呼び出し側へ失敗が返ることを確認する。
 * OfflineProvider はこの失敗で削除待ちの印を残す（次回起動で再試行する）。
 */
function stubDeleteDatabase(outcome: "error" | "blocked" | "success") {
  const fake = Object.create(indexedDB) as IDBFactory;
  Object.defineProperty(fake, "deleteDatabase", {
    configurable: true,
    value: () => {
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => {
        if (outcome === "success") request.onsuccess?.(new Event("success"));
        else if (outcome === "error") request.onerror?.(new Event("error"));
        else request.onblocked?.(new Event("blocked") as IDBVersionChangeEvent);
      });
      return request;
    },
  });
  vi.stubGlobal("indexedDB", fake);
}

function stubOpfs(removed: string[]) {
  return vi.spyOn(navigator.storage, "getDirectory").mockResolvedValue({
    removeEntry: async (name: string) => {
      removed.push(name);
    },
  } as unknown as FileSystemDirectoryHandle);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["error", "blocked"] as const)(
  "控えの IndexedDB 削除が %s でも OPFS の削除を試み、失敗を返す",
  async (outcome) => {
    stubDeleteDatabase(outcome);
    const removed: string[] = [];
    const opfs = stubOpfs(removed);
    await expect(removeOfflineDatabase("user-delete-failure")).rejects.toThrow();
    expect(removed).toContain(offlineDatabaseName("user-delete-failure"));
    opfs.mockRestore();
  },
);

it("控えの削除に成功しても OPFS の削除が失敗したら失敗を返す", async () => {
  stubDeleteDatabase("success");
  const opfs = vi.spyOn(navigator.storage, "getDirectory").mockResolvedValue({
    removeEntry: async () => {
      throw new Error("opfs denied");
    },
  } as unknown as FileSystemDirectoryHandle);
  await expect(removeOfflineDatabase("user-opfs-failure")).rejects.toThrow("opfs denied");
  opfs.mockRestore();
});

it("両方の削除が成功したら解決する", async () => {
  stubDeleteDatabase("success");
  const removed: string[] = [];
  const opfs = stubOpfs(removed);
  await expect(removeOfflineDatabase("user-delete-success")).resolves.toBeUndefined();
  expect(removed).toContain(offlineDatabaseName("user-delete-success"));
  opfs.mockRestore();
});
