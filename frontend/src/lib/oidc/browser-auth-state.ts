import { AuthWorkerState } from "./auth-worker-state";
import { authWorkerStore } from "./auth-worker-store";

export const browserAuthState = new AuthWorkerState({
  store: authWorkerStore,
  // ページと配備をまたぐ旧・新ワーカーで同じロックと保存先を使う。
  exclusive: withSessionLock,
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  isOnline: () => navigator.onLine,
});

export function withSessionLock<T>(id: string, action: () => Promise<T>): Promise<T> {
  return navigator.locks.request(`zoo-oidc:${id}`, { signal: AbortSignal.timeout(15_000) }, action);
}

export function withActiveSessionLock<T>(action: () => Promise<T>): Promise<T> {
  return navigator.locks.request(
    "zoo-oidc:active-session",
    { signal: AbortSignal.timeout(15_000) },
    action,
  );
}

export function notifyActiveSessionChanged(): void {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel("zoo-oidc-session");
  channel.postMessage(null);
  channel.close();
}
