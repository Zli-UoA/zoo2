import { host, openUrl, Storage, UrlScheme } from "nsh";
import { Application } from "nsh/desktop";
import { isWeb } from "./capabilities";
import type { AuthorizationRequest } from "./auth";

export const BROWSER_AUTH_SCHEME = "works.zli.zoo.nsh";
export const BROWSER_AUTH_CALLBACK_PATH = "/auth/reauth-callback.html";
/** Shared with frontend/public/auth/reauth-callback.js. */
export const BROWSER_AUTH_STORAGE_PREFIX = "zoo.nsh.reauth.";
/** 待機中の認可要求を示す印。コールバックはこれがあるときだけ認可コードを保存する。 */
export const BROWSER_AUTH_PENDING_PREFIX = "zoo.nsh.reauth.pending.";
export const BROWSER_AUTH_TIMEOUT_MS = 10 * 60 * 1000;

export type BrowserAuthErrorCode =
  | "denied"
  | "timeout"
  | "open_failed"
  | "invalid_callback"
  | "cancelled";

export class BrowserAuthError extends Error {
  constructor(
    readonly code: BrowserAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BrowserAuthError";
  }
}

/**
 * Redirect URI shared by normal sign-in and E2EE re-authentication. Native apps
 * claim the custom scheme; the web uses the same-origin callback page that
 * reports the code through NSH Storage (and postMessage/BroadcastChannel).
 */
export function defaultAuthRedirectUri(): string {
  if (isWeb) {
    const current = UrlScheme.url();
    if (current) {
      try {
        const url = new URL(current);
        if (url.protocol === "https:" || url.protocol === "http:") {
          return `${url.origin}${BROWSER_AUTH_CALLBACK_PATH}`;
        }
      } catch {
        // Use the production default below.
      }
    }
    return `https://zli.chat${BROWSER_AUTH_CALLBACK_PATH}`;
  }
  return `${BROWSER_AUTH_SCHEME}://oauth/reauth`;
}

interface CallbackMessage {
  code: string | null;
  state: string | null;
  error: string | null;
}

function messageFromValue(value: unknown): CallbackMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  if (object.type !== undefined && object.type !== "zoo-reauth") return null;
  return {
    code: typeof object.code === "string" ? object.code : null,
    state: typeof object.state === "string" ? object.state : null,
    error: typeof object.error === "string" ? object.error : null,
  };
}

function callbackFromUrl(
  urlText: string,
  request: AuthorizationRequest,
): CallbackMessage | null {
  let url: URL;
  let expected: URL;
  try {
    url = new URL(urlText);
    expected = new URL(request.redirectUri);
  } catch {
    return null;
  }
  if (url.protocol !== expected.protocol || url.host !== expected.host) return null;
  if (expected.pathname && expected.pathname !== "/" && url.pathname !== expected.pathname) {
    return null;
  }
  if (url.searchParams.get("state") !== request.state) return null;
  return {
    code: url.searchParams.get("code"),
    state: request.state,
    error: url.searchParams.get("error"),
  };
}

function parseStoredMessage(raw: string | null): CallbackMessage | null {
  if (!raw) return null;
  try {
    return messageFromValue(JSON.parse(raw));
  } catch {
    return null;
  }
}

export interface WaitForAuthorizationCodeOptions {
  signal?: AbortSignal;
}

/**
 * Opens the authorization URL in the system browser and waits for the redirect
 * carrying an authorization code. PKCE verifier and nonce stay in memory in
 * `request`; only the state is used to match callbacks and the disposable
 * Storage entry.
 */
export function waitForAuthorizationCode(
  request: AuthorizationRequest,
  options: WaitForAuthorizationCodeOptions = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const storageKey = `${BROWSER_AUTH_STORAGE_PREFIX}${request.state}`;
    const pendingKey = `${BROWSER_AUTH_PENDING_PREFIX}${request.state}`;
    const login = request.purpose === "login";
    let done = false;
    let stopOpen: (() => void) | null = null;
    let stopStorage: (() => void) | null = null;
    let stopQuit: (() => void) | null = null;
    let timeout: number | null = null;
    let poll: number | null = null;
    const signal = options.signal;

    const cleanup = () => {
      if (stopOpen) stopOpen();
      if (stopStorage) stopStorage();
      if (stopQuit) stopQuit();
      if (timeout !== null) clearTimeout(timeout);
      if (poll !== null) clearInterval(poll);
      if (signal) signal.removeEventListener("abort", onAbort);
      stopOpen = null;
      stopStorage = null;
      stopQuit = null;
      timeout = null;
      poll = null;
      // 完了・拒否・キャンセル・期限切れのどの経路でも、使い捨ての保存エントリを残さない。
      void Storage.removeItem(storageKey).catch(() => {});
      void Storage.removeItem(pendingKey).catch(() => {});
      try {
        host.post("reauth.stop", { state: request.state });
      } catch {
        // 埋め込みホストのない環境では不要。
      }
    };
    const fail = (error: BrowserAuthError) => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };
    const accept = (message: CallbackMessage | null): boolean => {
      if (done || !message || message.state !== request.state) return false;
      if (message.error) {
        done = true;
        cleanup();
        reject(
          new BrowserAuthError(
            "denied",
            login
              ? "Sign-in was denied"
              : `Re-authentication was denied: ${message.error}`,
          ),
        );
        return true;
      }
      if (!message.code) {
        fail(new BrowserAuthError("invalid_callback", "Authorization code is missing"));
        return true;
      }
      done = true;
      cleanup();
      resolve(message.code);
      return true;
    };
    const acceptStored = (raw: string | null) => {
      const message = parseStoredMessage(raw);
      if (!message) return;
      if (accept(message)) {
        void Storage.removeItem(storageKey).catch(() => {});
      }
    };
    const onAbort = () => {
      fail(new BrowserAuthError("cancelled", "Sign-in was cancelled"));
    };

    if (signal?.aborted) {
      fail(new BrowserAuthError("cancelled", "Sign-in was cancelled"));
      return;
    }
    // 認証元のタブ・アプリが終了したら、待機印とまだ読まれていない認可コードを回収する。
    try {
      stopQuit = Application.on("quit", () => {
        if (done) return;
        done = true;
        cleanup();
        return Promise.all([
          Storage.removeItem(storageKey).catch(() => {}),
          Storage.removeItem(pendingKey).catch(() => {}),
        ]).then(() => {});
      });
    } catch {
      stopQuit = null;
    }
    stopOpen = UrlScheme.on("open", (event) => {
      accept(callbackFromUrl(event.url, request));
    });
    stopStorage = Storage.on("change", (change) => {
      if (change.key === storageKey) acceptStored(change.value ?? null);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(() => {
      fail(
        new BrowserAuthError(
          "timeout",
          login ? "Sign-in timed out" : "Re-authentication timed out",
        ),
      );
    }, BROWSER_AUTH_TIMEOUT_MS);
    // The callback page may finish before the listener or in a browser where
    // storage events do not reach this runtime. Check once now and poll.
    void Storage.getItem(storageKey).then(acceptStored).catch(() => {});
    poll = setInterval(() => {
      if (!done) void Storage.getItem(storageKey).then(acceptStored).catch(() => {});
    }, 500);

    // コールバック（Web）が古い認可コードを保存しないよう、待機中である印を先に置く。
    void (async () => {
      try {
        // 認証元のタブが閉じてタイマーが止まっても、期限を過ぎた印では
        // コールバックが認可コードを保存しないようにする。
        await Storage.setItem(
          pendingKey,
          String(Date.now() + BROWSER_AUTH_TIMEOUT_MS),
        );
      } catch {
        // 印を置けない環境でも、カスタムスキームや既存の通知経路で続ける。
      }
      try {
        // Web の host は pagehide でこの待機の印と未回収の結果を localStorage から消す。
        host.post("reauth.start", { state: request.state });
      } catch {
        // 埋め込みホストのない環境では不要。
      }
      if (done) {
        // 印の書き込み中にキャンセル・期限切れになった場合は残さない。
        void Storage.removeItem(pendingKey).catch(() => {});
        return;
      }
      void openUrl(request.url).then(
        (result) => {
          if (!result.opened) {
            fail(new BrowserAuthError("open_failed", "Could not open the sign-in page"));
          }
        },
        () => {
          fail(new BrowserAuthError("open_failed", "Could not open the sign-in page"));
        },
      );
    })();
  });
}
