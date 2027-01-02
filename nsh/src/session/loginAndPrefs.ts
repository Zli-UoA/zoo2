import { Storage } from "nsh";
import { OidcTokenError, authStorageKey, parseStoredAuth, sameAuthForRemoval, sameAuthSession, trimBaseUrl } from "../auth";
import type { OidcSettings, OidcStoredAuth, StoredAuth } from "../auth";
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

export type RefreshClaimResult = "claimed" | "unknown" | "stale" | "failed";

export interface LoginAndPrefs {
  cancelPendingLogin: () => void;
  loginErrorMessage: (error: unknown) => string | null;
  savePrefs: () => Promise<void>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  claimRefreshToken: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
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

  function saveAuth(next: StoredAuth | null, expected?: StoredAuth): Promise<boolean> {
    return withAuthStorageLock(async () => {
      try {
        if (expected) {
          const raw = await secretStore().read(authStorageKey());
          const saved = parseStoredAuth(raw);
          // 別のタブでアカウントや接続が切り替わっていたら、旧セッションの
          // トークン更新結果やログアウトを共通の認証情報へ書き戻さない。
          const matches =
            saved &&
            (next === null
              ? sameAuthForRemoval(saved, expected)
              : sameAuthSession(saved, expected));
          if (!saved || !matches) return false;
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
    });
  }

  function claimRefreshToken(expected: OidcStoredAuth): Promise<RefreshClaimResult> {
    return withAuthStorageLock(async () => {
      try {
        const raw = await secretStore().read(authStorageKey());
        const saved = parseStoredAuth(raw);
        if (!saved || !sameAuthSession(saved, expected)) return "stale";
        if (saved.mode !== "oidc") return "stale";
        if (saved.refreshTokenUnknown === true) return "unknown";
        await secretStore().write(
          authStorageKey(),
          JSON.stringify({ ...saved, refreshTokenUnknown: true } satisfies OidcStoredAuth),
        );
        return "claimed";
      } catch {
        notice.set("Could not save the session");
        return "failed";
      }
    });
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
    claimRefreshToken,
    cleanOidcSettings,
  };
}

let authStorageQueue: Promise<void> = Promise.resolve();

function withAuthStorageLock<T>(work: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locks = (
      globalThis as {
        navigator?: {
          locks?: {
            request?: (name: string, callback: () => Promise<T>) => Promise<T>;
          };
        };
      }
    ).navigator?.locks;
    if (locks && typeof locks.request === "function") {
      return await locks.request("works.zli.zoo.nsh.auth", work);
    }
    return await work();
  };
  // 同じタブ・プロセス内の呼び出し順を保ち、Web では Web Locks でタブ間も直列化する。
  const task = authStorageQueue.then(run, run);
  authStorageQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
