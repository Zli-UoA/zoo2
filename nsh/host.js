// Zoo NSH's web host module and offline Service Worker.
//
// `nsh.json` `web.host` copies this file into the packaged site as
// `host.<digest>.js`. In the page, `createHost(player)` registers that same
// file as a module Service Worker (only when it is the packaged, content-named
// host file, so the dev server and tests do not install one) and answers host
// calls. It handles Web Push (`push.*`) and the browser camera QR scanner
// (`camera.startQr` / `camera.stopQr`, reporting `camera.qrFrame` and
// `camera.qrError` events); `call` rejects unknown names.
//
// As the Service Worker, the file caches the same-origin static app shell and
// its hashed assets so a reload starts without the network. API, auth and
// Android callback paths are never cached; chat data comes from the app's own
// user-scoped NSH Storage cache. It also shows Web Push notifications (through
// the browser's push subscription) and hands their clicks to the app.

const HOST_URL = (() => {
  try {
    return import.meta.url;
  } catch {
    return "";
  }
})();

const PUSH_CACHE = "zoo-nsh-push";
const PUSH_PENDING_KEY = "__zoo_push_pending_click__";

const PACKAGED_HOST_FILE = /^host\.[0-9a-f]+\.js$/;
const CACHE_PREFIX = "zoo-nsh-shell-";
const PRIVATE_PREFIXES = ["/api/", "/auth/", "/android/"];
const STATIC_EXTENSIONS =
  /\.(?:js|mjs|css|wasm|json|webmanifest|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|bin)$/i;
const STRIPPED_HEADERS = [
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
];
const JS_IMPORT_PATTERNS = [
  /\bfrom\s*["'`]([^"'`]+)["'`]/g,
  /\bimport\s*\(\s*["'`]([^"'`]+)["'`]/g,
  /\bimport\s*["'`]([^"'`]+)["'`]/g,
  /["'`](\.\/[^"'`\s)]+\.m?js)["'`]/g,
];
const IS_SERVICE_WORKER =
  typeof window === "undefined" &&
  typeof self !== "undefined" &&
  typeof self.clients === "object" &&
  typeof caches !== "undefined";

function hostDigest() {
  try {
    const match = new URL(HOST_URL).pathname.match(/\/host\.([0-9a-f]+)\.js$/);
    return match ? match[1] : "dev";
  } catch {
    return "dev";
  }
}

const HOST_VERSION = hostDigest();

async function registerOfflineShell() {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  let url;
  try {
    url = new URL(HOST_URL);
  } catch {
    return;
  }
  const name = url.pathname.split("/").pop() || "";
  if (!PACKAGED_HOST_FILE.test(name)) return;
  try {
    // The omitted scope is the host file's directory, the same base the
    // generated index.html and manifest use.
    await navigator.serviceWorker.register(url.href, { type: "module" });
  } catch (error) {
    // Offline support must never keep chat from starting.
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("Zoo offline shell is unavailable:", error);
    }
  }
}

function hostBaseURL() {
  try {
    return new URL("./", HOST_URL);
  } catch {
    return new URL("http://localhost/");
  }
}

function pushPendingKey(base = hostBaseURL()) {
  return new URL(PUSH_PENDING_KEY, base).href;
}

function webPushSupported() {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof PushManager !== "undefined" &&
    typeof Notification !== "undefined"
  );
}

function webPushPermission() {
  if (typeof Notification === "undefined") return "unavailable";
  const permission = Notification.permission;
  return permission === "granted" ||
    permission === "denied" ||
    permission === "default"
    ? permission
    : "unavailable";
}

function decodeBase64Url(value) {
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}

async function pagePushRegistration() {
  if (!webPushSupported()) return null;
  let timer;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function serializePushSubscription(subscription) {
  if (!subscription) return null;
  let json = null;
  try {
    json = subscription.toJSON();
  } catch {
    json = null;
  }
  const endpoint =
    typeof json?.endpoint === "string"
      ? json.endpoint
      : typeof subscription.endpoint === "string"
        ? subscription.endpoint
        : "";
  const keys = json?.keys;
  if (
    !endpoint ||
    !keys ||
    typeof keys.p256dh !== "string" ||
    typeof keys.auth !== "string" ||
    !keys.p256dh ||
    !keys.auth
  ) {
    return null;
  }
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

async function pushStatus() {
  if (!webPushSupported()) {
    return { supported: false, permission: webPushPermission(), subscription: null };
  }
  const registration = await pagePushRegistration();
  if (!registration || !registration.pushManager) {
    return { supported: false, permission: webPushPermission(), subscription: null };
  }
  let subscription = null;
  try {
    subscription = await registration.pushManager.getSubscription();
  } catch {
    subscription = null;
  }
  return {
    supported: true,
    permission: webPushPermission(),
    subscription: serializePushSubscription(subscription),
  };
}

async function pushSubscribe(key) {
  if (!webPushSupported()) {
    throw new Error("Push notifications are unavailable in this browser");
  }
  if (typeof key !== "string" || key.trim() === "") {
    throw new Error("The server push key is missing");
  }
  if (
    Notification.permission === "default" &&
    typeof Notification.requestPermission === "function"
  ) {
    try {
      await Notification.requestPermission();
    } catch {
      // The browser refused the prompt; pushSubscribe reports the permission.
    }
  }
  if (Notification.permission !== "granted") {
    throw new Error("Notification permission is not granted");
  }
  const registration = await pagePushRegistration();
  if (!registration || !registration.pushManager) {
    throw new Error("The push service worker is not ready");
  }
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeBase64Url(key.trim()),
    });
  }
  const serialized = serializePushSubscription(subscription);
  if (!serialized) {
    throw new Error("The push subscription has no encryption keys");
  }
  return serialized;
}

async function pushUnsubscribe() {
  if (!webPushSupported()) {
    return { unsubscribed: false, endpoint: null };
  }
  const registration = await pagePushRegistration();
  if (!registration || !registration.pushManager) {
    return { unsubscribed: false, endpoint: null };
  }
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return { unsubscribed: false, endpoint: null };
  const endpoint = typeof subscription.endpoint === "string" ? subscription.endpoint : null;
  const unsubscribed = await subscription.unsubscribe();
  if (!unsubscribed) throw new Error("Could not revoke the push subscription");
  return { unsubscribed: true, endpoint };
}

async function readPendingPushClick() {
  if (typeof window === "undefined" || typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(PUSH_CACHE);
    const key = pushPendingKey();
    const response = await cache.match(key);
    if (!response) return null;
    await cache.delete(key);
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function clearPendingPushClick() {
  if (typeof window === "undefined" || typeof caches === "undefined") return;
  try {
    const cache = await caches.open(PUSH_CACHE);
    await cache.delete(pushPendingKey());
  } catch {
    // A leftover click is only delivered again if the page starts again.
  }
}

function installPagePushBridge(player) {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object" || data.type !== "push.click") return;
    const payload =
      data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
        ? data.payload
        : null;
    if (!payload) return;
    void clearPendingPushClick();
    if (player && typeof player.hostEvent === "function") {
      try {
        player.hostEvent("push.click", payload);
      } catch {
        // An event the page has no room for must not break notification clicks.
      }
    }
  });
}

export async function createHost(player) {
  const reauthStates = new Set();
  const cleanupReauthStorage = () => {
    try {
      if (typeof localStorage === "undefined") {
        reauthStates.clear();
        return;
      }
      for (const state of reauthStates) {
        if (!state) continue;
        localStorage.removeItem(
          "nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending." + state,
        );
        localStorage.removeItem(
          "nsh:works.zli.zoo.nsh:zoo.nsh.reauth." + state,
        );
      }
    } catch {
      // Storage may be unavailable; nothing else to clean.
    }
    reauthStates.clear();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", cleanupReauthStorage);
    window.addEventListener("beforeunload", cleanupReauthStorage);
  }
  void registerOfflineShell();
  installPagePushBridge(player);
  let qrScan = null;
  const emitQr = (event, payload) => {
    if (!player || typeof player.hostEvent !== "function") return;
    try {
      player.hostEvent(event, payload);
    } catch {
      // A scanner event the page has no room for must not stop the camera.
    }
  };
  const stopQrCamera = () => {
    const current = qrScan;
    qrScan = null;
    if (current) current.stop();
  };
  const startQrCamera = async () => {
    stopQrCamera();
    if (
      typeof navigator === "undefined" ||
      typeof navigator.mediaDevices === "undefined" ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof document === "undefined"
    ) {
      emitQr("camera.qrError", { code: "unsupported" });
      return;
    }
    let video;
    let canvas;
    try {
      video = document.createElement("video");
      video.muted = true;
      video.autoplay = true;
      video.setAttribute("playsinline", "");
      if (video.style) {
        video.style.cssText =
          "position:fixed;left:50%;top:calc(env(safe-area-inset-top, 0px) + 20px);transform:translateX(-50%);width:min(240px, 64vw);height:min(240px, 64vw);object-fit:cover;border-radius:16px;background:#000;box-shadow:0 12px 32px rgba(0,0,0,0.35);z-index:2147483000;pointer-events:none";
      }
      document.body?.appendChild(video);
      canvas = document.createElement("canvas");
    } catch {
      emitQr("camera.qrError", { code: "failed" });
      return;
    }
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      emitQr("camera.qrError", { code: "failed" });
      try {
        document.body?.removeChild(video);
      } catch {}
      return;
    }
    let stopped = false;
    let stream = null;
    let timer = null;
    const onPageHide = () => {
      if (qrScan === state) stopQrCamera();
    };
    const state = {
      stop() {
        if (stopped) return;
        stopped = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          if (typeof window !== "undefined") {
            window.removeEventListener("pagehide", onPageHide);
          }
        } catch {}
        if (stream) {
          try {
            stream.getTracks().forEach((track) => track.stop());
          } catch {}
          stream = null;
        }
        try {
          video.pause();
          video.srcObject = null;
          video.parentNode?.removeChild(video);
        } catch {}
      },
    };
    qrScan = state;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 960 },
          height: { ideal: 720 },
        },
      });
    } catch (error) {
      if (qrScan === state) qrScan = null;
      state.stop();
      const name = error && error.name;
      const code =
        name === "NotAllowedError" ||
        name === "PermissionDeniedError" ||
        name === "SecurityError"
          ? "denied"
          : name === "NotFoundError" ||
              name === "DevicesNotFoundError" ||
              name === "OverconstrainedError"
            ? "noCamera"
            : "failed";
      emitQr("camera.qrError", { code });
      return;
    }
    if (stopped || qrScan !== state) {
      try {
        stream.getTracks().forEach((track) => track.stop());
      } catch {}
      return;
    }
    try {
      video.srcObject = stream;
      await video.play();
    } catch {
      if (qrScan === state) qrScan = null;
      state.stop();
      emitQr("camera.qrError", { code: "failed" });
      return;
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onPageHide);
    }
    const tick = () => {
      if (stopped) return;
      try {
        if (
          video.readyState >= 2 &&
          video.videoWidth > 0 &&
          video.videoHeight > 0
        ) {
          const scale = Math.min(
            1,
            720 / Math.max(video.videoWidth, video.videoHeight),
          );
          const width = Math.max(1, Math.round(video.videoWidth * scale));
          const height = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.width = width;
          canvas.height = height;
          context.drawImage(video, 0, 0, width, height);
          const url = canvas.toDataURL("image/jpeg", 0.72);
          const comma = url.indexOf(",");
          if (comma > 0) {
            emitQr("camera.qrFrame", { data: url.slice(comma + 1) });
          }
        }
      } catch {
        if (qrScan === state) qrScan = null;
        state.stop();
        emitQr("camera.qrError", { code: "failed" });
        return;
      }
      timer = setTimeout(tick, 280);
    };
    tick();
  };
  const pending = await readPendingPushClick();
  if (pending && player && typeof player.hostEvent === "function") {
    try {
      player.hostEvent("push.click", pending);
    } catch {
      // The app fails to start; the queued click can be ignored.
    }
  }
  return {
    call(name, args) {
      if (name === "push.status") return pushStatus();
      if (name === "push.subscribe") {
        const key =
          args && typeof args === "object" && typeof args.key === "string"
            ? args.key
            : "";
        return pushSubscribe(key);
      }
      if (name === "push.unsubscribe") return pushUnsubscribe();
      throw new Error(`no host function ${name}`);
    },
    post(name, args) {
      if (name === "reauth.start") {
        const state =
          args && typeof args === "object" && typeof args.state === "string"
            ? args.state
            : "";
        if (state) reauthStates.add(state);
        return;
      }
      if (name === "reauth.stop") {
        const state =
          args && typeof args === "object" && typeof args.state === "string"
            ? args.state
            : "";
        if (state) reauthStates.delete(state);
        return;
      }
      if (name === "camera.startQr") {
        void startQrCamera();
        return;
      }
      if (name === "camera.stopQr") {
        stopQrCamera();
        return;
      }
      if (name !== "mfm.click") return;
      const event =
        args && typeof args === "object" && typeof args.event === "string"
          ? args.event
          : "";
      if (typeof document === "undefined" || typeof CustomEvent !== "function") {
        return;
      }
      const target =
        document.getElementById("app") ?? document.body ?? document;
      target.dispatchEvent(
        new CustomEvent("mfm-click", { detail: event, bubbles: true }),
      );
    },
  };
}

function baseURL() {
  try {
    return new URL(self.registration.scope);
  } catch {
    try {
      return new URL("./", HOST_URL);
    } catch {
      return new URL("http://localhost/");
    }
  }
}

function scopeTag(base) {
  const path = base.pathname;
  if (path === "/") return "root";
  return path.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "root";
}

function cacheName(base = baseURL()) {
  return `${CACHE_PREFIX}${scopeTag(base)}-${HOST_VERSION}`;
}

function scopeCachePrefix(base = baseURL()) {
  return `${CACHE_PREFIX}${scopeTag(base)}-`;
}

function isPrivatePath(pathname, base) {
  const matches = (path) =>
    PRIVATE_PREFIXES.some(
      (prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix),
    );
  if (matches(pathname)) return true;
  if (!base || !pathname.startsWith(base.pathname)) return false;
  return matches(`/${pathname.slice(base.pathname.length)}`);
}

function resolveLocal(value, relativeTo, base) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /^(?:data|blob|javascript):/i.test(trimmed)) return null;
  let url;
  try {
    url = new URL(trimmed, relativeTo);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  if (!url.pathname.startsWith(base.pathname)) return null;
  if (isPrivatePath(url.pathname, base)) return null;
  if (!STATIC_EXTENSIONS.test(url.pathname)) return null;
  return url;
}

function assetKey(url) {
  const copy = new URL(url.href);
  copy.search = "";
  copy.hash = "";
  return copy.href;
}

function scriptJSON(html, id) {
  const pattern = new RegExp(
    `<script[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i",
  );
  const match = html.match(pattern);
  if (!match) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch {
    return null;
  }
}

function addResource(set, value, base, relativeTo = base.href) {
  const url = resolveLocal(value, relativeTo, base);
  if (url) set.add(assetKey(url));
}

function addContainerResources(set, value, base) {
  if (typeof value === "string") {
    addResource(set, value, base);
  } else if (Array.isArray(value)) {
    for (const item of value) addContainerResources(set, item, base);
  } else if (value && typeof value === "object") {
    if (typeof value.url === "string") {
      addResource(set, value.url, base);
    } else {
      for (const item of Object.values(value)) addContainerResources(set, item, base);
    }
  }
}

function parseShellDocument(html, base) {
  const critical = new Set();
  const optional = new Set();

  for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    addResource(critical, match[1], base);
  }

  const fetchList = scriptJSON(html, "nsh-fetch");
  if (Array.isArray(fetchList)) {
    for (const entry of fetchList) addResource(critical, entry, base);
  }

  const app = scriptJSON(html, "nsh-app");
  if (app && typeof app === "object" && !Array.isArray(app)) {
    for (const key of ["runtime", "wasm", "glue", "code", "host"]) {
      addResource(critical, app[key], base);
    }
    // Assets, syntaxes/math data, side modules and fonts are loaded when a
    // feature needs them; boot only needs the runtime and the app module.
    for (const key of ["assets", "data", "sides", "fonts", "chunks", "chunkFonts"]) {
      addContainerResources(optional, app[key], base);
    }
  }

  return { critical, optional };
}

function parseJSResources(text, fileUrl, base) {
  const urls = new Set();
  for (const pattern of JS_IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const url = resolveLocal(match[1], fileUrl, base);
      if (url && /\.m?js$/i.test(url.pathname)) urls.add(assetKey(url));
    }
  }
  return urls;
}

function parseCSSResources(text, fileUrl, base) {
  const urls = new Set();
  for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    const url = resolveLocal(match[1], fileUrl, base);
    if (url) urls.add(assetKey(url));
  }
  return urls;
}

function parseManifestResources(text, manifestUrl, base) {
  const urls = new Set();
  try {
    const manifest = JSON.parse(text);
    const collect = (icons) => {
      if (!Array.isArray(icons)) return;
      for (const icon of icons) {
        if (icon && typeof icon.src === "string") {
          const url = resolveLocal(icon.src, manifestUrl, base);
          if (url) urls.add(assetKey(url));
        }
      }
    };
    collect(manifest.icons);
    if (Array.isArray(manifest.shortcuts)) {
      for (const shortcut of manifest.shortcuts) {
        if (shortcut) collect(shortcut.icons);
      }
    }
  } catch {
    // A malformed manifest must not keep the shell from installing.
  }
  return urls;
}

async function sanitizeResponse(response) {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  for (const name of STRIPPED_HEADERS) headers.delete(name);
  // The browser must not revalidate a saved response with the network.
  headers.set("cache-control", "no-store");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function cacheSanitized(cache, key, response) {
  const sanitized = await sanitizeResponse(response);
  await cache.put(key, sanitized.clone());
  return sanitized;
}

async function precacheResources(cache, base, critical, optional) {
  const pending = new Map();
  for (const url of critical) pending.set(url, true);
  for (const url of optional) pending.set(url, pending.get(url) === true);

  const visited = new Set();
  while (pending.size > 0) {
    const batch = [...pending.entries()];
    pending.clear();
    for (const [url] of batch) visited.add(url);

    const outcomes = await Promise.all(
      batch.map(async ([url, isCritical]) => {
        try {
          const pathname = new URL(url).pathname;
          const isManifestUrl = /\.webmanifest$/i.test(pathname);
          const cached = isManifestUrl ? null : await cache.match(url);
          let response = cached;
          if (!response) {
            response = await fetch(url, {
              credentials: "same-origin",
              ...(isManifestUrl ? { cache: "reload" } : {}),
            });
            if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
            if (response.type !== "basic" && response.type !== "default") {
              throw new Error(`${url}: unexpected response type ${response.type}`);
            }
          }
          const contentType = (response.headers.get("content-type") || "").toLowerCase();
          const isJS = /javascript|ecmascript/.test(contentType) || /\.m?js$/i.test(pathname);
          const isCSS = /text\/css/.test(contentType) || /\.css$/i.test(pathname);
          const isManifest =
            /manifest/.test(contentType) || /\.webmanifest$/i.test(pathname);
          let text = null;
          if (isJS || isCSS || isManifest) text = await response.clone().text();
          if (!cached) await cacheSanitized(cache, url, response);

          const dependencies = [];
          if (isJS) {
            for (const dependency of parseJSResources(text, url, base)) {
              dependencies.push([dependency, isCritical]);
            }
          } else if (isCSS) {
            for (const dependency of parseCSSResources(text, url, base)) {
              dependencies.push([dependency, isCritical]);
            }
          } else if (isManifest) {
            for (const dependency of parseManifestResources(text, url, base)) {
              dependencies.push([dependency, isCritical]);
            }
          }
          return { ok: true, dependencies };
        } catch (error) {
          if (isCritical) return { ok: false, error };
          return { ok: true, dependencies: [] };
        }
      }),
    );

    let failure = null;
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        if (!failure) failure = outcome.error;
        continue;
      }
      for (const [dependency, isCritical] of outcome.dependencies) {
        if (visited.has(dependency)) continue;
        pending.set(dependency, pending.get(dependency) === true || isCritical);
      }
    }
    if (failure) throw failure;
  }
  return visited;
}

function indexKey(base) {
  return new URL("index.html", base).href;
}

async function publishShellIndex(cache, base, response) {
  const sanitized = await sanitizeResponse(response);
  await cache.put(base.href, sanitized.clone());
  await cache.put(indexKey(base), sanitized);
}

async function precacheShell(cache, base, response) {
  const html = await response.clone().text();
  const { critical, optional } = parseShellDocument(html, base);
  const kept = await precacheResources(cache, base, critical, optional);
  await publishShellIndex(cache, base, response);
  kept.add(base.href);
  kept.add(indexKey(base));
  return kept;
}

async function fetchFreshIndex(base) {
  const candidates = [base.href, indexKey(base)];
  let failure = null;
  for (const url of candidates) {
    try {
      const response = await fetch(url, {
        cache: "reload",
        credentials: "same-origin",
      });
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (response.ok && contentType.includes("text/html")) return response;
      failure = new Error(`${url}: HTTP ${response.status}`);
    } catch (error) {
      failure = error;
    }
  }
  throw failure || new Error("Could not load the app shell");
}

async function pruneShellCache(cache, keep) {
  try {
    const windows =
      self.clients && typeof self.clients.matchAll === "function"
        ? await self.clients.matchAll({ type: "window", includeUncontrolled: true })
        : [];
    // Another tab may still run the previous build and fetch its old assets.
    if (windows.length > 1) return;
    for (const request of await cache.keys()) {
      const key = assetKey(new URL(request.url));
      if (!keep.has(key)) await cache.delete(request);
    }
  } catch {
    // Failing to remove an old asset only costs storage; the new shell stays.
  }
}

async function refreshShellCache(cache, base, response) {
  let html;
  try {
    html = await response.clone().text();
  } catch {
    return;
  }
  const cached = await cache.match(indexKey(base));
  if (cached) {
    try {
      if ((await cached.text()) === html) return;
    } catch {
      // Replace an unreadable cached document.
    }
  }
  try {
    const kept = await precacheShell(cache, base, response);
    await pruneShellCache(cache, kept);
  } catch (error) {
    // Keep the previous working shell when a new build could not be cached.
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("Zoo offline shell update failed:", error);
    }
  }
}

function isCacheableAsset(request, url) {
  if (request.headers.has("range")) return false;
  return (
    STATIC_EXTENSIONS.test(url.pathname) ||
    request.destination === "script" ||
    request.destination === "style" ||
    request.destination === "worker"
  );
}

async function handleManifest(request, base) {
  const cache = await caches.open(cacheName(base));
  const key = assetKey(new URL(request.url));
  try {
    const response = await fetch(request);
    if (response.ok && response.status === 200 && response.type === "basic") {
      return await cacheSanitized(cache, key, response);
    }
    return response;
  } catch {
    return (await cache.match(key)) || Response.error();
  }
}

async function handleStatic(request, base) {
  const cache = await caches.open(cacheName(base));
  const key = assetKey(new URL(request.url));
  const cached = (await cache.match(key)) || (await cache.match(request));
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok && response.status === 200 && response.type === "basic") {
      return await cacheSanitized(cache, key, response);
    }
    return response;
  } catch {
    return Response.error();
  }
}

async function handleNavigation(event, request, base) {
  const cache = await caches.open(cacheName(base));
  try {
    const response = await fetch(request);
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (response.ok && contentType.includes("text/html")) {
      event.waitUntil(refreshShellCache(cache, base, response.clone()));
    }
    return response;
  } catch {
    const cached =
      (await cache.match(base.href)) || (await cache.match(indexKey(base)));
    return cached || Response.error();
  }
}

async function installShell() {
  const base = baseURL();
  const cache = await caches.open(cacheName(base));
  const response = await fetchFreshIndex(base);
  await precacheShell(cache, base, response);
}

async function activateShell() {
  const base = baseURL();
  const active = cacheName(base);
  const prefix = scopeCachePrefix(base);
  for (const name of await caches.keys()) {
    if (name !== active && name.startsWith(prefix)) await caches.delete(name);
  }
  if (self.clients && typeof self.clients.claim === "function") {
    await self.clients.claim();
  }
}

function handleFetch(event) {
  const request = event.request;
  if (request.method !== "GET") return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  const base = baseURL();
  if (url.origin !== base.origin) return;
  if (isPrivatePath(url.pathname, base)) return;
  if (!url.pathname.startsWith(base.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(event, request, base));
    return;
  }
  if (request.destination === "manifest" || /\.webmanifest$/i.test(url.pathname)) {
    event.respondWith(handleManifest(request, base));
    return;
  }
  if (!isCacheableAsset(request, url)) return;
  event.respondWith(handleStatic(request, base));
}

async function readPushIconURL(base) {
  try {
    const cache = await caches.open(cacheName(base));
    const response = await cache.match(new URL("manifest.webmanifest", base).href);
    if (!response) return null;
    const manifest = await response.json();
    const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
    const icon =
      icons.find((item) => item && item.sizes === "192x192" && typeof item.src === "string") ??
      icons.find((item) => item && typeof item.src === "string");
    return icon ? new URL(icon.src, base).href : null;
  } catch {
    return null;
  }
}

function pushDestination(urlText) {
  try {
    const url = new URL(urlText, "https://zoo.invalid");
    const match = /^\/channels\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return null;
    const channelId = decodeURIComponent(match[1]);
    if (!channelId || /[/\\\u0000-\u001f\u007f]/.test(channelId)) return null;
    const message = url.searchParams.get("message");
    const messageId = message && message.trim() ? message.trim() : null;
    return { channelId, messageId };
  } catch {
    return null;
  }
}

function pushShowTag(payload) {
  const rawTag = typeof payload.tag === "string" ? payload.tag : "";
  const destination = pushDestination(typeof payload.url === "string" ? payload.url : "");
  if (rawTag.startsWith("zoo-") && rawTag.length > 4 && destination) {
    const id = rawTag.slice(4);
    return `zoo:${encodeURIComponent(id)}:${encodeURIComponent(destination.channelId)}:${encodeURIComponent(destination.messageId ?? "")}`;
  }
  return rawTag || "zoo-activity";
}

function pushFallbackBody(language) {
  if (language.startsWith("ja")) {
    return "新しい通知があります。Zooを開いて確認してください。";
  }
  if (language.startsWith("zh")) {
    return "你有新通知。請開啟 Zoo 查看。";
  }
  return "You have a new notification. Open Zoo to view it.";
}

function parsePushPayload(event) {
  try {
    const value = event.data?.json?.();
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Older or malformed deliveries fall back to a generic notification.
  }
  try {
    const text = event.data?.text?.();
    if (typeof text === "string" && text.trim() !== "") {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    }
  } catch {
    // Keep the generic notification.
  }
  return {};
}

async function closePushNotificationTags(tags) {
  for (const tag of new Set(tags)) {
    try {
      const notifications = await self.registration.getNotifications({ tag });
      for (const notification of notifications) notification.close();
    } catch {
      // Notifications may already be gone.
    }
  }
}

async function handlePushEvent(event) {
  const payload = parsePushPayload(event);
  const type = typeof payload.notificationType === "string" ? payload.notificationType : "";
  const rawTag =
    typeof payload.tag === "string" && payload.tag ? payload.tag : "zoo-activity";
  if (type === "call_invite_end") {
    await closePushNotificationTags([rawTag, pushShowTag(payload)]);
    return;
  }
  const language = String(self.navigator?.language || "en").toLowerCase();
  const title =
    typeof payload.title === "string" && payload.title.trim() !== ""
      ? payload.title
      : "Zoo";
  let body =
    typeof payload.body === "string" && payload.body !== ""
      ? payload.body
      : pushFallbackBody(language);
  if (type === "reaction") {
    body =
      (language.startsWith("ja")
        ? "リアクション: "
        : language.startsWith("zh")
          ? "回應: "
          : "Reaction: ") + body;
  }
  const tag = pushShowTag(payload);
  const base = baseURL();
  const icon = await readPushIconURL(base);
  const data = {
    url: typeof payload.url === "string" ? payload.url : "",
    tag: rawTag,
    notificationType: type,
  };
  const options = {
    body,
    tag,
    data,
    ...(icon ? { icon } : {}),
  };
  if (type === "call_invite" && typeof payload.inviteId === "string") {
    options.requireInteraction = true;
    options.renotify = true;
  }
  await self.registration.showNotification(title, options);
}

async function writePendingPushClick(payload) {
  try {
    const base = baseURL();
    const cache = await caches.open(PUSH_CACHE);
    await cache.put(
      pushPendingKey(base),
      new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

async function handleNotificationClick(event) {
  const notification = event.notification;
  notification.close();
  const data =
    notification.data && typeof notification.data === "object"
      ? notification.data
      : {};
  const payload = {
    url: typeof data.url === "string" ? data.url : "",
    tag: typeof data.tag === "string" ? data.tag : "",
    notificationType:
      typeof data.notificationType === "string" ? data.notificationType : "",
  };
  const base = baseURL();
  await writePendingPushClick(payload);
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const candidates = windows
    .filter((client) => {
      try {
        const url = new URL(client.url);
        return url.origin === base.origin && url.pathname.startsWith(base.pathname);
      } catch {
        return false;
      }
    })
    .sort((left, right) => Number(Boolean(right.focused)) - Number(Boolean(left.focused)));
  for (const client of candidates) {
    try {
      client.postMessage({ type: "push.click", payload });
    } catch {
      continue;
    }
    try {
      await client.focus();
    } catch {
      // Posting the click still updates the open app.
    }
    return;
  }
  await self.clients.openWindow(new URL("./", base).href);
}

if (IS_SERVICE_WORKER) {
  self.addEventListener("install", (event) => {
    event.waitUntil(installShell());
  });
  self.addEventListener("activate", (event) => {
    event.waitUntil(activateShell());
  });
  self.addEventListener("fetch", handleFetch);
  self.addEventListener("push", (event) => {
    event.waitUntil(
      handlePushEvent(event).catch((error) => {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("Zoo push notification failed:", error);
        }
      }),
    );
  });
  self.addEventListener("notificationclick", (event) => {
    event.waitUntil(
      handleNotificationClick(event).catch((error) => {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("Zoo notification click failed:", error);
        }
      }),
    );
  });
}
