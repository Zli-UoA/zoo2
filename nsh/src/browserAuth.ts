import { openUrl, Storage, UrlScheme } from "nsh";
import { isWeb } from "./capabilities";
import type { AuthorizationRequest } from "./auth";

export const BROWSER_AUTH_SCHEME = "works.zli.zoo.nsh";
export const BROWSER_AUTH_CALLBACK_PATH = "/auth/reauth-callback.html";
/** Shared with frontend/public/auth/reauth-callback.js. */
export const BROWSER_AUTH_STORAGE_PREFIX = "zoo.nsh.reauth.";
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
    const login = request.purpose === "login";
    let done = false;
    let stopOpen: (() => void) | null = null;
    let stopStorage: (() => void) | null = null;
    let timeout: number | null = null;
    let poll: number | null = null;
    const signal = options.signal;

    const cleanup = () => {
      if (stopOpen) stopOpen();
      if (stopStorage) stopStorage();
      if (timeout !== null) clearTimeout(timeout);
      if (poll !== null) clearInterval(poll);
      if (signal) signal.removeEventListener("abort", onAbort);
      stopOpen = null;
      stopStorage = null;
      timeout = null;
      poll = null;
      // 完了・拒否・キャンセル・期限切れのどの経路でも、使い捨ての保存エントリを残さない。
      void Storage.removeItem(storageKey).catch(() => {});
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
  });
}
