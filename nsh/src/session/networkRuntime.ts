import { AccessTokenRefreshError, fetchDiscovery, refreshAccessToken, sameAuthIdentity, sameAuthSession, trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { CallController } from "../call";
import { NativePushController } from "../nativePush";
import { decodeNotificationKeywordsResponse } from "../rpc";
import type { NotificationKeyword, User } from "../types";
import { ApiError } from "./contract";
import type { Phase, SendResult, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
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
  getCallController: () => CallController;
  cancelPendingLogin: () => void;
  getClearCachedState: () => (removeStorage: boolean) => void;
  getNativePushController: () => NativePushController;
  getStopSubscriptions: () => () => void;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  notice: Signal<string | null>;
  notificationKeywords: Signal<NotificationKeyword[]>;
  phase: Signal<Phase>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<void>;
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
    getCallController,
    cancelPendingLogin,
    getClearCachedState,
    getNativePushController,
    getStopSubscriptions,
    isCurrent,
    me,
    notice,
    notificationKeywords,
    phase,
    saveAuth,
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
    const controller = sessionState.refreshAbort;
    if (!controller) return;
    sessionState.refreshAbort = null;
    sessionState.authRefreshGeneration += 1;
    sessionState.refreshPromise = null;
    controller.abort();
  }

  async function refreshCurrentAuthOutcome(): Promise<RefreshOutcome> {
    const current = auth();
    if (!current || current.mode !== "oidc") return "expired";
    if (sessionState.refreshPromise) return sessionState.refreshPromise;
    const controller = new AbortController();
    const attempt = ++sessionState.authRefreshGeneration;
    sessionState.refreshAbort = controller;
    const timer = setTimeout(() => controller.abort(), AUTH_REFRESH_TIMEOUT_MS);
    const task = (async (): Promise<RefreshOutcome> => {
      try {
        let ep = sessionState.discovery;
        if (!ep || sessionState.discoveryIssuer !== current.issuer) {
          ep = await abortable(fetchDiscovery(current.issuer, controller.signal), controller.signal);
          if (
            controller.signal.aborted ||
            sessionState.authRefreshGeneration !== attempt ||
            sessionState.refreshAbort !== controller
          ) {
            return "transient";
          }
          sessionState.discovery = ep;
          sessionState.discoveryIssuer = current.issuer;
        }
        const result = await abortable(
          refreshAccessToken(current, ep, controller.signal),
          controller.signal,
        );
        if (!isCurrent()) return "expired";
        if (
          controller.signal.aborted ||
          sessionState.authRefreshGeneration !== attempt ||
          sessionState.refreshAbort !== controller
        ) {
          return "transient";
        }
        const latest = auth();
        if (!latest || latest.mode !== "oidc" || !sameAuthSession(latest, current)) {
          return "stale";
        }
        auth.set(result.auth);
        sessionState.discovery = result.discovery;
        sessionState.discoveryIssuer = current.issuer;
        await saveAuth(result.auth, current);
        return "ok";
      } catch (error) {
        if (!isCurrent()) return "expired";
        if (
          controller.signal.aborted ||
          sessionState.authRefreshGeneration !== attempt ||
          sessionState.refreshAbort !== controller
        ) {
          return "transient";
        }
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
      }
    })();
    sessionState.refreshPromise = task;
    try {
      return await task;
    } finally {
      clearTimeout(timer);
      if (sessionState.refreshAbort === controller) sessionState.refreshAbort = null;
      if (sessionState.refreshPromise === task) sessionState.refreshPromise = null;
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
    if (!isCurrent()) return;
    const current = auth();
    void getCallController().leave();
    getStopSubscriptions()();
    getClearCachedState()(true);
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
