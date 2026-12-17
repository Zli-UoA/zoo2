(() => {
  "use strict";
  for (const name of [
    "RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel",
    "WebSocket", "WebTransport", "Worker", "SharedWorker", "open",
  ]) {
    Object.defineProperty(window, name, { value: undefined, configurable: false });
  }

  if (window !== window.top) return;
  const android = window.ZapNative;
  const ios = window.webkit?.messageHandlers?.zap;
  const listeners = new Map();
  const pending = new Map();
  const token = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, "0")).join("");
  let sequence = 0;
  let appearance = {};
  const current = () => ({
    page: location.pathname.slice(1),
    query: Object.fromEntries(new URLSearchParams(location.search)),
  });
  const emit = (type, value) => {
    for (const handler of listeners.get(type) ?? []) handler(value);
  };
  Object.defineProperty(window, "zapReceive", {
    value(message) {
      if (message.type === "reply") {
        if (message.token !== token) return;
        const call = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) call?.reject(new Error(message.error));
        else call?.resolve(message.result);
      } else if (message.type === "appearance") {
        appearance = { theme: message.theme, language: message.language };
        if (document.documentElement) document.documentElement.dataset.theme = appearance.theme;
        emit("appearance", appearance);
      } else if (message.type === "visibility") {
        emit(message.visible ? "show" : "hide", current());
      }
    },
  });

  const maxMessageBytes = 400_000;
  const encoder = new TextEncoder();

  function send(message) {
    const raw = JSON.stringify(message);
    if (raw.length > maxMessageBytes || encoder.encode(raw).byteLength > maxMessageBytes) {
      throw new Error("ZAP_PAYLOAD_LIMIT");
    }
    if (android) android.postMessage(raw);
    else return ios.postMessage(raw);
  }
  async function invoke(method, args = {}) {
    if (pending.size >= 16) throw new Error("ZAP_BUSY");
    const id = ++sequence;
    if (ios) {
      return send({ type: "call", method, args, id, token }).then((raw) => JSON.parse(raw));
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { send({ type: "call", method, args, id, token }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  async function navigate(url, replace) {
    const target = new URL(url, location.href);
    if (target.protocol !== location.protocol || target.host !== location.host ||
        target.username || target.password || !target.pathname.endsWith(".html") ||
        !await invoke("validatePage", { path: target.pathname.slice(1) })) {
      throw new Error("ZAP_INVALID_ROUTE");
    }
    if (replace) location.replace(target.href);
    else location.assign(target.href);
    return true;
  }

  const zap = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      const callbacks = listeners.get(event);
      callbacks.add(handler);
      return () => callbacks.delete(handler);
    },
    share: (args) => {
      const prefix = location.protocol + "//" + location.host + "/";
      const url = args?.url;
      return invoke("share", typeof url === "string" && url.startsWith(prefix)
        ? { ...args, url: url.slice(prefix.length) } : args);
    },
    getLaunchOptions: async () => current(),
    navigateTo: async ({ url }) => navigate(url, false),
    redirectTo: async ({ url }) => navigate(url, true),
    reLaunch: async ({ url }) => navigate(url, true),
    switchTab: async ({ url }) => navigate(url, true),
    navigateBack: async ({ delta = 1 } = {}) => {
      if (!Number.isInteger(delta) || delta < 1 || delta > 20) throw new Error("ZAP_INVALID_ROUTE");
      history.go(-delta);
      return true;
    },
    async readAsset({ path }) {
      // Keep each base64 reply below the Bridge message limit.
      const chunkSize = 192 * 1024;
      const chunks = [];
      let offset = 0;
      while (true) {
        const encoded = await invoke("readAssetChunk", { path, offset });
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        chunks.push(bytes);
        offset += bytes.length;
        if (bytes.length < chunkSize) break;
      }
      const type = path.endsWith(".wasm") ? "application/wasm" : "application/json";
      return new Response(new Blob(chunks, { type }));
    },
    async getSystemInfo() {
      return {
        ...(await invoke("getSystemInfo")), ...appearance,
        width: innerWidth, height: innerHeight, screenWidth: screen.width, screenHeight: screen.height,
        pixelRatio: devicePixelRatio,
      };
    },
    async connectSocket({ url, messages = [], receive = 1 }) {
      if (!Array.isArray(messages) || messages.length > 8 ||
          messages.some((message) => typeof message !== "string" || encoder.encode(message).byteLength > 32 * 1024) ||
          !Number.isInteger(receive) || receive < 1 || receive > 8) {
        throw new Error("ZAP_INVALID_ARGUMENT");
      }
      if (encoder.encode(JSON.stringify(messages)).byteLength > 384_000) {
        throw new Error("ZAP_PAYLOAD_LIMIT");
      }
      return invoke("connectSocket", { url, messages, receive });
    },
  };
  for (const method of [
    "authorize", "getSetting", "setStorage", "getStorage", "removeStorage", "clearStorage",
    "getStorageInfo", "showModal", "showActionSheet", "showToast", "showLoading", "hideLoading",
    "setNavigationBarTitle", "setNavigationBarColor", "request", "uploadFile",
    "downloadFile", "login", "getUserProfile", "notify", "requestPayment",
    "setClipboardData", "getClipboardData", "chooseImage", "previewImage", "scanCode", "vibrateShort",
    "getLocation",
  ]) {
    zap[method] = (args) => invoke(method, args);
  }
  Object.defineProperty(window, "zap", { value: Object.freeze(zap) });
  addEventListener("DOMContentLoaded", () => {
    const sent = send({ type: "ready" });
    sent?.catch(() => {});
    emit("launch", current());
  }, { once: true });
  addEventListener("popstate", () => emit("page", current()));
})();
