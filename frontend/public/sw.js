/*
 * Offline app shell.
 *
 * Cache the static SPA shell and hashed build assets so a reload can start the
 * app without a network. Never cache API, auth, OIDC or event-stream responses:
 * chat data is persisted separately in OPFS by TanStack DB.
 */
const POLICY_VERSION = new URL(
  self.location.href || "/sw.js",
  self.location.origin,
).searchParams.get("v");
const POLICY_PREFIX = POLICY_VERSION ? `zoo-shell-v3-${POLICY_VERSION}-` : "zoo-shell-";
const DEFAULT_CACHE = `${POLICY_PREFIX}v2`;
const CACHE_PREFIX = "zoo-shell-";
const META_PATH = "/__zoo_shell_meta__";
const COMPLETE_BUILD_HEADER = "x-zoo-shell-complete";
const RETIRED_PATH = "/__zoo_shell_retired__";
// ビルドごとに変わる hashed entry を cache 名に含め、古い assets ごと
// 使わなくなった版を破棄できるようにする。名前は global に保持せず、毎回
// Cache API のメタ情報から決める（Service Worker は頻繁に停止されるため）。
const SHELL = [
  "/",
  "/index.html",
  "/offline.html",
  "/favicon.ico",
  "/icons/zoo.svg",
  "/icons/favicon-32.png",
  "/icons/badge-96.png",
  "/icons/icon-180.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];
const CACHEABLE_PREFIXES = ["/assets/", "/icons/", "/emojibase-data/"];

// 暗号化チャンネルの Push の復号（#365。docs/e2ee.md の「Web Push の復号」）。`pnpm build` が
// src/sw/push.ts から作る /sw-push.js が `self.zooDecryptPush` を置く（dev サーバーでは、何もしない
// public/sw-push.js を返す）。importScripts は起動時と install のあいだにしか読めず、読めたスクリプト
// だけが更新の検査の対象になる。そのため失敗を握りつぶさず、install を失敗させて、次の登録や更新の
// 検査で読み直させる（握りつぶすと、復号できない Service Worker が sw.js の次の変更まで残る）。
if (typeof importScripts === "function") importScripts("/sw-push.js");

// /android/ は Android アプリの E2EE の再認証のリダイレクト先（#360）。App Links でアプリに渡らなかった
// ときに nginx の案内のページを出すため、app shell を返さない。
function isPrivatePath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/android/")
  );
}

async function isOfflinePage(response) {
  try {
    const text = await response.clone().text();
    // マーカー導入前の案内ページも有効として扱う。
    return (
      text.includes('name="zoo-offline"') || /<title>\s*Zoo — Offline\s*<\/title\s*>/.test(text)
    );
  } catch {
    return false;
  }
}

// manifest はここから外して素通しにする。旧 SW がキャッシュを返す経路も
// SHELL からの削除と sw.js の更新（install）で解消される。
function isCacheableAsset(url) {
  return (
    CACHEABLE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
    url.pathname === "/favicon.ico"
  );
}

function cacheNameForIndex(html) {
  const match = html.match(/\/assets\/index-([^"'?#]+)\.js/);
  return match?.[1] ? `${POLICY_PREFIX}${match[1]}` : DEFAULT_CACHE;
}

/**
 * 現在有効な app shell キャッシュを返す。install が書いたメタ情報のうち
 * 最新のものを選ぶ。メタ情報がない旧キャッシュは index.html の有無で拾う。
 */
async function findActiveShellCache() {
  const names = (await caches.keys()).filter((name) => name.startsWith(POLICY_PREFIX));
  let latest = null;
  for (const name of names) {
    const cache = await caches.open(name);
    const meta = await cache.match(META_PATH);
    if (!meta) continue;
    const installedAt = Number(await meta.text());
    if (Number.isFinite(installedAt) && (!latest || installedAt > latest.installedAt)) {
      latest = { name, installedAt };
    }
  }
  if (latest) return latest.name;
  for (const name of names) {
    const cache = await caches.open(name);
    if (await cache.match("/index.html")) return name;
  }
  return DEFAULT_CACHE;
}

/**
 * Store a decoded response without transport encoding headers.
 *
 * `fetch()` hands us decoded bytes, but Cache API keeps the original
 * `content-encoding`. Serving that combination makes module scripts fail with
 * ERR_FAILED, so strip the encoding headers before caching.
 */
async function cacheResponse(
  cache,
  request,
  response,
  { validators = false, complete = false } = {},
) {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  headers.delete(COMPLETE_BUILD_HEADER);
  if (complete) headers.set(COMPLETE_BUILD_HEADER, "1");
  if (validators) {
    for (const name of ["etag", "last-modified"])
      if (headers.has(name)) headers.set(`x-zoo-${name}`, headers.get(name));
  }
  for (const name of [
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "cache-control",
    "etag",
    "last-modified",
    "expires",
    "pragma",
    "age",
    "date",
    "connection",
    "keep-alive",
    "vary",
    "set-cookie",
  ]) {
    headers.delete(name);
  }
  // The browser may otherwise revalidate a cached response with the network.
  headers.set("cache-control", "no-store");
  const sanitized = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  await cache.put(request, sanitized.clone());
  return sanitized;
}

// A policy update does not change hashed asset bytes. Give the HTTP cache and CDN
// a new key as well as the Cache API, otherwise immutable responses keep the old CSP.
function fetchStaticAsset(request) {
  if (!POLICY_VERSION) return fetch(request, { cache: "reload" });
  const url = new URL(typeof request === "string" ? request : request.url, self.location.origin);
  url.searchParams.set("__zoo_policy", POLICY_VERSION);
  return fetch(new Request(url.href, typeof request === "string" ? undefined : request), {
    cache: "reload",
  });
}

/** Cache the hashed JS/CSS referenced by the built index. */
function htmlAssetPaths(html) {
  const assets = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
    if (match[1]) assets.add(match[1]);
  }
  return assets;
}

// ナビゲーション更新とメッセージ経由の完了処理で、同じアセットを
// 同時に取得しないよう、取得中の応答をパス単位で共有する。
const precacheInFlight = new Map();

function fetchAssetShared(path) {
  let pending = precacheInFlight.get(path);
  if (!pending) {
    pending = (async () => {
      try {
        const response = await fetchStaticAsset(path);
        return response.ok ? response : null;
      } catch {
        return null;
      }
    })();
    precacheInFlight.set(path, pending);
    pending.finally(() => {
      if (precacheInFlight.get(path) === pending) precacheInFlight.delete(path);
    });
  }
  return pending;
}

async function precacheAssets(cache, assets) {
  return Promise.all(
    assets.map(async (path) => {
      try {
        if (await cache.match(path)) return true;
        const asset = await fetchAssetShared(path);
        if (!asset) return false;
        await cacheResponse(cache, path, asset.clone());
        return true;
      } catch {
        return false;
      }
    }),
  ).then((results) => results.every(Boolean));
}

// A new document can reference lazy workers/chunks that the currently running
// build will never request. The full build is precached, but only the assets
// needed to boot (index-referenced files, the OPFS worker and its wasm) block
// publishing the HTML; the rest follows in the background so a deploy does
// not stall startup behind hundreds of asset fetches.
async function fetchBuildManifest(response) {
  if (!response) return null;
  try {
    const html = await response.clone().text();
    const entry = html.match(/\/assets\/index-[^"'?#]+\.js/)?.[0];
    if (!entry) return null;
    const manifest = await fetch(`/pwa-assets.json?entry=${encodeURIComponent(entry)}`, {
      cache: "reload",
    });
    if (!manifest.ok) return null;
    const build = await manifest.json();
    if (
      build.entry !== entry ||
      !Array.isArray(build.assets) ||
      !build.assets.includes(entry) ||
      !build.assets.every(
        (path) =>
          typeof path === "string" &&
          /^\/assets\/[^?#]+$/.test(path) &&
          new URL(path, self.location.origin).pathname === path,
      )
    )
      return null;
    return { entry, assets: build.assets };
  } catch {
    return null;
  }
}

function isCriticalBuildAsset(path) {
  return /\/assets\/(?:opfs-worker-[^/]+\.js|[^/]+\.wasm)$/.test(path);
}

async function publishCriticalShell(cache, response, { allowWithoutManifest = false } = {}) {
  let html = "";
  try {
    html = await response.clone().text();
  } catch {
    return { published: false, manifestAssets: null };
  }
  const manifest = await fetchBuildManifest(response);
  // 既存のシェルがあるナビゲーション更新では、マニフェストと食い違う版を公開しない。
  if (!manifest && !allowWithoutManifest) {
    return { published: false, manifest };
  }
  const critical = htmlAssetPaths(html);
  for (const path of manifest?.assets ?? []) {
    if (isCriticalBuildAsset(path)) critical.add(path);
  }
  if (!(await precacheAssets(cache, [...critical]))) {
    return { published: false, manifest };
  }
  const cached = await cacheResponse(cache, "/index.html", response, { complete: false });
  await cache.put("/", cached.clone());
  return { published: true, manifest };
}

let precacheFinishPromise = null;

// 残りのビルドアセットを保存し、キャッシュ中のHTMLが同じビルドのときだけ
// 完了の印を付ける。activate の完了は待たず、ページからのメッセージで始める。
function finishPrecache(cache, manifest) {
  if (precacheFinishPromise) return precacheFinishPromise;
  const run = (async () => {
    try {
      const existing = await cache.match("/index.html");
      // 完了済みのシェルではマニフェストの再取得や全アセットの照合をしない。
      if (existing?.headers.get(COMPLETE_BUILD_HEADER) === "1") return true;
      const resolved = manifest ?? (await fetchBuildManifest(existing));
      if (!resolved || !(await precacheAssets(cache, resolved.assets))) return false;
      const index = await cache.match("/index.html");
      if (!index) return false;
      const entry = (await index.clone().text()).match(/\/assets\/index-[^"'?#]+\.js/)?.[0];
      if (entry !== resolved.entry) return false;
      const saved = await cacheResponse(cache, "/index.html", index, { complete: true });
      await cache.put("/", saved.clone());
      return true;
    } catch {
      return false;
    }
  })();
  precacheFinishPromise = run.finally(() => {
    precacheFinishPromise = null;
  });
  return precacheFinishPromise;
}

/** 完全なシェルを持つキャッシュのindexを返す（新しい順）。 */
async function findCompleteShellIndex() {
  let latest = null;
  for (const name of await caches.keys()) {
    if (!name.startsWith(CACHE_PREFIX)) continue;
    // 現行ポリシーの Worker を提供できない旧シェルは返さない
    // （CSP が変わると、旧 HTML が要求する Worker を取れず起動しない）。
    if (!hasCurrentPolicy(name)) continue;
    const cache = await caches.open(name);
    const index = (await cache.match("/index.html")) || (await cache.match("/"));
    if (!index || index.headers.get(COMPLETE_BUILD_HEADER) !== "1") continue;
    const meta = await cache.match(META_PATH);
    const installedAt = meta ? Number(await meta.text()) : null;
    if (!latest || (installedAt ?? 0) > latest.installedAt) {
      latest = { index, installedAt: installedAt ?? 0 };
    }
  }
  return latest?.index ?? null;
}

async function fetchShellIndex() {
  for (const path of ["/index.html", "/"]) {
    try {
      const response = await fetch(path, { cache: "reload" });
      if (response.ok) return response;
    } catch {
      /* Try the other spelling of the entry point. */
    }
  }
  return null;
}

async function precacheShell() {
  const index = await fetchShellIndex();
  // Without the app shell there is nothing safe to replace; keep the old cache.
  if (!index) throw new Error("Cannot install an app shell without a fresh index");
  let html = "";
  try {
    html = await index.clone().text();
  } catch {
    /* Keep the default cache name when the body cannot be read. */
  }
  const name = cacheNameForIndex(html);
  const cache = await caches.open(name);
  // Publish after the boot-critical assets only; the remaining build assets
  // are precached after activation (see the activate handler).
  const { published } = await publishCriticalShell(cache, index, { allowWithoutManifest: true });
  if (!published) {
    throw new Error("Cannot install an app shell without its entry assets");
  }
  // Fetch each entry separately: one missing icon must not fail the install.
  await Promise.all(
    SHELL.filter((path) => path !== "/" && path !== "/index.html").map(async (path) => {
      try {
        const response = await fetch(path, { cache: "reload" });
        if (response.ok && (path !== "/offline.html" || (await isOfflinePage(response))))
          await cacheResponse(cache, path, response);
      } catch {
        /* Offline installs fall back to the runtime cache. */
      }
    }),
  );
  // 新版から案内を取得できなかった場合は、activate で旧キャッシュが消える前に引き継ぐ。
  // 旧 CSP ポリシーの応答は持ち越さない。
  if (!(await cache.match("/offline.html"))) {
    const sources = (await caches.keys()).filter(
      (source) => source !== name && source.startsWith(POLICY_PREFIX),
    );
    let found = false;
    let carriedOver = false;
    for (const source of sources) {
      try {
        const saved = await (await caches.open(source)).match("/offline.html");
        if (!saved || !(await isOfflinePage(saved))) continue;
        found = true;
        await cache.put("/offline.html", saved.clone());
        carriedOver = true;
        break;
      } catch {
        /* Try the next cache. */
      }
    }
    // 有効なコピーを見つけたのに保存できなければ、旧キャッシュを残すため install を失敗させる。
    if (found && !carriedOver) throw new Error("Cannot carry over the cached offline page");
  }
  // Publish this cache only after its shell has been saved.
  await cache.delete(RETIRED_PATH);
  await cache.put(META_PATH, new Response(String(Date.now())));
}

async function saveNavigationShell(cache, response) {
  const existing = (await cache.match("/index.html")) || (await cache.match("/"));
  if (existing) {
    // 既存のHTMLがある場合は、全アセットが揃うまで公開しない
    // （途中で切断された更新で完全な旧シェルを失わないため）。
    const entryOf = (res) =>
      res
        ?.clone()
        .text()
        .then((html) => html.match(/\/assets\/index-[^"'?#]+\.js/)?.[0] ?? null)
        .catch(() => null);
    const existingEntry = await entryOf(existing);
    const manifest = await fetchBuildManifest(response);
    if (manifest && (await precacheAssets(cache, manifest.assets))) {
      // 保存中に別の更新が公開していたらそちらを優先し、戻さない。
      const currentEntry = await entryOf(await cache.match("/index.html"));
      if (currentEntry === existingEntry || currentEntry === manifest.entry) {
        const saved = await cacheResponse(cache, "/index.html", response, { complete: true });
        await cache.put("/", saved.clone());
      }
    }
    return;
  }
  // 保存済みHTMLが無い場合は、起動クリティカル分だけで公開する（初回訪問）。
  const { published, manifest } = await publishCriticalShell(cache, response, {
    allowWithoutManifest: true,
  });
  if (published) await finishPrecache(cache, manifest);
}

function refreshNavigation(request, event, cache) {
  const network = fetch(request);
  event.waitUntil(
    network
      .then(async (response) => {
        if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
          await saveNavigationShell(cache, response.clone());
        }
      })
      .catch(() => {}),
  );
  return network;
}

async function handleNavigation(request, event) {
  const url = new URL(request.url);
  const spaRoute =
    url.pathname === "/" ||
    url.pathname === "/index.html" ||
    /^\/(?:channels|home|settings|notifications|catch-up|bubble|apps|apps-authorize|realtime|public\/users)(?:\/|$)/.test(
      url.pathname,
    );
  const cache = await caches.open(await findActiveShellCache());
  // Static HTML (for example the Compose catalog) must never replace the SPA.
  if (!spaRoute) {
    return fetch(request).catch(async () => (await cache.match(request)) || Response.error());
  }
  const cached = (await cache.match("/index.html")) || (await cache.match("/"));
  const network = refreshNavigation(request, event, cache);
  // Explicit reloads reach the deployed document so vite:preloadError can recover.
  if (request.cache === "default" && cached?.headers.get(COMPLETE_BUILD_HEADER) === "1") {
    return cached;
  }
  return network.catch(async () => {
    // 未完成の新シェルが先に選ばれていても、オフラインでは完全な旧シェルを優先する。
    if (cached?.headers.get(COMPLETE_BUILD_HEADER) === "1") return cached;
    return (
      (await findCompleteShellIndex()) ??
      cached ??
      (await cache.match("/offline.html")) ??
      Response.error()
    );
  });
}

async function pruneShellCaches(active, activating = false) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const live = new Set(clients.map((client) => client.id));
  const activeCache = await caches.open(active);
  const activeIndex = (await activeCache.match("/index.html")) || (await activeCache.match("/"));
  const activeComplete = activeIndex?.headers.get(COMPLETE_BUILD_HEADER) === "1";
  for (const name of await caches.keys()) {
    if (name === active || !name.startsWith(CACHE_PREFIX)) continue;
    const cache = await caches.open(name);
    // 現在のシェルが未完成の間は、完全な旧シェルを削除せず保持する。
    // オフライン時はその HTML を新しいタブへ返すことがあるため、
    // 利用者記録が空でも消さない（記録は次の有効化で作り直す）。
    if (!activeComplete) {
      const index = (await cache.match("/index.html")) || (await cache.match("/"));
      if (index?.headers.get(COMPLETE_BUILD_HEADER) === "1") {
        if (activating && !(await cache.match(RETIRED_PATH))) {
          await cache.put(RETIRED_PATH, new Response(JSON.stringify([...live])));
        }
        continue;
      }
    }
    const retired = await cache.match(RETIRED_PATH);
    if (retired) {
      const owners = await retired.json();
      if (!owners.some((id) => live.has(id))) await caches.delete(name);
    } else if (activating) {
      if (live.size && (await cache.match("/index.html"))) {
        // A previous worker may already have served this shell to an open window.
        await cache.put(RETIRED_PATH, new Response(JSON.stringify([...live])));
      } else {
        await caches.delete(name);
      }
    }
  }
}

function hasCurrentPolicy(name) {
  if (POLICY_VERSION) {
    return name.startsWith(POLICY_PREFIX) || name.startsWith(`zoo-shell-${POLICY_VERSION}-`);
  }
  return !/^(?:zoo-shell-v3-|zoo-shell-[a-f0-9]{64}-)/.test(name);
}

async function matchRetiredAsset(request, active, clientId, samePolicy, workerPolicy) {
  if (!clientId || !new URL(request.url).pathname.startsWith("/assets/")) return;
  const activeCache = await caches.open(active);
  const activeIndex = (await activeCache.match("/index.html")) || (await activeCache.match("/"));
  // 現在のシェルが未完成の間は、オフライン時に完全な旧シェルの HTML を
  // 新しいタブへ返すことがある。そのタブへ旧アセットも返せるようにする。
  const activeIncomplete = activeIndex?.headers.get(COMPLETE_BUILD_HEADER) !== "1";
  for (const name of await caches.keys()) {
    if (name === active || !name.startsWith(CACHE_PREFIX) || hasCurrentPolicy(name) !== samePolicy)
      continue;
    const cache = await caches.open(name);
    const index = (await cache.match("/index.html")) || (await cache.match("/"));
    if (activeIncomplete && index?.headers.get(COMPLETE_BUILD_HEADER) === "1") {
      const response = await cache.match(request);
      if (
        response &&
        (workerPolicy === undefined ||
          response.headers.get("content-security-policy") === workerPolicy)
      )
        return response;
      continue;
    }
    const retired = await cache.match(RETIRED_PATH);
    // A new controller can receive fetches before the activation event has
    // recorded the previous shell's clients. The immutable URL still identifies the asset.
    if (retired ? !(await retired.json()).includes(clientId) : !index) continue;
    const response = await cache.match(request);
    if (
      response &&
      (workerPolicy === undefined ||
        response.headers.get("content-security-policy") === workerPolicy)
    )
      return response;
  }
}

async function handleAsset(request, clientId) {
  const active = await findActiveShellCache();
  const cache = await caches.open(active);
  const cached = await cache.match(request);
  if (cached) return cached;
  const isWorker = ["worker", "sharedworker", "serviceworker"].includes(request.destination);
  const workerPolicy = isWorker
    ? (await cache.match("/index.html"))?.headers.get("content-security-policy")
    : undefined;
  if (!isWorker || workerPolicy !== undefined) {
    const previous = await matchRetiredAsset(request, active, clientId, true, workerPolicy);
    if (previous) return previous;
  }
  const response = await fetchStaticAsset(request).catch(() => Response.error());
  if (response.ok && response.type === "basic") {
    return cacheResponse(cache, request, response);
  }
  // Workers run under their own response policy. A page chunk can use its
  // document's policy when the current deployment no longer serves its URL.
  if (
    !isWorker &&
    (response.type === "error" || response.status === 404 || response.status === 410)
  ) {
    return (await matchRetiredAsset(request, active, clientId, false)) ?? response;
  }
  return response;
}

// Public AuthZ avatars have their own bounded cache, retained across shell upgrades.
const AVATAR_ORIGIN = "https://avater.zliusercontent.com";
const AVATAR_CACHE = "zoo-avatars-v1";
const AVATAR_REFRESH_MS = 5 * 60 * 1000;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_MAX_ENTRIES = 64;
const avatarRequests = new Map();

function avatarURL(raw) {
  try {
    const url = new URL(raw);
    if (url.origin !== AVATAR_ORIGIN || url.username || url.password) return null;
    url.searchParams.delete("__zoo_avatar");
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

async function avatarBytes(response) {
  if (Number(response.headers.get("content-length")) > AVATAR_MAX_BYTES) return null;
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > AVATAR_MAX_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function refreshAvatar(url) {
  if (avatarRequests.has(url)) return avatarRequests.get(url);
  const work = (async () => {
    const cache = await caches.open(AVATAR_CACHE);
    const previous = await cache.match(url);
    if (
      previous &&
      Date.now() - Number(previous.headers.get("x-zoo-checked-at")) < AVATAR_REFRESH_MS
    )
      return previous;
    // Version the network key for the R2 CORS rollout.
    const networkURL = new URL(url);
    networkURL.searchParams.set("__zoo_avatar_cache", "1");
    const response = await fetch(networkURL.href, {
      signal: AbortSignal.timeout(10_000),
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-cache",
      redirect: "error",
    }).catch(() => null);
    if (
      !response?.ok ||
      !/^image\/(png|jpeg|webp|gif|avif)(;|$)/i.test(response.headers.get("content-type") || "")
    )
      return previous ?? null;
    const bytes = await avatarBytes(response).catch(() => null);
    if (!bytes?.byteLength) return previous ?? null;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const revision = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const cached = new Response(bytes, {
      headers: {
        "content-type": response.headers.get("content-type"),
        "cache-control": "no-store",
        "x-zoo-checked-at": String(Date.now()),
        "x-zoo-avatar-revision": revision,
      },
    });
    await cache.put(url, cached.clone());
    const keys = await cache.keys();
    for (const key of keys.slice(0, Math.max(0, keys.length - AVATAR_MAX_ENTRIES)))
      await cache.delete(key);
    if (previous && previous.headers.get("x-zoo-avatar-revision") !== revision) {
      const clients = await self.clients.matchAll({ type: "window" });
      for (const client of clients) client.postMessage({ type: "AVATAR_UPDATED", url, revision });
    }
    return cached;
  })().finally(() => avatarRequests.delete(url));
  avatarRequests.set(url, work);
  return work;
}

async function handleAvatar(request, keepAlive) {
  const url = avatarURL(request.url);
  const cache = await caches.open(AVATAR_CACHE);
  const previous = await cache.match(url);
  const update = refreshAvatar(url).catch(() => null);
  keepAlive(update);
  if (previous) return previous;
  const response = await update;
  if (response) return response;
  // R2 CORS can roll out separately. Native image loading remains available.
  try {
    return await fetch(request);
  } catch {
    return Response.error();
  }
}

// 平文のチャンネル添付の画像（#945）。署名付き URL はクエリ（X-Amz-Date・X-Amz-Signature）が
// 発行のたびに変わり、ブラウザの HTTP キャッシュが効かない。そこで、ストレージ上のパス
// （attachments/{channel}/{attachment} とそのサムネイル）を鍵にして本体を覚える。
//
// 覚えた本体を返すのは、署名がまだ有効な URL の要求だけにする（X-Amz-Date + X-Amz-Expires）。
// 有効な署名付き URL はそれ自体でストレージから本体を取れるので、キャッシュから返しても見られる範囲は
// 広がらない。期限切れの URL はストレージへそのまま送り、拒否させる。署名付き URL は、ページが
// `GET /api/attachments/{id}/url` で閲覧権限を確かめてから得る。
// ページはログアウト・アカウント切替でキャッシュを消し、`/url` が 403/404 を返した添付の分も消す
// （src/lib/pwa/attachment-image-cache.ts）。取得を始める前にキャッシュを開いておくので、取得中に
// 消されたら、書き込み先は消したキャッシュ（名前のない古いもの）になり、残らない。
// 暗号化した添付はここを通らない（本文は暗号文で、画像として読み込まない）。
//
// キャッシュには、本体のほかに印を2種類置く（どちらもページが書く。src/lib/pwa/attachment-image-cache.ts）。
// - 所有者の印: ログイン中のページが置く。印のないキャッシュ（ログアウトで消えた後に作られたもの）には
//   保存も配信もしない。ログアウト後も開いたままの別タブが、旧セッションの URL で保存し直さないようにする。
// - 削除の印: `/url` が 403/404 を返した添付に置く。印のある添付は、取得中だったものも含めて保存も配信もしない。
// - 発行の印: `/url` が今のセッションに返した署名付き URL（完全な URL）と期限。印があり期限内の URL の
//   要求にだけ、覚えた本体を返し、取得した本体を覚える。偽の URL や、ログアウト前に得た URL には使わない。
const ATTACHMENT_IMAGE_CACHE = "zoo-attachment-images-v1";
const ATTACHMENT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const ATTACHMENT_IMAGE_MAX_ENTRIES = 256;
const ATTACHMENT_IMAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ATTACHMENT_IMAGE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const ATTACHMENT_IMAGE_PATH = /\/attachments\/[0-9a-f-]{36}\/[0-9a-f-]{36}(\.thumbnail\.webp)?$/i;
const ATTACHMENT_IMAGE_META = "https://zoo-attachment-images.invalid/";
const ATTACHMENT_IMAGE_OWNER = `${ATTACHMENT_IMAGE_META}owner`;
const ATTACHMENT_IMAGE_FORGOTTEN = `${ATTACHMENT_IMAGE_META}forgotten/`;
const ATTACHMENT_IMAGE_ISSUED = `${ATTACHMENT_IMAGE_META}issued?url=`;
const ATTACHMENT_IMAGE_FORGOTTEN_TTL_MS = 60 * 60 * 1000;
let attachmentImagesPrunedAt = 0;
/**
 * CORS で読めなかった配信元（オリジンと先頭のパス = パス形式のバケット）。1 時間は CORS での取得を
 * 試さず、元の画像要求だけを送る（失敗する GET を画像ごとに重ねない）。SW が終了しても残るよう、
 * キャッシュにも印（`no-cors?source=`）を置く（メモリはその写し）。
 */
const ATTACHMENT_IMAGE_NO_CORS = `${ATTACHMENT_IMAGE_META}no-cors?source=`;
const ATTACHMENT_IMAGE_NO_CORS_TTL_MS = 60 * 60 * 1000;
const attachmentImageNoCorsSources = new Map();
/** この SW で CORS の取得に成功した配信元（以降は判定を待たせない）。 */
const attachmentImageCorsSources = new Set();
/** 未判定の配信元への最初の CORS の取得（並行する要求は、この結果を待つ。true なら CORS 不可）。 */
const attachmentImageCorsProbes = new Map();
/**
 * 共有する判定を待つ上限。最初の取得の応答が遅くても、後続の画像はこれを過ぎたら待たずに、
 * 元の画像要求を送る（CORS の取得は重ねない）。
 */
const ATTACHMENT_IMAGE_CORS_PROBE_WAIT_MS = 2000;

/** 共有する判定を待つ。上限を過ぎたら true（CORS を試さず元の要求を送る）。 */
function awaitAttachmentImageCorsProbe(probe) {
  let timer;
  return Promise.race([
    probe,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), ATTACHMENT_IMAGE_CORS_PROBE_WAIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function isNoCorsAttachmentImageSource(cache, source) {
  const now = Date.now();
  const known = attachmentImageNoCorsSources.get(source);
  if (known !== undefined && now - known < ATTACHMENT_IMAGE_NO_CORS_TTL_MS) return true;
  const mark = await cache
    .match(`${ATTACHMENT_IMAGE_NO_CORS}${encodeURIComponent(source)}`)
    .catch(() => null);
  const savedAt = Number(mark?.headers.get("x-zoo-cached-at"));
  if (!mark || !(now - savedAt < ATTACHMENT_IMAGE_NO_CORS_TTL_MS)) return false;
  attachmentImageNoCorsSources.set(source, savedAt);
  return true;
}

function attachmentImageSource(url) {
  const parsed = new URL(url);
  return `${parsed.origin}/${parsed.pathname.split("/")[1] ?? ""}`;
}

function attachmentImageId(key) {
  return new URL(key).pathname
    .split("/")
    .pop()
    .replace(/\.thumbnail\.webp$/i, "")
    .toLowerCase();
}

/** `/url` が今のセッションに発行し、まだ期限内の URL か（attachment-image-cache.ts の issuedKey）。 */
async function isIssuedAttachmentUrl(cache, url) {
  const issued = await cache.match(`${ATTACHMENT_IMAGE_ISSUED}${encodeURIComponent(url)}`);
  return !!issued && Number(issued.headers.get("x-zoo-expires-at")) > Date.now();
}

async function isForgottenAttachmentImage(cache, key) {
  return !!(await cache.match(`${ATTACHMENT_IMAGE_FORGOTTEN}${attachmentImageId(key)}`));
}

function attachmentImageKey(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      return null;
    if (url.username || url.password || !url.searchParams.has("X-Amz-Signature")) return null;
    if (!ATTACHMENT_IMAGE_PATH.test(url.pathname)) return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

function isFreshAttachmentImage(response, now) {
  return now - Number(response.headers.get("x-zoo-cached-at")) < ATTACHMENT_IMAGE_MAX_AGE_MS;
}

/** 件数の上限を超えた本体を、古いものから消す（印は数えない）。 */
async function capAttachmentImages(cache) {
  const keys = (await cache.keys()).filter(
    (request) => !request.url.startsWith(ATTACHMENT_IMAGE_META),
  );
  for (const old of keys.slice(0, Math.max(0, keys.length - ATTACHMENT_IMAGE_MAX_ENTRIES)))
    await cache.delete(old);
}

/**
 * 7 日を過ぎた本体と、1 時間を過ぎた削除の印・CORS 不可の印、期限の切れた発行の印を消す。保存の有無にかかわらず、要求のたびに呼び、
 * 1 時間に 1 回まで実行する（SW の起動直後の最初の要求では必ず実行する）。
 */
async function pruneExpiredAttachmentImages(cache) {
  const now = Date.now();
  if (now - attachmentImagesPrunedAt < ATTACHMENT_IMAGE_PRUNE_INTERVAL_MS) return;
  attachmentImagesPrunedAt = now;
  for (const key of await cache.keys()) {
    if (key.url === ATTACHMENT_IMAGE_OWNER) continue;
    const response = await cache.match(key);
    if (!response) continue;
    const expired = key.url.startsWith(ATTACHMENT_IMAGE_ISSUED)
      ? !(Number(response.headers.get("x-zoo-expires-at")) > now)
      : key.url.startsWith(ATTACHMENT_IMAGE_FORGOTTEN)
        ? now - Number(response.headers.get("x-zoo-cached-at")) >= ATTACHMENT_IMAGE_FORGOTTEN_TTL_MS
        : key.url.startsWith(ATTACHMENT_IMAGE_NO_CORS)
          ? !(
              now - Number(response.headers.get("x-zoo-cached-at")) <
              ATTACHMENT_IMAGE_NO_CORS_TTL_MS
            )
          : !isFreshAttachmentImage(response, now);
    if (!expired) continue;
    // 読んでから消すまでに、削除の印が書き直されていたら（同じ添付がまた 403/404）、消さない。
    if (key.url.startsWith(ATTACHMENT_IMAGE_FORGOTTEN)) {
      const latest = await cache.match(key);
      if (latest?.headers.get("x-zoo-cached-at") !== response.headers.get("x-zoo-cached-at"))
        continue;
    }
    await cache.delete(key);
  }
}

/** 上限まで読めたら本体を返す。上限を超えたら読むのをやめて null。 */
async function boundedAttachmentBytes(response) {
  if (Number(response.headers.get("content-length")) > ATTACHMENT_IMAGE_MAX_BYTES) {
    // 読まない複製は、表示側が読み進めるあいだ本体を溜め続けるので、すぐに止める。
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ATTACHMENT_IMAGE_MAX_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function rememberAttachmentImage(cache, key, url, response) {
  const bytes = await boundedAttachmentBytes(response).catch(() => null);
  if (!bytes?.byteLength) return;
  // 確かめてから書くまでを、ページの個別削除・所有者の更新・掃除に割り込ませない。
  await withAttachmentImageLock(async () => {
    // 取得中に削除の印が付いた添付、発行の印が消えた URL、所有者の印が消えたキャッシュには書かない。
    if (
      !(await cache.match(ATTACHMENT_IMAGE_OWNER)) ||
      !(await isIssuedAttachmentUrl(cache, url)) ||
      (await isForgottenAttachmentImage(cache, key))
    )
      return;
    await cache.put(
      key,
      new Response(bytes, {
        headers: {
          "content-type": response.headers.get("content-type"),
          "cache-control": "no-store",
          "x-zoo-cached-at": String(Date.now()),
        },
      }),
    );
    await capAttachmentImages(cache);
  });
}

/**
 * キャッシュの印を読んでから書くまでを、ページ（src/lib/pwa/attachment-image-cache.ts）と直列にする
 * Web Lock。使えない環境では直列にできないので、添付画像のキャッシュを使わない（handleAttachmentImage）。
 */
const ATTACHMENT_IMAGE_LOCK = "zoo-attachment-images";
function withAttachmentImageLock(work) {
  return self.navigator.locks.request(ATTACHMENT_IMAGE_LOCK, work);
}

async function handleAttachmentImage(request, key, keepAlive) {
  // ストレージへ元の要求を送る。送った要求の失敗は、そのまま失敗の応答として返す（外側の catch で
  // 同じ要求を送り直さない。送り直すのは、キャッシュの読み取りなど、送る前の失敗だけ）。
  const forward = () => fetch(request).catch(() => Response.error());
  // Web Locks がなければ、ページとの直列ができないので、覚えも返しもしない。
  if (!self.navigator?.locks) return forward();
  // 取得を始める前に開いておく（取得中にログアウトで消されたら、消したキャッシュに書いて残さない）。
  const cache = await caches.open(ATTACHMENT_IMAGE_CACHE);
  keepAlive(withAttachmentImageLock(() => pruneExpiredAttachmentImages(cache)).catch(() => {}));
  // 次の要求は、覚えも返しもせず、ストレージへそのまま送る。
  // - 今のセッションの `/url` が発行していない URL（偽の URL・ログアウト前の URL）と、期限の切れた URL
  // - ログイン中のページが所有者の印を置いていないキャッシュ（ログアウト後）
  // - 削除の印のある添付
  if (
    !(await isIssuedAttachmentUrl(cache, request.url)) ||
    !(await cache.match(ATTACHMENT_IMAGE_OWNER)) ||
    (await isForgottenAttachmentImage(cache, key))
  )
    return forward();
  const previous = await cache.match(key);
  if (previous && isFreshAttachmentImage(previous, Date.now())) return previous;
  const source = attachmentImageSource(request.url);
  // 同じ配信元の最初の CORS の取得が進行中なら、その結果を待つ（画像ごとに失敗する GET を重ねない）。
  const pending = attachmentImageCorsProbes.get(source);
  if (
    pending
      ? await awaitAttachmentImageCorsProbe(pending)
      : await isNoCorsAttachmentImageSource(cache, source)
  )
    return forward();
  // 印を読む間に、別の要求が判定を始めていたら、それを待つ。
  const started = attachmentImageCorsProbes.get(source);
  if (started && (await awaitAttachmentImageCorsProbe(started))) return forward();
  let settleProbe = null;
  if (!attachmentImageCorsSources.has(source) && !attachmentImageCorsProbes.has(source))
    attachmentImageCorsProbes.set(
      source,
      new Promise((resolve) => {
        settleProbe = resolve;
      }),
    );
  const response = await fetch(request.url, {
    mode: "cors",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  }).catch(() => null);
  // 判定を共有しなくする（CORS 不可のときは、元の要求が応答して記録を置いてから）。
  const release = () => {
    if (settleProbe) attachmentImageCorsProbes.delete(source);
  };
  if (!response) {
    // CORS で読めないときは、覚えずにそのまま取る。待っている要求には、すぐに CORS 不可と伝え、
    // それぞれ元の要求へ進ませる（最初の画像の応答を待たせない）。解決した判定は、元の要求が
    // 応答するまで残し、その間に届いた要求にも CORS の取得を重ねさせない。元の要求が届いた
    // （通信の失敗ではない）なら、その配信元は CORS を許可していないとみなし、しばらく CORS での
    // 取得を試さない。元の要求も失敗したら（通信の失敗）、記録せずに判定を外し、回復後に試し直す。
    settleProbe?.(true);
    let fallback;
    try {
      fallback = await fetch(request);
    } catch {
      release();
      return Response.error();
    }
    const now = Date.now();
    attachmentImageNoCorsSources.set(source, now);
    release();
    keepAlive(
      cache
        .put(
          `${ATTACHMENT_IMAGE_NO_CORS}${encodeURIComponent(source)}`,
          new Response("", { headers: { "x-zoo-cached-at": String(now) } }),
        )
        .catch(() => {}),
    );
    return fallback;
  }
  attachmentImageCorsSources.add(source);
  attachmentImageNoCorsSources.delete(source);
  settleProbe?.(false);
  release();
  if (
    response.ok &&
    /^image\/(png|jpeg|webp|gif|avif)(;|$)/i.test(response.headers.get("content-type") || "")
  ) {
    // 表示には取得した応答をそのまま使い、複製だけを上限付きで覚える（大きな原本を取り直さない）。
    keepAlive(rememberAttachmentImage(cache, key, request.url, response.clone()).catch(() => {}));
  }
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const active = await findActiveShellCache();
      await pruneShellCaches(active, true);
      for (const name of await caches.keys()) {
        if (
          name.startsWith("zoo-offline-") ||
          (name.startsWith("zoo-avatars-") && name !== AVATAR_CACHE)
        )
          await caches.delete(name);
      }
      await self.clients.claim();
      // 残りのprecache完了は activate では待たない（ページからの
      // FINISH_PRECACHE メッセージで開始する）。
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data?.type === "REFRESH_AVATARS" && Array.isArray(data.urls)) {
    const urls = [
      ...new Set(
        data.urls
          .filter((url) => typeof url === "string")
          .map(avatarURL)
          .filter(Boolean),
      ),
    ].slice(0, AVATAR_MAX_ENTRIES);
    event.waitUntil(
      (async () => {
        const results = await Promise.allSettled(urls.map(refreshAvatar));
        for (let index = 0; index < results.length; index++) {
          const result = results[index];
          const revision =
            result.status === "fulfilled"
              ? result.value?.headers.get("x-zoo-avatar-revision")
              : null;
          if (revision)
            event.source?.postMessage({ type: "AVATAR_UPDATED", url: urls[index], revision });
        }
      })(),
    );
    return;
  }
  if (data?.type === "FINISH_PRECACHE") {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(await findActiveShellCache());
        await finishPrecache(cache, null);
      })().catch(() => {}),
    );
    return;
  }
  if (data?.type === "SHELL_ENTRY") {
    event.waitUntil(
      (async () => {
        const active = await findActiveShellCache();
        const cache = await caches.open(active);
        const index = await cache.match("/index.html");
        const html = index ? await index.text() : "";
        const entry = html.match(/\/assets\/index-[^"'?#]+\.js/)?.[0] ?? null;
        event.ports?.[0]?.postMessage({
          entry,
          complete: index?.headers.get(COMPLETE_BUILD_HEADER) === "1",
        });
        await pruneShellCaches(active).catch(() => {});
        // 回答した後に残りのprecacheを進める（回答は止めない）。
        await finishPrecache(cache, null).catch(() => {});
      })().catch(() => event.ports?.[0]?.postMessage({ entry: null })),
    );
    return;
  }
  if (!data || data.type !== "CACHE_ASSETS" || !Array.isArray(data.urls)) return;
  const urls = data.urls
    .filter((url) => typeof url === "string" && url.startsWith("/assets/"))
    .slice(0, 200);
  event.waitUntil(
    (async () => {
      const cache = await caches.open(await findActiveShellCache());
      for (const url of urls) {
        if (await cache.match(url)) continue;
        try {
          const response = await fetchStaticAsset(url);
          if (response.ok && response.type === "basic") {
            await cacheResponse(cache, url, response);
          }
        } catch {
          /* A later load can retry the asset. */
        }
      }
    })(),
  );
});

// 案内ページは取得できたときだけ更新し、オフラインでは保存済みの版を返す。
async function handleOfflinePage(request) {
  const cache = await caches.open(await findActiveShellCache());
  let response;
  try {
    response = await fetch(request, { cache: "reload" });
  } catch {
    return (await cache.match("/offline.html")) || Response.error();
  }
  // try_files で index.html が返るなど、案内として読めない応答は保存済みの版を優先する。
  if (!response.ok || !(await isOfflinePage(response))) {
    const saved = await cache.match("/offline.html");
    return saved || response;
  }
  try {
    await cacheResponse(cache, "/offline.html", response.clone());
  } catch {
    /* 保存できなくても、取得した応答は返す。 */
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  const attachmentKey = event.request.destination === "image" ? attachmentImageKey(url.href) : null;
  if (attachmentKey) {
    event.respondWith(
      handleAttachmentImage(event.request, attachmentKey, (work) => event.waitUntil(work)).catch(
        () => fetch(event.request).catch(() => Response.error()),
      ),
    );
    return;
  }
  if (event.request.destination === "image" && avatarURL(url.href)) {
    let updating = Promise.resolve();
    const response = handleAvatar(event.request, (work) => {
      updating = work;
    }).catch(() => fetch(event.request).catch(() => Response.error()));
    event.respondWith(response);
    event.waitUntil(response.then(() => updating));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isPrivatePath(url.pathname) || url.pathname === "/sw.js") return;

  if (url.pathname === "/offline.html") {
    event.respondWith(handleOfflinePage(event.request));
    return;
  }
  if (event.request.mode === "navigate") {
    event.respondWith(handleNavigation(event.request, event));
  } else if (isCacheableAsset(url)) {
    event.respondWith(handleAsset(event.request, event.clientId));
  }
});

const CALL_ACCEPT_CACHE = "zoo-call-accept";

// 通知の「応答」を押した印。画面（`IncomingCallDialog`）が一度だけ読んで消し、あれば応答して通話に入る。
async function markCall(kind, inviteId) {
  const cache = await caches.open(CALL_ACCEPT_CACHE);
  await cache.put(`/__call-${kind}/${inviteId}`, new Response(String(Date.now())));
}

// Push は終了→着信の順にも届く。着信の最大 TTL (30 秒) を超えて終了を覚え、
// Worker が停止しても同じ招待だけは再表示しない。ストレージが使えない間はメモリで照合する。
const endedCalls = new Map();
const END_TTL = 60_000;
const END_LIMIT = 128;
const endPath = (tag) => `/__call-ended/${encodeURIComponent(tag)}`;

async function rememberCallEnd(tag) {
  const now = Date.now();
  endedCalls.set(tag, now);
  if (endedCalls.size > END_LIMIT) endedCalls.delete(endedCalls.keys().next().value);
  try {
    const cache = await caches.open("zoo-call-ended");
    await cache.put(endPath(tag), new Response(String(now)));
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, -END_LIMIT).map((key) => cache.delete(key)));
  } catch {
    // 終了の記録に失敗しても、表示中の通知は閉じる。
  }
}

async function callEnded(tag) {
  if (Date.now() - endedCalls.get(tag) < END_TTL) return true;
  try {
    const cache = await caches.open("zoo-call-ended");
    const mark = await cache.match(endPath(tag));
    return mark && Date.now() - Number(await mark.text()) < END_TTL;
  } catch {
    return false;
  }
}

async function closeCallInvite(tag) {
  const open = await self.registration.getNotifications({ tag });
  for (const notification of open) notification.close();
  if (open.length === 0) {
    // 通知を出さない push は、ブラウザーが代わりの通知を出すことがある。同じ tag で出してすぐ閉じる。
    await self.registration.showNotification("Zoo", { tag, silent: true });
    for (const notification of await self.registration.getNotifications({ tag })) {
      notification.close();
    }
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    const data = event.data?.json();
    if (data && typeof data === "object") payload = data;
  } catch {
    // Keep displaying a generic alert for old or malformed deliveries.
  }
  const language = (self.navigator.language || "en").toLowerCase();
  const fallback = language.startsWith("ja")
    ? "新しい通知があります。Zooを開いて確認してください。"
    : language.startsWith("zh")
      ? "你有新通知。請開啟 Zoo 查看。"
      : "You have a new notification. Open Zoo to view it.";
  const title = typeof payload.title === "string" ? payload.title : "Zoo";
  if (payload.notificationType === "call_invite_end" && typeof payload.tag === "string") {
    // 通話の招待が終わった（応答・拒否・取り消し・不在）。出ている着信の通知を閉じる。
    event.waitUntil(Promise.all([rememberCallEnd(payload.tag), closeCallInvite(payload.tag)]));
    return;
  }
  event.waitUntil(
    (async () => {
      let body = typeof payload.body === "string" ? payload.body : fallback;
      // 暗号化チャンネルは、手元の暗号ストアで復号できたら本文に置き換える。
      if (payload.e2ee && typeof self.zooDecryptPush === "function") {
        try {
          const decrypted = await self.zooDecryptPush(payload.e2ee);
          if (typeof decrypted === "string") body = decrypted;
        } catch {
          /* Keep the generic body. */
        }
      }
      if (payload.notificationType === "reaction") {
        body =
          (language.startsWith("ja")
            ? "リアクション: "
            : language.startsWith("zh")
              ? "回應: "
              : "Reaction: ") + body;
      }
      const isCallInvite =
        payload.notificationType === "call_invite" && typeof payload.inviteId === "string";
      if (isCallInvite && (await callEnded(payload.tag))) {
        // ブラウザーの代替通知も残さないよう、終了と同じ手順で閉じる。
        await closeCallInvite(payload.tag);
        return;
      }
      await self.registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/badge-96.png",
        tag: typeof payload.tag === "string" ? payload.tag : "zoo-activity",
        data: {
          url: typeof payload.url === "string" ? payload.url : "/",
          ...(isCallInvite ? { inviteId: payload.inviteId } : {}),
        },
        // 着信は、応答するか拒否するまで出し続ける（期限が来たら call_invite_end で閉じる）。
        ...(isCallInvite
          ? {
              requireInteraction: true,
              renotify: true,
              actions: [
                {
                  action: "accept",
                  title: language.startsWith("ja")
                    ? "応答"
                    : language.startsWith("zh")
                      ? "接聽"
                      : "Accept",
                },
                {
                  action: "decline",
                  title: language.startsWith("ja")
                    ? "拒否"
                    : language.startsWith("zh")
                      ? "拒絕"
                      : "Decline",
                },
              ],
            }
          : {}),
      });
      // showNotification の完了待ちに終了した場合も閉じる。
      if (isCallInvite && (await callEnded(payload.tag))) await closeCallInvite(payload.tag);
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const inviteId = event.notification.data?.inviteId;
  event.waitUntil(
    (async () => {
      if (typeof inviteId === "string") {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const appWindows = windows.filter(
          (client) => new URL(client.url).origin === self.location.origin,
        );
        if (event.action === "decline") {
          // Service Worker は API のトークンを持たないので、画面に拒否を頼む。
          // 開いているタブがあれば postMessage、なければ印を残して画面を開く（画面が印を読んで拒否する）。
          for (const client of appWindows) {
            client.postMessage({ type: "zoo-call-invite", action: "decline", inviteId });
          }
          if (appWindows.length === 0) {
            await markCall("decline", inviteId);
            const url = new URL(event.notification.data?.url || "/", self.location.origin);
            if (url.origin === self.location.origin && url.pathname.startsWith("/channels/")) {
              await self.clients.openWindow(url.href);
            }
          }
          return;
        }
        if (event.action === "accept") {
          // URL だけで応答させないよう、「応答を押した」印をここで残し、画面が一度だけ読んで消す。
          await markCall("accept", inviteId);
          for (const client of appWindows) {
            client.postMessage({ type: "zoo-call-invite", action: "accept", inviteId });
          }
        }
        if (appWindows.length > 0) {
          // 開いているタブは、移動（再読み込み）せずに前へ出す。通話中のタブを壊さない。
          for (const client of appWindows) {
            try {
              await client.focus();
              return;
            } catch {
              /* Try another app window or open a new one. */
            }
          }
        }
      }
      let target = "/";
      try {
        const url = new URL(event.notification.data?.url || "/", self.location.origin);
        if (url.origin === self.location.origin && url.pathname.startsWith("/channels/")) {
          target = url.href;
        }
      } catch {
        /* Invalid destinations open the app root. */
      }
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin) {
          try {
            if (target !== "/" && client.url !== target) await client.navigate(target);
            await client.focus();
            return;
          } catch {
            /* Try another app window or open a new one. */
          }
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
