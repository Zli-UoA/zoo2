import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { chromium } from "@playwright/test";

const avatarOrigin = "https://avater.zliusercontent.com";
const originalWorker = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
// sw.js が importScripts で読む。読めないと install が失敗するので、dev サーバーと同じ空のものを返す。
const pushDecryptScript = await readFile(new URL("../public/sw-push.js", import.meta.url), "utf8");
const originalClient = stripTypeScriptTypes(
  await readFile(new URL("../src/lib/pwa/avatar-cache.ts", import.meta.url), "utf8"),
);
const attachmentClient = stripTypeScriptTypes(
  await readFile(new URL("../src/lib/pwa/attachment-image-cache.ts", import.meta.url), "utf8"),
);
const pictures = [
  await readFile(new URL("../public/icons/favicon-32.png", import.meta.url)),
  await readFile(new URL("../public/icons/badge-96.png", import.meta.url)),
];
let version = 0;
let recoveryReady = false;
const imageRequests = [];
let releaseSlow = () => {};
const slowResponse = new Promise((resolve) => {
  releaseSlow = resolve;
});
const largePicture = Buffer.alloc(3 * 1024 * 1024);
const imageServer = http.createServer(async (request, response) => {
  imageRequests.push({ url: request.url, cookie: request.headers.cookie });
  if (request.url.includes("/33333333-3333-4333-8333-333333333333")) {
    // 2 MiB を超える原本（PNG の先頭に詰め物を足しても画像として読める）。
    response.setHeader("Content-Type", "image/png");
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.end(Buffer.concat([pictures[1], largePicture]));
    return;
  }
  if (request.url.includes("/44444444-4444-4444-8444-444444444444")) await slowResponse;
  response.setHeader("Content-Type", "image/png");
  response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  if (!request.url.startsWith("/no-cors")) response.setHeader("Access-Control-Allow-Origin", "*");
  if (request.url.startsWith("/recover.png") && !recoveryReady) {
    response.setHeader("Content-Type", "text/plain");
    response.writeHead(404);
    response.end("not ready");
  } else response.end(pictures[version]);
});
await new Promise((resolve) => imageServer.listen(0, "127.0.0.1", resolve));
const imageOrigin = `http://127.0.0.1:${imageServer.address().port}`;
const imageURL = `${imageOrigin}/alice.png`;
const worker = originalWorker.replaceAll(avatarOrigin, imageOrigin);
const client = originalClient.replaceAll(avatarOrigin, imageOrigin);
const html =
  '<!doctype html><title>Avatar cache</title><script type="module" src="/fixture.js"></script>';
const fixture = `
import { avatarSource, subscribeAvatar } from '/avatar-cache.js';
await navigator.serviceWorker.register('/sw.js');
await navigator.serviceWorker.ready;
if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, {once:true}));
window.avatar = document.createElement('img');
avatar.width = avatar.height = 32;
avatar.dataset.slot = 'avatar-image';
avatar.dataset.zooAvatarSrc = ${JSON.stringify(imageURL)};
avatar.referrerPolicy = 'no-referrer';
subscribeAvatar(${JSON.stringify(imageURL)}, () => { avatar.src = avatarSource(${JSON.stringify(imageURL)}); });
avatar.src = avatarSource(${JSON.stringify(imageURL)});
document.body.append(avatar);
window.ready = true;
`;
const appServer = http.createServer((request, response) => {
  const path = new URL(request.url, "http://localhost").pathname;
  const resources = new Map([
    ["/sw.js", worker],
    ["/sw-push.js", pushDecryptScript],
    ["/avatar-cache.js", client],
    ["/attachment-image-cache.js", attachmentClient],
    ["/fixture.js", fixture],
    ["/", html],
    ["/index.html", html],
    ["/offline.html", html],
    ["/manifest.webmanifest", JSON.stringify({ name: "Avatar test", icons: [] })],
  ]);
  const body =
    path.startsWith("/icons/") || path === "/favicon.ico"
      ? pictures[0]
      : (resources.get(path) ?? null);
  response.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "text/html");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self'; connect-src 'self' ${imageOrigin}; img-src 'self' ${imageOrigin};`,
  );
  response.writeHead(body === null ? 404 : 200);
  response.end(body ?? "not found");
});
await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  args: ["--no-sandbox"],
});
try {
  const context = await browser.newContext();
  await context.addCookies([{ url: imageOrigin, name: "avatar-cookie", value: "private" }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error("Page error:", error.message);
  });
  await page.goto(`http://127.0.0.1:${appServer.address().port}/`);
  await page
    .waitForFunction(() => window.ready && window.avatar.naturalWidth === 32)
    .catch(async (error) => {
      console.error(
        "State:",
        await page.evaluate(async () => ({
          ready: window.ready,
          image: window.avatar?.outerHTML,
          width: window.avatar?.naturalWidth,
          registration: (await navigator.serviceWorker.getRegistration())?.active?.state,
          keys: await caches.keys(),
        })),
        imageRequests,
      );
      throw error;
    });
  assert.equal(imageRequests.length, 1);
  assert.equal(imageRequests[0].cookie, undefined, "SW fetches omit avatar-origin cookies");
  assert.ok(imageRequests[0].url.includes("__zoo_avatar_cache=1"));
  version = 1;
  // Simulate an entry retained since an earlier browsing session, using real Cache API data.
  await page.evaluate(async (url) => {
    const cache = await caches.open("zoo-avatars-v1");
    const response = await cache.match(url);
    const headers = new Headers(response.headers);
    headers.set("x-zoo-checked-at", "1");
    await cache.put(url, new Response(await response.arrayBuffer(), { headers }));
    window.dispatchEvent(new Event("focus"));
  }, imageURL);
  await page.waitForFunction(
    () => window.avatar.naturalWidth === 96 && window.avatar.src.includes("__zoo_avatar="),
  );
  assert.equal(imageRequests.length, 2, "a changed image updates the DOM without a reload loop");
  assert.equal(
    await page.evaluate(async () => (await (await caches.open("zoo-avatars-v1")).keys()).length),
    1,
  );

  await page.evaluate(async () => {
    const changed = new Promise((resolve) =>
      navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }),
    );
    await navigator.serviceWorker.register("/sw.js?avatar-upgrade=1", { updateViaCache: "none" });
    await changed;
  });
  await context.setOffline(true);
  await page.evaluate((url) => {
    const image = new Image();
    image.id = "offline-probe";
    image.src = `${url}?__zoo_avatar=offline-probe`;
    document.body.append(image);
  }, imageURL);
  await page.waitForFunction(() => document.getElementById("offline-probe").complete, null, {
    timeout: 10_000,
  });
  const offlineWidth = await page.locator("#offline-probe").evaluate((image) => image.naturalWidth);
  assert.equal(offlineWidth, 96, "an upgraded SW serves the retained image offline");
  assert.equal(imageRequests.length, 2);
  await context.setOffline(false);
  await page.evaluate((url) => {
    const image = new Image();
    image.id = "cors-fallback";
    image.src = url;
    document.body.append(image);
  }, `${imageOrigin}/no-cors.png`);
  await page.waitForFunction(() => document.getElementById("cors-fallback").complete, null, {
    timeout: 10_000,
  });
  const fallbackWidth = await page
    .locator("#cors-fallback")
    .evaluate((image) => image.naturalWidth);
  assert.equal(fallbackWidth, 96);
  assert.equal(
    await page.evaluate(
      async (url) => Boolean(await (await caches.open("zoo-avatars-v1")).match(url)),
      `${imageOrigin}/no-cors.png`,
    ),
    false,
  );
  await page.evaluate(async (url) => {
    const { subscribeAvatar, avatarSource } = await import("/avatar-cache.js");
    const image = new Image();
    image.id = "recovery-probe";
    image.width = image.height = 32;
    image.dataset.zooAvatarSrc = url;
    subscribeAvatar(url, () => {
      image.src = avatarSource(url);
    });
    image.src = avatarSource(url);
    document.body.append(image);
  }, `${imageOrigin}/recover.png`);
  await page.waitForFunction(() => document.getElementById("recovery-probe").complete);
  assert.equal(await page.locator("#recovery-probe").evaluate((image) => image.naturalWidth), 0);
  recoveryReady = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.getElementById("recovery-probe").naturalWidth === 96);
  // 平文の添付画像（#945）: 署名（クエリ）が変わっても、ストレージ上のパスで同じ本体を使う。
  const attachmentId = "22222222-2222-4222-8222-222222222222";
  const attachmentPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/${attachmentId}.thumbnail.webp`;
  const amzDate = (offsetSeconds) =>
    new Date(Date.now() + offsetSeconds * 1000).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const signed = (path, signature, { issuedOffset = 0, expires = 300 } = {}) =>
    `${imageOrigin}${path}?X-Amz-Date=${amzDate(issuedOffset)}&X-Amz-Expires=${expires}&X-Amz-Signature=${signature}`;
  const loadImage = (src) =>
    page.evaluate(async (value) => {
      const image = new Image();
      image.src = value;
      await image.decode().catch(() => {});
      return image.naturalWidth;
    }, src);
  const loadAttachment = (signature, options) =>
    loadImage(signed(attachmentPath, signature, options));
  const requestsFor = (path) =>
    imageRequests.filter((request) => request.url.startsWith(path)).length;
  const attachmentRequests = () => requestsFor(attachmentPath);
  const cachedAttachments = () =>
    page.evaluate(async () =>
      (await caches.has("zoo-attachment-images-v1"))
        ? (await (await caches.open("zoo-attachment-images-v1")).keys()).length
        : 0,
    );
  const waitForCached = (count) =>
    page.waitForFunction(
      async (expected) =>
        (await caches.has("zoo-attachment-images-v1")) &&
        (await (await caches.open("zoo-attachment-images-v1")).keys()).length === expected,
      count,
    );
  assert.equal(await loadAttachment("first"), 96);
  assert.equal(attachmentRequests(), 1);
  await waitForCached(1);
  assert.equal(await loadAttachment("second"), 96);
  assert.equal(attachmentRequests(), 1, "a re-signed URL reuses the cached attachment image");
  // 期限切れの署名付き URL には、覚えた本体を返さない（ストレージへそのまま送る）。
  await loadAttachment("expired", { issuedOffset: -600, expires: 300 });
  assert.equal(attachmentRequests(), 2, "an expired signature is not served from the cache");
  // `/url` が 403/404 を返した添付は、覚えた画像を消して取り直す。
  await page.evaluate(async (id) => {
    const { forgetAttachmentImages } = await import("/attachment-image-cache.js");
    await forgetAttachmentImages(id);
  }, attachmentId);
  assert.equal(await cachedAttachments(), 0);
  assert.equal(await loadAttachment("third"), 96);
  assert.equal(attachmentRequests(), 3, "a forgotten attachment is fetched again");
  await waitForCached(1);
  // 署名のない URL・添付のパスでない URL は覚えない。
  await loadImage(`${imageOrigin}${attachmentPath}`);
  assert.equal(await cachedAttachments(), 1);
  // 上限（2 MiB）を超える原本は、1 回だけ取って表示し、覚えない。
  const largePath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333`;
  await loadImage(signed(largePath, "large"));
  assert.equal(requestsFor(largePath), 1, "a large original is fetched once");
  // 取得中にログアウト（キャッシュの削除）が終わったら、届いた画像を書き込まない。
  const slowPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/44444444-4444-4444-8444-444444444444`;
  const slowLoad = loadImage(signed(slowPath, "slow"));
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (requestsFor(slowPath) > 0) {
        clearInterval(timer);
        resolve();
      }
    }, 20);
  });
  await page.evaluate(async () => {
    const { clearAttachmentImageCache } = await import("/attachment-image-cache.js");
    await clearAttachmentImageCache();
  });
  releaseSlow();
  assert.equal(await slowLoad, 96);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    await cachedAttachments(),
    0,
    "a fetch started before logout does not refill the cache",
  );
  // アカウント切替では全部消す。
  assert.equal(await loadAttachment("fourth"), 96);
  await waitForCached(1);
  await page.evaluate(async () => {
    const { forgetAttachmentImagesOfOtherAccount } = await import("/attachment-image-cache.js");
    await forgetAttachmentImagesOfOtherAccount("alice");
  });
  assert.equal(await page.evaluate(() => caches.has("zoo-attachment-images-v1")), false);
  assert.equal(await loadAttachment("fifth"), 96);
  await waitForCached(1);
  await page.evaluate(async () => {
    const { forgetAttachmentImagesOfOtherAccount, clearAttachmentImageCache } =
      await import("/attachment-image-cache.js");
    // 同じアカウントのままなら消さない。
    await forgetAttachmentImagesOfOtherAccount("alice");
    if (!(await caches.has("zoo-attachment-images-v1")))
      throw new Error("cleared for same account");
    await clearAttachmentImageCache();
  });
  assert.equal(await page.evaluate(() => caches.has("zoo-attachment-images-v1")), false);
  assert.deepEqual(errors, []);
  console.log(
    "Avatar SW: CORS, cookie omission, stale refresh, DOM update, offline SW upgrade and CORS rollout fallback and failed-image recovery passed.",
  );
  console.log(
    "Attachment image SW: re-signed URL reuse, expired-signature bypass, per-attachment forget, size cap, logout race and account-switch clear passed.",
  );
} finally {
  await browser.close();
  appServer.closeAllConnections();
  imageServer.closeAllConnections();
  await Promise.all([
    new Promise((resolve) => appServer.close(resolve)),
    new Promise((resolve) => imageServer.close(resolve)),
  ]);
}
