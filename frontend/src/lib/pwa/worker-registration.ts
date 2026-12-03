let registration: Promise<ServiceWorkerRegistration> | null = null;

const shellEntrySelector = 'script[type="module"][src*="/assets/index-"]';

/** A cached document must not open its old SQLite Worker after an update purges its assets. */
export async function reloadIfShellUpdated(): Promise<boolean> {
  const entry = document.querySelector<HTMLScriptElement>(shellEntrySelector);
  const controller = navigator.serviceWorker?.controller;
  if (!entry || !controller) return false;
  const latest = await new Promise<string | null>((resolve) => {
    const channel = new MessageChannel();
    const finish = (value: string | null) => {
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1_000);
    channel.port1.onmessage = (event) =>
      finish(typeof event.data?.entry === "string" ? event.data.entry : null);
    try {
      controller.postMessage({ type: "SHELL_ENTRY" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
  if (!latest) return false;
  const reloadKey = "zoo.pwa.shell-reload";
  const target = new URL(latest, window.location.origin).href;
  if (target === entry.src) {
    try {
      sessionStorage.removeItem(reloadKey);
    } catch {
      /* Storage can be disabled. */
    }
    return false;
  }
  // A fresh network document may be newer than a cache that failed to update.
  // Allow one reload per mismatch; never loop if storage/quota failures persist.
  const mismatch = JSON.stringify([entry.src, target]);
  try {
    if (sessionStorage.getItem(reloadKey) === mismatch) return false;
    sessionStorage.setItem(reloadKey, mismatch);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/** Include the deployed CSP in both the SW registration URL and its cache identity. */
export function registerWorker(): Promise<ServiceWorkerRegistration> {
  if (!registration) {
    registration = (async () => {
      const existing = await navigator.serviceWorker.getRegistration("/");
      const shellRequest = new AbortController();
      let response: Response;
      try {
        // Read the deployed shell directly; navigation may use the installed shell.
        response = await fetch("/", { cache: "no-store", signal: shellRequest.signal });
        if (!response.ok) throw new Error(`Could not read CSP: ${response.status}`);
      } catch (error) {
        // Offline startup must keep working with the installed shell and policy.
        if (existing) return existing;
        throw error;
      }
      const policy = response.headers.get("content-security-policy") ?? "";
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(policy));
      const version = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      const url = new URL(`/sw.js?v=${version}`, window.location.origin);
      if (existing?.active?.scriptURL === url.href) {
        // For the current deployment a controlled page already has a usable
        // worker. The browser's normal update checks can run independently.
        // A deployment mismatch still waits for the explicit update and the
        // entry reconciliation before SQLite opens.
        if (
          navigator.serviceWorker.controller === existing.active &&
          !existing.installing &&
          !existing.waiting &&
          (await matchesDeployedEntry(response, shellRequest))
        ) {
          return existing;
        }
        await existing.update().catch(() => {});
        return existing;
      }
      return navigator.serviceWorker.register(url.href, { scope: "/", updateViaCache: "none" });
    })().catch((error: unknown) => {
      registration = null;
      throw error;
    });
  }
  return registration;
}

async function matchesDeployedEntry(
  response: Response,
  shellRequest: AbortController,
): Promise<boolean> {
  const entry = document.querySelector<HTMLScriptElement>(shellEntrySelector);
  if (!entry) return false;
  // The headers may arrive even if the body stalls. Bound the optional entry
  // check so startup and push controls can share a settled registration.
  const timeout = setTimeout(() => shellRequest.abort(), 1_000);
  try {
    const html = await response.text();
    const deployed = new DOMParser()
      .parseFromString(html, "text/html")
      .querySelector(shellEntrySelector)
      ?.getAttribute("src");
    return !!deployed && new URL(deployed, window.location.origin).href === entry.src;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/** Finish the SW upgrade before SQLite fetches its Worker from the managed asset cache. */
export async function prepareOfflineWorker(): Promise<void> {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWaiting: (() => void) | undefined;
  let stopped = false;
  try {
    await Promise.race([
      (async () => {
        const registration = await registerWorker();
        if (stopped) return;
        const updating = registration.installing ?? registration.waiting;
        // A hard reload may bypass an already-active SW. Without an update,
        // activate/clients.claim will not run again, so control cannot change here.
        if (
          !updating &&
          registration.active?.state === "activated" &&
          navigator.serviceWorker.controller !== registration.active
        )
          return;
        const target = updating ?? registration.active;
        if (!target) return;
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            navigator.serviceWorker.removeEventListener("controllerchange", check);
            target.removeEventListener("statechange", check);
          };
          const check = () => {
            if (navigator.serviceWorker.controller === target) {
              cleanup();
              resolve();
            } else if (target.state === "redundant") {
              cleanup();
              reject(new Error("Service Worker update failed"));
            }
          };
          stopWaiting = cleanup;
          navigator.serviceWorker.addEventListener("controllerchange", check);
          target.addEventListener("statechange", check);
          check();
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Service Worker update timed out")), 8_000);
      }),
    ]);
  } finally {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    stopWaiting?.();
  }
}
