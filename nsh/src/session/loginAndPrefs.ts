import { Storage } from "nsh";
import { OidcTokenError, authStorageKey, parseStoredAuth, sameAuthSession, trimBaseUrl } from "../auth";
import type { OidcSettings, StoredAuth } from "../auth";
import { BrowserAuthError } from "../browserAuth";
import { secretStore } from "../secureStore";
import { PREFS_KEY } from "./contract";
import type { DeviceFlowState, LoginPrefs } from "./contract";
import { t } from "nsh/i18n";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface LoginAndPrefsDeps {
  browserLoginUrl: Signal<string | null>;
  deviceFlow: Signal<DeviceFlowState | null>;
  loginBusy: Signal<boolean>;
  loginPrefs: Signal<LoginPrefs>;
  notice: Signal<string | null>;
  sessionState: SessionMutableState;
}

export interface LoginAndPrefs {
  cancelPendingLogin: () => void;
  loginErrorMessage: (error: unknown) => string | null;
  savePrefs: () => Promise<void>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  cleanOidcSettings: (settings: OidcSettings) => OidcSettings;
}

export function createLoginAndPrefs(deps: LoginAndPrefsDeps): LoginAndPrefs {
  const {
    notice,
    deviceFlow,
    browserLoginUrl,
    loginPrefs,
    loginBusy,
    sessionState,
  } = deps;

  function cancelPendingLogin() {
    sessionState.loginAbort?.abort();
    sessionState.loginAbort = null;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(false);
  }

  function loginErrorMessage(error: unknown): string | null {
    if (error instanceof BrowserAuthError) {
      switch (error.code) {
        case "cancelled":
          return null;
        case "denied":
          return t("login.rejected");
        case "timeout":
          return t("login.browserTimeout");
        case "open_failed":
          return t("login.browserOpenFailed");
        case "invalid_callback":
          return t("login.browserCallbackInvalid");
        default:
          return t("login.failed");
      }
    }
    if (error instanceof OidcTokenError) {
      if (error.code === "access_denied") return t("login.rejected");
      if (error.code === "invalid_grant") return t("login.expired");
      if (
        error.code === "missing_id_token" ||
        error.code === "invalid_id_token" ||
        error.code === "invalid_token_response"
      ) {
        return t("login.browserTokenInvalid");
      }
      return t("login.oauthFailed", { error: error.code });
    }
    return error instanceof Error && error.message ? error.message : t("login.failed");
  }

  async function savePrefs() {
    try {
      await Storage.setItem(PREFS_KEY, JSON.stringify(loginPrefs()));
    } catch {
      // Preferences are a convenience; a storage failure must not stop login.
    }
  }

  let authSaveQueue: Promise<void> = Promise.resolve();

  function saveAuth(next: StoredAuth | null, expected?: StoredAuth): Promise<boolean> {
    const persist = async (): Promise<boolean> => {
      try {
        if (expected) {
          const raw = await secretStore().read(authStorageKey());
          const saved = parseStoredAuth(raw);
          // 別のタブでアカウントや接続が切り替わっていたら、旧セッションの
          // トークン更新結果やログアウトを共通の認証情報へ書き戻さない。
          if (!saved || !sameAuthSession(saved, expected)) return false;
        }
        if (next) {
          await secretStore().write(authStorageKey(), JSON.stringify(next));
        } else {
          await secretStore().remove(authStorageKey());
        }
        return true;
      } catch {
        notice.set("Could not save the session");
        return false;
      }
    };
    // 更新結果の保存とログアウトの削除が並行しても、呼び出し順に保存先へ反映する。
    const task = authSaveQueue.then(persist, persist);
    authSaveQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  function cleanOidcSettings(settings: OidcSettings): OidcSettings {
    const redirect = settings.reauthRedirectUri?.trim() ?? "";
    return {
      apiBaseUrl: trimBaseUrl(settings.apiBaseUrl),
      issuer: trimBaseUrl(settings.issuer),
      clientId: settings.clientId.trim(),
      resource: settings.resource.trim(),
      scope: settings.scope.trim(),
      ...(redirect ? { reauthRedirectUri: redirect } : {}),
    };
  }

  return {
    cancelPendingLogin,
    loginErrorMessage,
    savePrefs,
    saveAuth,
    cleanOidcSettings,
  };
}
