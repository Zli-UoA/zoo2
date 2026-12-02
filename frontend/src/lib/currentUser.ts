import { ApiError, createConfiguredApiClient, type FetchLike } from "./api/client";
import type { UserResponse } from "./api/types";
import { getAuthSessionGeneration } from "./auth";
import type { AppConfig } from "./config";
import type { UserRow } from "./electric/types";

/**
 * バックエンドの開発用固定管理者。`backend/src/auth.rs` の
 * `DEFAULT_DEV_USER_ID`（環境変数 `DEV_DEFAULT_USER_ID` の既定値）と同じ。
 * `/api/users/me` が失敗したときのフォールバックにだけ使う。
 */
const DEFAULT_DEV_ADMIN_ID = "00000000-0000-0000-0000-000000000001";

/**
 * `GET /api/users/me` のレスポンス。既存の `UserResponse` に `is_admin` が
 * 加わった形（古いバックエンドでは欠落しうるので optional）。
 */
interface MeResponse extends UserResponse {
  is_admin?: boolean;
  avatar_url?: string | null;
}

/** `/api/users/me` で得られる本人の表示情報。Shared Shape に無い場合の表示に使う。 */
export type CurrentUserProfile = Pick<
  UserRow,
  "id" | "user_name" | "display_name" | "avatar_url" | "created_at" | "updated_at"
>;

/** 現在ユーザーの解決結果。プロフィールの最新値は `users` Shape から別途引く。 */
export interface CurrentUserState {
  currentUserId: string | null;
  isLoading: boolean;
  /** ワークスペース管理者かどうか（RBAC UI の出し分け用）。 */
  isAdmin: boolean;
  /** `/api/users/me` のプロフィール。Shared Shape に本人が居ないときの表示に使う。 */
  me: CurrentUserProfile | null;
  /** 401 以外で解決に失敗したときの理由（表示・調査用）。 */
  error: string | null;
}

export interface CurrentUserResolution {
  currentUserId: string | null;
  isAdmin: boolean;
  me: CurrentUserProfile | null;
  error: string | null;
}

function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 現在ユーザーを解決する。
 *
 * `GET /api/users/me` から `id` と `is_admin` を取る。Bearer は既存の API
 * クライアントが `getToken()`（#60 の PKCE セッション）経由で載せ、dev では
 * `VITE_DEV_USER_ID` を `X-Dev-User` として送る。
 *
 * dev で `/me` が失敗した場合は従来どおり `VITE_DEV_USER_ID` にフォールバック
 * する（バックエンドの開発用固定管理者だけ `is_admin` を true にする）。
 * OIDC の 401 再ログインは `ApiClient` → `notifyUnauthorized` → `AuthGate` の
 * 導線に委ねる。ここは null を返すだけでよい。
 */
export async function resolveCurrentUser(
  config: AppConfig,
  options: { fetch?: FetchLike } = {},
): Promise<CurrentUserResolution> {
  // direct モードの dev は現在ユーザーを特定しない（従来どおり null）。
  if (!config.oidc && !config.devUserId) {
    return { currentUserId: null, isAdmin: false, me: null, error: null };
  }
  const client = createConfiguredApiClient(config, options);
  try {
    const me = await client.get<MeResponse>("/api/users/me", {
      signal: AbortSignal.timeout(8_000),
    });
    return {
      currentUserId: me.id,
      isAdmin: me.is_admin === true,
      me: {
        id: me.id,
        user_name: me.user_name,
        display_name: me.display_name,
        avatar_url: me.avatar_url ?? null,
        created_at: me.created_at,
        updated_at: me.updated_at,
      },
      error: null,
    };
  } catch (cause) {
    if (!config.oidc) {
      return {
        currentUserId: config.devUserId,
        isAdmin: config.devUserId === DEFAULT_DEV_ADMIN_ID,
        me: null,
        error: null,
      };
    }
    if (cause instanceof ApiError && cause.status === 401) {
      return { currentUserId: null, isAdmin: false, me: null, error: null };
    }
    return { currentUserId: null, isAdmin: false, me: null, error: describeError(cause) };
  }
}

export interface CurrentUserStore {
  getState(): CurrentUserState;
  subscribe(listener: () => void): () => void;
  /** 起動時の解決を開始する。2 回目以降は進行中の Promise を使い回す。 */
  ensureLoaded(): Promise<void>;
  refresh(): Promise<void>;
}

/**
 * 解決処理をストア化する。`/api/users/me` を 1 回に集約し、
 * `useCurrentUser`（`useSyncExternalStore`）と書き込み層（退出の本人確認）の
 * 双方から同じ値を見られるようにする。
 */
export function createCurrentUserStore(
  config: AppConfig,
  options: { fetch?: FetchLike } = {},
): CurrentUserStore {
  let state: CurrentUserState = config.oidc
    ? { currentUserId: null, isLoading: true, isAdmin: false, me: null, error: null }
    : {
        currentUserId: config.devUserId,
        isLoading: false,
        isAdmin: config.devUserId === DEFAULT_DEV_ADMIN_ID,
        me: null,
        error: null,
      };
  let inflight: Promise<void> | null = null;
  let refreshing: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  let authGeneration = getAuthSessionGeneration();
  let requestGeneration = 0;

  function setState(next: CurrentUserState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function syncAuthGeneration(): void {
    if (!config.oidc) return;
    const next = getAuthSessionGeneration();
    if (next === authGeneration) return;
    authGeneration = next;
    requestGeneration += 1;
    inflight = null;
    refreshing = null;
    setState({ currentUserId: null, isLoading: true, isAdmin: false, me: null, error: null });
  }

  return {
    getState: () => {
      syncAuthGeneration();
      return state;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () => {
      syncAuthGeneration();
      if (!refreshing) {
        const currentAuthGeneration = authGeneration;
        const currentRefresh = resolveCurrentUser(config, options)
          .then((resolved) => {
            if (config.oidc && currentAuthGeneration !== getAuthSessionGeneration()) return;
            setState({
              ...resolved,
              // A transient role refresh failure does not invalidate the signed-in identity.
              // resolveCurrentUser returns error=null for 401, so that path still clears it.
              currentUserId: resolved.error !== null ? state.currentUserId : resolved.currentUserId,
              me: resolved.error !== null ? state.me : resolved.me,
              isLoading: false,
            });
          })
          .finally(() => {
            if (refreshing === currentRefresh) refreshing = null;
          });
        refreshing = currentRefresh;
      }
      return refreshing;
    },
    ensureLoaded: () => {
      syncAuthGeneration();
      if (!inflight) {
        if (config.oidc) {
          setState({ currentUserId: null, isLoading: true, isAdmin: false, me: null, error: null });
        }
        const currentRequestGeneration = ++requestGeneration;
        const currentAuthGeneration = authGeneration;
        inflight = resolveCurrentUser(config, options).then((resolved) => {
          if (
            currentRequestGeneration !== requestGeneration ||
            (config.oidc && currentAuthGeneration !== getAuthSessionGeneration())
          ) {
            return;
          }
          setState({
            currentUserId: resolved.currentUserId,
            isLoading: false,
            isAdmin: resolved.isAdmin,
            me: resolved.me,
            error: resolved.error,
          });
          if (resolved.error !== null) {
            // 一時的な失敗（ネットワーク・5xx）は次の ensureLoaded（マウント・
            // 画面遷移）で再試行できるようにする。401 は AuthGate が再ログインする。
            inflight = null;
          }
        });
      }
      return inflight;
    },
  };
}

const stores = new WeakMap<AppConfig, CurrentUserStore>();

/**
 * config ごとの共有ストア。`getCollections()` と `useCurrentUser()` が同じ
 * config を渡すため、解決は 1 回に集約される。
 */
export function getCurrentUserStore(config: AppConfig): CurrentUserStore {
  let store = stores.get(config);
  if (!store) {
    store = createCurrentUserStore(config);
    stores.set(config, store);
  }
  return store;
}
