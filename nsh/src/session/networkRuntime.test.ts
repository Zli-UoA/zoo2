import { expect, test } from "nsh/test";
import type { Signal } from "nsh";
import { parseStoredAuth, type Discovery, type OidcStoredAuth, type StoredAuth } from "../auth";
import { initialCallState } from "../call";
import { cacheStorageKey } from "./contract";
import type { Phase } from "./contract";
import type { RefreshClaimResult } from "./loginAndPrefs";
import { createNetworkRuntime } from "./networkRuntime";
import { createSessionMutableState } from "./state";

function fakeSignal<T>(initial: T): Signal<T> {
  let current = initial;
  const accessor = (() => current) as Signal<T>;
  accessor.set = (next) => {
    current = next;
  };
  accessor.update = (update) => {
    current = update(current);
  };
  return accessor;
}

function oidc(accessToken: string, refreshToken: string): OidcStoredAuth {
  return {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: "client-1",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    userId: "u1",
    tokens: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: 1,
      token_type: "Bearer",
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
    async json() {
      return body;
    },
  } as Response;
}

const discovery: Discovery = {
  issuer: "https://account.zli.works/api/auth",
  authorizationEndpoint: null,
  tokenEndpoint: "https://account.zli.works/api/auth/token",
  deviceAuthorizationEndpoint: null,
  revocationEndpoint: null,
};

const discoveryUrl = `${discovery.issuer}/.well-known/openid-configuration`;

function runtimeFor(
  auth: Signal<StoredAuth | null>,
  sessionState: ReturnType<typeof createSessionMutableState>,
  saveAuth: (next: StoredAuth | null, expected?: StoredAuth) => Promise<boolean> = async () =>
    true,
  options: {
    claimRefreshToken?: (expected: OidcStoredAuth) => Promise<RefreshClaimResult>;
    releaseRefreshTokenClaim?: (expected: OidcStoredAuth) => Promise<void>;
    disconnectSip?: () => void;
    phase?: Signal<Phase>;
    notice?: Signal<string | null>;
    getPersistCache?: () => () => Promise<void>;
    mergeReauthCache?: (cacheKey: string | null) => Promise<void>;
    preserveReauthInputs?: (cacheKey: string | null) => boolean;
    removeCacheStorage?: (cacheKey: string | null) => Promise<void>;
    setReauthCacheKey?: (key: string | null) => Promise<void>;
  } = {},
) {
  return createNetworkRuntime({
    auth,
    claimRefreshToken: options.claimRefreshToken ?? (async () => ({ status: "claimed", release: () => {} })),
    releaseRefreshTokenClaim: options.releaseRefreshTokenClaim ?? (async () => {}),
    disconnectSip: options.disconnectSip ?? (() => {}),
    getCallController: () => ({ leave: () => {} }) as never,
    cancelPendingLogin: () => {},
    getClearCachedState: () => () => {},
    getPersistCache: options.getPersistCache ?? (() => async () => {}),
    getPreserveReauthInputs: () => options.preserveReauthInputs ?? (() => false),
    getRestoreReauthInputs: () => () => false,
    getMergeReauthCache: () => options.mergeReauthCache ?? (async () => {}),
    removeCacheStorage: options.removeCacheStorage ?? (async () => {}),
    getNativePushController: () => ({ setAccount: async () => {} }) as never,
    getStopSubscriptions: () => () => {},
    isCurrent: () => true,
    me: fakeSignal(null),
    notice: options.notice ?? fakeSignal(null),
    notificationKeywords: fakeSignal([]),
    phase: options.phase ?? fakeSignal("ready"),
    saveAuth,
    setReauthCacheKey: options.setReauthCacheKey ?? (async () => {}),
    sessionState,
  });
}

function currentTokens(auth: Signal<StoredAuth | null>) {
  const current = auth();
  return current?.mode === "oidc" ? current.tokens : null;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 20 && !predicate(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!predicate()) throw new Error("Condition was not met");
}

test("hands interrupted pre-send discovery waiters to a new refresh attempt", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  const saved: StoredAuth[] = [];
  let discoveryCalls = 0;
  let tokenCalls = 0;
  let firstSignal: AbortSignal | undefined;
  let resolveDiscovery: ((response: Response) => void) | null = null;
  let markerBeforeToken = false;
  let claimCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === discoveryUrl) {
      discoveryCalls += 1;
      if (discoveryCalls === 1) {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("Aborted")), {
            once: true,
          });
        });
      }
      return new Promise<Response>((resolve) => {
        resolveDiscovery = resolve;
      });
    }
    if (url === discovery.tokenEndpoint) {
      tokenCalls += 1;
      markerBeforeToken = claimCalls > 0;
      return jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 300,
        token_type: "Bearer",
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async (next) => {
        if (next) saved.push(next);
        return true;
      },
      {
        claimRefreshToken: async () => {
          claimCalls += 1;
          return { status: "claimed", release: () => {} };
        },
      },
    );

    const first = runtime.refreshCurrentAuth();
    const second = runtime.refreshCurrentAuth();
    expect(discoveryCalls).toBe(1);
    runtime.interruptAuthRefresh();
    expect(firstSignal?.aborted).toBe(true);
    await waitFor(() => discoveryCalls === 2);
    expect(tokenCalls).toBe(0);

    resolveDiscovery!(
      jsonResponse({
        issuer: discovery.issuer,
        token_endpoint: discovery.tokenEndpoint,
      }),
    );
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(tokenCalls).toBe(1);
    expect(markerBeforeToken).toBe(true);
    expect(claimCalls).toBe(1);
    expect(currentTokens(auth)?.access_token).toBe("new-access");
    expect(currentTokens(auth)?.refresh_token).toBe("new-refresh");
    expect(saved).toHaveLength(1);
    const savedTokens = saved[0]?.mode === "oidc" ? saved[0].tokens : null;
    expect(savedTokens?.refresh_token).toBe("new-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("finishes and saves a sent refresh token exchange despite interrupt", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  const saved: StoredAuth[] = [];
  const bodies: string[] = [];
  let tokenCalls = 0;
  let tokenSignal: AbortSignal | undefined;
  let resolveFirst: ((response: Response) => void) | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    bodies.push(String(init?.body ?? ""));
    if (tokenCalls === 1) {
      tokenSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return jsonResponse({
      access_token: "newer-access",
      refresh_token: "newer-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(auth, sessionState, async (next) => {
      if (next) saved.push(next);
      return true;
    });

    const first = runtime.refreshCurrentAuth();
    await waitFor(() => tokenCalls === 1);
    expect(tokenSignal).toBeUndefined();
    runtime.interruptAuthRefresh();
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    resolveFirst!(
      jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 300,
        token_type: "Bearer",
      }),
    );
    expect(await first).toBe(true);
    expect(currentTokens(auth)?.access_token).toBe("new-access");
    expect(currentTokens(auth)?.refresh_token).toBe("new-refresh");
    expect(saved).toHaveLength(1);
    const savedTokens = saved[0]?.mode === "oidc" ? saved[0].tokens : null;
    expect(savedTokens?.refresh_token).toBe("new-refresh");

    expect(await runtime.refreshCurrentAuth()).toBe(true);
    expect(tokenCalls).toBe(2);
    expect(new URLSearchParams(bodies[1]).get("refresh_token")).toBe("new-refresh");
    expect(currentTokens(auth)?.refresh_token).toBe("newer-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not resend a refresh token after the exchange result becomes unknown", async () => {
  const initial = oidc("expired-access", "old-refresh");
  const auth = fakeSignal<StoredAuth | null>(initial);
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  sessionState.cacheUserId = "u1";
  const phase = fakeSignal<Phase>("ready");
  let tokenCalls = 0;
  let persistCalls = 0;
  let sipDisconnects = 0;
  const reauthKeys: (string | null)[] = [];
  const preservedKeys: (string | null)[] = [];
  const saved: StoredAuth[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async (next) => {
        if (next) saved.push(next);
        return true;
      },
      {
        phase,
        disconnectSip: () => {
          sipDisconnects += 1;
        },
        getPersistCache: () => async () => {
          persistCalls += 1;
        },
        preserveReauthInputs: (key) => {
          preservedKeys.push(key);
          return true;
        },
        setReauthCacheKey: async (key) => {
          reauthKeys.push(key);
        },
      },
    );
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(saved).toHaveLength(0);
    expect(auth()).toBeNull();
    expect(phase()).toBe("login");
    expect(persistCalls).toBe(1);
    expect(sipDisconnects).toBe(1);
    expect(reauthKeys).toEqual([cacheStorageKey(initial, "u1")]);
    expect(preservedKeys).toEqual([cacheStorageKey(initial, "u1")]);

    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(reauthKeys).toHaveLength(1);
    let message = "";
    try {
      await runtime.ensureAccessToken();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Not signed in");
    expect(tokenCalls).toBe(1);
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not resend a refresh token rejected with a transient HTTP error", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("expired-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({ error: "temporarily_unavailable" }, 503);
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(auth, sessionState);
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(auth()).toBeNull();
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not adopt or resend a rotated token when saving it fails", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: `new-access-${tokenCalls}`,
      refresh_token: `new-refresh-${tokenCalls}`,
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    let saveAttempts = 0;
    const runtime = runtimeFor(auth, sessionState, async () => {
      saveAttempts += 1;
      return false;
    });
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(saveAttempts).toBe(2);
    expect(auth()).toBeNull();

    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(1);
    expect(saveAttempts).toBe(2);
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not resend a persisted unknown refresh token after restart", async () => {
  const raw = JSON.stringify({
    ...oidc("old-access", "old-refresh"),
    refreshTokenUnknown: true,
  });
  const stored = parseStoredAuth(raw);
  expect(stored?.mode === "oidc" && stored.refreshTokenUnknown).toBe(true);
  const auth = fakeSignal<StoredAuth | null>(stored);
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(auth, sessionState);
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(0);
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not restore a refresh result after logout or account switch while saving", async () => {
  const replacements: (StoredAuth | null)[] = [
    null,
    { ...oidc("other-access", "other-refresh"), sessionId: "session-2", userId: "u2" },
  ];
  const originalFetch = globalThis.fetch;
  for (const replacement of replacements) {
    const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
    const sessionState = createSessionMutableState(initialCallState);
    sessionState.discovery = discovery;
    sessionState.discoveryIssuer = discovery.issuer;
    let tokenCalls = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input) !== discovery.tokenEndpoint) {
        throw new Error(`unexpected fetch: ${String(input)}`);
      }
      tokenCalls += 1;
      return jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 300,
        token_type: "Bearer",
      });
    }) as typeof fetch;
    try {
      let saveCalls = 0;
      const runtime = runtimeFor(auth, sessionState, async () => {
        saveCalls += 1;
        if (saveCalls === 1) auth.set(replacement);
        return true;
      });
      expect(await runtime.refreshCurrentAuth()).toBe(false);
      expect(tokenCalls).toBe(1);
      expect(saveCalls).toBe(1);
      expect(auth()).toBe(replacement);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("does not send a refresh request when the in-flight marker cannot be saved", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  let claimCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async () => true,
      {
        claimRefreshToken: async () => {
          claimCalls += 1;
          return { status: "failed" };
        },
      },
    );
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(0);
    expect(claimCalls).toBe(1);
    expect(currentTokens(auth)?.refresh_token).toBe("old-refresh");
    expect(auth()).not.toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not send a refresh request when another tab already marked the token unknown", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  const phase = fakeSignal<Phase>("ready");
  let tokenCalls = 0;
  let claimCalls = 0;
  let saveCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async () => {
        saveCalls += 1;
        return true;
      },
      {
        phase,
        claimRefreshToken: async () => {
          claimCalls += 1;
          return { status: "unknown" };
        },
      },
    );
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(0);
    expect(claimCalls).toBe(1);
    expect(saveCalls).toBe(0);
    expect(phase()).toBe("login");
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("adopts a token already refreshed by another tab without sending", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  let saveCalls = 0;
  const refreshed: OidcStoredAuth = {
    ...oidc("new-access", "new-refresh"),
    tokens: {
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      token_type: "Bearer",
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "unexpected-access",
      refresh_token: "unexpected-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async () => {
        saveCalls += 1;
        return true;
      },
      {
        claimRefreshToken: async () => ({ status: "reloaded", auth: refreshed }),
      },
    );
    expect(await runtime.refreshCurrentAuth()).toBe(true);
    expect(tokenCalls).toBe(0);
    expect(saveCalls).toBe(0);
    expect(currentTokens(auth)?.access_token).toBe("new-access");
    expect(currentTokens(auth)?.refresh_token).toBe("new-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("releases the refresh token marker when a pre-send claim is interrupted", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  let claimCalls = 0;
  let releaseCalls = 0;
  let resolveFirstClaim: ((value: RefreshClaimResult) => void) | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async () => true,
      {
        claimRefreshToken: async () => {
          claimCalls += 1;
          if (claimCalls === 1) {
            return new Promise<RefreshClaimResult>((resolve) => {
              resolveFirstClaim = resolve;
            });
          }
          return { status: "claimed", release: () => {} };
        },
        releaseRefreshTokenClaim: async () => {
          releaseCalls += 1;
        },
      },
    );
    const first = runtime.refreshCurrentAuth();
    await waitFor(() => claimCalls === 1);
    runtime.interruptAuthRefresh();
    resolveFirstClaim!({ status: "claimed", release: () => {} });
    expect(await first).toBe(true);
    expect(releaseCalls).toBe(1);
    expect(claimCalls).toBe(2);
    expect(tokenCalls).toBe(1);
    expect(currentTokens(auth)?.refresh_token).toBe("new-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps the existing reauth cache key when refresh becomes unknown before user restoration", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("expired-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  sessionState.reauthCacheKey = "saved-reauth-cache-key";
  const phase = fakeSignal<Phase>("ready");
  const reauthKeys: (string | null)[] = [];
  const preservedKeys: (string | null)[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(
      auth,
      sessionState,
      async () => true,
      {
        phase,
        setReauthCacheKey: async (key) => {
          reauthKeys.push(key);
        },
        preserveReauthInputs: (key) => {
          preservedKeys.push(key);
          return false;
        },
      },
    );
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(reauthKeys).toEqual(["saved-reauth-cache-key"]);
    expect(preservedKeys).toEqual(["saved-reauth-cache-key"]);
    expect(phase()).toBe("login");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("moves to sign in with preserved inputs when another tab emptied the stored auth", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  sessionState.cacheUserId = "u1";
  const phase = fakeSignal<Phase>("ready");
  let tokenCalls = 0;
  let persistCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const removedKeys: (string | null)[] = [];
    const mergedKeys: (string | null)[] = [];
    const runtime = runtimeFor(auth, sessionState, async () => true, {
      phase,
      claimRefreshToken: async () => ({ status: "empty", preserve: true }),
      getPersistCache: () => async () => {
        persistCalls += 1;
      },
      mergeReauthCache: async (key) => {
        mergedKeys.push(key);
      },
      removeCacheStorage: async (key) => {
        removedKeys.push(key);
      },
    });
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(0);
    expect(persistCalls).toBe(0);
    expect(mergedKeys).toEqual([cacheStorageKey(oidc("old-access", "old-refresh"), "u1")]);
    expect(removedKeys).toEqual([]);
    expect(phase()).toBe("login");
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not write cache back when another tab logged out", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  sessionState.cacheUserId = "u1";
  const phase = fakeSignal<Phase>("ready");
  let tokenCalls = 0;
  let persistCalls = 0;
  let sipDisconnects = 0;
  const removedKeys: (string | null)[] = [];
  const notice = fakeSignal<string | null>("old notice");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(auth, sessionState, async () => true, {
      phase,
      notice,
      disconnectSip: () => {
        sipDisconnects += 1;
      },
      claimRefreshToken: async () => ({ status: "empty", preserve: false }),
      getPersistCache: () => async () => {
        persistCalls += 1;
      },
      removeCacheStorage: async (key) => {
        removedKeys.push(key);
      },
    });
    expect(await runtime.refreshCurrentAuth()).toBe(false);
    expect(tokenCalls).toBe(0);
    expect(persistCalls).toBe(0);
    expect(sipDisconnects).toBe(1);
    expect(removedKeys).toEqual([cacheStorageKey(oidc("old-access", "old-refresh"), "u1")]);
    expect(notice()).toBeNull();
    expect(phase()).toBe("login");
    expect(auth()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not wait for an old session's abandoned refresh after login", async () => {
  const oldAuth: OidcStoredAuth = {
    ...oidc("old-access", "old-refresh"),
    sessionId: "session-1",
    tokens: {
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      token_type: "Bearer",
    },
  };
  const newAuth: OidcStoredAuth = {
    ...oidc("new-access", "new-refresh"),
    sessionId: "session-2",
    tokens: {
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      token_type: "Bearer",
    },
  };
  const auth = fakeSignal<StoredAuth | null>(oldAuth);
  const sessionState = createSessionMutableState(initialCallState);
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let tokenCalls = 0;
  let resolveOld: ((response: Response) => void) | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    if (tokenCalls === 1) {
      return new Promise<Response>((resolve) => {
        resolveOld = resolve;
      });
    }
    return jsonResponse({
      access_token: "new-access-2",
      refresh_token: "new-refresh-2",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  try {
    const runtime = runtimeFor(auth, sessionState);
    const first = runtime.refreshCurrentAuth();
    await waitFor(() => tokenCalls === 1);
    auth.set(newAuth);
    expect(await runtime.refreshCurrentAuth()).toBe(true);
    expect(tokenCalls).toBe(2);
    expect(currentTokens(auth)?.access_token).toBe("new-access-2");

    resolveOld!(
      jsonResponse({
        access_token: "old-new-access",
        refresh_token: "old-new-refresh",
        expires_in: 300,
        token_type: "Bearer",
      }),
    );
    expect(await first).toBe(false);
    expect(currentTokens(auth)?.access_token).toBe("new-access-2");
    expect(currentTokens(auth)?.refresh_token).toBe("new-refresh-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
