// ビルド済みの Storybook（storybook-static）から、主要画面の Story を PNG に撮る。
// PR にスクショを貼る（docs/pr-images.md）ための成果物で、画像の差分判定はしない。
// バックエンドなしで撮るため、固定データの Story（Pages/*）を使う。
// 使い方: node scripts/capture-storybook-screens.mjs [storybook-static] [出力先]
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { chromium } from "@playwright/test";

// 画像の名前（PNG のファイル名）と Story の id。順番は PR のコメントでの並び。
export const SCREENS = [
  ["01-home", "pages-home--default"],
  ["02-home-mobile", "pages-home--mobile"],
  ["03-channel", "pages-channel--default"],
  ["04-channel-mobile", "pages-channel--mobile"],
  ["05-bubble-chat", "pages-bubblechat--active-conversation"],
  ["06-catch-up", "pages-catchup--default"],
  ["07-notifications", "pages-notifications--default"],
  ["08-notifications-dark", "pages-notifications--dark"],
  ["09-search", "pages-search--all"],
  ["10-settings", "pages-zoosettings--general"],
  ["11-shell", "pages-shell--channel"],
  ["12-shell-mobile", "pages-shell--mobile"],
];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
};

function serve(root) {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://localhost").pathname));
    const file = join(root, path.endsWith("/") ? `${path}index.html` : path);
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

const root = resolve(process.argv[2] ?? "storybook-static");
const out = resolve(process.argv[3] ?? "screenshots");
const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8")).entries;
// 既存の画像名を維持し、新しい Pages は Default、なければ先頭の Story を撮る。
// 同じページの別画面は tags: ["capture"] で明示できる。
const known = new Set(SCREENS.map(([, id]) => id));
const covered = new Set([...known].map((id) => index[id]?.title));
const representatives = new Map();
for (const story of Object.values(index)) {
  if (story.type !== "story" || !story.title.startsWith("Pages/")) continue;
  if (
    !covered.has(story.title) &&
    (!representatives.has(story.title) || story.name === "Default")
  ) {
    representatives.set(story.title, story.id);
  }
}
const selected = new Set(representatives.values());
for (const story of Object.values(index)) {
  if (
    story.type === "story" &&
    story.title.startsWith("Pages/") &&
    story.tags?.includes("capture")
  ) {
    selected.add(story.id);
  }
}
for (const id of selected) {
  if (known.has(id)) continue;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,123}$/.test(id))
    throw new Error(`Invalid screenshot id: ${id}`);
  SCREENS.push([id, id]);
}
const missing = SCREENS.filter(([, id]) => index[id]?.type !== "story").map(([, id]) => id);
if (missing.length) {
  console.error(
    `Storybook に Story がありません（名前が変わった場合は SCREENS を直す）: ${missing.join(", ")}`,
  );
  process.exit(1);
}

// 一時ディレクトリーに撮り、全部撮れたときだけ、出力先へ同じ名前の PNG を置き換える。出力先のほかのファイルは消さない。
const work = mkdtempSync(join(tmpdir(), "storybook-screens-"));
const server = await serve(root);
// 開発シェルでは CHROME_BIN（Nix の chromium）を使う。CI では Playwright の chromium を使う。
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
const requestedConcurrency = Number.parseInt(process.env.STORYBOOK_CAPTURE_CONCURRENCY ?? "4", 10);
const concurrency = Math.max(
  1,
  Math.min(SCREENS.length, Number.isFinite(requestedConcurrency) ? requestedConcurrency : 4),
);
let failed = false;
try {
  const base = `http://127.0.0.1:${server.address().port}`;
  let nextIndex = 0;
  async function captureScreen([name, id]) {
    // Story ごとに新しい文脈にして、保存済みの状態（localStorage など）を引き継がない。
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
      reducedMotion: "reduce",
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    // 既存の比較画像の寸法は維持する。新規 Story は preview の viewport 設定に合わせる。
    if (known.has(id)) {
      if (name.endsWith("-mobile")) await page.setViewportSize({ width: 390, height: 844 });
    } else {
      await page.exposeFunction("__zooCaptureViewport", async (w, h, rotated) => {
        const width = Number.parseInt(w, 10);
        const height = Number.parseInt(h, 10);
        await page.setViewportSize(rotated ? { width: height, height: width } : { width, height });
      });
    }
    // 固定データの日時（2026年1月2日）と同じ年に固定する。撮影日で年の表示が変わらないようにする（タイマーは止めない）。
    await page.clock.setFixedTime(new Date("2026-01-03T00:00:00+09:00"));
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(`${base}/iframe.html?id=${id}&viewMode=story`, { waitUntil: "load" });
      // Storybook が Story を描画し終えると body から sb-show-preparing-story が外れ、sb-show-main が付く。
      await page.waitForSelector("body.sb-show-main:not(.sb-show-errordisplay)", {
        timeout: 30_000,
      });
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(work, `${name}.png`),
        animations: "disabled",
        caret: "hide",
      });
      if (errors.length)
        console.warn(`${name}: ページのエラー ${errors.length} 件（${errors[0]}）`);
      console.log(`captured ${name} (${id})`);
    } catch (error) {
      failed = true;
      console.error(`${name} (${id}) を撮れませんでした: ${error.message}`);
    } finally {
      await context.close();
    }
  }
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < SCREENS.length) {
        const current = SCREENS[nextIndex++];
        await captureScreen(current);
      }
    }),
  );
} finally {
  await browser.close();
  server.close();
}
if (!failed) {
  mkdirSync(out, { recursive: true });
  for (const [name] of SCREENS) copyFileSync(join(work, `${name}.png`), join(out, `${name}.png`));
}
rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
