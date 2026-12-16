import { expect, it } from "vite-plus/test";
import { isAvatarSource } from "./AppIdentity";

it("外部は https、同梱アセットは /icons/ 配下の同一オリジンのパスだけを画像として読む", () => {
  expect(isAvatarSource("https://avater.zliusercontent.com/a.png")).toBe(true);
  expect(isAvatarSource("/icons/icon-192.png")).toBe(true);
  for (const bad of [
    undefined,
    null,
    "",
    "http://example.com/a.png",
    "//example.com/icons/a.png",
    "/\\example.com/a.png",
    "/api/files/secret",
    "/icons/../api/files/secret",
    "/icons/a/b.png",
    "javascript:alert(1)",
  ]) {
    expect(isAvatarSource(bad)).toBe(false);
  }
});
