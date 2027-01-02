import { Storage } from "nsh";
import { OidcTokenError, authStorageKey, parseStoredAuth, sameAuthForRemoval, sameAuthSession, trimBaseUrl } from "../auth";
import type { OidcSettings, OidcStoredAuth, StoredAuth } from "../auth";
import { BrowserAuthError } from "../browserAuth";
import { secretStore } from "../secureStore";
import { PREFS_KEY, REAUTH_CACHE_KEY } from "./contract";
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

export type RefreshClaimResult =
  | { status: "claimed"; release: () => void }
  | { status: "reloaded"; auth: OidcStoredAuth }
  | { status: "unknown" }
  | { status: "empty"; preserve: boolean }
  | { status: "stale" }
  | { status: "failed" };

export interface LoginAndPrefs {
  cancelPendingLogin: () => void;
  loginErrorMessage: (error: unknown) => string | null;
  savePrefs: () => Promise<void>;
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean>;
  claimRefreshToken: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
  releaseRefreshTokenClaim: (expected: OidcStoredAuth) => Promise<void>;
  recoverRefreshAuth: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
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

  async function claimRefreshToken(expected: OidcStoredAuth): Promise<RefreshClaimResult> {
    const release = await acquireRefreshExchangeLock(expected);
    let handedOff = false;
    try {
      return await withAuthStorageLock(async () => {
        try {
          const raw = await secretStore().read(authStorageKey());
          const saved = parseStoredAuth(raw);
          if (!saved) {
            let preserve = false;
            try {
              preserve = (await Storage.getItem(REAUTH_CACHE_KEY)) !== null;
            } catch {
              preserve = false;
            }
            return { status: "empty", preserve };
          }
          if (saved.mode !== "oidc") return { status: "stale" };
          if (sameAuthSession(saved, expected)) {
            if (saved.refreshTokenUnknown === true) return { status: "unknown" };
            await secretStore().write(
              authStorageKey(),
              JSON.stringify({ ...saved, refreshTokenUnknown: true } satisfies OidcStoredAuth),
            );
            handedOff = true;
            return { status: "claimed", release };
          }
          if (sameAuthForRemoval(saved, expected)) {
            if (saved.refreshTokenUnknown === true) return { status: "unknown" };
            return { status: "reloaded", auth: saved };
          }
          return { status: "stale" };
        } catch {
          notice.set("Could not save the session");
          return { status: "failed" };
        }
      });
    } finally {
      if (!handedOff) release();
    }
  }

  function recoverRefreshAuth(expected: OidcStoredAuth): Promise<RefreshClaimResult> {
    return acquireRefreshExchangeLock(expected).then(async (release) => {
      try {
        return await withAuthStorageLock(async () => {
          try {
            const raw = await secretStore().read(authStorageKey());
            const saved = parseStoredAuth(raw);
            if (!saved || saved.mode !== "oidc") return { status: "stale" };
            if (!sameAuthForRemoval(saved, expected)) return { status: "stale" };
            if (saved.refreshTokenUnknown === true) return { status: "unknown" };
            return { status: "reloaded", auth: saved };
          } catch {
            return { status: "failed" };
          }
        });
      } finally {
        release();
      }
    });
  }

  function releaseRefreshTokenClaim(expected: OidcStoredAuth): Promise<void> {
    return withAuthStorageLock(async () => {
      try {
        const raw = await secretStore().read(authStorageKey());
        const saved = parseStoredAuth(raw);
        if (!saved || saved.mode !== "oidc") return;
        if (!sameAuthSession(saved, expected) || saved.refreshTokenUnknown !== true) return;
        const next: OidcStoredAuth = { ...saved };
        delete next.refreshTokenUnknown;
        await secretStore().write(authStorageKey(), JSON.stringify(next));
      } catch {
        // 印を戻せない場合も、このセッションでは再送を抑止する。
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
    releaseRefreshTokenClaim,
    recoverRefreshAuth,
    cleanOidcSettings,
  };
}

let authStorageQueue: Promise<void> = Promise.resolve();

type WebLocks = {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
};

function webLocks(): WebLocks | null {
  const locks = (
    globalThis as {
      navigator?: {
        locks?: WebLocks;
      };
    }
  ).navigator?.locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

function withAuthStorageLock<T>(work: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locks = webLocks();
    if (locks) {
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

function refreshExchangeLockName(expected: OidcStoredAuth): string {
  const scope = `${expected.apiBaseUrl}|${expected.issuer}|${expected.clientId}|${expected.resource}|${expected.userId ?? ""}`;
  return `works.zli.zoo.nsh.auth.refresh:${encodeURIComponent(expected.sessionId ?? scope)}`;
}

function acquireRefreshExchangeLock(expected: OidcStoredAuth): Promise<() => void> {
  const locks = webLocks();
  if (!locks) return Promise.resolve(() => {});
  return new Promise<() => void>((resolve) => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((done) => {
      releaseGate = done;
    });
    let granted = false;
    void locks
      .request(refreshExchangeLockName(expected), async () => {
        granted = true;
        resolve(() => releaseGate());
        await gate;
      })
      .catch(() => {
        if (!granted) resolve(() => {});
      });
  });
}
