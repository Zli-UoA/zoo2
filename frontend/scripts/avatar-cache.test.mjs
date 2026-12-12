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
const slowIds = {
  forget: "44444444-4444-4444-8444-444444444444",
  logout: "55555555-5555-4555-8555-555555555555",
  noLockForget: "88888888-8888-4888-8888-888888888888",
};
const slowGates = new Map(
  Object.values(slowIds).map((id) => {
    let release = () => {};
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    return [id, { promise, release }];
  }),
);
const releaseSlow = (id) => slowGates.get(id).release();
// CORS を許可しない配信元で、CORS の取得の後に送る元の画像要求（2 回目）だけを止める。
const noCorsFallbackId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
// CORS を許可しない配信元への最初の要求（CORS の取得）だけを止める。
const corsProbeId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
let releaseCorsProbe = () => {};
const corsProbeGate = new Promise((resolve) => {
  releaseCorsProbe = resolve;
});
let releaseNoCorsFallback = () => {};
const noCorsFallbackGate = new Promise((resolve) => {
  releaseNoCorsFallback = resolve;
});
const largePicture = Buffer.alloc(3 * 1024 * 1024);
// 応答を返さずに接続を切る（通信の失敗）添付。
const brokenId = "12121212-1212-4212-8212-121212121212";
const imageServer = http.createServer(async (request, response) => {
  imageRequests.push({ url: request.url, cookie: request.headers.cookie });
  // 接続を使い回さない（使い回した接続が切れると、ブラウザーが同じ要求を自動で送り直すため）。
  response.setHeader("Connection", "close");
  if (request.url.includes(`/${brokenId}`)) {
    request.socket.destroy();
    return;
  }
  if (request.url.includes("/33333333-3333-4333-8333-333333333333")) {
    // 2 MiB を超える原本（PNG の先頭に詰め物を足しても画像として読める）。
    response.setHeader("Content-Type", "image/png");
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.end(Buffer.concat([pictures[1], largePicture]));
    return;
  }
  for (const [id, gate] of slowGates) if (request.url.includes(`/${id}`)) await gate.promise;
  if (
    request.url.includes(`/${corsProbeId}`) &&
    imageRequests.filter((seen) => seen.url.includes(`/${corsProbeId}`)).length === 1
  )
    await corsProbeGate;
  if (
    request.url.includes(`/${noCorsFallbackId}`) &&
    imageRequests.filter((seen) => seen.url.includes(`/${noCorsFallbackId}`)).length >= 2
  )
    await noCorsFallbackGate;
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
  // `/url` の応答を受けたときのように、発行の印を置いてから読み込む。
  const issue = (url, ttlMs = 300_000) =>
    page.evaluate(
      async ([value, ttl]) => {
        const { openAttachmentImageSession, rememberIssuedAttachmentUrls } =
          await import("/attachment-image-cache.js");
        const session = await openAttachmentImageSession();
        const id = new URL(value).pathname.split("/").pop().replace(".thumbnail.webp", "");
        await rememberIssuedAttachmentUrls(session, id, [value], Date.now() + ttl);
      },
      [url, ttlMs],
    );
  const loadIssued = async (url) => {
    await issue(url);
    return loadImage(url);
  };
  const loadAttachment = (signature, options) =>
    loadIssued(signed(attachmentPath, signature, options));
  const requestsFor = (path) =>
    imageRequests.filter((request) => request.url.startsWith(path)).length;
  const attachmentRequests = () => requestsFor(attachmentPath);
  // 印（所有者・削除）を除いた、覚えている画像の数。
  const cachedAttachments = () =>
    page.evaluate(async () =>
      (await caches.has("zoo-attachment-images-v1"))
        ? (await (await caches.open("zoo-attachment-images-v1")).keys()).filter(
            (request) => !request.url.startsWith("https://zoo-attachment-images.invalid/"),
          ).length
        : 0,
    );
  const waitForCached = async (count) => {
    const deadline = Date.now() + 10_000;
    while ((await cachedAttachments()) !== count) {
      if (Date.now() > deadline) throw new Error(`expected ${count} cached attachment images`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const pageCall = (name, ...args) =>
    page.evaluate(
      async ([fn, values]) => {
        const module = await import("/attachment-image-cache.js");
        await module[fn](...values);
      },
      [name, args],
    );
  // `/url` が 403/404 を返したときのように、要求の前に控えたキャッシュから消す。
  const forget = (id) =>
    page.evaluate(async (value) => {
      const module = await import("/attachment-image-cache.js");
      await module.forgetAttachmentImages(value, await module.openAttachmentImageSession());
    }, id);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
  // 要求がストレージに届くまで待つ（届かなければ失敗させる）。
  const waitForRequest = async (path) => {
    const deadline = Date.now() + 10_000;
    while (requestsFor(path) === 0) {
      if (Date.now() > deadline) throw new Error(`no request for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  // ストレージへそのまま送った要求が通信に失敗しても、SW は同じ要求を送り直さない
  // （応答を返さずに接続を切る。ブラウザーが使い回した接続を送り直さないよう、接続は使い回さない）。
  const brokenPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/${brokenId}`;
  assert.equal(await loadImage(signed(brokenPath, "broken")), 0);
  assert.equal(
    requestsFor(brokenPath),
    1,
    "a forwarded request that fails on the network is not sent again",
  );
  // ログイン中の印がなければ、覚えない。
  assert.equal(await loadAttachment("anonymous"), 96);
  await settle();
  assert.equal(await cachedAttachments(), 0, "images are not kept without the owner mark");
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  assert.equal(await loadAttachment("first"), 96);
  assert.equal(attachmentRequests(), 2);
  await waitForCached(1);
  assert.equal(await loadAttachment("second"), 96);
  assert.equal(attachmentRequests(), 2, "a re-signed URL reuses the cached attachment image");
  // 今のセッションの `/url` が発行していない URL（偽の URL）には、覚えた本体を返さない。
  await loadImage(signed(attachmentPath, "forged"));
  assert.equal(
    attachmentRequests(),
    3,
    "a URL that /url did not issue is not served from the cache",
  );
  // `/url` が 403/404 を返した添付は、覚えた画像を消し、その後も覚えない。
  await forget(attachmentId);
  assert.equal(await cachedAttachments(), 0);
  // その添付の発行の印も消す（削除の印が期限でなくなっても、本体を保存し直さないように）。
  assert.equal(
    await page.evaluate(
      async (id) =>
        (await (await caches.open("zoo-attachment-images-v1")).keys()).filter(
          (request) => request.url.includes("/issued?") && request.url.includes(id),
        ).length,
      attachmentId,
    ),
    0,
    "issued marks of a forgotten attachment are removed",
  );
  // 削除より前に始まった `/url` の応答が削除の後に届いても、発行の印を書き戻さない。
  await issue(signed(attachmentPath, "late"));
  assert.equal(
    await page.evaluate(
      async (id) =>
        (await (await caches.open("zoo-attachment-images-v1")).keys()).filter(
          (request) => request.url.includes("/issued?") && request.url.includes(id),
        ).length,
      attachmentId,
    ),
    0,
    "a late /url response does not write back an issued mark of a forgotten attachment",
  );
  assert.equal(await loadAttachment("third"), 96);
  assert.equal(attachmentRequests(), 4, "a forgotten attachment is fetched again");
  // 発行の印の期限が切れた URL にも返さない（期限切れの印は記録しない）。
  await settle();
  assert.equal(await cachedAttachments(), 0, "a forgotten attachment is not kept again");
  // 署名のない URL は覚えない。
  const otherPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/66666666-6666-4666-8666-666666666666`;
  await loadImage(`${imageOrigin}${otherPath}`);
  await settle();
  assert.equal(await cachedAttachments(), 0);
  assert.equal(await loadIssued(signed(otherPath, "other")), 96);
  await waitForCached(1);
  const expiredUrl = signed(otherPath, "expired", { issuedOffset: -600, expires: 300 });
  await issue(expiredUrl, -1);
  const otherRequests = requestsFor(otherPath);
  await loadImage(expiredUrl);
  assert.equal(
    requestsFor(otherPath),
    otherRequests + 1,
    "an expired URL is not served from the cache",
  );
  // 上限（2 MiB）を超える原本は、1 回だけ取って表示し、覚えない。
  const largePath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333`;
  await loadIssued(signed(largePath, "large"));
  assert.equal(requestsFor(largePath), 1, "a large original is fetched once");
  await settle();
  assert.equal(await cachedAttachments(), 1);
  // 取得中に削除の印が付いた添付は、届いても書き込まない。
  const forgottenPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/${slowIds.forget}`;
  const forgottenUrl = signed(forgottenPath, "slow");
  await issue(forgottenUrl);
  const forgottenLoad = loadImage(forgottenUrl);
  await waitForRequest(forgottenPath);
  await forget(slowIds.forget);
  releaseSlow(slowIds.forget);
  assert.equal(await forgottenLoad, 96);
  await settle();
  assert.equal(
    await cachedAttachments(),
    1,
    "a fetch started before a per-attachment forget does not refill the cache",
  );
  // 取得中にログアウト（キャッシュの削除）が終わったら、届いた画像を書き込まない。
  const slowPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/${slowIds.logout}`;
  const slowUrl = signed(slowPath, "slow");
  await issue(slowUrl);
  const slowLoad = loadImage(slowUrl);
  await waitForRequest(slowPath);
  await pageCall("clearAttachmentImageCache");
  releaseSlow(slowIds.logout);
  assert.equal(await slowLoad, 96);
  await settle();
  assert.equal(
    await cachedAttachments(),
    0,
    "a fetch started before logout does not refill the cache",
  );
  // ログアウト後も開いたままのタブが、まだ有効な URL で画像を読んでも覚えない。
  assert.equal(await loadAttachment("after-logout"), 96);
  await settle();
  assert.equal(await cachedAttachments(), 0, "an old tab does not refill the cache after logout");
  // 同じアカウントでログインし直すと、また覚える。ただし、ログアウト前に発行された URL
  // （開いたままの古いタブが持つもの）には使わない。
  const beforeLogout = signed(otherPath, "before-logout");
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  await issue(beforeLogout);
  await pageCall("clearAttachmentImageCache");
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  assert.equal(await loadImage(beforeLogout), 96);
  await settle();
  assert.equal(await cachedAttachments(), 0, "a URL issued before logout is not kept after login");
  assert.equal(await loadIssued(signed(otherPath, "again")), 96);
  await waitForCached(1);
  // `/url` の応答を待つ間に別のアカウントへ切り替わったら、届いた URL は新しいアカウントに記録しない。
  const raceUrl = signed(otherPath, "race");
  await page.evaluate(async (value) => {
    const module = await import("/attachment-image-cache.js");
    const session = await module.openAttachmentImageSession();
    await module.forgetAttachmentImagesOfOtherAccount("mallory");
    await module.rememberIssuedAttachmentUrls(
      session,
      "66666666-6666-4666-8666-666666666666",
      [value],
      Date.now() + 300_000,
    );
  }, raceUrl);
  assert.equal(await loadImage(raceUrl), 96);
  await settle();
  assert.equal(
    await cachedAttachments(),
    0,
    "a URL whose response arrived after an account switch is not kept",
  );
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  // 別のタブが別のアカウントに切り替えたあと、前のアカウントのままのこのタブが得た URL は記録しない。
  const otherTab = await context.newPage();
  await otherTab.goto(`http://127.0.0.1:${appServer.address().port}/`);
  await otherTab.evaluate(async () => {
    const module = await import("/attachment-image-cache.js");
    await module.forgetAttachmentImagesOfOtherAccount("bob");
  });
  const staleTabUrl = signed(otherPath, "stale-tab");
  assert.equal(await loadIssued(staleTabUrl), 96);
  await settle();
  assert.equal(
    await cachedAttachments(),
    0,
    "a URL issued to another tab's account is not kept for the current owner",
  );
  await otherTab.close();
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  // アカウント切替では全部消す。
  await pageCall("forgetAttachmentImagesOfOtherAccount", "bob");
  assert.equal(await cachedAttachments(), 0);
  assert.equal(await loadIssued(signed(otherPath, "bob")), 96);
  await waitForCached(1);
  // 同じアカウントのままなら消さない。
  await pageCall("forgetAttachmentImagesOfOtherAccount", "bob");
  assert.equal(await cachedAttachments(), 1, "the same account keeps its images");
  // 前のアカウントのまま要求した `/url` の 403/404 では、切り替えた後のアカウントの画像を消さない。
  await pageCall("forgetAttachmentImagesOfOtherAccount", "alice");
  assert.ok(
    await page.evaluate(async () => {
      const module = await import("/attachment-image-cache.js");
      window.staleSession = await module.openAttachmentImageSession();
      await module.forgetAttachmentImagesOfOtherAccount("bob");
      return window.staleSession !== null;
    }),
  );
  assert.equal(await loadIssued(signed(otherPath, "bob-again")), 96);
  await waitForCached(1);
  await page.evaluate(async () => {
    const module = await import("/attachment-image-cache.js");
    await module.forgetAttachmentImages(
      "66666666-6666-4666-8666-666666666666",
      window.staleSession,
    );
  });
  assert.equal(
    await cachedAttachments(),
    1,
    "a 403/404 from before an account switch does not forget the new account's image",
  );
  // 別のアカウント（bob）に切り替えた後で、古いタブのアカウント（alice）がログアウトしても、bob の
  // 画像と所有者の印は消さない。bob 自身のログアウトでは消す。
  await pageCall("clearAttachmentImageCache", "alice");
  assert.equal(
    await cachedAttachments(),
    1,
    "logging out an account that no longer owns the cache keeps the current owner's images",
  );
  assert.equal(
    await page.evaluate(async () =>
      (
        await (
          await caches.open("zoo-attachment-images-v1")
        ).match("https://zoo-attachment-images.invalid/owner")
      )?.text(),
    ),
    "bob",
  );
  await pageCall("clearAttachmentImageCache", "bob");
  assert.equal(await cachedAttachments(), 0, "logging out the owner clears its images");
  await pageCall("forgetAttachmentImagesOfOtherAccount", "bob");
  assert.equal(await loadIssued(signed(otherPath, "bob-after-logout")), 96);
  await waitForCached(1);
  // CORS を許可しない配信元には、CORS での取得を 1 回だけ試し、以降は元の画像要求だけを送る。
  const noCorsPath = `/no-cors/attachments/11111111-1111-4111-8111-111111111111/77777777-7777-4777-8777-777777777777`;
  assert.equal(await loadIssued(signed(noCorsPath, "first")), 96);
  assert.equal(await loadIssued(signed(noCorsPath, "second")), 96);
  assert.equal(
    requestsFor(noCorsPath),
    3,
    "a source without CORS gets one CORS attempt, then only the image requests",
  );
  // SW が終了してメモリの記録が消えても、キャッシュの印から CORS 不可を引き継ぐ。
  await context.serviceWorkers()[0].evaluate(() => {
    attachmentImageNoCorsSources.clear();
    attachmentImageCorsSources.clear();
  });
  const noCorsRestartPath = `/no-cors/attachments/11111111-1111-4111-8111-111111111111/99999999-9999-4999-8999-999999999999`;
  assert.equal(await loadIssued(signed(noCorsRestartPath, "restart")), 96);
  assert.equal(
    requestsFor(noCorsRestartPath),
    1,
    "a restarted SW keeps skipping CORS for a source without CORS",
  );
  // 未判定の配信元に並行して読み込んでも、CORS の取得は最初の 1 回だけにする。
  const parallelPaths = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map(
    (prefix) =>
      `/no-cors-parallel/attachments/11111111-1111-4111-8111-111111111111/${prefix}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
  );
  const parallelUrls = parallelPaths.map((path) => signed(path, "parallel"));
  for (const url of parallelUrls) await issue(url);
  assert.deepEqual(await Promise.all(parallelUrls.map(loadImage)), [96, 96, 96]);
  assert.equal(
    parallelPaths.reduce((total, path) => total + requestsFor(path), 0),
    4,
    "parallel images from a new source without CORS share the first CORS attempt",
  );
  // 最初の画像の元の要求を待つ間に届いた画像も、CORS の取得を重ねず、その応答を待たずに表示する。
  const slowFirstPath = `/no-cors-slow/attachments/11111111-1111-4111-8111-111111111111/${noCorsFallbackId}`;
  const laterPath = `/no-cors-slow/attachments/11111111-1111-4111-8111-111111111111/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`;
  // 発行の印と読み込みで、同じ URL を使う（作り直すと、秒が変わって印と一致しない）。
  const slowFirstUrl = signed(slowFirstPath, "slow");
  const laterUrl = signed(laterPath, "later");
  await issue(slowFirstUrl);
  await issue(laterUrl);
  const slowFirstLoad = loadImage(slowFirstUrl);
  const deadline = Date.now() + 10_000;
  while (requestsFor(slowFirstPath) < 2) {
    if (Date.now() > deadline) throw new Error("no fallback request for the first no-CORS image");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // 最初の画像の応答を待たずに、後続の画像も表示される。
  // 判定に失敗して閉じたあとの読み込みの失敗で、判定の失敗を隠さない。
  slowFirstLoad.catch(() => {});
  const laterLoad = loadImage(laterUrl);
  laterLoad.catch(() => {});
  const laterWidth = await Promise.race([
    laterLoad,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
  ]);
  releaseNoCorsFallback();
  assert.equal(laterWidth, 96, "a later image does not wait for the first image's response");
  assert.equal(await slowFirstLoad, 96);
  // 最初の CORS の取得そのものが遅くても、後続の画像は上限（2 秒）を過ぎたら待たずに表示する。
  const probeFirstPath = `/no-cors-probe/attachments/11111111-1111-4111-8111-111111111111/${corsProbeId}`;
  const probeLaterPath = `/no-cors-probe/attachments/11111111-1111-4111-8111-111111111111/abababab-abab-4bab-8bab-abababababab`;
  const probeFirstUrl = signed(probeFirstPath, "probe");
  const probeLaterUrl = signed(probeLaterPath, "probe-later");
  await issue(probeFirstUrl);
  await issue(probeLaterUrl);
  const probeFirstLoad = loadImage(probeFirstUrl);
  probeFirstLoad.catch(() => {});
  await waitForRequest(probeFirstPath);
  const probeLaterLoad = loadImage(probeLaterUrl);
  probeLaterLoad.catch(() => {});
  const probeLaterWidth = await Promise.race([
    probeLaterLoad,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 6_000)),
  ]);
  releaseCorsProbe();
  assert.equal(probeLaterWidth, 96, "a later image stops waiting for a slow first CORS attempt");
  assert.equal(
    requestsFor(probeLaterPath),
    1,
    "a later image that stops waiting sends only the image request",
  );
  assert.equal(await probeFirstLoad, 96);
  assert.equal(
    requestsFor(laterPath),
    1,
    "an image requested while the first fallback is pending does not repeat the CORS attempt",
  );
  // 2 つのタブが同時に別のアカウントで所有者を置いても、端末の記録（localStorage）と印が食い違わない。
  const tabB = await context.newPage();
  await tabB.goto(`http://127.0.0.1:${appServer.address().port}/`);
  for (let round = 0; round < 5; round++) {
    await Promise.all([
      pageCall("forgetAttachmentImagesOfOtherAccount", `carol-${round}`),
      tabB.evaluate(async (name) => {
        const module = await import("/attachment-image-cache.js");
        await module.forgetAttachmentImagesOfOtherAccount(name);
      }, `dave-${round}`),
    ]);
    const [recorded, owner] = await page.evaluate(async () => [
      localStorage.getItem("zoo:attachment-images-owner"),
      await (
        await (
          await caches.open("zoo-attachment-images-v1")
        ).match("https://zoo-attachment-images.invalid/owner")
      )?.text(),
    ]);
    assert.equal(owner, recorded, "concurrent claims leave a consistent owner");
  }
  await tabB.close();
  // ページ側だけ Web Locks が使えないタブの個別削除は、SW の保存中でもキャッシュごと消し、残さない。
  await pageCall("forgetAttachmentImagesOfOtherAccount", "frank");
  const noLockForgetPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/${slowIds.noLockForget}`;
  const noLockForgetUrl = signed(noLockForgetPath, "slow");
  await issue(noLockForgetUrl);
  const noLockForgetLoad = loadImage(noLockForgetUrl);
  await waitForRequest(noLockForgetPath);
  const lockless = await context.newPage();
  await lockless.goto(`http://127.0.0.1:${appServer.address().port}/`);
  await lockless.evaluate(async (id) => {
    const module = await import("/attachment-image-cache.js");
    // ログイン中のタブとして所有者を確かめ、`/url` の要求前にキャッシュを控えてから、Web Locks を外す。
    await module.forgetAttachmentImagesOfOtherAccount("frank");
    const session = await module.openAttachmentImageSession();
    Object.defineProperty(navigator, "locks", { value: undefined });
    await module.forgetAttachmentImages(id, session);
  }, slowIds.noLockForget);
  releaseSlow(slowIds.noLockForget);
  assert.equal(await noLockForgetLoad, 96);
  await settle();
  assert.equal(
    await cachedAttachments(),
    0,
    "a forget from a page without Web Locks does not race with the SW save",
  );
  await lockless.close();
  // SW 側で Web Locks が使えなければ、覚えた画像を返さず、新しい画像も覚えない。
  await pageCall("forgetAttachmentImagesOfOtherAccount", "frank");
  const swCachedUrl = signed(otherPath, "sw-before");
  assert.equal(await loadIssued(swCachedUrl), 96);
  await waitForCached(1);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() =>
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }),
  );
  const beforeSwNoLocks = requestsFor(otherPath);
  assert.equal(await loadIssued(signed(otherPath, "sw-no-locks")), 96);
  assert.equal(
    requestsFor(otherPath),
    beforeSwNoLocks + 1,
    "a SW without Web Locks does not serve cached images",
  );
  const thumbPath = `/bucket/attachments/11111111-1111-4111-8111-111111111111/77777777-7777-4777-8777-777777777777`;
  assert.equal(await loadIssued(signed(thumbPath, "sw-no-locks")), 96);
  await settle();
  assert.equal(await cachedAttachments(), 1, "a SW without Web Locks does not keep new images");
  // SW の Web Locks を戻し、以降のテストで SW が保存を見送らないことを確かめる。
  assert.equal(
    await worker.evaluate(() => {
      delete navigator.locks;
      return !!navigator.locks;
    }),
    true,
    "the SW regains Web Locks after the test",
  );
  // Web Locks が使えないタブでは、所有者の印を置かず、画像を覚えない（直列にできないため）。
  await page.evaluate(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await pageCall("forgetAttachmentImagesOfOtherAccount", "erin");
  assert.equal(await loadIssued(signed(otherPath, "no-locks")), 96);
  await settle();
  assert.equal(await cachedAttachments(), 0, "no images are kept without Web Locks");
  await pageCall("clearAttachmentImageCache");
  assert.equal(await page.evaluate(() => caches.has("zoo-attachment-images-v1")), false);
  assert.deepEqual(errors, []);
  console.log(
    "Avatar SW: CORS, cookie omission, stale refresh, DOM update, offline SW upgrade and CORS rollout fallback and failed-image recovery passed.",
  );
  console.log(
    "Attachment image SW: no resend of a failed forwarded request, re-signed URL reuse, owner mark, issued-URL check (forged, expired, before logout, account switch during /url, other tab's account), per-attachment forget (including in-flight, a late /url response and after an account switch), no-CORS source (after a SW restart, in parallel and during the first fallback without waiting for it, with a capped wait for a slow first attempt), size cap, logout race, old-tab refill, account-switch clear, logout of a former owner, concurrent claims and no-Web-Locks fallbacks (page, page-only forget during a SW save, SW) passed.",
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
