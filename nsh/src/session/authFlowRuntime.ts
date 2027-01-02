import { signal, Storage } from "nsh";
import { createAuthorizationRequest, exchangeAuthorizationCode, fetchDiscovery, sleep, startDeviceAuthorization, tokenRequest, tokensFromResponse, trimBaseUrl } from "../auth";
import type { DeviceAuthorization, OidcSettings, OidcStoredAuth, StoredAuth } from "../auth";
import { defaultAuthRedirectUri, waitForAuthorizationCode } from "../browserAuth";
import { CallController } from "../call";
import { SipController } from "../sip";
import { normalizeUser } from "../types";
import type { PendingSend, Row, User } from "../types";
import { REAUTH_CACHE_KEY, cacheStorageKey, newId, type CacheData, type DeviceFlowState, type Phase } from "./contract";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface AuthFlowRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  browserLoginUrl: Signal<string | null>;
  callController: CallController;
  cancelPendingLogin: () => void;
  clearCachedState: (removeStorage: boolean) => void;
  confirmPendingSends: () => Promise<void>;
  deviceFlow: Signal<DeviceFlowState | null>;
  flushPendingNotificationPress: () => void;
  isCurrent: () => boolean;
  loginBusy: Signal<boolean>;
  loginErrorMessage: (error: unknown) => string | null;
  me: Signal<User | null>;
  notice: Signal<string | null>;
  parseCache: (raw: string | null) => CacheData | null;
  pendingSends: Signal<Record<string, PendingSend>>;
  phase: Signal<Phase>;
  recovering: Signal<boolean>;
  restoreReauthInputs: (cacheKey: string | null) => boolean;
  refreshReadStates: () => Promise<void>;
  refreshThemeTopics: () => Promise<void>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  savePrefs: () => Promise<void>;
  schedulePersist: () => void;
  selectChannelInternal: (channelId: string | null) => void;
  sessionState: SessionMutableState;
  sipController: SipController;
  startE2ee: () => Promise<void>;
  startGlobalShapes: (baseUrl: string) => void;
  stopSubscriptions: () => void;
  syncNativePushAccount: () => void;
  restoreCache: (cache: CacheData) => void;
  userRows: Map<string, User>;
  users: Signal<Record<string, User>>;
}

export interface AuthFlowRuntime {
  verifyCachedMe: (next: StoredAuth) => Promise<void>;
  connectWithAuth: (next: StoredAuth) => Promise<void>;
  startOidcAuthorizationFlow: (settings: OidcSettings) => Promise<void>;
  startOidcDeviceFlow: (settings: OidcSettings) => Promise<void>;
}

export function createAuthFlowRuntime(deps: AuthFlowRuntimeDeps): AuthFlowRuntime {
  const {
    phase,
    notice,
    auth,
    me,
    users,
    recovering,
    restoreReauthInputs,
    deviceFlow,
    browserLoginUrl,
    loginBusy,
    sessionState,
    userRows,
    isCurrent,
    apiFetch,
    parseCache,
    pendingSends,
    restoreCache,
    selectChannelInternal,
    confirmPendingSends,
    startE2ee,
    startGlobalShapes,
    refreshReadStates,
    refreshThemeTopics,
    sipController,
    callController,
    stopSubscriptions,
    flushPendingNotificationPress,
    clearCachedState,
    schedulePersist,
    cancelPendingLogin,
    loginErrorMessage,
    savePrefs,
    saveAuth,
    syncNativePushAccount,
  } = deps;



  async function verifyCachedMe(next: StoredAuth) {
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user) throw new Error("Server returned an invalid user");
      if (!isCurrent()) return;
      if (sessionState.cacheUserId && user.id !== sessionState.cacheUserId) {
        stopSubscriptions();
        clearCachedState(true);
        await connectWithAuth(next);
        return;
      }
      me.set(user);
      userRows.set(user.id, user);
      const record: Record<string, User> = {};
      for (const [id, value] of userRows) record[id] = value;
      users.set(record);
      recovering.set(false);
      syncNativePushAccount();
      void refreshReadStates();
      void refreshThemeTopics();
      schedulePersist();
    } catch {
      // Offline or a transient failure: keep showing the cached data while the
      // shape streams keep retrying in the background.
      if (isCurrent() && auth() && phase() === "ready") recovering.set(true);
    }
  }

  async function connectWithAuth(next: StoredAuth) {
    if (!isCurrent()) return;
    cancelPendingLogin();
    sipController.disconnect();
    void callController.leave();
    stopSubscriptions();
    clearCachedState(true);
    auth.set(next);
    phase.set("connecting");
    notice.set(null);
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user) throw new Error("Server returned an invalid user");
      if (!isCurrent()) return;
      const preservedCacheKey = sessionState.reauthCacheKey;
      let restoredCache: CacheData | null = null;
      const cacheKey = cacheStorageKey(next, user.id);
      if (preservedCacheKey === cacheKey) {
        try {
          const cached = parseCache(await Storage.getItem(cacheKey));
          if (cached && cached.me && cached.userId === user.id) {
            restoreCache(cached);
            restoredCache = cached;
          }
        } catch {
          // キャッシュを読めなくてもログインは続ける。
        }
      } else if (preservedCacheKey) {
        try {
          await Storage.removeItem(preservedCacheKey);
        } catch {
          // 旧セッションのキャッシュを削除できなくてもログインは続ける。
        }
      }
      const restoredInputs = restoreReauthInputs(
        preservedCacheKey === cacheKey ? cacheKey : null,
      );
      if (!isCurrent()) return;
      me.set(user);
      sessionState.cacheUserId = user.id;
      userRows.set(user.id, user);
      const record: Record<string, User> = {};
      for (const [id, value] of userRows) record[id] = value;
      users.set(record);
      const currentAuth = auth();
      let identitySaved = true;
      if (currentAuth?.mode === "oidc" && currentAuth.userId !== user.id) {
        const confirmed: StoredAuth = { ...currentAuth, userId: user.id };
        auth.set(confirmed);
        identitySaved = await saveAuth(confirmed, currentAuth);
        if (!isCurrent()) return;
      }
      if (preservedCacheKey && identitySaved) {
        sessionState.reauthCacheKey = null;
        try {
          await Storage.removeItem(REAUTH_CACHE_KEY);
        } catch {
          // 印を消せなくても、次回起動の照合でキャッシュキーと一致しなければ使わない。
        }
      }
      phase.set("ready");
      syncNativePushAccount();
      startGlobalShapes(trimBaseUrl(next.apiBaseUrl));
      void startE2ee();
      void refreshReadStates();
      void refreshThemeTopics();
      if (restoredCache || restoredInputs) {
        selectChannelInternal(null);
        if (restoredCache?.activeChannelId) {
          selectChannelInternal(restoredCache.activeChannelId);
        }
      }
      schedulePersist();
      flushPendingNotificationPress();
      if (
        Object.keys(pendingSends()).length > 0 &&
        !sessionState.confirmingPendingSends
      ) {
        void confirmPendingSends();
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (auth()) {
        const message = error instanceof Error ? error.message : String(error);
        phase.set("failed");
        notice.set(message);
      }
    }
  }

  async function startOidcAuthorizationFlow(settings: OidcSettings) {
    const abort = new AbortController();
    sessionState.loginAbort = abort;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(true);
    notice.set(null);
    try {
      sessionState.discovery = await fetchDiscovery(settings.issuer);
      sessionState.discoveryIssuer = settings.issuer;
      if (abort.signal.aborted || !isCurrent()) return;
      const redirectUri = settings.reauthRedirectUri?.trim() || defaultAuthRedirectUri();
      const request = await createAuthorizationRequest(
        settings,
        sessionState.discovery,
        redirectUri,
        "login",
      );
      if (abort.signal.aborted || !isCurrent()) return;
      browserLoginUrl.set(request.url);
      const code = await waitForAuthorizationCode(request, { signal: abort.signal });
      if (abort.signal.aborted || !isCurrent()) return;
      const exchanged = await exchangeAuthorizationCode(settings, sessionState.discovery, request, code);
      if (abort.signal.aborted || !isCurrent()) return;
      const stored: OidcStoredAuth = {
        mode: "oidc",
        ...settings,
        sessionId: newId(),
        tokens: exchanged.tokens,
      };
      if (sessionState.loginAbort === abort) sessionState.loginAbort = null;
      browserLoginUrl.set(null);
      loginBusy.set(false);
      await saveAuth(stored);
      await savePrefs();
      await connectWithAuth(stored);
    } catch (error) {
      if (!isCurrent() || abort.signal.aborted) return;
      deviceFlow.set(null);
      browserLoginUrl.set(null);
      loginBusy.set(false);
      if (sessionState.loginAbort === abort) sessionState.loginAbort = null;
      const message = loginErrorMessage(error);
      if (message !== null) notice.set(message);
    }
  }

  async function startOidcDeviceFlow(settings: OidcSettings) {
    const abort = new AbortController();
    sessionState.loginAbort = abort;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(true);
    notice.set(null);
    try {
      sessionState.discovery = await fetchDiscovery(settings.issuer);
      sessionState.discoveryIssuer = settings.issuer;
      if (abort.signal.aborted || !isCurrent()) return;
      const authorization: DeviceAuthorization = await startDeviceAuthorization(
        settings,
        sessionState.discovery,
      );
      if (abort.signal.aborted || !isCurrent()) return;
      deviceFlow.set({
        userCode: authorization.userCode,
        verificationUri: authorization.verificationUri,
        verificationUriComplete: authorization.verificationUriComplete,
      });
      const deadline = Date.now() + authorization.expiresIn * 1000;
      let interval = Math.max(0, authorization.interval) * 1000;
      while (!abort.signal.aborted && isCurrent()) {
        await sleep(interval, abort.signal);
        if (abort.signal.aborted || !isCurrent()) return;
        if (Date.now() >= deadline) {
          throw new Error("EXPIRED");
        }
        const form = new URLSearchParams();
        form.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
        form.set("device_code", authorization.deviceCode);
        let result;
        try {
          result = await tokenRequest(sessionState.discovery, settings, form);
        } catch (error) {
          // Transient network errors should not end a pending authorization.
          if (abort.signal.aborted || !isCurrent()) return;
          if (Date.now() >= deadline) throw error;
          continue;
        }
        if (abort.signal.aborted || !isCurrent()) return;
        if (result.ok) {
          const stored: OidcStoredAuth = {
            mode: "oidc",
            ...settings,
            sessionId: newId(),
            tokens: tokensFromResponse(result.tokens),
          };
          if (sessionState.loginAbort === abort) sessionState.loginAbort = null;
          deviceFlow.set(null);
          loginBusy.set(false);
          await saveAuth(stored);
          await savePrefs();
          await connectWithAuth(stored);
          return;
        }
        if (result.error === "authorization_pending") continue;
        if (result.error === "slow_down") {
          interval += 5000;
          continue;
        }
        if (result.error === "access_denied") throw new Error("DENIED");
        if (result.error === "expired_token") throw new Error("EXPIRED");
        throw new Error(
          `${result.error}${result.description ? `: ${result.description}` : ""}`,
        );
      }
    } catch (error) {
      if (!isCurrent() || abort.signal.aborted) return;
      deviceFlow.set(null);
      browserLoginUrl.set(null);
      loginBusy.set(false);
      if (sessionState.loginAbort === abort) sessionState.loginAbort = null;
      const raw = error instanceof Error ? error.message : String(error);
      if (raw === "DENIED") notice.set("DENIED");
      else if (raw === "EXPIRED") notice.set("EXPIRED");
      else notice.set(raw);
    }
  }

  return {
    verifyCachedMe,
    connectWithAuth,
    startOidcAuthorizationFlow,
    startOidcDeviceFlow,
  };
}
