import { openUrl, Storage } from "nsh";
import { authStorageKey, parseStoredAuth, trimBaseUrl, validateDevSettings, validateOidcSettings } from "../auth";
import type { DevSettings, OidcSettings, OidcStoredAuth, StoredAuth } from "../auth";
import { CallController } from "../call";
import { CALL_SOUNDS_KEY, parseCallSoundsEnabled } from "../callSounds";
import { CALL_AUDIO_DEVICES_STORAGE_KEY, CALL_AUDIO_PROCESSING_STORAGE_KEY, normalizeMeshAudioProcessing } from "../meshMedia";
import { NativePushController } from "../nativePush";
import { secretStore } from "../secureStore";
import { SipController } from "../sip";
import { asString, parseJsonObject } from "../types";
import type { Channel, PendingSend, User } from "../types";
import { DEVICE_NOTIFICATIONS_KEY, LEGACY_CACHE_KEY, PREFS_KEY, REAUTH_CACHE_KEY, TRANSLATION_KEY, cacheStorageKey, knownAuthUserId, loadPendingE2eeDeletions, newId, parsePrefs, savePendingE2eeDeletions } from "./contract";
import type { CacheData, DeviceFlowState, LoginPrefs, Phase, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { RefreshClaimResult } from "./loginAndPrefs";
import type { SessionMutableState } from "./state";

const LOGOUT_NETWORK_TIMEOUT_MS = 3000;

async function withinTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, ms));
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export interface AuthMethodsDeps {
  auth: Signal<StoredAuth | null>;
  browserLoginUrl: Signal<string | null>;
  callController: CallController;
  callSoundsEnabled: Signal<boolean>;
  cancelPendingLogin: () => void;
  channelRows: Map<string, Channel>;
  cleanOidcSettings: (settings: OidcSettings) => OidcSettings;
  clearCachedState: (removeStorage: boolean) => void;
  confirmPendingSends: () => Promise<void>;
  connectWithAuth: (next: StoredAuth) => Promise<void>;
  deleteE2eeDevice: (deviceId: string) => Promise<boolean>;
  deviceFlow: Signal<DeviceFlowState | null>;
  deviceNotificationsEnabled: Signal<boolean>;
  disableWebPushOnLogout: () => Promise<void>;
  ensureCallSoundsLoaded: () => Promise<void>;
  flushPendingNotificationPress: () => void;
  isCurrent: () => boolean;
  loginBusy: Signal<boolean>;
  loginPrefs: Signal<LoginPrefs>;
  me: Signal<User | null>;
  nativePushController: NativePushController;
  notice: Signal<string | null>;
  parseCache: (raw: string | null) => CacheData | null;
  pendingSends: Signal<Record<string, PendingSend>>;
  phase: Signal<Phase>;
  recovering: Signal<boolean>;
  recoverRefreshAuth: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
  restoreReauthInputs: (cacheKey: string | null) => boolean;
  refreshNotificationPermissionInternal: () => Promise<void>;
  restoreCache: (cache: CacheData) => void;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  savePrefs: () => Promise<void>;
  selectChannelInternal: (channelId: string | null) => void;
  sessionState: SessionMutableState;
  sipController: SipController;
  startE2ee: () => Promise<void>;
  startGlobalShapes: (baseUrl: string) => void;
  startOidcAuthorizationFlow: (settings: OidcSettings) => Promise<void>;
  startOidcDeviceFlow: (settings: OidcSettings) => Promise<void>;
  stopSubscriptions: () => void;
  syncNativePushAccount: () => void;
  translationEnabled: Signal<boolean>;
  verifyCachedMe: (next: StoredAuth) => Promise<void>;
}

export function createAuthMethods(deps: AuthMethodsDeps): Pick<Session, "boot" | "retryStored" | "beginDevLogin" | "beginOidcLogin" | "beginOidcDeviceLogin" | "openOidcLoginPage" | "openDeviceVerification" | "cancelLogin" | "logout"> {
  const {
    auth,
    browserLoginUrl,
    callController,
    callSoundsEnabled,
    cancelPendingLogin,
    channelRows,
    cleanOidcSettings,
    clearCachedState,
    confirmPendingSends,
    connectWithAuth,
    deleteE2eeDevice,
    deviceFlow,
    deviceNotificationsEnabled,
    disableWebPushOnLogout,
    ensureCallSoundsLoaded,
    flushPendingNotificationPress,
    isCurrent,
    loginBusy,
    loginPrefs,
    me,
    nativePushController,
    notice,
    parseCache,
    pendingSends,
    phase,
    recovering,
    recoverRefreshAuth,
    restoreReauthInputs,
    refreshNotificationPermissionInternal,
    restoreCache,
    saveAuth,
    savePrefs,
    selectChannelInternal,
    sessionState,
    sipController,
    startE2ee,
    startGlobalShapes,
    startOidcAuthorizationFlow,
    startOidcDeviceFlow,
    stopSubscriptions,
    syncNativePushAccount,
    translationEnabled,
    verifyCachedMe,
  } = deps;

  return {
    boot() {
      void (async () => {
        let prefsRaw: string | null = null;
        let authRaw: string | null = null;
        let reauthRaw: string | null = null;
        let translationRaw: string | null = null;
        let notificationsRaw: string | null = null;
        let callSoundsRaw: string | null = null;
        let callAudioRaw: string | null = null;
        let callDevicesRaw: string | null = null;
        try {
          prefsRaw = await Storage.getItem(PREFS_KEY);
          authRaw = await secretStore().read(authStorageKey());
          reauthRaw = await Storage.getItem(REAUTH_CACHE_KEY);
          translationRaw = await Storage.getItem(TRANSLATION_KEY);
          notificationsRaw = await Storage.getItem(DEVICE_NOTIFICATIONS_KEY);
          callSoundsRaw = await Storage.getItem(CALL_SOUNDS_KEY);
          callAudioRaw = await Storage.getItem(CALL_AUDIO_PROCESSING_STORAGE_KEY);
          callDevicesRaw = await Storage.getItem(CALL_AUDIO_DEVICES_STORAGE_KEY);
        } catch {
          // Treat unreadable storage as a signed-out state.
        }
        if (!isCurrent()) return;
        translationEnabled.set(translationRaw === "true");
        deviceNotificationsEnabled.set(notificationsRaw !== "false");
        callSoundsEnabled.set(parseCallSoundsEnabled(callSoundsRaw));
        let callDevicesValue: unknown = null;
        try {
          callDevicesValue = callDevicesRaw ? JSON.parse(callDevicesRaw) : null;
        } catch {
          callDevicesValue = null;
        }
        const callDevicesObject = parseJsonObject(callDevicesValue);
        callController.setAudioSelection(
          asString(callDevicesObject?.inputId) ?? "",
          asString(callDevicesObject?.outputId) ?? "",
        );
        let callAudioValue: unknown = null;
        try {
          callAudioValue = callAudioRaw ? JSON.parse(callAudioRaw) : null;
        } catch {
          callAudioValue = null;
        }
        callController.setAudioProcessing(normalizeMeshAudioProcessing(callAudioValue));
        await refreshNotificationPermissionInternal();
        if (!isCurrent()) return;
        loginPrefs.set(parsePrefs(prefsRaw));
        sessionState.reauthCacheKey = reauthRaw;
        let stored = parseStoredAuth(authRaw);
        if (!stored) {
          if (reauthRaw) notice.set("Your session expired. Please sign in again.");
          phase.set("login");
          return;
        }
        if (
          stored.mode === "oidc" &&
          stored.tokens.refresh_token &&
          stored.refreshTokenUnknown === true
        ) {
          const recovered = await recoverRefreshAuth(stored);
          if (!isCurrent()) return;
          if (recovered.status === "reloaded") {
            stored = recovered.auth;
          } else {
            const knownUserId = knownAuthUserId(stored);
            const cacheKey = knownUserId ? cacheStorageKey(stored, knownUserId) : null;
            if (cacheKey) {
              sessionState.reauthCacheKey = cacheKey;
              try {
                await Storage.setItem(REAUTH_CACHE_KEY, cacheKey);
              } catch {
                // 印を保存できなくても、この起動中は sessionState で照合する。
              }
            }
            await saveAuth(null, stored);
            if (!isCurrent()) return;
            notice.set("Your session expired. Please sign in again.");
            phase.set("login");
            return;
          }
        }
        if (callSoundsEnabled()) void ensureCallSoundsLoaded();
        const expectedUserId = knownAuthUserId(stored);
        let cacheRaw: string | null = null;
        if (expectedUserId) {
          try {
            cacheRaw = await Storage.getItem(cacheStorageKey(stored, expectedUserId));
            if (!cacheRaw) {
              // 旧形式の全ユーザー共通キャッシュは、同じ開発ユーザーと確認できるときだけ移行する。
              const legacy = parseCache(await Storage.getItem(LEGACY_CACHE_KEY));
              if (legacy && legacy.userId === expectedUserId) cacheRaw = JSON.stringify(legacy);
            }
          } catch {
            cacheRaw = null;
          }
        }
        if (!isCurrent()) return;
        const cached = parseCache(cacheRaw);
        const verifiedCache =
          cached && cached.me && expectedUserId && cached.userId === expectedUserId
            ? cached
            : null;
        if (verifiedCache) {
          restoreCache(verifiedCache);
          auth.set(stored);
          sessionState.cacheUserId = verifiedCache.userId;
          if (sessionState.reauthCacheKey) {
            sessionState.reauthCacheKey = null;
            try {
              await Storage.removeItem(REAUTH_CACHE_KEY);
            } catch {
              // 印を削除できなくても、復元済みのキャッシュは使う。
            }
          }
          deviceFlow.set(null);
          browserLoginUrl.set(null);
          loginBusy.set(false);
          phase.set("ready");
          recovering.set(true);
          syncNativePushAccount();
          startGlobalShapes(trimBaseUrl(stored.apiBaseUrl));
          void startE2ee();
          if (verifiedCache.activeChannelId && channelRows.has(verifiedCache.activeChannelId)) {
            selectChannelInternal(verifiedCache.activeChannelId);
          }
          flushPendingNotificationPress();
          if (Object.keys(pendingSends()).length > 0 && !sessionState.confirmingPendingSends) {
            void confirmPendingSends();
          }
          void verifyCachedMe(stored);
          return;
        }
        await connectWithAuth(stored);
      })();
    },

    retryStored() {
      const current = auth();
      if (current) {
        void connectWithAuth(current);
      } else {
        phase.set("login");
      }
    },

    async beginDevLogin(settings: DevSettings) {
      const clean: DevSettings = {
        apiBaseUrl: trimBaseUrl(settings.apiBaseUrl),
        devUserId: settings.devUserId.trim(),
      };
      const validation = validateDevSettings(clean);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      loginPrefs.update((prefs) => ({ ...prefs, mode: "dev", dev: clean }));
      void savePrefs();
      const stored: StoredAuth = { mode: "dev", ...clean, sessionId: newId() };
      await saveAuth(stored);
      await connectWithAuth(stored);
    },

    async beginOidcLogin(settings: OidcSettings) {
      const validation = validateOidcSettings(settings);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      const clean = cleanOidcSettings(settings);
      loginPrefs.update((prefs) => ({ ...prefs, mode: "oidc", oidc: clean }));
      void savePrefs();
      await startOidcAuthorizationFlow(clean);
    },

    async beginOidcDeviceLogin(settings: OidcSettings) {
      const validation = validateOidcSettings(settings);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      const clean = cleanOidcSettings(settings);
      loginPrefs.update((prefs) => ({ ...prefs, mode: "oidc", oidc: clean }));
      void savePrefs();
      await startOidcDeviceFlow(clean);
    },

    async openOidcLoginPage() {
      const url = browserLoginUrl();
      if (!url) return;
      try {
        const result = await openUrl(url);
        if (!result.opened) notice.set(t("login.browserOpenFailed"));
      } catch {
        notice.set(t("login.browserOpenFailed"));
      }
    },

    async openDeviceVerification() {
      const flow = deviceFlow();
      if (!flow) return;
      try {
        await openUrl(flow.verificationUriComplete ?? flow.verificationUri);
      } catch (error) {
        notice.set(error instanceof Error ? error.message : String(error));
      }
    },

    cancelLogin() {
      cancelPendingLogin();
    },

    async logout() {
      cancelPendingLogin();
      sessionState.pendingNotificationPress = null;
      sessionState.loggingOut = true;
      const manager = sessionState.e2eeManager;
      const current = auth();
      const currentMe = me();
      const cacheUserId = currentMe?.id ?? sessionState.cacheUserId;
      const cacheKey =
        (current && cacheUserId ? cacheStorageKey(current, cacheUserId) : null) ??
        sessionState.reauthCacheKey;
      const deadline = Date.now() + LOGOUT_NETWORK_TIMEOUT_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      try {
        if (manager && current && currentMe) {
          const base = trimBaseUrl(current.apiBaseUrl);
          const userId = currentMe.id;
          let deleted = false;
          try {
            deleted =
              (await withinTimeout(deleteE2eeDevice(manager.deviceId), remaining())) === true;
          } catch {
            deleted = false;
          }
          if (!deleted) {
            const list = await loadPendingE2eeDeletions();
            const next = list.filter(
              (item) =>
                !(item.baseUrl === base && item.userId === userId && item.deviceId === manager.deviceId),
            );
            next.push({ baseUrl: base, userId, deviceId: manager.deviceId });
            await savePendingE2eeDeletions(next);
          }
          try {
            await manager.clearStorage();
          } catch {
            // 端末のローカル削除に失敗してもログアウトは続ける。
          }
        }
        try {
          await withinTimeout(disableWebPushOnLogout(), remaining());
        } catch {
          // Push 解除の失敗でローカルログアウトを止めない。
        }
      } finally {
        sipController.disconnect();
        void callController.leave();
        stopSubscriptions();
        clearCachedState(true);
        restoreReauthInputs(null);
        if (cacheKey) {
          try {
            await Storage.removeItem(cacheKey);
          } catch {
            // キャッシュを削除できなくてもログアウトは続ける。
          }
        }
        sessionState.reauthCacheKey = null;
        try {
          await Storage.removeItem(REAUTH_CACHE_KEY);
        } catch {
          // 印を削除できなくてもログアウトは続ける。
        }
        sessionState.unknownRefreshTokens.clear();
        // 端末削除などの途中でトークンが更新されていれば、最新の認証情報を削除条件に使う。
        // 別タブで切り替わったアカウントの認証情報は、saveAuth 側の照合で保護される。
        const logoutAuth = auth() ?? current;
        me.set(null);
        auth.set(null);
        nativePushController.setOpenThread(null);
        try {
          await withinTimeout(nativePushController.setAccount(null), remaining());
        } catch {
          // 通知アカウントの解除失敗・タイムアウトでローカルログアウトを止めない。
        }
        sessionState.discovery = null;
        sessionState.discoveryIssuer = null;
        if (logoutAuth) await saveAuth(null, logoutAuth);
        notice.set(null);
        phase.set("login");
        sessionState.loggingOut = false;
      }
    },
  };
}
