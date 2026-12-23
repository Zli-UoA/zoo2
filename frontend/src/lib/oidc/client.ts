import {
  authWorkerStore,
  readActiveSession,
  writeActiveSession,
  type ActiveAuthSession,
} from "./auth-worker-store";
import {
  notifyActiveSessionChanged,
  withActiveSessionLock,
  withSessionLock,
} from "./browser-auth-state";
import { AUTH_WORKER_IDLE_MS } from "./auth-worker-state";
import { requestAuthWorker, supportsBrowserRefresh } from "./auth-worker-client";
import type { AuthWorkerRequest, AuthWorkerResult } from "./auth-worker-protocol";
import { decodeJwtPayload, audienceIncludes, issuerMatches } from "./jwt";
import {
  notifyAuthSessionEnded,
  notifyAuthSessionLogoutBlocked,
  notifyAuthSessionReauthorizationStarted,
} from "../auth";
import {
  type AuthStorage,
  clearLoggedOut,
  clearPending,
  isLoggedOut,
  markLoggedOut,
  savePending,
  takePendingForState,
} from "./pending";
import { createChallenge, createNonce, createState, createVerifier } from "./pkce";
import { clearStoredSession, readStoredSession, writeStoredSession } from "./stored-session";

export type OidcFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * アクセストークンの期限が近づいたときに再認可を始めるフック。
 * 引数はリダイレクト後に戻る現在のパス（クエリ・フラグメントを含む）。
 */
export type ReauthorizeHandler = (returnTo: string) => void;

/** 既定のコールバックパス。`VITE_OIDC_REDIRECT_URI` で差し替え可能。 */
export const DEFAULT_CALLBACK_PATH = "/auth/callback";

export const DEFAULT_OIDC_SCOPE = "openid profile";

/** 期限切れ前に更新を始める余裕。ロングポーリング中の Shape もここで切れ目なく更新される。 */
const REFRESH_SKEW_MS = 60_000;
const SHARED_REAUTHORIZATION_WAIT_MS = 30_000;

const DISCOVERY_TIMEOUT_MS = 10_000;
const TOKEN_TIMEOUT_MS = 10_000;
const TAB_ONLY_SESSION_KEY = "zoo.oidc.tabOnly";

function persistenceUnavailable(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    [
      "AbortError",
      "InvalidStateError",
      "NotAllowedError",
      "QuotaExceededError",
      "SecurityError",
      "TimeoutError",
      "UnknownError",
    ].includes(error.name)
  );
}

export class OidcError extends Error {
  readonly code: string;
  readonly source: "client" | "provider";
  readonly reason: string;
  readonly status?: number;

  constructor(
    code: string,
    message: string,
    options: {
      source?: "client" | "provider";
      reason?: string;
      status?: number;
    } = {},
  ) {
    super(message);
    this.name = "OidcError";
    this.code = code;
    this.source = options.source ?? "client";
    this.reason = options.reason ?? code;
    this.status = options.status;
  }
}

export interface OidcEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string | null;
}

/** 直前の再認証の認可リクエスト。verifier と nonce は呼び出し側のメモリーにだけ置く。 */
export interface ReauthRequest {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
}

interface CallbackResult {
  returnTo: string;
  reusedViewer?: boolean;
}

export interface OidcTokens {
  accessToken: string;
  refreshToken: string | null;
  /** タブ複製・再読み込みで共有する更新セッション。 */
  refreshSessionId?: string;
  idToken: string | null;
  refreshOutcomeUnknown?: boolean;
  viewer?: { apiBaseUrl: string; id: string };
  offlineViewerRecord?: string;
  /** epoch ミリ秒。 */
  expiresAt: number;
}

export interface OidcEnvironment {
  origin: string;
  href: string;
  assign(url: string): void;
  replaceUrl(url: string): void;
  storage: AuthStorage;
  fetch: OidcFetch;
  now(): number;
  isOnline?(): boolean;
  supportsRefresh?(): boolean;
  persistentSession?: boolean;
  /** ブラウザーでは更新を共有ワーカーへ委譲する。テスト環境は直接交換も可能。 */
  authWorker?(request: AuthWorkerRequest): Promise<AuthWorkerResult | null>;
}

export interface OidcClientOptions {
  issuer: string;
  clientId: string;
  redirectUri?: string | null;
  scope?: string;
  /** RFC 8707 の resource。設定すると authorize と token 要求に含める。 */
  resource?: string | null;
  postLogoutRedirectUri?: string | null;
  environment?: OidcEnvironment;
}

/**
 * ブラウザ実装の実行環境。AuthGate の effect（ブラウザのみ）から生成する。
 * `window` を直接読むため、SSR / テストでは呼ばない。
 */
export function createBrowserEnvironment(): OidcEnvironment {
  return {
    get origin() {
      return window.location.origin;
    },
    get href() {
      return window.location.href;
    },
    assign: (url) => window.location.assign(url),
    replaceUrl: (url) => window.history.replaceState(null, "", url),
    storage: window.sessionStorage,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    isOnline: () => navigator.onLine,
    authWorker: requestAuthWorker,
    supportsRefresh: supportsBrowserRefresh,
    persistentSession: supportsBrowserRefresh(),
  };
}

const RETURN_TO_BASE = "http://localhost";

/**
 * 復帰先は同一オリジンの相対パスだけを許可する（オープンリダイレクト防止）。
 * ダミー origin で解決して origin / pathname を検証し、`//host` や
 * `/\host`（URL パーサはスキーム相対として扱う）も弾く。
 * コールバック自身に戻すとループするためルートへ倒す。
 */
export function sanitizeReturnTo(
  value: string | null | undefined,
  callbackPath: string = DEFAULT_CALLBACK_PATH,
): string {
  if (!value || !value.startsWith("/") || value.includes("\\")) {
    return "/";
  }
  let resolved: URL;
  try {
    resolved = new URL(value, RETURN_TO_BASE);
  } catch {
    return "/";
  }
  if (resolved.origin !== RETURN_TO_BASE) {
    return "/";
  }
  const normalize = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
  if (normalize(resolved.pathname) === normalize(callbackPath)) {
    return "/";
  }
  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

interface TokenResponse {
  error?: unknown;
  error_description?: unknown;
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  expires_in?: unknown;
}

/**
 * OIDC Authorization Code + PKCE (S256) の最小クライアント。
 *
 * 依存を足さず、必要な範囲だけを実装する。署名検証は Rust の責務で、ここでは
 * state / nonce / iss / aud / exp による取り違え検知だけを行う。トークンは
 * タブ内の sessionStorage にセッションを保持し、再読み込み時に復元する。
 */
export class OidcClient {
  private readonly environment: OidcEnvironment;
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly configuredRedirectUri: string | null;
  private readonly configuredPostLogoutRedirectUri: string | null;
  readonly scope: string;
  private readonly resource: string | null;

  private endpoints: OidcEndpoints | null = null;
  private discoveryPromise: Promise<OidcEndpoints> | null = null;
  private tokens: OidcTokens | null = null;
  /** One-use, memory-only hint for a logout whose durable cleanup must be retried. */
  private pendingLogoutOperation: {
    generation: number;
    idTokenHint: string | null;
    refreshSessionId?: string;
  } | null = null;
  private refreshPromise: Promise<OidcTokens> | null = null;
  private loginPreparation: object | null = null;
  private callbackRequest: { url: string; promise: Promise<CallbackResult> } | null = null;
  /** login/logout と進行中の refresh/callback の競合を検知する認証操作世代。 */
  private generation = 0;
  private reauthorizeHandler: ReauthorizeHandler | null = null;
  private reauthorizeRequested = false;
  private readonly sessionBinding: string;
  private activeRevision: string | null = null;
  private activeSubject: string | undefined;
  private sharedLoginDeadline: number | null = null;
  private tabOnly = false;
  private persistentSessionInitialized = false;
  private persistentSessionId: string | null = null;
  private sharedLoggedOut = false;
  private persistentReset: Promise<void> | null = null;

  get usesPersistentSession(): boolean {
    return this.environment.persistentSession === true;
  }

  get isPersistedLogout(): boolean {
    return this.sharedLoggedOut;
  }

  get isPersistedLogoutPending(): boolean {
    return this.usesPersistentSession && !this.tabOnly && isLoggedOut(this.environment.storage);
  }

  private async readPersistentTokens(pointer: ActiveAuthSession): Promise<OidcTokens | null> {
    const sessionId = pointer.id;
    if (pointer.binding !== this.sessionBinding || !sessionId) return null;
    let saved = await authWorkerStore.get(sessionId);
    if (saved?.state === "pending") {
      saved = await withSessionLock(sessionId, () => authWorkerStore.get(sessionId));
    }
    const now = this.environment.now();
    if (
      !saved?.body ||
      saved.state === "ended" ||
      (saved.lastUsedAt ?? 0) <= now - AUTH_WORKER_IDLE_MS ||
      (!saved.body.refresh_token && (saved.expiresAt ?? 0) <= now)
    ) {
      return null;
    }
    return {
      accessToken: saved.body.access_token,
      refreshToken: saved.state === "ready" ? saved.body.refresh_token || null : null,
      refreshOutcomeUnknown: saved.state === "pending",
      refreshSessionId: sessionId,
      idToken: typeof saved.body.id_token === "string" ? saved.body.id_token : null,
      expiresAt: saved.expiresAt!,
      viewer: pointer.viewer,
      offlineViewerRecord: pointer.offlineViewerRecord,
    };
  }

  private applyActiveSession(pointer: ActiveAuthSession, tokens: OidcTokens | null): void {
    this.activeRevision = pointer.revision;
    this.activeSubject = pointer.subject;
    this.persistentSessionId = pointer.id ?? null;
    this.sharedLoggedOut = pointer.loggedOut === true;
    this.sharedLoginDeadline = null;
    this.reauthorizeRequested = false;
    this.tokens = tokens;
    clearStoredSession(this.environment.storage);
  }

  async restoreSession(): Promise<void> {
    if (!this.environment.persistentSession) return;
    const generation = this.generation;
    if (this.environment.storage.getItem(TAB_ONLY_SESSION_KEY) === "1") {
      this.tabOnly = true;
      this.sharedLoggedOut = isLoggedOut(this.environment.storage);
      return;
    }
    if (isLoggedOut(this.environment.storage)) {
      this.persistentSessionInitialized = true;
      this.sharedLoggedOut = true;
      this.tokens = null;
      // A failed logout remains authoritative in this tab across reloads.
      try {
        await this.endPersistentSession(undefined, true, generation);
        if (generation === this.generation) this.clearPersistentLogoutIntent();
      } catch {
        // Keep the tab marker so AuthGate can retry the durable logout.
      }
      return;
    }
    let pointer: ActiveAuthSession | undefined;
    try {
      pointer = await readActiveSession();
    } catch (error) {
      if (!persistenceUnavailable(error)) throw error;
      // A new authorization may proceed in this tab, but never restore legacy credentials
      // when we cannot read the shared logout and account state.
      if (generation === this.generation) this.tokens = null;
      return;
    }
    if (generation !== this.generation) return;
    this.persistentSessionInitialized = true;
    if (!pointer) {
      if (this.tokens) {
        // A pre-upgrade tab may already have rotated its token. Preserve its existing row.
        await this.installPersistentSession(this.tokens, null, true);
        if ((await readActiveSession())?.id) await this.restoreSession();
      }
      return;
    }
    const tokens = await this.readPersistentTokens(pointer);
    const current = await readActiveSession();
    if (generation !== this.generation) return;
    if (current?.revision !== pointer.revision) return this.restoreSession();
    this.applyActiveSession(pointer, tokens);
    if (!tokens && pointer.id && pointer.binding === this.sessionBinding) {
      await this.endPersistentSession(pointer.revision, false);
      if (generation === this.generation && (await readActiveSession())?.id) {
        await this.restoreSession();
      }
    }
  }

  async checkActiveSession(): Promise<void> {
    if (this.tabOnly || !this.persistentSessionInitialized || isLoggedOut(this.environment.storage))
      return;
    const revision = this.activeRevision;
    const pointer = await readActiveSession();
    if (revision !== this.activeRevision || (pointer?.revision ?? null) === revision) return;
    const sameSubject =
      this.activeSubject !== undefined &&
      this.activeSubject === pointer?.subject &&
      this.sessionBinding === pointer.binding;
    if (pointer && sameSubject && !pointer.loggedOut) {
      const tokens = await this.readPersistentTokens(pointer);
      const current = await readActiveSession();
      if (revision !== this.activeRevision || current?.revision !== pointer.revision) return;
      // Preserve the viewer and unsaved UI while another tab reauthorizes.
      this.generation += 1;
      this.refreshPromise = null;
      if (tokens) {
        this.applyActiveSession(pointer, tokens);
      } else {
        this.activeRevision = pointer.revision;
        this.sharedLoginDeadline =
          (pointer.reauthorizeAt ?? this.environment.now()) + SHARED_REAUTHORIZATION_WAIT_MS;
      }
      return;
    }
    this.activeRevision = pointer?.revision ?? null;
    this.activeSubject = undefined;
    this.persistentSessionId = null;
    this.sharedLoginDeadline = null;
    this.sharedLoggedOut = pointer?.loggedOut === true;
    this.clearSession(this.sharedLoggedOut ? "logout" : "reset");
    if (!this.sharedLoggedOut) this.environment.assign(this.currentReturnTo());
  }

  private async installPersistentSession(
    tokens: OidcTokens,
    expected: string | null,
    migrate = false,
  ) {
    const id = tokens.refreshSessionId ?? createState();
    const generation = this.generation;
    const subject = tokens.idToken ? decodeJwtPayload(tokens.idToken)?.sub : undefined;
    const tokenEndpoint = migrate ? "" : (await this.discover()).tokenEndpoint;
    const installed = await withActiveSessionLock(async () => {
      const previous = await readActiveSession();
      if ((previous?.revision ?? null) !== expected) {
        this.sharedLoggedOut = previous?.loggedOut === true;
        return false;
      }
      const replacedId = previous?.id;
      const sameSubject =
        typeof subject === "string" &&
        previous?.subject === subject &&
        previous.binding === this.sessionBinding;
      if (sameSubject) {
        tokens.viewer ??= previous.viewer;
        tokens.offlineViewerRecord ??= previous.offlineViewerRecord;
      }
      await withSessionLock(replacedId ?? id, async () => {
        const prior = migrate ? await authWorkerStore.get(id) : undefined;
        this.assertSessionGeneration(generation);
        await writeActiveSession(
          {
            revision: id,
            id,
            binding: this.sessionBinding,
            subject: typeof subject === "string" ? subject : undefined,
            viewer: tokens.viewer,
            offlineViewerRecord: tokens.offlineViewerRecord,
          },
          prior
            ? undefined
            : {
                binding: migrate
                  ? ""
                  : JSON.stringify([this.issuer, tokenEndpoint, this.clientId, this.resource]),
                state: "ready",
                body: {
                  access_token: tokens.accessToken,
                  refresh_token: tokens.refreshToken ?? "",
                  expires_in: Math.max(0, (tokens.expiresAt - this.environment.now()) / 1000),
                  id_token: tokens.idToken,
                },
                expiresAt: tokens.expiresAt,
                lastUsedAt: this.environment.now(),
              },
          replacedId,
        );
        this.activeRevision = id;
        this.activeSubject = typeof subject === "string" ? subject : undefined;
        this.sharedLoginDeadline = null;
        this.persistentSessionInitialized = true;
        this.persistentSessionId = id;
        this.sharedLoggedOut = false;
      });
      return true;
    });
    if (installed) {
      notifyActiveSessionChanged();
      clearStoredSession(this.environment.storage);
      this.environment.storage.removeItem(TAB_ONLY_SESSION_KEY);
      this.tabOnly = false;
      tokens.refreshSessionId = id;
    }
    return installed;
  }

  private async endPersistentSession(
    expected: string | null | undefined,
    loggedOut: boolean,
    generation?: number,
  ): Promise<void> {
    await withActiveSessionLock(async () => {
      const current = await readActiveSession();
      if (expected !== undefined && (current?.revision ?? null) !== expected) return;
      const revision = createState();
      const id = current?.id;
      const commit = () => {
        if (generation !== undefined) this.assertSessionGeneration(generation);
        return writeActiveSession(
          loggedOut
            ? { revision, loggedOut }
            : { ...current, revision, id: undefined, reauthorizeAt: this.environment.now() },
          undefined,
          id,
        );
      };
      if (id) await withSessionLock(id, commit);
      else await commit();
      this.activeRevision = revision;
      this.persistentSessionId = null;
      this.sharedLoginDeadline = null;
      this.sharedLoggedOut = loggedOut;
      if (loggedOut) this.activeSubject = undefined;
      notifyActiveSessionChanged();
    });
  }

  private clearPersistentLogoutIntent(): void {
    this.environment.storage.removeItem(TAB_ONLY_SESSION_KEY);
    this.tabOnly = false;
    clearLoggedOut(this.environment.storage);
  }

  private async savePersistentViewer(): Promise<void> {
    const tokens = this.tokens;
    if (!tokens || !this.persistentSessionId) return;
    const id = this.persistentSessionId;
    await withActiveSessionLock(async () => {
      const pointer = await readActiveSession();
      if (pointer?.id !== id) return;
      await writeActiveSession({
        ...pointer,
        viewer: tokens.viewer,
        offlineViewerRecord: tokens.offlineViewerRecord,
      });
    });
  }

  constructor(options: OidcClientOptions) {
    this.environment = options.environment ?? createBrowserEnvironment();
    this.issuer = options.issuer;
    this.clientId = options.clientId;
    this.configuredRedirectUri = options.redirectUri ?? null;
    this.configuredPostLogoutRedirectUri = options.postLogoutRedirectUri ?? null;
    this.scope = options.scope?.trim() || DEFAULT_OIDC_SCOPE;
    this.resource = options.resource?.trim() || null;
    this.sessionBinding = JSON.stringify({
      issuer: this.issuer,
      clientId: this.clientId,
      redirectUri: this.redirectUri,
      scope: this.scope,
      resource: this.resource,
    });
    this.tokens = readStoredSession(
      this.environment.storage,
      this.sessionBinding,
      this.environment.now(),
    );
    if (this.tokens?.refreshToken && this.environment.supportsRefresh?.() === false) {
      this.tokens = { ...this.tokens, refreshToken: null };
      writeStoredSession(this.environment.storage, this.sessionBinding, this.tokens);
    }
  }

  get redirectUri(): string {
    return (
      this.configuredRedirectUri ??
      new URL(DEFAULT_CALLBACK_PATH, this.environment.origin).toString()
    );
  }

  get postLogoutRedirectUri(): string {
    return this.configuredPostLogoutRedirectUri ?? new URL("/", this.environment.origin).toString();
  }

  get hasSession(): boolean {
    return this.tokens !== null;
  }

  getSavedViewer(apiBaseUrl: string): string | null {
    const viewer = this.tokens?.viewer;
    return viewer?.apiBaseUrl === apiBaseUrl && typeof viewer.id === "string" && viewer.id
      ? viewer.id
      : null;
  }

  saveViewer(apiBaseUrl: string, id: string): void {
    if (!this.tokens) return;
    this.tokens.viewer = { apiBaseUrl, id };
    if (this.environment.persistentSession && !this.tabOnly)
      void this.savePersistentViewer().catch(() => {});
    else writeStoredSession(this.environment.storage, this.sessionBinding, this.tokens);
  }

  get offlineViewerRecord(): string | undefined {
    return typeof this.tokens?.offlineViewerRecord === "string"
      ? this.tokens.offlineViewerRecord
      : undefined;
  }

  async saveOfflineViewerRecord(record: string): Promise<void> {
    if (!this.tokens) return;
    this.tokens.offlineViewerRecord = record;
    if (this.environment.persistentSession && !this.tabOnly)
      await this.savePersistentViewer().catch(() => {});
    else writeStoredSession(this.environment.storage, this.sessionBinding, this.tokens);
  }

  /**
   * 期限接近時の再認可フックを登録する。AuthGate が authorize リダイレクトを
   * 実装し、未登録なら従来どおり null を返して 401 起点の再ログインに委ねる。
   */
  setReauthorizeHandler(handler: ReauthorizeHandler | null): void {
    this.reauthorizeHandler = handler;
    if (!handler) {
      this.reauthorizeRequested = false;
    }
  }

  private currentReturnTo(): string {
    try {
      const url = new URL(this.environment.href);
      return `${url.pathname}${url.search}${url.hash}`;
    } catch {
      return "/";
    }
  }

  /** 期限が近いとき、同時呼び出しを 1 回の再認可にまとめる。 */
  private requestReauthorization(): void {
    if (this.reauthorizeRequested || !this.reauthorizeHandler) {
      return;
    }
    this.reauthorizeRequested = true;
    notifyAuthSessionReauthorizationStarted();
    this.reauthorizeHandler(this.currentReturnTo());
  }

  /** RFC 8707 の resource を要求に付ける。未設定なら何もしない。 */
  private addResource(params: URLSearchParams): void {
    if (this.resource) {
      params.set("resource", this.resource);
    }
  }

  /** 現在の URL（または指定 URL）がコールバックかどうか。 */
  isCallbackUrl(url: string = this.environment.href): boolean {
    let current: URL;
    let callback: URL;
    try {
      current = new URL(url);
      callback = new URL(this.redirectUri);
    } catch {
      return false;
    }
    if (current.origin !== callback.origin || current.pathname !== callback.pathname) {
      return false;
    }
    return current.searchParams.has("code") || current.searchParams.has("error");
  }

  /** OpenID Discovery。結果はメモリにキャッシュし、失敗時は次回リトライさせる。 */
  async discover(): Promise<OidcEndpoints> {
    if (this.endpoints) {
      return this.endpoints;
    }
    this.discoveryPromise ??= this.fetchDiscovery().finally(() => {
      this.discoveryPromise = null;
    });
    return this.discoveryPromise;
  }

  private async fetchDiscovery(): Promise<OidcEndpoints> {
    const discoveryUrl = new URL(
      `${this.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    ).toString();
    const response = await this.environment.fetch(discoveryUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new OidcError(
        "discovery_failed",
        `OpenID Discovery が ${response.status} を返しました`,
        { status: response.status },
      );
    }
    const body = (await response.json()) as Record<string, unknown>;
    if (!issuerMatches(typeof body.issuer === "string" ? body.issuer : undefined, this.issuer)) {
      throw new OidcError("issuer_mismatch", "Discovery の issuer が設定と一致しません");
    }
    const authorizationEndpoint = body.authorization_endpoint;
    const tokenEndpoint = body.token_endpoint;
    if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") {
      throw new OidcError("invalid_discovery", "Discovery に必須エンドポイントがありません");
    }
    const endpoints: OidcEndpoints = {
      issuer: String(body.issuer),
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint:
        typeof body.end_session_endpoint === "string" ? body.end_session_endpoint : null,
    };
    this.endpoints = endpoints;
    return endpoints;
  }

  /** authorize エンドポイントへリダイレクトする。戻り値はテスト用の URL。 */
  async login(returnTo?: string): Promise<string> {
    const preparation = {};
    this.loginPreparation = preparation;
    try {
      return await this.performLogin(returnTo);
    } finally {
      if (this.loginPreparation === preparation) this.loginPreparation = null;
    }
  }

  private async performLogin(returnTo?: string): Promise<string> {
    // A login supersedes any older login/logout navigation and invalidates
    // refresh or callback work started by the previous auth operation.
    this.discardPendingLogoutOperation();
    const generation = ++this.generation;
    // An in-flight refresh may already have consumed its rotating token.
    // Never send that token a second time after superseding the refresh.
    if (this.refreshPromise && this.tokens) {
      this.tokens = { ...this.tokens, refreshToken: null };
    }
    this.refreshPromise = null;
    this.callbackRequest = null;
    const reset = this.persistentReset;
    if (reset) {
      try {
        await reset;
      } finally {
        if (this.persistentReset === reset) this.persistentReset = null;
      }
    }
    this.assertSessionGeneration(generation);
    let activeRevision: string | null | undefined;
    let tabOnly = false;
    if (this.environment.persistentSession) {
      try {
        activeRevision = (await readActiveSession())?.revision ?? null;
      } catch (error) {
        if (!persistenceUnavailable(error) || this.isPersistedLogoutPending) throw error;
        tabOnly = true;
      }
    }
    const pending = {
      state: createState(),
      nonce: createNonce(),
      verifier: createVerifier(),
      returnTo: sanitizeReturnTo(returnTo, new URL(this.redirectUri).pathname),
      createdAt: this.environment.now(),
      activeRevision,
      ...(tabOnly ? { tabOnly } : {}),
    };
    let endpoints: OidcEndpoints;
    try {
      endpoints = await this.discover();
    } catch (cause) {
      if (this.generation !== generation) {
        throw new OidcError("session_reset", "セッションが破棄されました");
      }
      throw cause;
    }
    this.assertSessionGeneration(generation);
    let challenge: string;
    try {
      challenge = await createChallenge(pending.verifier);
    } catch (cause) {
      if (this.generation !== generation) {
        throw new OidcError("session_reset", "セッションが破棄されました");
      }
      throw cause;
    }
    this.assertSessionGeneration(generation);
    savePending(this.environment.storage, pending);
    // Keep the logout marker until an explicit login has replaced the old pending
    // request, so a stale callback cannot revive the previous session.
    if (isLoggedOut(this.environment.storage)) {
      if (!clearStoredSession(this.environment.storage)) {
        throw new OidcError("session_reset", "保存されたセッションを削除できません");
      }
      clearLoggedOut(this.environment.storage);
    }

    const url = new URL(endpoints.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("scope", this.scope);
    this.addResource(url.searchParams);
    url.searchParams.set("state", pending.state);
    url.searchParams.set("nonce", pending.nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");

    const href = url.toString();
    this.assertSessionGeneration(generation);
    this.environment.assign(href);
    return href;
  }

  /** Discard an authorization attempt when its page is restored from bfcache. */
  cancelPendingLogin(): void {
    this.loginPreparation = null;
    this.generation += 1;
    this.reauthorizeRequested = false;
  }

  private assertSessionGeneration(generation: number): void {
    if (this.generation !== generation) {
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
  }

  /**
   * 直前の再認証（`max_age=0`）の認可リクエストを作る（docs/e2ee.md の「クロス署名」の【決定】。#360）。
   *
   * 今のページを離れずに、別のウィンドウで開く。PKCE の verifier と nonce は戻り値（呼び出し側の
   * メモリー）にだけ置き、セッションストレージにもウィンドウにも渡さない。
   */
  async createReauthRequest(redirectUri: string): Promise<ReauthRequest> {
    const endpoints = await this.discover();
    const request = {
      state: createState(),
      nonce: createNonce(),
      verifier: createVerifier(),
      redirectUri,
    };
    const url = new URL(endpoints.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", this.scope);
    this.addResource(url.searchParams);
    url.searchParams.set("state", request.state);
    url.searchParams.set("nonce", request.nonce);
    url.searchParams.set("code_challenge", await createChallenge(request.verifier));
    url.searchParams.set("code_challenge_method", "S256");
    // 既存の AuthZ のセッションがあっても、必ずログインし直させる（AuthZ#102 の E2E で確認済み）。
    url.searchParams.set("max_age", "0");
    return { ...request, url: url.toString() };
  }

  /**
   * 再認証の認可コードを ID トークンに換える。今のセッション（アクセストークン）は変えない。
   * ID トークンは `X-Zoo-Reauth` に入れ、サーバーが `authenticated_at` などを確かめる。
   */
  async exchangeReauthCode(request: ReauthRequest, code: string): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: request.redirectUri,
      client_id: this.clientId,
      code_verifier: request.verifier,
    });
    this.addResource(body);
    const tokens = this.parseTokens(await this.requestToken(body), request.nonce, {
      refreshToken: null,
      idToken: null,
    });
    if (!tokens.idToken) {
      throw new OidcError("invalid_id_token", "id_token がありません");
    }
    return tokens.idToken;
  }

  /**
   * コールバックを処理する。成功時はセッションを保存し復帰先を返す。
   * URL の書き換え（履歴からの除去）は呼び出し側が行う。
   *
   * pending は使い捨てなので、同じコールバック URL の再処理は進行中の結果を
   * 共有する（React StrictMode の effect 二重実行や再マウントで state を
   * 二重消費しないため）。
   */
  handleCallback(url: string = this.environment.href): Promise<CallbackResult> {
    if (this.pendingLogoutOperation) {
      return Promise.reject(new OidcError("session_reset", "ログアウトの完了処理中です"));
    }
    if (this.callbackRequest?.url === url) {
      return this.callbackRequest.promise;
    }
    const promise = this.performCallback(url);
    this.callbackRequest = { url, promise };
    return promise;
  }

  private async performCallback(url: string): Promise<CallbackResult> {
    const generation = this.generation;
    let loggedOut: boolean;
    try {
      loggedOut = isLoggedOut(this.environment.storage);
    } catch {
      // Fail closed if we cannot validate the logout marker.
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
    if (loggedOut) {
      try {
        clearPending(this.environment.storage);
      } catch {
        // The logout marker still rejects this callback.
      }
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
    const current = new URL(url);
    const params = current.searchParams;
    const error = params.get("error");
    if (error) {
      const state = params.get("state");
      const pending = state
        ? takePendingForState(this.environment.storage, state, this.environment.now())
        : null;
      if (pending?.kind === "state_mismatch") {
        throw new OidcError("state_mismatch", "state が一致しません");
      }
      if (pending?.kind !== "taken") {
        // 保留中の認可リクエストと結び付かない error は、リンクで渡された文字列かもしれない。
        // プロバイダーの文字列は表示せず、固定の文面にする。
        throw new OidcError("authorization_failed", "認可に失敗しました", {
          source: "client",
          reason: "authorization_failed",
        });
      }
      const description = params.get("error_description");
      throw new OidcError(error, description ?? `認可エラー: ${error}`, {
        source: description !== null ? "provider" : "client",
        reason: "authorization_failed",
      });
    }
    const code = params.get("code");
    const state = params.get("state");
    if (!code || !state) {
      throw new OidcError("invalid_callback", "コールバックに code / state がありません");
    }
    const pendingResult = takePendingForState(
      this.environment.storage,
      state,
      this.environment.now(),
    );
    if (pendingResult.kind === "state_mismatch") {
      throw new OidcError("state_mismatch", "state が一致しません");
    }
    if (pendingResult.kind === "missing") {
      throw new OidcError(
        "missing_pending_request",
        "保存された認可リクエストが無いため state / nonce を検証できません",
      );
    }
    const pending = pendingResult.pending;

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      client_id: this.clientId,
      code_verifier: pending.verifier,
    });
    this.addResource(body);
    const responseBody = await this.requestToken(body);
    if (this.generation !== generation) {
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
    // nonce を検証できるよう、コード交換では ID トークンを必須にする。
    const tokens = this.parseTokens(responseBody, pending.nonce, {
      refreshToken: null,
      idToken: null,
    });
    if (this.generation !== generation) {
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
    const returnTo = sanitizeReturnTo(pending.returnTo, new URL(this.redirectUri).pathname);
    let tabOnly = pending.tabOnly === true;
    if (this.environment.persistentSession && !tabOnly) {
      try {
        if (!(await this.installPersistentSession(tokens, pending.activeRevision ?? null))) {
          await this.restoreSession();
          this.assertSessionGeneration(generation);
          if (!this.tokens) throw new OidcError("session_reset", "セッションが破棄されました");
          return { returnTo, reusedViewer: true };
        }
      } catch (error) {
        if (!persistenceUnavailable(error) || pending.activeRevision != null) throw error;
        tabOnly = true;
      }
      this.assertSessionGeneration(generation);
    }
    if (!this.environment.persistentSession || tabOnly) {
      if (tabOnly) {
        tokens.refreshToken = null;
        this.environment.storage.setItem(TAB_ONLY_SESSION_KEY, "1");
        this.tabOnly = true;
      }
      writeStoredSession(this.environment.storage, this.sessionBinding, tokens);
    }
    this.tokens = tokens;
    this.generation += 1;

    this.reauthorizeRequested = false;
    return { returnTo, ...(tokens.offlineViewerRecord ? { reusedViewer: true } : {}) };
  }

  /**
   * 有効なアクセストークンを返す。期限が近ければ単一の refresh で更新し、
   * refresh できない構成では再認可フックを呼んで期限前に authorize へ誘導する。
   *
   * 再認可を始めた時点でまだ期限内なら、遷移が始まるまでのリクエストに
   * 使えるようトークンを返す。期限を過ぎていればキャッシュを捨てて null を返す。
   */
  async isRejectedTokenCurrent(token: string | null): Promise<boolean> {
    if (this.environment.persistentSession) await this.checkActiveSession();
    if (this.sharedLoginDeadline !== null) return false;
    const tokens = this.tokens;
    if (!tokens || token !== tokens.accessToken) return false;
    if (!this.persistentSessionId) return true;
    const sessionId = this.persistentSessionId;
    const row = await withSessionLock(sessionId, () => authWorkerStore.get(sessionId));
    return tokens === this.tokens && (!row?.body || row.body.access_token === token);
  }

  async recoverUnauthorized(rejected: string | null): Promise<string | null> {
    if (this.environment.persistentSession) await this.checkActiveSession();
    this.assertSharedLoginReady();
    if (!this.tokens) return null;
    if (this.environment.isOnline?.() === false) {
      throw new OidcError("token_request_failed", "ネットワークに接続できません");
    }
    if (!rejected) return null;
    if (this.tokens.accessToken !== rejected && this.tokens.expiresAt > this.environment.now()) {
      return this.tokens.accessToken;
    }
    if (!this.tokens.refreshToken) return null;
    return this.getAccessToken(rejected);
  }

  private assertSharedLoginReady(): void {
    if (this.sharedLoginDeadline === null) return;
    if (
      this.environment.now() >= this.sharedLoginDeadline &&
      this.environment.isOnline?.() !== false
    ) {
      this.requestReauthorization();
    }
    throw new OidcError("session_reset", "別のタブでログインを更新しています");
  }

  async getAccessToken(rejected?: string): Promise<string | null> {
    if (this.environment.persistentSession) await this.checkActiveSession();
    this.assertSharedLoginReady();
    const tokens = this.tokens;
    if (!tokens) {
      return null;
    }
    const generation = this.generation;
    const remaining = tokens.expiresAt - this.environment.now();
    if (this.loginPreparation) return remaining > 0 ? tokens.accessToken : null;
    if (remaining > REFRESH_SKEW_MS && tokens.accessToken !== rejected) {
      return tokens.accessToken;
    }
    // 保存済み履歴を読んでいる間は認可・更新の通信を始めない。
    // 期限切れの情報も残し、再接続後に通常の更新・再認可へ進める。
    if (this.environment.isOnline?.() === false) {
      return remaining > 0 ? tokens.accessToken : null;
    }
    if (!tokens.refreshToken) {
      if (remaining > 0) {
        if (!tokens.refreshOutcomeUnknown) this.requestReauthorization();
        return tokens.accessToken;
      }
      if (this.generation === generation && this.tokens === tokens) {
        this.resetSession("expired");
        this.requestReauthorization();
      }

      return null;
    }
    // Discovery can be retried without risking reuse of a rotating refresh token.
    const { tokenEndpoint } = await this.discover();
    if (this.generation !== generation) return null;
    if (this.tokens !== tokens) return this.getAccessToken(rejected);
    try {
      const refreshed = await this.refreshTokens(tokenEndpoint, rejected);
      return refreshed.expiresAt > this.environment.now() ? refreshed.accessToken : null;
    } catch (error) {
      if (this.generation !== generation) return null;
      if (this.tokens !== tokens) return this.getAccessToken(rejected);
      const code =
        error instanceof OidcError ? error.code : error instanceof Error ? error.message : null;
      const expired = tokens.expiresAt <= this.environment.now();
      const ended =
        code === "invalid_grant" || code === "session_ended" || code === "session_mismatch";
      const uncertain = code === "refresh_outcome_unknown";
      if (ended || (uncertain && (expired || rejected !== undefined))) {
        this.resetSession("expired");
        this.requestReauthorization();
        return null;
      }
      if (!expired && rejected === undefined) {
        if (uncertain) {
          this.tokens = { ...tokens, refreshToken: null, refreshOutcomeUnknown: true };
        }
        return tokens.accessToken;
      }
      throw error;
    }
  }

  resetSession(reason: "reset" | "expired" = "reset"): void {
    if (this.environment.persistentSession && this.persistentSessionId) {
      // Removing the row invalidates the pointer. A concurrent login uses a different row.
      this.persistentReset = this.endPersistentSession(this.activeRevision, false);
      void this.persistentReset.catch(() => {});
    }
    this.clearSession(reason);
  }

  private clearSession(reason: "logout" | "reset" | "expired"): void {
    const refreshSessionId = this.tokens?.refreshSessionId;
    if (refreshSessionId && this.environment.authWorker && !this.environment.persistentSession) {
      // ローカル状態の破棄は同期で行い、保存先の資格情報も終了する。
      void this.environment
        .authWorker({ kind: "logout", sessionId: refreshSessionId })
        .catch(() => {
          // 保存先が一時的に使えなければ、次回Worker利用時の未使用行の掃除へ委ねる。
        });
    }
    this.loginPreparation = null;
    this.discardPendingLogoutOperation();
    this.generation += 1;
    this.tokens = null;
    clearStoredSession(this.environment.storage);
    this.refreshPromise = null;
    this.callbackRequest = null;

    this.reauthorizeRequested = false;
    notifyAuthSessionEnded(reason);
  }

  /**
   * refresh_token でアクセストークンを更新する。同時呼び出しは 1 回のリクエストに
   * 集約する（IdP によっては refresh token の再利用を検知するとセッションを失効させるため）。
   */
  private refreshTokens(tokenEndpoint: string, rejectedAccessToken?: string): Promise<OidcTokens> {
    if (!this.refreshPromise) {
      const refresh = this.performRefresh(tokenEndpoint, rejectedAccessToken);
      const shared = refresh.finally(() => {
        if (this.refreshPromise === shared) this.refreshPromise = null;
      });
      this.refreshPromise = shared;
    }
    return this.refreshPromise;
  }

  private async performRefresh(
    tokenEndpoint: string,
    rejectedAccessToken?: string,
  ): Promise<OidcTokens> {
    const current = this.tokens;
    const refreshToken = current?.refreshToken;
    if (!refreshToken) {
      throw new OidcError("no_refresh_token", "refresh_token がありません");
    }
    const generation = this.generation;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.clientId,
    });
    this.addResource(body);
    // ブラウザーではWorkerが更新途中の状態も保持する。直接交換するテスト環境は
    // 単回使用トークンを再送しないよう、先に保存情報を消す。
    if (!this.environment.authWorker) clearStoredSession(this.environment.storage);
    const responseBody = this.environment.authWorker
      ? await this.environment.authWorker({
          kind: "refresh",
          sessionId: current.refreshSessionId!,
          tokenEndpoint,
          issuer: this.issuer,
          clientId: this.clientId,
          resource: this.resource,
          refreshToken,
          rejectedAccessToken,
        })
      : await this.requestToken(body, tokenEndpoint).catch((error: unknown) => {
          if (error instanceof OidcError && error.code === "invalid_grant") throw error;
          throw new OidcError("refresh_outcome_unknown", "更新結果を確認できません");
        });
    if (!responseBody) throw new OidcError("invalid_token_response", "更新結果がありません");
    // refresh 応答に id_token が無い IdP でも、logout の id_token_hint 用に
    // 前回の値を引き継ぐ。
    const tokens = this.parseTokens(
      responseBody,
      null,
      {
        refreshToken,
        refreshSessionId: current?.refreshSessionId,
        idToken: current?.idToken ?? null,
      },
      this.environment.authWorker
        ? Number((responseBody as AuthWorkerResult).expiresAt)
        : undefined,
    );
    if (this.generation !== generation) {
      // 更新中にログアウト等でセッションが破棄された。新しいトークンは捨てる。
      throw new OidcError("session_reset", "セッションが破棄されました");
    }
    // Refresh rotates credentials within the same session. A code exchange starts
    // a new session and does not inherit this account's cache association.
    const viewer = this.tokens?.viewer;
    if (viewer) tokens.viewer = viewer;
    const offlineViewerRecord = this.offlineViewerRecord;
    if (offlineViewerRecord) tokens.offlineViewerRecord = offlineViewerRecord;
    this.tokens = tokens;
    if (!this.environment.persistentSession) {
      writeStoredSession(this.environment.storage, this.sessionBinding, tokens);
    }
    return tokens;
  }

  /**
   * ローカルのトークンと永続認証状態を無効化してから、IdP が RP-initiated
   * logout に対応していれば end_session_endpoint へ遷移する。永続状態を無効化
   * できない場合はページを離れず、AuthGate に再試行画面を出させる。
   */
  async logout(): Promise<void> {
    this.loginPreparation = null;
    const currentIdTokenHint = this.tokens?.idToken ?? null;
    const currentRefreshSessionId = this.tokens?.refreshSessionId;
    const generation = ++this.generation;
    const previousLogoutOperation = this.pendingLogoutOperation;
    const idTokenHint = previousLogoutOperation?.idTokenHint ?? currentIdTokenHint;
    if (previousLogoutOperation) previousLogoutOperation.idTokenHint = null;
    const logoutOperation = {
      generation,
      idTokenHint,
      refreshSessionId: previousLogoutOperation?.refreshSessionId ?? currentRefreshSessionId,
    };
    this.pendingLogoutOperation = logoutOperation;
    this.tokens = null;
    const storedSessionCleared = clearStoredSession(this.environment.storage);
    this.refreshPromise = null;
    this.callbackRequest = null;
    this.reauthorizeRequested = false;
    let pendingCleared = false;
    try {
      clearPending(this.environment.storage);
      pendingCleared = true;
    } catch {
      // A denied storage API must not keep the in-memory session active or skip logout events.
    }
    let logoutMarkerStored = false;
    try {
      markLoggedOut(this.environment.storage);
      logoutMarkerStored = true;
    } catch {
      // Keep logout in memory even when the persistent flag cannot be written.
    }
    const listenersInvalidated = notifyAuthSessionEnded("logout");
    let workerCleared = true;
    if (this.environment.persistentSession && !this.tabOnly) {
      try {
        await this.persistentReset?.catch(() => {});
        this.persistentReset = null;
        await this.endPersistentSession(undefined, true, generation);
        if (this.generation === generation) this.clearPersistentLogoutIntent();
      } catch {
        workerCleared = false;
      }
    } else if (!this.tabOnly && logoutOperation.refreshSessionId && this.environment.authWorker) {
      try {
        await this.environment.authWorker({
          kind: "logout",
          sessionId: logoutOperation.refreshSessionId,
        });
      } catch {
        workerCleared = false;
      }
    }
    if (this.generation !== generation || this.pendingLogoutOperation !== logoutOperation) {
      // reset/loginが先に進んでも、終了に失敗した旧セッションの資格情報は再度消す。
      // 新しい認証状態には旧世代の復旧通知を送らない。
      if (!workerCleared && logoutOperation.refreshSessionId && this.environment.authWorker) {
        await this.environment
          .authWorker({
            kind: "logout",
            sessionId: logoutOperation.refreshSessionId,
          })
          .catch(() => {
            // 再試行も失敗した行は、次回Worker利用時の未使用行の掃除へ委ねる。
          });
      }
      return;
    }
    if (
      !workerCleared ||
      !storedSessionCleared ||
      !pendingCleared ||
      !logoutMarkerStored ||
      !listenersInvalidated
    ) {
      // Navigating would discard the only memory protection while a stale callback
      // or private-note recovery snapshot may still be persisted. Keep the app in
      // its logged-out state and let the user retry cleanup after storage recovers.
      notifyAuthSessionLogoutBlocked();
      return;
    }

    const endpoints = await this.discover().catch(() => null);
    if (this.generation !== generation || this.pendingLogoutOperation !== logoutOperation) return;
    const idTokenHintForRedirect = logoutOperation.idTokenHint;
    logoutOperation.idTokenHint = null;
    this.pendingLogoutOperation = null;
    if (endpoints?.endSessionEndpoint) {
      const url = new URL(endpoints.endSessionEndpoint);
      url.searchParams.set("client_id", this.clientId);
      url.searchParams.set("post_logout_redirect_uri", this.postLogoutRedirectUri);
      url.searchParams.set("state", createState());
      if (idTokenHintForRedirect) {
        url.searchParams.set("id_token_hint", idTokenHintForRedirect);
      }
      this.environment.assign(url.toString());
      return;
    }
    this.environment.assign(this.postLogoutRedirectUri);
  }

  private discardPendingLogoutOperation(): void {
    if (this.pendingLogoutOperation) this.pendingLogoutOperation.idTokenHint = null;
    this.pendingLogoutOperation = null;
  }

  private async requestToken(
    body: URLSearchParams,
    tokenEndpoint?: string,
  ): Promise<TokenResponse> {
    const endpoint = tokenEndpoint ?? (await this.discover()).tokenEndpoint;
    const response = await this.environment.fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new OidcError("invalid_token_response", "トークン応答が JSON ではありません");
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new OidcError("invalid_token_response", "トークン応答の形式が不正です");
    }
    const parsedBody = parsed as TokenResponse;
    if (!response.ok) {
      const code = typeof parsedBody.error === "string" ? parsedBody.error : "token_request_failed";
      const description =
        typeof parsedBody.error_description === "string"
          ? parsedBody.error_description
          : `トークンエンドポイントが ${response.status} を返しました`;
      throw new OidcError(code, description, {
        source: typeof parsedBody.error_description === "string" ? "provider" : "client",
        reason: "token_request_failed",
        status: response.status,
      });
    }
    return parsedBody;
  }

  private parseTokens(
    body: TokenResponse,
    expectedNonce: string | null,
    previous: { refreshToken: string | null; refreshSessionId?: string; idToken: string | null },
    absoluteExpiresAt?: number,
  ): OidcTokens {
    if (absoluteExpiresAt !== undefined && !Number.isFinite(absoluteExpiresAt)) {
      throw new OidcError("invalid_token_response", "有効期限が不正です");
    }
    const accessToken = body.access_token;
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      throw new OidcError("invalid_token_response", "access_token がありません");
    }
    const idToken = typeof body.id_token === "string" ? body.id_token : null;
    if (!idToken && expectedNonce !== null) {
      // nonce を要求したコード交換で ID トークンが無い応答は受け付けない。
      throw new OidcError("invalid_id_token", "id_token がありません");
    }
    if (idToken) {
      this.validateIdToken(idToken, expectedNonce);
    }
    const expiresIn =
      typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
        ? body.expires_in
        : 300;
    const refreshToken =
      this.environment.supportsRefresh?.() === false
        ? null
        : typeof body.refresh_token === "string"
          ? body.refresh_token
          : previous.refreshToken;
    return {
      accessToken,
      refreshToken,
      ...(refreshToken ? { refreshSessionId: previous.refreshSessionId ?? createState() } : {}),
      idToken: idToken ?? previous.idToken,
      expiresAt: absoluteExpiresAt ?? this.environment.now() + expiresIn * 1000,
    };
  }

  private validateIdToken(idToken: string, expectedNonce: string | null): void {
    const payload = decodeJwtPayload(idToken);
    if (!payload) {
      throw new OidcError("invalid_id_token", "ID トークンをデコードできません");
    }
    if (!issuerMatches(payload.iss, this.issuer)) {
      throw new OidcError("id_token_issuer_mismatch", "ID トークンの iss が一致しません");
    }
    if (!audienceIncludes(payload.aud, this.clientId)) {
      throw new OidcError("id_token_audience_mismatch", "ID トークンの aud が一致しません");
    }
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= this.environment.now() - 60_000) {
      throw new OidcError("id_token_expired", "ID トークンが期限切れです");
    }
    if (expectedNonce !== null && payload.nonce !== expectedNonce) {
      throw new OidcError("nonce_mismatch", "ID トークンの nonce が一致しません");
    }
  }
}
