import { expect, test } from "@playwright/test";

test.describe("ログイン不要の案内ページ", () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 375, height: 812 } });

  test("JavaScriptなしで問い合わせ窓口、FAQ、プライバシーポリシーを確認できる", async ({
    page,
  }) => {
    const response = await page.goto("/support.html");
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("お問い合わせ");
    const contact = page.getByRole("complementary", { name: "お問い合わせ窓口" });
    await expect(contact).toContainText("運営者 Zli");
    await page.getByText("アカウントや個人データを削除するには？").click();
    await page.getByRole("link", { name: "データの保存と削除について" }).click();
    await expect(page).toHaveURL(/\/privacy\.html#retention$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("プライバシーポリシー");
    await expect(page.locator("#retention")).toBeInViewport();
    await page.getByRole("link", { name: "運営者とお問い合わせ" }).click();
    await expect(page.locator("#contact")).toBeInViewport();
    await expect(page.locator("#contact")).toContainText("Zooの運営者はZliです。");
    await page.getByRole("link", { name: "お問い合わせ窓口" }).click();
    await expect(page).toHaveURL(/\/support\.html#contact$/);
    await expect(contact).toBeInViewport();
  });

  test("目次から本文に移動し、ページ上部に戻れる", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto("/privacy.html");
    const contents = page.getByRole("navigation", { name: "目次" });
    await contents.getByRole("link", { name: "会話と添付ファイル" }).click();
    await expect(page.getByRole("heading", { name: "会話と添付ファイル" })).toBeInViewport();
    await expect(contents).not.toBeInViewport();
    await page.getByRole("link", { name: "ページ上部へ" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
  });
});

interface CspViolation {
  directive: string;
  blockedURI: string;
}

/**
 * nginx が返す CSP の下で、SPA シェルと案内ページのインライン script が実行され、
 * CSP 違反が発生しないことを確認する。
 *
 * - テーマ初期化 script が動けば `<html>` の colorScheme が light / dark になる。
 * - `securitypolicyviolation` を拾い、ハッシュのずれや img-src 等の不足を検出する。
 */
for (const path of ["/", "/privacy.html", "/support.html"]) {
  test(`本番 CSP 下で ${path} の初期化スクリプトが動作し、違反が出ない`, async ({ page }) => {
    await page.addInitScript(() => {
      const state: { violations: CspViolation[] } = { violations: [] };
      Object.assign(window, { __cspState: state });
      document.addEventListener("securitypolicyviolation", (event) => {
        state.violations.push({
          directive: event.violatedDirective,
          blockedURI: event.blockedURI,
        });
      });
    });

    const response = await page.goto(path);
    expect(response?.status()).toBe(200);

    const html = page.locator("html");
    await expect(html).toHaveAttribute("lang", /.+/);

    const state = await page.evaluate(() => {
      const scoped = window as typeof window & { __cspState?: { violations: CspViolation[] } };
      return {
        colorScheme: document.documentElement.style.colorScheme,
        violations: scoped.__cspState?.violations ?? [],
      };
    });

    expect(["light", "dark"]).toContain(state.colorScheme);
    expect(state.violations).toEqual([]);
  });
}

test("案内ページではログインせずにテーマを切り替え、再読み込みなしで移動できる", async ({
  page,
}) => {
  const documents: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents.push(new URL(request.url()).pathname);
  });
  await page.setViewportSize({ width: 390, height: 714 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/privacy.html");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await page.getByRole("link", { name: "お問い合わせ窓口" }).click();
  await expect(page).toHaveURL(/\/support\.html#contact$/);
  await expect(page.getByRole("complementary", { name: "お問い合わせ窓口" })).toBeInViewport();
  await page.getByRole("link", { name: "プライバシーポリシー" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("プライバシーポリシー");
  await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
  await page
    .getByRole("navigation", { name: "ご案内" })
    .getByRole("link", { name: "お問い合わせ" })
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "お問い合わせ" })).toBeInViewport();
  expect(documents).toEqual(["/privacy.html"]);
});

test("theme-color が OS の明深色ごとに出る", async ({ page }) => {
  await page.goto("/");
  const metas = page.locator('meta[name="theme-color"]');
  await expect(metas).toHaveCount(2);
  expect(
    await metas.evaluateAll((nodes) =>
      nodes.map((node) => ({
        content: node.getAttribute("content"),
        media: node.getAttribute("media"),
      })),
    ),
  ).toEqual([
    { content: "#FFD600", media: "(prefers-color-scheme: light)" },
    { content: "#000000", media: "(prefers-color-scheme: dark)" },
  ]);
});
