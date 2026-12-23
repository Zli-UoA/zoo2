export class SessionVerificationError extends Error {
  constructor(readonly verificationFailed: boolean) {
    super(
      verificationFailed ? "Session verification failed." : "Session verification is in progress.",
    );
    this.name = "SessionVerificationError";
  }
}

export type TokenProvider = (request?: {
  signal?: AbortSignal;
  verifyViewer?: boolean;
  write?: boolean;
}) => Promise<string | null> | string | null;

/** 401 を受けたときの再ログイン導線。OIDC 有効時のみ AuthGate が登録する。 */
export type UnauthorizedHandler = () => void;

/** 認証付きリクエストが成功した通知。再ログイン試行のカウンタ消去に使う。 */
export type AuthorizedHandler = () => void;

export type AuthSessionEndReason = "logout" | "reset" | "expired";
export type AuthSessionLifecycleEvent = AuthSessionEndReason | "reauthorize" | "logoutBlocked";
export type AuthSessionEndListener = (reason: AuthSessionLifecycleEvent) => boolean | void;

let tokenProvider: TokenProvider = () => null;
interface TokenRecovery {
  recover(token: string | null): Promise<string | null>;
  stillRejected(token: string | null): Promise<boolean>;
}

let tokenRecovery: TokenRecovery | null = null;

export function setTokenRecovery(recovery: TokenRecovery | null): void {
  tokenRecovery = recovery;
}

function bearerFrom(headers: Headers): string | null {
  const authorization = headers.get("Authorization");
  return authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
}

export function recoverRejectedToken(headers: Headers): Promise<string | null> {
  return tokenRecovery?.recover(bearerFrom(headers)) ?? Promise.resolve(null);
}

export function isTokenStillRejected(headers: Headers): Promise<boolean> {
  return tokenRecovery?.stillRejected(bearerFrom(headers)) ?? Promise.resolve(true);
}

let unauthorizedHandler: UnauthorizedHandler | null = null;
let authorizedHandler: AuthorizedHandler | null = null;
let authSessionGeneration = 0;
let authSessionEndReason: AuthSessionEndReason | undefined;
let authRequestGeneration = 0;
let tokenProviderGeneration = 0;
const authSessionEndListeners = new Set<AuthSessionEndListener>();

export function getAuthSessionGeneration(): number {
  return authSessionGeneration;
}

export function getAuthSessionEndReason(): AuthSessionEndReason | undefined {
  return authSessionEndReason;
}

export function getTokenProviderGeneration(): number {
  return tokenProviderGeneration;
}

/** Requests started before a login/reauthorization operation must not affect it later. */
export function getAuthRequestGeneration(): number {
  return authRequestGeneration;
}

/** 既存のカウンタをまとめた認証世代のスナップショット。新しい認証状態は持たない。 */
export interface AuthGenerations {
  authSessionGeneration: number;
  authRequestGeneration: number;
  tokenProviderGeneration: number;
}

/** 現在の認証世代。リトライ開始前に取り、待機後の変化を判定する。 */
export function currentAuthGenerations(): AuthGenerations {
  return {
    authSessionGeneration: getAuthSessionGeneration(),
    authRequestGeneration: getAuthRequestGeneration(),
    tokenProviderGeneration: getTokenProviderGeneration(),
  };
}

export function authGenerationsChanged(before: AuthGenerations, after: AuthGenerations): boolean {
  return (
    before.authSessionGeneration !== after.authSessionGeneration ||
    before.authRequestGeneration !== after.authRequestGeneration ||
    before.tokenProviderGeneration !== after.tokenProviderGeneration
  );
}

export function subscribeAuthSessionEnded(listener: AuthSessionEndListener): () => void {
  authSessionEndListeners.add(listener);
  return () => authSessionEndListeners.delete(listener);
}

/** 認証セッションが破棄された共通経路。遅延レスポンスの世代判定にも使う。 */
export function notifyAuthSessionEnded(reason: AuthSessionEndReason): boolean {
  authSessionGeneration += 1;
  authSessionEndReason = reason;
  authRequestGeneration += 1;
  return notifyAuthSessionListeners(reason);
}

/** Persistent cleanup was not confirmed, so callers must keep the user on this page. */
export function notifyAuthSessionLogoutBlocked(): void {
  authRequestGeneration += 1;
  notifyAuthSessionListeners("logoutBlocked");
}

/**
 * 期限前の再認可でauthorizeへ遷移する直前に通知する。
 * 認証世代は継続したまま、ページ遷移前の利用者stateを退避できるようにする。
 */
export function notifyAuthSessionReauthorizationStarted(): boolean {
  authRequestGeneration += 1;
  return notifyAuthSessionListeners("reauthorize");
}

function notifyAuthSessionListeners(event: AuthSessionLifecycleEvent): boolean {
  let ready = true;
  for (const listener of Array.from(authSessionEndListeners)) {
    try {
      if (listener(event) === false) ready = false;
    } catch {
      // One subscriber must not prevent other subscribers from seeing the event.
      ready = false;
    }
  }
  return ready;
}

export function setTokenProvider(provider: TokenProvider): void {
  tokenProviderGeneration += 1;
  tokenProvider = provider;
}

export function resetTokenProvider(): void {
  tokenProviderGeneration += 1;
  tokenProvider = () => null;
}

export async function getToken(request?: Parameters<TokenProvider>[0]): Promise<string | null> {
  return await tokenProvider(request);
}

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/**
 * API / Shape が 401 を返したことを通知する。OIDC 未設定（dev）では何もしないので、
 * 既存の X-Dev-User 運用に影響しない。
 */
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

export function setAuthorizedHandler(handler: AuthorizedHandler | null): void {
  authorizedHandler = handler;
}

/** 認証付きリクエストが成功したことを通知する（dev では何もしない）。 */
export function notifyAuthorized(): void {
  authorizedHandler?.();
}
