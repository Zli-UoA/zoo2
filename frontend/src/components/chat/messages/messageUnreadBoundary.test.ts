import { expect, it } from "vite-plus/test";
import { decideUnreadLoad } from "./messageUnreadBoundary";

it("既読位置に届かなくても未読履歴の追加取得は20ページで止める", () => {
  const unread = {
    readBoundary: 1_000,
    oldestCreatedAt: 1_100,
    hasOlder: true,
    isLoadingOlder: false,
    canLoadOlder: true,
  };
  expect(decideUnreadLoad({ ...unread, loadedPages: 19 })).toBe("load");
  expect(decideUnreadLoad({ ...unread, loadedPages: 20 })).toBe("too-old");
});
