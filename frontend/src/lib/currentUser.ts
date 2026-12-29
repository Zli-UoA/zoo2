import { ApiError, createConfiguredApiClient, type FetchLike } from "./api/client";
import type { UserResponse } from "./api/types";
import { abortable } from "./abortable";
import {
  getAuthSessionEndReason,
  getAuthSessionGeneration,
  SessionVerificationError,
  subscribeAuthSessionEnded,
} from "./auth";
import type { AppConfig } from "./config";
import type { UserRow } from "./electric/types";
import {
  forgetOfflineUserId,
  forgetOfflineViewer,
  offlineViewerId,
  offlineViewerKey,
  readOfflineViewerRecord,
  rememberOfflineViewer,
} from "./offline/identity";
import type { OidcClient } from "./oidc/client";
import { readStorageValue, subscribeStorage } from "./storage";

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
  zeee_enabled?: boolean;
  zeee_connected?: boolean;
  zeee_revision?: string;
  avatar_url?: string | null;
}

/** `/api/users/me` で得られる本人の表示情報。Shared Shape に無い場合の表示に使う。 */
export type CurrentUserProfile = Pick<
  UserRow,
  "id" | "user_name" | "display_name" | "avatar_url" | "created_at" | "updated_at"
> & {
  zeee_enabled?: boolean;
  zeee_connected?: boolean;
  zeee_revision?: string;
  zeeeRevocationUnknown?: boolean;
  zeeeStatusUnknown?: boolean;
};

/** 現在ユーザーの解決結果。プロフィールの最新値は `users` Shape から別途引く。 */
export interface CurrentUserState {
  currentUserId: string | null;
  isLoading: boolean;
  /** 以前確認した ID を保存済み画面の表示に使い、今回の確認を待っている。 */
  isRestored?: boolean;
  /** ワークスペース管理者かどうか（RBAC UI の出し分け用）。 */
  isAdmin: boolean;
  /** `/api/users/me` のプロフィール。Shared Shape に本人が居ないときの表示に使う。 */
  me: CurrentUserProfile | null;
  /** 401 以外で解決に失敗したときの理由（表示・調査用）。 */
  error: string | null;
}

export interface CurrentUserResolution {
  forbidden?: true;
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
        zeee_enabled: me.zeee_enabled,
        zeee_connected: me.zeee_connected,
        zeee_revision: me.zeee_revision,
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
    if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
      return {
        currentUserId: null,
        isAdmin: false,
        me: null,
        error: null,
        ...(cause.status === 403 ? { forbidden: true as const } : {}),
      };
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
  recheckZeeeConnection(): Promise<boolean | "connected" | "unknown">;
  beginZeeeDisconnect: (revision?: string) =>
    | {
        failed: (rejected: boolean) => void;
        complete: (confirmed: boolean | undefined) => Promise<boolean | "connected" | "unknown">;
      }
    | undefined;
  markZeeeDisconnected: (confirmed: boolean | undefined) => boolean;
  dismissZeeeWarning: () => void;
  retryVerification(): void;
  setOfflineLoginError(error: string | null): void;
  waitForStartupVerification(request?: {
    signal?: AbortSignal;
    write?: boolean;
  }): Promise<void> | undefined;
  canRestoreLegacyCache(): boolean;
}

/**
 * 解決処理をストア化する。`/api/users/me` を 1 回に集約し、
 * `useCurrentUser`（`useSyncExternalStore`）と書き込み層（退出の本人確認）の
 * 双方から同じ値を見られるようにする。
 */
export function createCurrentUserStore(
  config: AppConfig,
  options: {
    fetch?: FetchLike;
    session?: OidcClient;
    allowOfflineViewer?: boolean;
    retryOfflineLogin?: () => void;
  } = {},
): CurrentUserStore {
  const session = options.session;
  const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
  const viewerRecord = session ? readOfflineViewerRecord(config) : null;
  const sessionViewer = session?.getSavedViewer(config.apiBaseUrl) ?? null;
  const offlineId =
    config.oidc && options.allowOfflineViewer && !session?.hasSession && isOffline()
      ? offlineViewerId(viewerRecord)
      : null;
  const savedId = sessionViewer ?? offlineId;
  const loadingState: CurrentUserState = {
    currentUserId: null,
    isLoading: true,
    isAdmin: false,
    me: null,
    error: null,
  };
  let state: CurrentUserState = config.oidc
    ? savedId
      ? { ...loadingState, currentUserId: savedId, isRestored: true }
      : session && isOffline()
        ? { ...loadingState, isLoading: false }
        : loadingState
    : {
        currentUserId: config.devUserId,
        isLoading: false,
        isAdmin: config.devUserId === DEFAULT_DEV_ADMIN_ID,
        me: null,
        error: null,
      };
  let inflight: Promise<void> | null = null;
  let refreshing: { promise: Promise<void>; ok: Promise<boolean> } | null = null;
  const listeners = new Set<() => void>();
  let authGeneration = getAuthSessionGeneration();
  const loginRecord = session?.offlineViewerRecord;
  let expectedViewerRecord =
    sessionViewer && offlineViewerId(viewerRecord) === sessionViewer
      ? viewerRecord
      : (loginRecord ?? viewerRecord);
  let canPublishViewer = viewerRecord === null || loginRecord === viewerRecord;
  let requestGeneration = 0;
  let zeeeRevision = 0;
  let disconnectedGrant: { id: string; revision: string } | undefined;
  let connectedProfileVersion = 0;

  const warningKey = (id: string) =>
    "zoo.zeee.revocation:" + JSON.stringify([config.apiBaseUrl, config.oidc?.issuer, id]);

  // A failed write can leave a readable but stale value in localStorage.
  let unsavedWarning: { key: string; value: string | null } | null = null;
  function readWarning(key: string) {
    return unsavedWarning?.key === key ? unsavedWarning.value : readStorageValue(key);
  }
  // Keep the attempt ID when another tab observes or dismisses a pending warning.
  function warningStatus(value: string | null) {
    if (value?.startsWith("0:pending:")) return "0";
    if (value?.startsWith("1:pending:")) return "1";
    return value;
  }
  function warningAttempt(value: string | null) {
    return value && warningStatus(value) !== value ? value.slice(2) : value;
  }
  function warningGrant(saved: string | null) {
    const grant = warningAttempt(saved)?.split(":")[2];
    return grant === "confirmed" ? undefined : grant;
  }
  function differentGrant(saved: string | null, revision?: string) {
    const grant = warningGrant(saved);
    return !!revision && !!grant && grant !== revision;
  }
  function inFlight(value: string | null) {
    return value === "pending" || value?.startsWith("pending:") === true;
  }
  function awaitingProfile(value: string | null) {
    return value === "unknown" || inFlight(value);
  }
  function saveWarning(key: string, value: string | null) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
      unsavedWarning = null;
    } catch {
      unsavedWarning = { key, value };
    }
  }

  let unsubscribeWarning: (() => void) | undefined;
  function watchWarning() {
    unsubscribeWarning?.();
    unsubscribeWarning = undefined;
    if (!state.me || !listeners.size || typeof window === "undefined") return;
    const key = warningKey(state.me.id);
    const update = () => {
      const me = state.me;
      if (!me || warningKey(me.id) !== key) return;
      let saved: string | null;
      try {
        saved = window.localStorage.getItem(key);
      } catch {
        return;
      }
      unsavedWarning = null;
      if (me.zeee_connected && differentGrant(saved, me.zeee_revision)) return;
      const unknown = warningStatus(saved) === "1" || awaitingProfile(saved);
      if (me.zeee_connected && warningStatus(saved) === "1") {
        // A different tab can clear storage before an older /me response arrives.
        const grant = warningGrant(saved);
        if (grant) disconnectedGrant = { id: me.id, revision: grant };
        else zeeeRevision += 1;
        setState({ ...state, me: { ...me, zeee_connected: false, zeeeRevocationUnknown: true } });
      } else if (!me.zeee_connected && Boolean(me.zeeeRevocationUnknown) !== unknown) {
        setState({ ...state, me: { ...me, zeeeRevocationUnknown: unknown } });
      }
    };
    unsubscribeWarning = subscribeStorage(key, update);
    if (!unsavedWarning) update();
  }

  // The storage event may arrive after /me, so also compare the value at request start.
  function beginProfileRead() {
    const id = state.currentUserId;
    return { revision: zeeeRevision, id, warning: id ? readWarning(warningKey(id)) : null };
  }

  function profileAfterRead(
    me: CurrentUserProfile | null,
    start: ReturnType<typeof beginProfileRead>,
  ) {
    if (!me) return null;
    const key = warningKey(me.id);
    const saved = readWarning(key);
    const otherGrant = me.zeee_connected && differentGrant(saved, me.zeee_revision);
    const revoked =
      me.zeee_connected &&
      disconnectedGrant?.id === me.id &&
      disconnectedGrant.revision === me.zeee_revision;
    if (me.id === state.currentUserId && (start.revision !== zeeeRevision || revoked)) {
      return {
        ...me,
        zeee_connected: state.me?.zeee_connected,
        zeee_revision: state.me?.zeee_revision,
        zeeeRevocationUnknown: state.me?.zeeeRevocationUnknown,
        zeeeStatusUnknown: state.me?.zeeeStatusUnknown,
      };
    }
    if (me.zeee_connected) {
      connectedProfileVersion += 1;
      // A connected profile can still precede the DELETE commit, even in another tab.
      if (inFlight(saved)) {
        // Only a different grant can retire an attempt whose tab vanished without pagehide.
        const grant = warningGrant(saved);
        if (
          !grant ||
          !me.zeee_revision ||
          grant === me.zeee_revision ||
          (start.id === me.id && start.warning !== saved)
        )
          return me;
      }
      if (saved === "unknown" && start.id === me.id && start.warning !== saved) return me;
      if (start.id === me.id && saved !== null && saved !== start.warning) {
        if (otherGrant) return me;
        return {
          ...me,
          zeee_connected: false,
          zeeeRevocationUnknown: warningStatus(saved) === "1",
        };
      }
      if (saved !== null) saveWarning(key, null);
    } else if (
      warningStatus(saved) === "1" ||
      awaitingProfile(saved) ||
      (saved === null && me.id === state.currentUserId && state.me?.zeeeRevocationUnknown)
    ) {
      // Keep the request ID until its response arrives, even if DELETE already committed.
      if (saved === "unknown" || saved === "pending") saveWarning(key, "1");
      else if (inFlight(saved) && !saved?.split(":")[2]) saveWarning(key, `1:${saved}`);
      return { ...me, zeeeRevocationUnknown: true };
    }
    return me;
  }
  let verification: Promise<boolean> | null = null;
  let finishVerification: ((verified: boolean) => void) | null = null;
  if (savedId) {
    const unsubscribe = subscribeAuthSessionEnded((reason) => {
      if (reason === "logout" || reason === "reset" || reason === "expired") {
        syncAuthGeneration();
      }
    });
    const unsubscribeStorage =
      session && typeof window !== "undefined"
        ? subscribeStorage(offlineViewerKey(config), () => {
            if (session.hasSession || readOfflineViewerRecord(config) === expectedViewerRecord)
              return;
            // Keep requests blocked until AuthGate establishes a new session.
            finishVerification?.(false);
            setState({ ...loadingState, isLoading: false });
          })
        : undefined;
    verification = new Promise<boolean>((resolve) => {
      finishVerification = (verified) => {
        unsubscribe();
        unsubscribeStorage?.();
        finishVerification = null;
        resolve(verified);
      };
    });
  }
  // An older tab can migrate its already bound viewer while offline.
  if (sessionViewer && !viewerRecord && isOffline()) {
    void publishViewer(sessionViewer, authGeneration);
  }

  async function publishViewer(userId: string, generation: number): Promise<void> {
    if (!session || !config.oidc || !canPublishViewer) return;
    canPublishViewer = false;
    const record = await rememberOfflineViewer(
      config,
      userId,
      expectedViewerRecord,
      () => generation === getAuthSessionGeneration(),
    );
    if (record) expectedViewerRecord = record;
  }

  function setState(next: CurrentUserState): void {
    const changedUser = state.me?.id !== next.me?.id;
    state = next;
    if (changedUser) {
      if (!state.me || unsavedWarning?.key !== warningKey(state.me.id)) unsavedWarning = null;
      watchWarning();
    }
    for (const listener of listeners) {
      listener();
    }
  }

  function syncAuthGeneration(): void {
    if (!config.oidc) return;
    const next = getAuthSessionGeneration();
    if (next === authGeneration) return;
    authGeneration = next;
    disconnectedGrant = undefined;
    requestGeneration += 1;
    inflight = null;
    refreshing = null;
    const reason = getAuthSessionEndReason();
    if (
      reason === "expired" &&
      state.isRestored &&
      offlineViewerId(expectedViewerRecord) === state.currentUserId &&
      readOfflineViewerRecord(config) === expectedViewerRecord
    ) {
      return;
    }
    if (session && reason !== "expired") void forgetOfflineViewer(config, state.currentUserId);
    finishVerification?.(false);
    verification = null;
    setState(loadingState);
  }

  function startRefresh(): { promise: Promise<void>; ok: Promise<boolean> } {
    if (!refreshing) {
      const currentAuthGeneration = authGeneration;
      const start = beginProfileRead();
      let current!: { promise: Promise<void>; ok: Promise<boolean> };
      const ok = resolveCurrentUser(config, options)
        .then(({ forbidden: _forbidden, ...resolved }) => {
          if (config.oidc && currentAuthGeneration !== getAuthSessionGeneration()) return false;
          setState({
            ...resolved,
            // A transient role refresh failure does not invalidate the signed-in identity.
            // 401・403 では error が null になるため、保持していた本人情報を消す。
            currentUserId: resolved.error !== null ? state.currentUserId : resolved.currentUserId,
            me: resolved.error !== null ? state.me : profileAfterRead(resolved.me, start),
            isLoading: false,
          });
          return resolved.error === null && resolved.me !== null;
        })
        .finally(() => {
          if (refreshing === current) refreshing = null;
        });
      current = { promise: ok.then(() => undefined), ok };
      refreshing = current;
    }
    return refreshing;
  }

  function refreshProfile(): Promise<boolean> {
    syncAuthGeneration();
    if (state.isRestored) {
      return store
        .ensureLoaded()
        .then(() => !state.isRestored && state.error === null && state.me !== null);
    }
    if (session && (isOffline() || !session.hasSession)) return Promise.resolve(false);
    return startRefresh().ok;
  }

  const store: CurrentUserStore = {
    canRestoreLegacyCache: () => !session,
    retryVerification: () => {
      if (session && !session.hasSession && !isOffline() && options.retryOfflineLogin) {
        options.retryOfflineLogin();
      } else {
        void store.ensureLoaded();
      }
    },
    setOfflineLoginError: (error) => {
      if (state.isRestored && !session?.hasSession) {
        setState({ ...state, isLoading: error === null, error });
      }
    },
    waitForStartupVerification: (request) => {
      const { signal, write } = request ?? {};
      syncAuthGeneration();
      if (!verification) return;
      if (write) return Promise.reject(new SessionVerificationError(state.error !== null));
      if (state.isLoading && !inflight) void store.ensureLoaded();
      return abortable(verification, signal).then((verified) => {
        if (!verified) throw new DOMException("The session could not be verified.", "AbortError");
      });
    },
    getState: () => {
      syncAuthGeneration();
      return state;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) watchWarning();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) watchWarning();
      };
    },
    recheckZeeeConnection: async () => {
      syncAuthGeneration();
      if (!state.me) throw new Error("Zeee disconnect session changed");
      const generation = authGeneration;
      const key = warningKey(state.me.id);
      const sameUser = () => state.me && warningKey(state.me.id) === key;
      // Do not reuse a profile request that started before DELETE completed.
      if (refreshing) await refreshing.promise;
      const refreshed =
        generation === getAuthSessionGeneration() && sameUser() ? await refreshProfile() : false;
      const me = state.me;
      if (generation !== getAuthSessionGeneration() || !sameUser() || !me)
        throw new Error("Zeee disconnect session changed");
      if (!refreshed) {
        // A failed or skipped refresh leaves the previous profile in place.
        setState({
          ...state,
          me: {
            ...me,
            zeee_connected: undefined,
            zeee_revision: undefined,
            zeeeStatusUnknown: true,
            zeeeRevocationUnknown: warningStatus(readWarning(key)) === "1",
          },
        });
        return "unknown";
      }
      if (me.zeeeStatusUnknown) return "unknown";
      return me.zeee_connected ? "connected" : !!me.zeeeRevocationUnknown;
    },
    beginZeeeDisconnect: (revision) => {
      syncAuthGeneration();
      if (!state.me) return;
      const key = warningKey(state.me.id);
      // A reload can interrupt DELETE after the server has already removed the grant.
      const profileVersion = connectedProfileVersion;
      const previous = readWarning(key);
      const grant = revision ?? state.me.zeee_revision ?? "";
      const attempt = `pending:${crypto.randomUUID()}:${grant}${warningStatus(previous) === "0" && !differentGrant(previous, grant) ? ":confirmed" : ""}`;
      saveWarning(key, attempt);
      const sameUser = () => state.me && warningKey(state.me.id) === key;
      return {
        async complete(confirmed) {
          syncAuthGeneration();
          const saved = readWarning(key);
          const displayed = state.me?.zeee_revision;
          if (!sameUser() || (saved !== null && warningAttempt(saved) !== attempt))
            throw new Error("Zeee disconnect superseded");
          if (saved === null) {
            // A different grant's profile read retired our pending record; confirm current state.
            zeeeRevision += 1;
            return store.recheckZeeeConnection();
          }
          const dismissed = warningStatus(saved) === "0";
          const revoked = confirmed ?? attempt.endsWith(":confirmed");
          // Arrival order cannot tell an old profile from a new authorization.
          if (connectedProfileVersion !== profileVersion && displayed && displayed !== grant) {
            zeeeRevision += 1;
            const result = `${dismissed || revoked ? "0" : "1"}:${attempt}`;
            saveWarning(key, result);
            return store.recheckZeeeConnection();
          }
          return store.markZeeeDisconnected(dismissed ? undefined : revoked);
        },
        failed(rejected) {
          if (!sameUser() || readWarning(key) !== attempt) return;
          // Even after pagehide or network loss, DELETE may still be waiting to commit.
          if (!rejected && grant) return;
          saveWarning(key, rejected && !inFlight(previous) ? previous : "unknown");
        },
      };
    },
    markZeeeDisconnected: (confirmed) => {
      syncAuthGeneration();
      zeeeRevision += 1;
      if (!state.me) return confirmed !== true;
      const key = warningKey(state.me.id);
      // A repeat DELETE cannot confirm revocation. Preserve a prior confirmation
      // or dismissal, but warn if the original response never reached this browser.
      const saved = readWarning(key);
      const unknown =
        confirmed === undefined
          ? warningStatus(saved) !== "0" && !saved?.endsWith(":confirmed")
          : !confirmed;
      if (confirmed !== undefined || saved === null || saved === "unknown")
        saveWarning(key, inFlight(saved) ? `${unknown ? "1" : "0"}:${saved}` : unknown ? "1" : "0");
      setState({
        ...state,
        me: {
          ...state.me,
          zeee_connected: false,
          zeee_revision: undefined,
          zeeeStatusUnknown: false,
          zeeeRevocationUnknown: unknown,
        },
      });
      return unknown;
    },
    dismissZeeeWarning: () => {
      if (!state.me?.zeeeRevocationUnknown) return;
      const key = warningKey(state.me.id);
      const saved = readWarning(key);
      const attempt = warningAttempt(saved);
      saveWarning(key, inFlight(attempt) ? `0:${attempt}` : "0");
      setState({ ...state, me: { ...state.me, zeeeRevocationUnknown: false } });
    },
    refresh: () => {
      syncAuthGeneration();
      if (state.isRestored) return store.ensureLoaded();
      if (session && (isOffline() || !session.hasSession)) return Promise.resolve();
      return startRefresh().promise;
    },
    ensureLoaded: () => {
      syncAuthGeneration();
      if (!inflight) {
        if (
          (isOffline() && (session || state.isRestored)) ||
          (session && !session.hasSession && options.allowOfflineViewer)
        ) {
          return Promise.resolve();
        }
        if (config.oidc) {
          setState(state.isRestored ? { ...state, isLoading: true, error: null } : loadingState);
        }
        const currentRequestGeneration = ++requestGeneration;
        const currentAuthGeneration = authGeneration;
        const start = beginProfileRead();
        inflight = resolveCurrentUser(config, options).then(async (resolved) => {
          if (
            currentRequestGeneration !== requestGeneration ||
            (config.oidc && currentAuthGeneration !== getAuthSessionGeneration())
          ) {
            return;
          }
          if (state.isRestored && resolved.error !== null) {
            inflight = null;
            setState({ ...state, isLoading: false, error: resolved.error });
            return;
          }
          if (state.isRestored && resolved.currentUserId !== savedId) {
            finishVerification?.(false);
            forgetOfflineUserId(savedId);
            void forgetOfflineViewer(config, savedId);
            session?.resetSession();
            setState({ ...loadingState, isLoading: false });
            return;
          }
          if (resolved.currentUserId) {
            session?.saveViewer(config.apiBaseUrl, resolved.currentUserId);
            await publishViewer(resolved.currentUserId, currentAuthGeneration);
            if (
              currentRequestGeneration !== requestGeneration ||
              (config.oidc && currentAuthGeneration !== getAuthSessionGeneration())
            )
              return;
            finishVerification?.(true);
            verification = null;
          }
          setState({
            currentUserId: resolved.currentUserId,
            isLoading: false,
            isAdmin: resolved.isAdmin,
            me: profileAfterRead(resolved.me, start),
            error: resolved.error,
          });
          if (resolved.error !== null || resolved.forbidden) {
            // 一時的な失敗や、本人をまだ確認していない場合の 403 は再試行できる。
            // 401 の再ログインは AuthGate が処理する。
            inflight = null;
          }
        });
      }
      return inflight;
    },
  };
  return store;
}

const stores = new WeakMap<AppConfig, CurrentUserStore>();
let browserSession: { key: string; client: OidcClient; store: CurrentUserStore } | null = null;

function sessionKey(config: AppConfig): string {
  return JSON.stringify([config.oidc, config.apiBaseUrl]);
}

/** AuthGate registers the browser session before mounting any signed-in routes. */
export function bindBrowserCurrentUser(
  config: AppConfig,
  client: OidcClient,
  options: {
    newSession?: boolean;
    allowOfflineViewer?: boolean;
    retryOfflineLogin?: () => void;
  } = {},
): CurrentUserStore {
  const key = sessionKey(config);
  if (options.newSession || browserSession?.client !== client || browserSession.key !== key) {
    const store = createCurrentUserStore(config, {
      session: client,
      allowOfflineViewer: options.allowOfflineViewer,
      retryOfflineLogin: options.retryOfflineLogin,
    });
    browserSession = { key, client, store };
  }
  return browserSession.store;
}

/** Provider, Shape writes and route hooks share the same /me request. */
export function getCurrentUserStore(config: AppConfig): CurrentUserStore {
  if (config.oidc && browserSession?.key === sessionKey(config)) return browserSession.store;
  let store = stores.get(config);
  if (!store) {
    store = createCurrentUserStore(config);
    stores.set(config, store);
  }
  return store;
}
