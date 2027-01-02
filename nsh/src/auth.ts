export const DEFAULTS = {
  apiBaseUrl: "https://zli.chat",
  issuer: "https://account.zli.works/api/auth",
  // The TUI's public client is registered for the device code flow and
  // refresh_token. A deployment can replace it in the advanced settings.
  clientId: "ldwuljsObQHzxCdMwnTsYLTrCwgHaRii",
  resource: "https://zli.chat/api",
  scope: "openid profile offline_access",
  devApiBaseUrl: "http://localhost:8000",
  devUserId: "00000000-0000-0000-0000-000000000001",
};

export interface OidcSettings {
  apiBaseUrl: string;
  issuer: string;
  clientId: string;
  resource: string;
  scope: string;
  /** ログインと再認証で共有するリダイレクト URI。空なら実行環境に合わせた既定値（Web は /auth/reauth-callback.html、ネイティブはアプリのカスタムスキーム）。 */
  reauthRedirectUri?: string;
}

export interface DevSettings {
  apiBaseUrl: string;
  devUserId: string;
}

export interface StoredTokens {
  access_token: string;
  refresh_token: string | null;
  expires_at: number;
  token_type: string;
}

export interface OidcStoredAuth extends OidcSettings {
  mode: "oidc";
  tokens: StoredTokens;
  /** ログインごとに作るセッション識別子。トークン更新でも変わらない。 */
  sessionId?: string;
  /** 最後に /api/users/me で確認したユーザー ID（オフラインキャッシュの分離に使う）。 */
  userId?: string;
  /** 送信後の結果が不明になった refresh token を自動再送しない印。 */
  refreshTokenUnknown?: boolean;
}

export interface DevStoredAuth extends DevSettings {
  mode: "dev";
  /** ログインごとに作るセッション識別子。 */
  sessionId?: string;
}

export type StoredAuth = OidcStoredAuth | DevStoredAuth;

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string | null;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint: string | null;
  revocationEndpoint: string | null;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresIn: number;
  interval: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  token_type?: string;
}

export class OidcTokenError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OidcTokenError";
  }
}

export type TokenResult =
  | { ok: true; tokens: TokenResponse }
  | { ok: false; error: string; description: string | null; status?: number };

/** トークン更新の失敗。通信障害などの一時的な失敗と、更新の拒否（失効）を区別する。 */
export class AccessTokenRefreshError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    /** 送信後の失敗などで AuthZ 側での消費を確認できない（同じ refresh token を再送しない）。 */
    readonly uncertain = false,
  ) {
    super(message);
    this.name = "AccessTokenRefreshError";
  }
}

export function isSecureTransport(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function validateOidcSettings(settings: OidcSettings): string | null {
  if (!settings.apiBaseUrl.trim()) return "Server URL is required";
  if (!isSecureTransport(trimBaseUrl(settings.apiBaseUrl))) {
    return "API URL must be HTTPS or localhost HTTP";
  }
  if (!settings.issuer.trim()) return "OIDC issuer is required";
  if (!isSecureTransport(trimBaseUrl(settings.issuer))) {
    return "OIDC issuer must be HTTPS or localhost HTTP";
  }
  if (!settings.clientId.trim()) return "Client ID is required";
  if (!settings.scope.trim()) return "Scope is required";
  const redirect = settings.reauthRedirectUri?.trim() ?? "";
  if (redirect && !isValidReauthRedirectUri(redirect)) {
    return "Re-authentication redirect URI must be HTTPS, localhost HTTP, or an app URI";
  }
  return null;
}

export function isValidReauthRedirectUri(value: string): boolean {
  if (isSecureTransport(value)) return true;
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i.test(value)) return false;
  return !/^(javascript|data|file|about):/i.test(value);
}

export function validateDevSettings(settings: DevSettings): string | null {
  if (!settings.apiBaseUrl.trim()) return "Server URL is required";
  if (!isSecureTransport(trimBaseUrl(settings.apiBaseUrl))) {
    return "API URL must be HTTPS or localhost HTTP";
  }
  if (!settings.devUserId.trim()) return "Dev user ID is required";
  return null;
}

function parseDiscovery(value: unknown): Discovery | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const issuer = typeof object.issuer === "string" ? object.issuer : null;
  const tokenEndpoint = typeof object.token_endpoint === "string" ? object.token_endpoint : null;
  if (!issuer || !tokenEndpoint) return null;
  const endpoint = (key: string): string | null => {
    const raw = object[key];
    return typeof raw === "string" && raw.trim() ? raw : null;
  };
  return {
    issuer,
    authorizationEndpoint: endpoint("authorization_endpoint"),
    tokenEndpoint,
    deviceAuthorizationEndpoint: endpoint("device_authorization_endpoint"),
    revocationEndpoint: endpoint("revocation_endpoint"),
  };
}

async function parseError(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  if (!body.trim()) return `HTTP ${response.status}`;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const object = parsed as Record<string, unknown>;
      const message =
        (typeof object.error_description === "string" && object.error_description) ||
        (typeof object.error === "string" && object.error) ||
        body.trim();
      return `HTTP ${response.status}: ${message}`;
    }
  } catch {
    // Keep body text.
  }
  return `HTTP ${response.status}: ${body.trim()}`;
}

export async function fetchDiscovery(
  issuerRaw: string,
  signal?: AbortSignal,
): Promise<Discovery> {
  const issuer = trimBaseUrl(issuerRaw);
  const url = `${issuer}/.well-known/openid-configuration`;
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) throw new Error(`OIDC discovery failed: ${await parseError(response)}`);
  const discovery = parseDiscovery(await response.json());
  if (!discovery) throw new Error("OIDC discovery response is invalid");
  if (trimBaseUrl(discovery.issuer) !== issuer) {
    throw new Error("OIDC discovery issuer does not match");
  }
  const endpoints = [
    discovery.authorizationEndpoint,
    discovery.tokenEndpoint,
    discovery.deviceAuthorizationEndpoint,
    discovery.revocationEndpoint,
  ].filter((entry): entry is string => entry !== null);
  if (endpoints.some((endpoint) => !isSecureTransport(endpoint))) {
    throw new Error("OIDC endpoint must be HTTPS or localhost HTTP");
  }
  return discovery;
}

export async function startDeviceAuthorization(
  settings: OidcSettings,
  discovery: Discovery,
): Promise<DeviceAuthorization> {
  if (!discovery.deviceAuthorizationEndpoint) {
    throw new Error("This OIDC provider does not support the device code flow");
  }
  const form = new URLSearchParams();
  form.set("client_id", settings.clientId.trim());
  form.set("scope", settings.scope.trim());
  const resource = settings.resource.trim();
  if (resource) form.set("resource", resource);
  const response = await fetch(discovery.deviceAuthorizationEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  if (!response.ok) throw new Error(`Device authorization failed: ${await parseError(response)}`);
  const raw: unknown = await response.json();
  const object =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const deviceCode = typeof object?.device_code === "string" ? object.device_code : "";
  const userCode = typeof object?.user_code === "string" ? object.user_code : "";
  const verificationUri =
    typeof object?.verification_uri === "string" ? object.verification_uri : "";
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("Device authorization response is invalid");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete:
      typeof object?.verification_uri_complete === "string"
        ? object.verification_uri_complete
        : null,
    expiresIn: typeof object?.expires_in === "number" ? object.expires_in : 600,
    interval: typeof object?.interval === "number" ? object.interval : 5,
  };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const id = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function base64UrlEncode(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const c = index + 2 < bytes.length ? bytes[index + 2] : 0;
    output += alphabet[a >> 2];
    output += alphabet[((a & 0x03) << 4) | (b >> 4)];
    if (index + 1 < bytes.length) output += alphabet[((b & 0x0f) << 2) | (c >> 6)];
    if (index + 2 < bytes.length) output += alphabet[c & 0x3f];
  }
  return output;
}

function randomToken(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export type AuthorizationPurpose = "login" | "reauth";

export interface AuthorizationRequest {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  purpose: AuthorizationPurpose;
}

export interface AuthorizationResult {
  tokens: StoredTokens;
  idToken: string;
}

/** 認可コード + PKCE の認可 URL を作る。verifier と nonce はメモリーだけに置く。 */
export async function createAuthorizationRequest(
  settings: OidcSettings,
  discovery: Discovery,
  redirectUri: string,
  purpose: AuthorizationPurpose,
): Promise<AuthorizationRequest> {
  if (!discovery.authorizationEndpoint) {
    throw new Error("This OIDC provider does not support authorization code sign-in");
  }
  if (!redirectUri) {
    throw new Error(
      purpose === "reauth"
        ? "Re-authentication redirect URI is not configured"
        : "Sign-in redirect URI is not configured",
    );
  }
  const state = `nsh_${randomToken(16)}`;
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = base64UrlEncode(new Uint8Array(digest));
  const url = new URL(discovery.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", settings.clientId.trim());
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", settings.scope.trim());
  const resource = settings.resource.trim();
  if (resource) url.searchParams.set("resource", resource);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (purpose === "reauth") {
    url.searchParams.set("max_age", "0");
  } else {
    url.searchParams.set("prompt", "consent");
  }
  return { url: url.toString(), state, nonce, verifier, redirectUri, purpose };
}

/** 直前の再認証（`max_age=0`）の認可 URL を作る。 */
export async function createReauthRequest(
  settings: OidcSettings,
  discovery: Discovery,
  redirectUri: string,
): Promise<AuthorizationRequest> {
  return createAuthorizationRequest(settings, discovery, redirectUri, "reauth");
}

function decodeBase64Url(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded =
      normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

interface IdTokenClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nonce?: unknown;
}

/** ID トークンの `iss`、`aud`、`exp`、`nonce` を確かめる（署名はバックエンドが JWKS で検証する）。 */
export function validateIdToken(
  idToken: string,
  issuer: string,
  clientId: string,
  nonce: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): void {
  const invalid = (message: string): never => {
    throw new OidcTokenError("invalid_id_token", `ID token is invalid: ${message}`);
  };
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) invalid("malformed");
  const payloadBytes = decodeBase64Url(parts[1]);
  if (!payloadBytes) return invalid("malformed payload");
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return invalid("invalid payload");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid("payload is not an object");
  }
  const claims = parsed as IdTokenClaims;
  const normalizedIssuer = issuer.trim().replace(/\/+$/, "");
  if (
    typeof claims.iss !== "string" ||
    claims.iss.trim().replace(/\/+$/, "") !== normalizedIssuer
  ) {
    invalid("issuer mismatch");
  }
  const audience = claims.aud;
  const audienceMatches =
    typeof audience === "string"
      ? audience === clientId
      : Array.isArray(audience) && audience.some((value) => value === clientId);
  if (!audienceMatches) invalid("audience mismatch");
  if (
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSeconds - 60
  ) {
    invalid("expired");
  }
  if (claims.nonce !== nonce) invalid("nonce mismatch");
}

/** ログインの認可コードをトークンに換え、ID トークンの claims を確かめる。 */
export async function exchangeAuthorizationCode(
  settings: OidcSettings,
  discovery: Discovery,
  request: AuthorizationRequest,
  code: string,
): Promise<AuthorizationResult> {
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", code);
  form.set("redirect_uri", request.redirectUri);
  form.set("code_verifier", request.verifier);
  const label = request.purpose === "reauth" ? "Re-authentication" : "Sign-in";
  let result;
  try {
    result = await tokenRequest(discovery, settings, form);
  } catch (error) {
    throw new OidcTokenError(
      "invalid_token_response",
      `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!result.ok) {
    throw new OidcTokenError(
      result.error,
      `${label} failed: ${result.error}${result.description ? `: ${result.description}` : ""}`,
    );
  }
  const idToken = typeof result.tokens.id_token === "string" ? result.tokens.id_token : "";
  if (!idToken) {
    throw new OidcTokenError("missing_id_token", `${label} response has no id_token`);
  }
  validateIdToken(idToken, discovery.issuer, settings.clientId.trim(), request.nonce);
  return { tokens: tokensFromResponse(result.tokens), idToken };
}

/** 再認証の認可コードを ID トークンに換える。今のセッションのアクセストークンは変えない。 */
export async function exchangeReauthCode(
  settings: OidcSettings,
  discovery: Discovery,
  request: AuthorizationRequest,
  code: string,
): Promise<string> {
  const result = await exchangeAuthorizationCode(settings, discovery, request, code);
  return result.idToken;
}

export async function tokenRequest(
  discovery: Discovery,
  settings: { clientId: string; resource: string },
  form: URLSearchParams,
  signal?: AbortSignal,
): Promise<TokenResult> {
  form.set("client_id", settings.clientId.trim());
  const resource = settings.resource.trim();
  if (resource) form.set("resource", resource);
  const response = await fetch(discovery.tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal,
  });
  const text = await response.text();
  if (response.ok) {
    let tokens: TokenResponse;
    try {
      tokens = JSON.parse(text) as TokenResponse;
    } catch {
      throw new Error("Token endpoint returned invalid JSON");
    }
    if (!tokens || typeof tokens.access_token !== "string") {
      throw new Error("Token response has no access_token");
    }
    return { ok: true, tokens };
  }
  let error = `http_${response.status}`;
  let description: string | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const object = parsed as Record<string, unknown>;
      if (typeof object.error === "string") error = object.error;
      if (typeof object.error_description === "string") description = object.error_description;
    }
  } catch {
    description = text.trim() || null;
  }
  return { ok: false, error, description, status: response.status };
}

export function tokensFromResponse(response: TokenResponse, nowSeconds = Math.floor(Date.now() / 1000)): StoredTokens {
  return {
    access_token: response.access_token,
    refresh_token:
      typeof response.refresh_token === "string" && response.refresh_token
        ? response.refresh_token
        : null,
    expires_at: nowSeconds + (typeof response.expires_in === "number" ? response.expires_in : 300),
    token_type: typeof response.token_type === "string" ? response.token_type : "Bearer",
  };
}

function transientDiscoveryFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/OIDC discovery failed: HTTP (408|429|5\d\d)\b/.test(message)) return true;
  if (/OIDC endpoint must be HTTPS|OIDC discovery response is invalid|issuer does not match/.test(message)) {
    return false;
  }
  if (error instanceof TypeError) return true;
  return /fetch|network|timed? ?out|abort|connect|socket/i.test(message);
}

export async function refreshAccessToken(
  auth: OidcStoredAuth,
  discovery?: Discovery,
  signal?: AbortSignal,
): Promise<{ auth: OidcStoredAuth; discovery: Discovery }> {
  if (!auth.tokens.refresh_token) {
    throw new AccessTokenRefreshError("No refresh token is available", false);
  }
  let ep: Discovery;
  try {
    ep = discovery ?? (await fetchDiscovery(auth.issuer, signal));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AccessTokenRefreshError(message, transientDiscoveryFailure(error));
  }
  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", auth.tokens.refresh_token);
  let result: TokenResult;
  try {
    // 送信後の refresh token 交換は中断・タイムアウトさせない。
    // サーバー側でローテーション済みの token を失わないよう、結果を受け取るまで待つ。
    result = await tokenRequest(ep, auth, form);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AccessTokenRefreshError(message, true, true);
  }
  if (!result.ok) {
    if (result.error === "invalid_grant") {
      throw new AccessTokenRefreshError("Refresh token expired. Please sign in again.", false);
    }
    const transient =
      (result.status !== undefined &&
        (result.status >= 500 || result.status === 408 || result.status === 429)) ||
      result.error === "temporarily_unavailable" ||
      result.error === "server_error" ||
      /^http_(408|429|5\d\d)$/.test(result.error);
    throw new AccessTokenRefreshError(
      `Token refresh failed: ${result.error}`,
      transient,
      transient,
    );
  }
  const tokens = tokensFromResponse(result.tokens);
  if (!tokens.refresh_token) tokens.refresh_token = auth.tokens.refresh_token;
  const nextAuth: OidcStoredAuth = { ...auth, tokens };
  delete nextAuth.refreshTokenUnknown;
  return {
    auth: nextAuth,
    discovery: ep,
  };
}

export function authStorageKey(): string {
  return "zoo.nsh.auth";
}

export function parseStoredAuth(raw: string | null): StoredAuth | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const object = parsed as Record<string, unknown>;
    if (object.mode === "dev") {
      if (
        typeof object.apiBaseUrl !== "string" ||
        typeof object.devUserId !== "string" ||
        !object.apiBaseUrl ||
        !object.devUserId
      ) {
        return null;
      }
      return {
        mode: "dev",
        apiBaseUrl: trimBaseUrl(object.apiBaseUrl),
        devUserId: object.devUserId,
        ...(typeof object.sessionId === "string" && object.sessionId
          ? { sessionId: object.sessionId }
          : {}),
      };
    }
    if (object.mode === "oidc") {
      const tokens = object.tokens;
      if (
        typeof object.apiBaseUrl !== "string" ||
        typeof object.issuer !== "string" ||
        typeof object.clientId !== "string" ||
        typeof object.resource !== "string" ||
        typeof object.scope !== "string" ||
        !object.apiBaseUrl ||
        !object.issuer ||
        !object.clientId ||
        !tokens ||
        typeof tokens !== "object" ||
        Array.isArray(tokens)
      ) {
        return null;
      }
      const tokenObject = tokens as Record<string, unknown>;
      if (
        typeof tokenObject.access_token !== "string" ||
        typeof tokenObject.expires_at !== "number"
      ) {
        return null;
      }
      return {
        mode: "oidc",
        apiBaseUrl: trimBaseUrl(object.apiBaseUrl),
        issuer: trimBaseUrl(object.issuer),
        clientId: object.clientId,
        resource: object.resource,
        scope: object.scope,
        ...(typeof object.sessionId === "string" && object.sessionId
          ? { sessionId: object.sessionId }
          : {}),
        ...(typeof object.userId === "string" && object.userId ? { userId: object.userId } : {}),
        ...(object.refreshTokenUnknown === true ? { refreshTokenUnknown: true } : {}),
        ...(typeof object.reauthRedirectUri === "string" && object.reauthRedirectUri.trim()
          ? { reauthRedirectUri: object.reauthRedirectUri.trim() }
          : {}),
        tokens: {
          access_token: tokenObject.access_token,
          refresh_token:
            typeof tokenObject.refresh_token === "string" &&
            tokenObject.refresh_token
              ? tokenObject.refresh_token
              : null,
          expires_at: tokenObject.expires_at,
          token_type:
            typeof tokenObject.token_type === "string" ? tokenObject.token_type : "Bearer",
        },
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 保存済みの認証情報が、更新・削除の対象にしているセッションと同じものかを確かめる。
 * トークン更新中のアクセストークンや期限だけの違いは許すが、別アカウント・別接続・
 * ローテーション後の別セッションへの書き戻しは許さない。
 */
function sameAuthBase(saved: StoredAuth, expected: StoredAuth): boolean {
  if (saved.mode !== expected.mode) return false;
  if (trimBaseUrl(saved.apiBaseUrl) !== trimBaseUrl(expected.apiBaseUrl)) return false;
  if (saved.mode === "dev" && expected.mode === "dev") {
    return saved.devUserId === expected.devUserId;
  }
  if (saved.mode !== "oidc" || expected.mode !== "oidc") return false;
  if (
    trimBaseUrl(saved.issuer) !== trimBaseUrl(expected.issuer) ||
    saved.clientId.trim() !== expected.clientId.trim() ||
    saved.resource.trim() !== expected.resource.trim() ||
    saved.scope.trim() !== expected.scope.trim()
  ) {
    return false;
  }
  return saved.userId === expected.userId;
}

export function sameAuthSession(saved: StoredAuth, expected: StoredAuth): boolean {
  if (!sameAuthBase(saved, expected)) return false;
  if (saved.mode !== "oidc" || expected.mode !== "oidc") return true;
  if (saved.tokens.refresh_token || expected.tokens.refresh_token) {
    return saved.tokens.refresh_token === expected.tokens.refresh_token;
  }
  return saved.tokens.access_token === expected.tokens.access_token;
}

/**
 * ログアウトの削除対象を判定する。同じログインセッションなら、直前にローテーションされた
 * トークンでも削除する。別アカウント・別セッションは削除しない。
 */
export function sameAuthForRemoval(saved: StoredAuth, expected: StoredAuth): boolean {
  if (!sameAuthBase(saved, expected)) return false;
  if (saved.mode !== "oidc" || expected.mode !== "oidc") return true;
  if (saved.sessionId || expected.sessionId) return saved.sessionId === expected.sessionId;
  return sameAuthSession(saved, expected);
}

/**
 * メモリー上の認証情報が同じログインセッションのものかを確かめる。
 * トークン更新で変わるアクセストークン・期限・ローテーション後の refresh_token は無視し、
 * 別アカウントへの切替やログアウト後の再ログインを検出する。
 */
export function sameAuthIdentity(saved: StoredAuth, expected: StoredAuth): boolean {
  if (saved.sessionId || expected.sessionId) {
    return saved.sessionId === expected.sessionId;
  }
  if (saved.mode !== expected.mode) return false;
  if (trimBaseUrl(saved.apiBaseUrl) !== trimBaseUrl(expected.apiBaseUrl)) return false;
  if (saved.mode === "dev" && expected.mode === "dev") {
    return saved.devUserId === expected.devUserId;
  }
  if (saved.mode !== "oidc" || expected.mode !== "oidc") return false;
  return (
    trimBaseUrl(saved.issuer) === trimBaseUrl(expected.issuer) &&
    saved.clientId.trim() === expected.clientId.trim() &&
    saved.resource.trim() === expected.resource.trim() &&
    saved.scope.trim() === expected.scope.trim() &&
    saved.userId === expected.userId
  );
}
