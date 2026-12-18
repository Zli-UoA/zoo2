let registration: Promise<ServiceWorkerRegistration> | null = null;
let currentEntryIsDeployed = false;

const shellEntrySelector = 'script[type="module"][src*="/assets/index-"]';

const workingShellKey = "zoo.pwa.working-shell";

function currentShell() {
  const entry = document.querySelector<HTMLScriptElement>(shellEntrySelector)?.src;
  const controller = navigator.serviceWorker?.controller;
  return entry && controller ? { entry, controller } : null;
}

interface CachedShell {
  entry: string;
  complete: boolean;
}

function readControllerEntry(controller: ServiceWorker): Promise<CachedShell | null> {
  return new Promise<CachedShell | null>((resolve) => {
    const channel = new MessageChannel();
    const finish = (value: CachedShell | null) => {
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1_000);
    channel.port1.onmessage = (event) =>
      finish(
        typeof event.data?.entry === "string"
          ? { entry: event.data.entry, complete: event.data.complete === true }
          : null,
      );
    try {
      controller.postMessage({ type: "SHELL_ENTRY" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

export function currentShellKey(): string | null {
  const shell = currentShell();
  return shell ? JSON.stringify([shell.entry, shell.controller.scriptURL]) : null;
}

function readWorkingShellKey(): string | null {
  try {
    return sessionStorage.getItem(workingShellKey) ?? localStorage.getItem(workingShellKey);
  } catch {
    return null;
  }
}

/**
 * 初回訪問かどうかを判定する。登録も作業シェルの控えも無い場合だけ、
 * Service Worker のインストールを待たずに OPFS を開いてよい。
 * 登録済み・更新あり・控えありの場合は、従来どおり準備の完了を待つ
 * （controller が一時的に外れたハード再読み込みを初回訪問と誤認しないため）。
 */
export async function canStartWithoutWorker(): Promise<boolean> {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return true;
  if (readWorkingShellKey()) return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    return (
      !registration || (!registration.active && !registration.installing && !registration.waiting)
    );
  } catch {
    return false;
  }
}

/**
 * The cached build and controlling worker previously opened SQLite.
 * The identity survives tab/process restarts in localStorage, but it is only a
 * hint: the entry and completeness checks below still decide, and a deploy
 * changes the entry/controller part of the key, so an old shell never passes.
 */
export async function canOpenCachedShell(): Promise<boolean> {
  const shell = currentShell();
  if (!shell) return false;
  if (readWorkingShellKey() !== currentShellKey()) return false;
  const cachedEntry = await readControllerEntry(shell.controller);
  return (
    cachedEntry?.complete === true &&
    new URL(cachedEntry.entry, window.location.origin).href === shell.entry &&
    navigator.serviceWorker.controller === shell.controller
  );
}

export function rememberWorkingShell(key: string | null): void {
  if (!key || key !== currentShellKey()) return;
  try {
    sessionStorage.setItem(workingShellKey, key);
  } catch {
    // Startup can use the normal update path when storage is disabled.
  }
  try {
    // The build identity (entry + worker URL) is not user data. Keeping it
    // across restarts lets a verified cached shell open OPFS immediately;
    // canOpenCachedShell revalidates it against the controlling worker.
    localStorage.setItem(workingShellKey, key);
  } catch {
    // Fall back to the session-scoped identity above.
  }
}

/** A cached document must not open its old SQLite Worker after an update purges its assets. */
export async function reloadIfShellUpdated(): Promise<boolean> {
  const shell = currentShell();
  if (!shell) return false;
  const latest = await readControllerEntry(shell.controller);
  if (!latest || currentEntryIsDeployed) return false;
  const reloadKey = "zoo.pwa.shell-reload";
  const target = new URL(latest.entry, window.location.origin).href;
  if (target === shell.entry) {
    try {
      sessionStorage.removeItem(reloadKey);
    } catch {
      /* Storage can be disabled. */
    }
    return false;
  }
  // A fresh network document may be newer than a cache that failed to update.
  // Allow one reload per mismatch; never loop if storage/quota failures persist.
  const mismatch = JSON.stringify([shell.entry, target]);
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
      const headerTimeout = setTimeout(() => shellRequest.abort(), 8_000);
      try {
        // Read the deployed shell directly; navigation may use the installed shell.
        response = await fetch("/", { cache: "no-store", signal: shellRequest.signal });
        if (!response.ok) throw new Error(`Could not read CSP: ${response.status}`);
      } catch (error) {
        // Offline startup must keep working with the installed shell and policy.
        if (existing) return existing;
        throw error;
      } finally {
        clearTimeout(headerTimeout);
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
        // The document can already be current while its precache is still running.
        currentEntryIsDeployed = await matchesDeployedEntry(response, shellRequest);
        if (
          navigator.serviceWorker.controller === existing.active &&
          !existing.installing &&
          !existing.waiting &&
          currentEntryIsDeployed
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
  // 残りの precache は有効化を止めず、ページからのメッセージで進める。
  // 下の待機が8秒でタイムアウトしても送れるよう、登録の解決とは独立して待つ。
  void registerWorker()
    .then((registration) => {
      const notify = () => registration.active?.postMessage({ type: "FINISH_PRECACHE" });
      if (registration.installing || registration.waiting) {
        // 旧 Worker が制御中のまま新しい Worker をインストールしている間は、
        // 制御が引き継がれてから（controllerchange）通知する。
        navigator.serviceWorker.addEventListener("controllerchange", notify, { once: true });
        return;
      }
      notify();
    })
    .catch(() => {
      // 準備の失敗は起動を止めない（次回の起動で再試行される）。
    });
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
