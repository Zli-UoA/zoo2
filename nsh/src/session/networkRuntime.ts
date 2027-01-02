import { AccessTokenRefreshError, fetchDiscovery, refreshAccessToken, sameAuthIdentity, sameAuthSession, trimBaseUrl } from "../auth";
import type { OidcStoredAuth, StoredAuth } from "../auth";
import { CallController } from "../call";
import { NativePushController } from "../nativePush";
import { decodeNotificationKeywordsResponse } from "../rpc";
import type { NotificationKeyword, User } from "../types";
import { ApiError, cacheStorageKey } from "./contract";
import type { Phase, SendResult, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { RefreshClaimResult } from "./loginAndPrefs";
import type { SessionMutableState } from "./state";

export class TransientAuthError extends Error {
  constructor(message = "Could not refresh the session") {
    super(message);
    this.name = "TransientAuthError";
  }
}

class SessionChangedError extends Error {
  constructor() {
    super("Session changed");
    this.name = "SessionChangedError";
  }
}

type RefreshOutcome = "ok" | "expired" | "transient" | "stale";

const AUTH_REFRESH_TIMEOUT_MS = 15_000;

function refreshTokenKey(current: OidcStoredAuth, token: string): string {
  return `${current.sessionId ?? ""}\u0000${token}`;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface NetworkRuntimeDeps {
  auth: Signal<StoredAuth | null>;
  claimRefreshToken: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
  releaseRefreshTokenClaim: (expected: OidcStoredAuth) => Promise<void>;
  disconnectSip: () => void;
  getCallController: () => CallController;
  cancelPendingLogin: () => void;
  getClearCachedState: () => (removeStorage: boolean) => void;
  getPersistCache: () => () => Promise<void>;
  getPreserveReauthInputs: () => (cacheKey: string | null) => boolean;
  getRestoreReauthInputs: () => (cacheKey: string | null) => boolean;
  getMergeReauthCache: () => (cacheKey: string | null) => Promise<void>;
  removeCacheStorage: (cacheKey: string | null) => Promise<void>;
  getNativePushController: () => NativePushController;
  getStopSubscriptions: () => () => void;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  notice: Signal<string | null>;
  notificationKeywords: Signal<NotificationKeyword[]>;
  phase: Signal<Phase>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  setReauthCacheKey: (key: string | null) => Promise<void>;
  sessionState: SessionMutableState;
}

export interface NetworkRuntime {
  headersForShape: () => Promise<Record<string, string>>;
  authHeaders: () => Promise<Record<string, string>>;
  ensureAccessToken: () => Promise<string>;
  refreshCurrentAuth: () => Promise<boolean>;
  interruptAuthRefresh: () => void;
  handleUnauthorized: () => Promise<boolean>;
  expireSession: (message: string) => Promise<void>;
  parseApiError: (status: number, body: string) => ApiError;
  encryptChannelErrorMessage: (error: unknown) => string;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  keywordRpc: (method: "GetNotificationKeywords" | "UpdateNotificationKeyword", body: Uint8Array) => Promise<NotificationKeyword[]>;
  updateNotificationKeywordsRpc: (method: "GetNotificationKeywords" | "UpdateNotificationKeyword", body: Uint8Array) => Promise<SendResult>;
}

export function createNetworkRuntime(deps: NetworkRuntimeDeps): NetworkRuntime {
  const {
    auth,
    claimRefreshToken,
    releaseRefreshTokenClaim,
    disconnectSip,
    getCallController,
    cancelPendingLogin,
    getClearCachedState,
    getPersistCache,
    getPreserveReauthInputs,
    getRestoreReauthInputs,
    getMergeReauthCache,
    removeCacheStorage,
    getNativePushController,
    getStopSubscriptions,
    isCurrent,
    me,
    notice,
    notificationKeywords,
    phase,
    saveAuth,
    setReauthCacheKey,
    sessionState,
  } = deps;



  function headersForShape(): Promise<Record<string, string>> {
    return authHeaders();
  }

  async function authHeaders(): Promise<Record<string, string>> {
    const current = auth();
    if (!current) throw new Error("Not signed in");
    if (current.mode === "dev") {
      return { "X-Dev-User": current.devUserId };
    }
    try {
      const token = await ensureAccessToken();
      return { Authorization: `Bearer ${token}` };
    } catch (error) {
      if (error instanceof TransientAuthError) throw error;
      await expireSession("Your session expired. Please sign in again.");
      throw new Error("Session expired");
    }
  }

  async function ensureAccessToken(): Promise<string> {
    const current = auth();
    if (!current || current.mode !== "oidc") throw new Error("Not signed in");
    const now = Math.floor(Date.now() / 1000);
    if (current.tokens.access_token && current.tokens.expires_at > now + 60) {
      return current.tokens.access_token;
    }
    if (!current.tokens.refresh_token) {
      throw new ApiError("Session expired", 401);
    }
    const outcome = await refreshCurrentAuthOutcome();
    const next = auth();
    if (outcome === "ok" && next && next.mode === "oidc") {
      return next.tokens.access_token;
    }
    if (outcome === "transient" || outcome === "stale") {
      throw new TransientAuthError();
    }
    throw new ApiError("Session expired", 401);
  }

  function interruptAuthRefresh(): void {
    // 送信前の discovery 待ちだけを中断する。token 交換を送った後は結果を
    // 受け取って保存するまで待ち、refresh token を失わない。
    sessionState.refreshAbort?.abort();
  }

  function hasUnknownRefreshToken(current: OidcStoredAuth): boolean {
    const token = current.tokens.refresh_token;
    if (!token) return false;
    return (
      current.refreshTokenUnknown === true ||
      sessionState.unknownRefreshTokens.has(refreshTokenKey(current, token))
    );
  }

  function rememberUnknownRefreshToken(current: OidcStoredAuth): void {
    const token = current.tokens.refresh_token;
    if (!token) return;
    sessionState.unknownRefreshTokens.add(refreshTokenKey(current, token));
  }

  let reauthTask: Promise<void> | null = null;

  function requireReauthForUnknownRefresh(
    removeStoredAuth = true,
    persistCurrent = true,
  ): Promise<void> {
    if (reauthTask) return reauthTask;
    reauthTask = (async () => {
      if (!isCurrent() || sessionState.loggingOut) return;
      const current = auth();
      const cacheUserId = sessionState.cacheUserId;
      const cacheKey =
        (current && cacheUserId ? cacheStorageKey(current, cacheUserId) : null) ??
        sessionState.reauthCacheKey;
      try {
        if (persistCurrent) await getPersistCache()();
        else await getMergeReauthCache()(cacheKey);
      } catch {
        // キャッシュを保存できなくても、ログイン画面へ移る。
      }
      if (!isCurrent() || sessionState.loggingOut) return;
      await setReauthCacheKey(cacheKey);
      const hasPreservedInputs = getPreserveReauthInputs()(cacheKey);
      void getCallController().leave();
      disconnectSip();
      getStopSubscriptions()();
      getClearCachedState()(false);
      sessionState.unknownRefreshTokens.clear();
      const logoutAuth = auth() ?? current;
      me.set(null);
      auth.set(null);
      void getNativePushController().setAccount(null);
      if (logoutAuth && removeStoredAuth) await saveAuth(null, logoutAuth);
      cancelPendingLogin();
      phase.set("login");
      notice.set(
        hasPreservedInputs
          ? "Your session expired. Please sign in again. Drafts or pending sends in direct messages or encrypted channels are kept only until the app restarts."
          : "Your session expired. Please sign in again.",
      );
    })().finally(() => {
      reauthTask = null;
    });
    return reauthTask;
  }

  async function completeLoggedOutSession(current: OidcStoredAuth): Promise<void> {
    if (!isCurrent()) return;
    const cacheUserId = sessionState.cacheUserId;
    const cacheKey =
      (cacheUserId ? cacheStorageKey(current, cacheUserId) : null) ??
      sessionState.reauthCacheKey;
    void getCallController().leave();
    disconnectSip();
    getStopSubscriptions()();
    getClearCachedState()(false);
    getRestoreReauthInputs()(null);
    await removeCacheStorage(cacheKey);
    await setReauthCacheKey(null);
    sessionState.unknownRefreshTokens.clear();
    me.set(null);
    auth.set(null);
    void getNativePushController().setAccount(null);
    cancelPendingLogin();
    phase.set("login");
    notice.set(null);
  }

  async function refreshCurrentAuthOutcome(): Promise<RefreshOutcome> {
    const initial = auth();
    if (!initial || initial.mode !== "oidc") return "expired";
    if (hasUnknownRefreshToken(initial)) {
      await requireReauthForUnknownRefresh();
      return "transient";
    }
    if (
      sessionState.refreshPromise &&
      sessionState.refreshIdentity &&
      sameAuthIdentity(initial, sessionState.refreshIdentity)
    ) {
      return sessionState.refreshPromise;
    }
    const task = (async (): Promise<RefreshOutcome> => {
      let current = initial;
      while (true) {
        if (!isCurrent()) return "expired";
        const latestAuth = auth();
        if (
          !latestAuth ||
          latestAuth.mode !== "oidc" ||
          !sameAuthSession(latestAuth, current)
        ) {
          return "stale";
        }
        if (hasUnknownRefreshToken(latestAuth)) {
          await requireReauthForUnknownRefresh();
          return "transient";
        }
        current = latestAuth;
        const controller = new AbortController();
        sessionState.refreshAbort = controller;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, AUTH_REFRESH_TIMEOUT_MS);
        try {
          let ep = sessionState.discovery;
          if (!ep || sessionState.discoveryIssuer !== current.issuer) {
            ep = await abortable(
              fetchDiscovery(current.issuer, controller.signal),
              controller.signal,
            );
            if (controller.signal.aborted) {
              if (timedOut) return "transient";
              if (!isCurrent()) return "expired";
              continue;
            }
            sessionState.discovery = ep;
            sessionState.discoveryIssuer = current.issuer;
          }
          if (controller.signal.aborted) {
            if (timedOut) return "transient";
            if (!isCurrent()) return "expired";
            continue;
          }
          const sending = auth();
          if (
            !sending ||
            sending.mode !== "oidc" ||
            !sameAuthSession(sending, current)
          ) {
            return "stale";
          }
          if (hasUnknownRefreshToken(sending)) {
            await requireReauthForUnknownRefresh();
            return "transient";
          }
          // 送信前に旧 token へ結果不明の印を保存し、送信中のクラッシュや再起動でも
          // 同じ refresh token を自動再送しない。印の取得はタブ間でも排他し、
          // すでに印がある・保存できない場合は交換を開始しない。
          let claim: RefreshClaimResult;
          try {
            claim = await claimRefreshToken(sending);
          } catch {
            claim = { status: "failed" };
          }
          const releaseClaim = () => {
            if (claim.status === "claimed") claim.release();
          };
          if (controller.signal.aborted) {
            if (claim.status === "claimed") {
              await releaseRefreshTokenClaim(sending);
              releaseClaim();
            }
            if (timedOut) return "transient";
            if (!isCurrent()) return "expired";
            continue;
          }
          if (!isCurrent()) {
            if (claim.status === "claimed") {
              await releaseRefreshTokenClaim(sending);
              releaseClaim();
            }
            return "expired";
          }
          const latestAfterMark = auth();
          if (
            !latestAfterMark ||
            latestAfterMark.mode !== "oidc" ||
            !sameAuthSession(latestAfterMark, sending)
          ) {
            if (claim.status === "claimed") {
              await releaseRefreshTokenClaim(sending);
              releaseClaim();
            }
            return "stale";
          }
          if (claim.status === "unknown") {
            // 別タブが印を付けている。このタブは交換せずログイン画面へ移るが、
            // 進行中の別タブの認証情報と保存済みキャッシュを消さない。
            rememberUnknownRefreshToken(sending);
            await requireReauthForUnknownRefresh(false, false);
            return "transient";
          }
          if (claim.status === "empty") {
            // 別タブで保存先が空になった。再認証用の印が残っているときだけキャッシュと
            // 入力を保持し、明示的なログアウトならキャッシュを書き戻さず消去する。
            if (claim.preserve) {
              await requireReauthForUnknownRefresh(false, false);
            } else {
              await completeLoggedOutSession(sending);
            }
            return "transient";
          }
          if (claim.status === "stale") return "stale";
          if (claim.status === "failed") return "transient";
          if (claim.status === "reloaded") {
            // 別タブが同じセッションのトークンを更新済みなら、送信せずその結果を使う。
            auth.set(claim.auth);
            const now = Math.floor(Date.now() / 1000);
            if (
              claim.auth.tokens.access_token &&
              claim.auth.tokens.expires_at > now + 60
            ) {
              sessionState.unknownRefreshTokens.clear();
              clearTimeout(timer);
              sessionState.refreshAbort = null;
              return "ok";
            }
            current = claim.auth;
            continue;
          }
          // claim.status === "claimed": ここから refresh token を送る。送信後は中断も
          // タイムアウトもせず、応答を受け取って保存する（ローテーション済み token を失わない）。
          clearTimeout(timer);
          sessionState.refreshAbort = null;
          try {
            const result = await refreshAccessToken(sending, ep);
            if (!isCurrent()) return "expired";
            const latest = auth();
            if (!latest || latest.mode !== "oidc" || !sameAuthSession(latest, sending)) {
              return "stale";
            }
            const saved = await saveAuth(result.auth, sending);
            // 保存中にログアウトやアカウント切替が済んでいれば、結果をメモリーへ戻さない。
            if (!isCurrent()) return "expired";
            const latestAfterSave = auth();
            if (
              !latestAfterSave ||
              latestAfterSave.mode !== "oidc" ||
              !sameAuthSession(latestAfterSave, sending)
            ) {
              return "stale";
            }
            if (!saved) {
              // ローテーション後の refresh token を保存できなかった。送信前に保存した印と
              // このセッションの記録により、旧 token を自動で再送しない。
              rememberUnknownRefreshToken(sending);
              await requireReauthForUnknownRefresh();
              return "transient";
            }
            auth.set(result.auth);
            sessionState.discovery = result.discovery;
            sessionState.discoveryIssuer = sending.issuer;
            sessionState.unknownRefreshTokens.clear();
            return "ok";
          } catch (error) {
            if (!isCurrent()) return "expired";
            const latest = auth();
            if (!latest || latest.mode !== "oidc" || !sameAuthSession(latest, sending)) {
              return "stale";
            }
            if (error instanceof AccessTokenRefreshError) {
              if (error.uncertain) {
                rememberUnknownRefreshToken(sending);
                await requireReauthForUnknownRefresh();
              }
              if (!error.transient) return "expired";
              return "transient";
            }
            // 送信後に何が起きたか確認できない token は自動で再送しない。
            rememberUnknownRefreshToken(sending);
            await requireReauthForUnknownRefresh();
            return "transient";
          } finally {
            releaseClaim();
          }
        } catch (error) {
          if (controller.signal.aborted) {
            if (timedOut) return "transient";
            if (!isCurrent()) return "expired";
            // 送信前の中断は同じ認証更新の待ち手を新しい試行へ引き継ぐ。
            continue;
          }
          if (!isCurrent()) return "expired";
          const latest = auth();
          if (!latest || latest.mode !== "oidc" || !sameAuthSession(latest, current)) {
            return "stale";
          }
          if (error instanceof AccessTokenRefreshError && !error.transient) {
            return "expired";
          }
          return "transient";
        } finally {
          clearTimeout(timer);
          if (sessionState.refreshAbort === controller) {
            sessionState.refreshAbort = null;
          }
        }
      }
    })();
    sessionState.refreshPromise = task;
    sessionState.refreshIdentity = initial;
    try {
      return await task;
    } finally {
      if (sessionState.refreshPromise === task) {
        sessionState.refreshPromise = null;
        sessionState.refreshIdentity = null;
      }
    }
  }

  async function refreshCurrentAuth(): Promise<boolean> {
    return (await refreshCurrentAuthOutcome()) === "ok";
  }

  async function handleUnauthorized(): Promise<boolean> {
    const current = auth();
    if (!current) return false;
    if (current.mode === "dev") {
      await expireSession("Development server rejected the user");
      return false;
    }
    const outcome = await refreshCurrentAuthOutcome();
    if (outcome === "ok") return true;
    if (outcome === "stale") return false;
    if (outcome === "transient") {
      throw new TransientAuthError();
    }
    await expireSession("Your session expired. Please sign in again.");
    return false;
  }

  async function expireSession(message: string) {
    if (!isCurrent() || sessionState.loggingOut) return;
    const current = auth();
    void getCallController().leave();
    getStopSubscriptions()();
    getClearCachedState()(true);
    getRestoreReauthInputs()(null);
    await setReauthCacheKey(null);
    sessionState.unknownRefreshTokens.clear();
    const logoutAuth = auth() ?? current;
    me.set(null);
    auth.set(null);
    void getNativePushController().setAccount(null);
    if (logoutAuth) await saveAuth(null, logoutAuth);
    cancelPendingLogin();
    phase.set("login");
    notice.set(message);
  }

  function parseApiError(status: number, body: string): ApiError {
    let message = body.trim() || `HTTP ${status}`;
    let code: string | undefined;
    let objectBody: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const object = parsed as Record<string, unknown>;
        objectBody = object;
        if (typeof object.error === "string" && object.error) message = object.error;
        else if (typeof object.message === "string" && object.message) message = object.message;
        if (typeof object.code === "string") code = object.code;
      }
    } catch {
      // Keep the body text.
    }
    return new ApiError(message, status, code, objectBody);
  }

  function encryptChannelErrorMessage(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.code === "E2EE_CONVERSION_BLOCKED") {
        const raw = Array.isArray(error.body?.blockers) ? error.body!.blockers : [];
        const labels: Record<string, string> = {
          apps: t("e2ee.convert.blockers.apps"),
          webhooks: t("e2ee.convert.blockers.webhooks"),
          encrypted_dm: t("e2ee.convert.blockers.encrypted_dm"),
          channel_notes: t("e2ee.convert.blockers.channel_notes"),
        };
        const blockers = Object.keys(labels).filter((name) => raw.includes(name));
        if (blockers.length > 0) {
          return blockers.map((name) => labels[name]).join(" ");
        }
      }
      if (error.code === "E2EE_PUBLIC_FORBIDDEN") return t("e2ee.convert.errors.public");
      if (error.code === "E2EE_DISABLED") return t("e2ee.convert.errors.disabled");
      if (error.code === "E2EE_LIMIT_EXCEEDED") return t("e2ee.convert.errors.tooManyMembers");
      if (error.status === 403) return t("e2ee.convert.errors.forbidden");
      if (error.status === 404) return t("e2ee.convert.errors.notFound");
      if (error.status === 409) return t("e2ee.convert.errors.retry");
      if (error.status === 400 && /archiv/i.test(error.message)) {
        return t("e2ee.convert.errors.archived");
      }
      if (error.status === 400) return t("e2ee.convert.errors.retry");
      return t("e2ee.convert.errors.failed");
    }
    return error instanceof Error && error.message ? error.message : t("common.error");
  }

  async function apiFetch(
    path: string,
    init: RequestInit = {},
    retry = true,
  ): Promise<Response> {
    const session = auth();
    if (!session) throw new Error("Not signed in");
    const base = trimBaseUrl(session.apiBaseUrl);
    const sessionIsCurrent = () => {
      const latest = auth();
      return latest !== null && sameAuthIdentity(latest, session);
    };
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    if (!sessionIsCurrent()) throw new SessionChangedError();
    Object.assign(headers, await authHeaders());
    if (!sessionIsCurrent()) throw new SessionChangedError();
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
    });
    if (!sessionIsCurrent()) throw new SessionChangedError();
    if (response.status === 401 && retry) {
      const refreshed = await handleUnauthorized();
      const latest = auth();
      if (latest && !sameAuthIdentity(latest, session)) {
        throw new SessionChangedError();
      }
      if (refreshed && latest) return apiFetch(path, init, false);
    } else if (response.status === 401) {
      await expireSession("Your session expired. Please sign in again.");
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw parseApiError(response.status, body);
    }
    return response;
  }

  async function keywordRpc(
    method: "GetNotificationKeywords" | "UpdateNotificationKeyword",
    body: Uint8Array,
  ): Promise<NotificationKeyword[]> {
    const response = await apiFetch(
      `/api/rpc/zoo.keywords.v1.KeywordService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/proto",
          Accept: "application/proto",
          "Connect-Protocol-Version": "1",
        },
        body,
      },
    );
    return decodeNotificationKeywordsResponse(new Uint8Array(await response.arrayBuffer()));
  }

  async function updateNotificationKeywordsRpc(
    method: "GetNotificationKeywords" | "UpdateNotificationKeyword",
    body: Uint8Array,
  ): Promise<SendResult> {
    try {
      const keywords = await keywordRpc(method, body);
      if (!isCurrent()) return { ok: false, error: "Signed out" };
      notificationKeywords.set(keywords);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    headersForShape,
    authHeaders,
    ensureAccessToken,
    refreshCurrentAuth,
    interruptAuthRefresh,
    handleUnauthorized,
    expireSession,
    parseApiError,
    encryptChannelErrorMessage,
    apiFetch,
    keywordRpc,
    updateNotificationKeywordsRpc,
  };
}
