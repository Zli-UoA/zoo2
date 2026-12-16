import { AuthWorkerState } from "./auth-worker-state";
import { authWorkerStore } from "./auth-worker-store";

export const browserAuthState = new AuthWorkerState({
  store: authWorkerStore,
  // ページと配備をまたぐ旧・新ワーカーで同じロックと保存先を使う。
  exclusive: (id, action) =>
    navigator.locks.request(`zoo-oidc:${id}`, { signal: AbortSignal.timeout(15_000) }, action),
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
});
