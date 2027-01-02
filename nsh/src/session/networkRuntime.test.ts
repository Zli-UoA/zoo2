import { expect, test } from "nsh/test";
import type { Signal } from "nsh";
import type { Discovery, OidcStoredAuth, StoredAuth } from "../auth";
import { initialCallState } from "../call";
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

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify(body);
    },
  } as Response;
}

test("interrupts a stalled shared auth refresh and ignores its late result", async () => {
  const auth = fakeSignal<StoredAuth | null>(oidc("old-access", "old-refresh"));
  const sessionState = createSessionMutableState(initialCallState);
  const discovery: Discovery = {
    issuer: "https://account.zli.works/api/auth",
    authorizationEndpoint: null,
    tokenEndpoint: "https://account.zli.works/api/auth/token",
    deviceAuthorizationEndpoint: null,
    revocationEndpoint: null,
  };
  sessionState.discovery = discovery;
  sessionState.discoveryIssuer = discovery.issuer;
  let resolveFirst: ((response: Response) => void) | null = null;
  let tokenCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) !== discovery.tokenEndpoint) {
      throw new Error(`unexpected fetch: ${String(input)}`);
    }
    tokenCalls += 1;
    if (tokenCalls === 1) {
      return new Promise<Response>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return jsonResponse({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 300,
      token_type: "Bearer",
    });
  }) as typeof fetch;
  const accessToken = () => {
    const current = auth();
    return current?.mode === "oidc" ? current.tokens.access_token : null;
  };
  try {
    const runtime = createNetworkRuntime({
      auth,
      getCallController: () => ({ leave: () => {} }) as never,
      cancelPendingLogin: () => {},
      getClearCachedState: () => () => {},
      getNativePushController: () => ({ setAccount: async () => {} }) as never,
      getStopSubscriptions: () => () => {},
      isCurrent: () => true,
      me: fakeSignal(null),
      notice: fakeSignal(null),
      notificationKeywords: fakeSignal([]),
      phase: fakeSignal("ready"),
      saveAuth: async () => {},
      sessionState,
    });

    const first = runtime.refreshCurrentAuth();
    expect(tokenCalls).toBe(1);
    runtime.interruptAuthRefresh();
    expect(await first).toBe(false);
    expect(accessToken()).toBe("old-access");

    expect(await runtime.refreshCurrentAuth()).toBe(true);
    expect(tokenCalls).toBe(2);
    expect(accessToken()).toBe("new-access");

    resolveFirst!(
      jsonResponse({
        access_token: "late-old-access",
        refresh_token: "late-old-refresh",
        expires_in: 300,
        token_type: "Bearer",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(accessToken()).toBe("new-access");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
