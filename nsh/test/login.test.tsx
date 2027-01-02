import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { DEFAULTS } from "../src/auth";
import { cacheStorageKey } from "../src/session/contract";
import { type StubRequest, baseRoutes, channelShape, insert, routesWithoutPostMessages, shapeResponse, sha256Base64Url, unsignedJwt } from "./harness";

test("signs in with a dev server and reads a channel", async () => {
  const app = await open("../App.tsx", { network: baseRoutes(), locale: "en-US" });
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", "u1");
  await app.press("text:Sign in");
  await app.waitFor("text:general");
  expect(app.shows("text:random")).toBe(false);
  await app.press("text:Settings");
  await app.waitFor("text:Alice");
  await app.press("text:Close");
  await app.waitFor("text:Alice", { state: "gone" });

  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:older message")).toBe(true);
  expect(app.shows("text:Bob")).toBe(true);

  const channelRequest = app
    .requests()
    .find((request) => request.url.includes("/api/shapes/channels"));
  expect(channelRequest).toBeDefined();
  expect(channelRequest!.headers["x-dev-user"]).toBe("u1");
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  expect(stored.mode).toBe("dev");
  expect(stored.apiBaseUrl).toBe("https://zoo.test");
});

test("signs in with the OIDC device code flow", async () => {
  let tokenCalls = 0;
  let releaseFirstPoll: (() => void) | null = null;
  const firstPollGate = new Promise<void>((resolve) => {
    releaseFirstPoll = resolve;
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    network: {
      [`GET https://account.zli.works/api/auth/.well-known/openid-configuration`]: {
        body: {
          issuer: "https://account.zli.works/api/auth",
          token_endpoint: "https://account.zli.works/api/auth/token",
          device_authorization_endpoint: "https://account.zli.works/api/auth/device",
        },
      },
      "POST https://account.zli.works/api/auth/device": (request: StubRequest) => {
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("client_id")).toBe(DEFAULTS.clientId);
        expect(form.get("resource")).toBe(DEFAULTS.resource);
        return {
          body: {
            device_code: "dc-1",
            user_code: "ABCD-EFGH",
            verification_uri: "https://account.zli.works/device",
            verification_uri_complete:
              "https://account.zli.works/device?user_code=ABCD-EFGH",
            expires_in: 600,
            interval: 0,
          },
        };
      },
      "POST https://account.zli.works/api/auth/token": async (request: StubRequest) => {
        tokenCalls += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("device_code")).toBe("dc-1");
        expect(form.get("grant_type")).toBe(
          "urn:ietf:params:oauth:grant-type:device_code",
        );
        if (tokenCalls === 1) {
          await firstPollGate;
          return { status: 400, body: { error: "authorization_pending" } };
        }
        return {
          body: {
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zli.chat/api/users/me": {
        body: { id: "u1", user_name: "alice", display_name: "Alice" },
      },
      "GET https://zli.chat/api/shapes/*": (request: StubRequest) => channelShape(request),
    },
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.press("id:oidc-device-sign-in");
  await app.waitFor("text:ABCD-EFGH");
  expect(app.shows("text:Waiting for approval…")).toBe(true);
  await app.press("text:Open verification page");
  expect(app.openedUrls()).toEqual(["https://account.zli.works/device?user_code=ABCD-EFGH"]);
  releaseFirstPoll!();
  await app.waitFor("text:general", { timeout: 10_000 });
  expect(tokenCalls).toBeGreaterThanOrEqual(2);
  await app.press("text:Settings");
  await app.waitFor("text:Alice");
  await app.press("text:Close");
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  expect(stored.mode).toBe("oidc");
  const tokens = stored.tokens as Record<string, unknown>;
  expect(tokens.access_token).toBe("access-1");
  expect(tokens.refresh_token).toBe("refresh-1");
});

test("signs in with OIDC authorization code and PKCE through the system browser", async () => {
  let tokenCalls = 0;
  let expectedNonce = "";
  let authorizeChallenge = "";
  let meAuthorization: string | undefined;
  const app = await open("../App.tsx", {
    locale: "en-US",
    network: {
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          authorization_endpoint: "https://account.zli.works/api/auth/authorize",
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": async (request: StubRequest) => {
        tokenCalls += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("browser-code-1");
        expect(form.get("redirect_uri")).toBe("works.zli.zoo.nsh://oauth/login");
        expect(form.get("client_id")).toBe(DEFAULTS.clientId);
        expect(form.get("resource")).toBe(DEFAULTS.resource);
        const verifier = form.get("code_verifier") ?? "";
        expect(verifier.length).toBe(43);
        expect(await sha256Base64Url(verifier)).toBe(authorizeChallenge);
        return {
          status: 200,
          body: {
            access_token: "browser-access",
            refresh_token: "browser-refresh",
            id_token: unsignedJwt({
              iss: DEFAULTS.issuer,
              aud: DEFAULTS.clientId,
              exp: 4102444800,
              nonce: expectedNonce,
            }),
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zli.chat/api/users/me": (request: StubRequest) => {
        meAuthorization = request.headers["authorization"];
        return { body: { id: "u1", user_name: "alice", display_name: "Alice" } };
      },
      "GET https://zli.chat/api/shapes/*": (request: StubRequest) => channelShape(request),
    },
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Advanced settings");
  await app.type("id:oidc-reauth-redirect", "works.zli.zoo.nsh://oauth/login");
  await app.press("id:oidc-browser-sign-in");
  await app.waitUntil(() => app.openedUrls().length > 0);
  await app.waitFor("id:oidc-browser-login");
  expect(app.shows("text:Waiting for browser sign-in…")).toBe(true);
  expect(app.enabled("id:oidc-browser-sign-in")).toBe(false);

  const authorize = new URL(app.openedUrls()[0]);
  expect(authorize.origin + authorize.pathname).toBe(
    "https://account.zli.works/api/auth/authorize",
  );
  expect(authorize.searchParams.get("response_type")).toBe("code");
  expect(authorize.searchParams.get("client_id")).toBe(DEFAULTS.clientId);
  expect(authorize.searchParams.get("redirect_uri")).toBe(
    "works.zli.zoo.nsh://oauth/login",
  );
  expect(authorize.searchParams.get("scope")).toBe(DEFAULTS.scope);
  expect(authorize.searchParams.get("resource")).toBe(DEFAULTS.resource);
  expect(authorize.searchParams.get("prompt")).toBe("consent");
  expect(authorize.searchParams.get("max_age")).toBeNull();
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  const state = authorize.searchParams.get("state") ?? "";
  expectedNonce = authorize.searchParams.get("nonce") ?? "";
  authorizeChallenge = authorize.searchParams.get("code_challenge") ?? "";
  expect(state).not.toBe("");
  expect(expectedNonce).not.toBe("");
  expect(authorizeChallenge).not.toBe("");
  expect(Number(app.storage()[`zoo.nsh.reauth.pending.${state}`])).toBeGreaterThan(Date.now());

  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/login?code=wrong-code&state=wrong-state`,
  );
  expect(app.shows("text:Waiting for browser sign-in…")).toBe(true);
  expect(tokenCalls).toBe(0);

  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/login?code=browser-code-1&state=${encodeURIComponent(state)}`,
  );
  await app.waitFor("text:general");
  expect(tokenCalls).toBe(1);
  expect(meAuthorization).toBe("Bearer browser-access");
  expect(app.shows("id:oidc-browser-login")).toBe(false);
  expect(app.storage()[`zoo.nsh.reauth.pending.${state}`]).toBeUndefined();

  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<
    string,
    unknown
  >;
  expect(stored.mode).toBe("oidc");
  expect(stored.clientId).toBe(DEFAULTS.clientId);
  expect(stored.reauthRedirectUri).toBe("works.zli.zoo.nsh://oauth/login");
  const tokens = stored.tokens as Record<string, unknown>;
  expect(tokens.access_token).toBe("browser-access");
  expect(tokens.refresh_token).toBe("browser-refresh");
  const prefs = JSON.parse(app.storage()["zoo.nsh.login"] ?? "null") as {
    oidc?: Record<string, unknown>;
  };
  expect(prefs.oidc?.reauthRedirectUri).toBe("works.zli.zoo.nsh://oauth/login");
});

test("rejects a browser sign-in whose ID token nonce does not match", async () => {
  let tokenCalls = 0;
  let meCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    network: {
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          authorization_endpoint: "https://account.zli.works/api/auth/authorize",
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": (request: StubRequest) => {
        tokenCalls += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("authorization_code");
        return {
          status: 200,
          body: {
            access_token: "browser-access",
            refresh_token: "browser-refresh",
            id_token: unsignedJwt({
              iss: DEFAULTS.issuer,
              aud: DEFAULTS.clientId,
              exp: 4102444800,
              nonce: "wrong-nonce",
            }),
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zli.chat/api/users/me": () => {
        meCalls += 1;
        return { body: { id: "u1", user_name: "alice", display_name: "Alice" } };
      },
    },
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.press("id:oidc-browser-sign-in");
  await app.waitUntil(() => app.openedUrls().length > 0);
  const authorize = new URL(app.openedUrls()[0]);
  const state = authorize.searchParams.get("state") ?? "";
  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/reauth?code=browser-code-1&state=${encodeURIComponent(state)}`,
  );
  await app.waitFor("text:Couldn't verify the sign-in response. Try again.");
  expect(tokenCalls).toBe(1);
  expect(meCalls).toBe(0);
  expect(app.storage()["zoo.nsh.auth"]).toBeUndefined();
  expect(app.enabled("id:oidc-browser-sign-in")).toBe(true);
});

test("cancels a pending browser sign-in without saving credentials", async () => {
  let tokenCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    network: {
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          authorization_endpoint: "https://account.zli.works/api/auth/authorize",
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": () => {
        tokenCalls += 1;
        return { status: 200, body: { error: "should not be called" } };
      },
    },
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.press("id:oidc-browser-sign-in");
  await app.waitUntil(() => app.openedUrls().length > 0);
  await app.waitFor("id:oidc-browser-login");
  const authorize = new URL(app.openedUrls()[0]);
  const state = authorize.searchParams.get("state") ?? "";
  await app.press("id:oidc-cancel-login");
  await app.waitFor("id:oidc-browser-login", { state: "gone" });
  expect(app.enabled("id:oidc-browser-sign-in")).toBe(true);
  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/reauth?code=late-code&state=${encodeURIComponent(state)}`,
  );
  await app.waitFor("text:Sign in with browser");
  await app.waitUntil(
    () =>
      !Object.keys(app.storage()).some((key) => key.startsWith("zoo.nsh.reauth.")),
  );
  expect(app.storage()["zoo.nsh.auth"]).toBeUndefined();
  expect(
    app.requests().filter((request) => request.method === "POST" && request.url.endsWith("/token"))
      .length,
  ).toBe(0);
  expect(tokenCalls).toBe(0);
});

test("reads messages from Electric and sends optimistically", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");

  await app.type("id:composer", "hi from nsh");
  await app.press("text:Send");
  await app.waitFor("text:hi from nsh");
  const post = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(post).toBeDefined();
  const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(body.channel_id).toBe("c1");
  expect(body.content).toBe("hi from nsh");
  expect(typeof body.id).toBe("string");
  expect((body.id as string).length).toBeGreaterThan(10);
  await app.waitFor("text:Sending…", { state: "gone" });
  expect(app.value("id:composer")).toBe("");

  await app.type("id:composer", "boom");
  await app.press("text:Send");
  await app.waitFor("text:server exploded");
  expect(app.texts().includes("boom")).toBe(false);
  expect(app.value("id:composer")).toBe("boom");
});

test("refreshes an expired OIDC token before reading /users/me", async () => {
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    tokens: {
      access_token: "old-access",
      refresh_token: "refresh-old",
      expires_at: 1,
      token_type: "Bearer",
    },
  });
  let meCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        meCalls += 1;
        const authorization = request.headers["authorization"];
        if (authorization !== "Bearer new-access") {
          return { status: 401, body: { error: "unauthorized" } };
        }
        return { body: { id: "u1", user_name: "alice", display_name: "Alice" } };
      },
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: "https://account.zli.works/api/auth",
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": (request: StubRequest) => {
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("refresh-old");
        return {
          body: {
            access_token: "new-access",
            refresh_token: "refresh-new",
            expires_in: 3600,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  expect(app.requests().some((request) => request.url.endsWith("/api/auth/token"))).toBe(true);
  expect(meCalls).toBe(1);
  await app.press("text:Settings");
  await app.waitFor("text:Alice");
  await app.press("text:Close");
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  const tokens = stored.tokens as Record<string, unknown>;
  expect(tokens.access_token).toBe("new-access");
  expect(tokens.refresh_token).toBe("refresh-new");
});

test("does not apply an old token refresh after logout and another login", async () => {
  const now = 1_800_000_000_000;
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    userId: "u1",
    tokens: {
      access_token: "old-access",
      refresh_token: "refresh-1",
      expires_at: Math.floor(now / 1000) + 63,
      token_type: "Bearer",
    },
  });
  let refreshStarted = false;
  let releaseRefresh: ((value: unknown) => void) | null = null;
  const app = await open("../App.tsx", {
    locale: "en-US",
    clock: { time: now },
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": () => {
        refreshStarted = true;
        return new Promise((resolve) => {
          releaseRefresh = resolve;
        });
      },
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        if (request.headers["x-dev-user"] === "u2") {
          return { body: { id: "u2", user_name: "bob", display_name: "Bob" } };
        }
        return { body: { id: "u1", user_name: "alice", display_name: "Alice" } };
      },
      "GET https://zoo.test/api/activitypub/profile": {
        body: {
          display_name: "",
          default_display_name: "Alice",
          summary: "",
          federation_enabled: false,
        },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.clock!.fastForward(4000);
  await app.press("text:general");
  await app.waitUntil(() => refreshStarted);
  await app.press("text:Settings");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", "u2");
  await app.press("text:Sign in");
  await app.waitFor("text:general");
  releaseRefresh!({
    body: {
      access_token: "old-new-access",
      refresh_token: "refresh-2",
      expires_in: 3600,
      token_type: "Bearer",
    },
  });
  await app.wait(100);
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<
    string,
    unknown
  >;
  expect(stored.mode).toBe("dev");
  expect(stored.devUserId).toBe("u2");
  const requestCount = app.requests().length;
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  const messageRequest = app
    .requests()
    .slice(requestCount)
    .find((request) => request.url.includes("/api/shapes/messages"));
  expect(messageRequest).toBeDefined();
  expect(messageRequest!.headers["x-dev-user"]).toBe("u2");
  expect(messageRequest!.headers["authorization"]).toBeUndefined();
});

test("does not retry an old account's post with the next account's session", async () => {
  const userId = "u-alice";
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    userId,
    tokens: {
      access_token: "alice-access",
      refresh_token: "alice-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
    },
  };
  let postCount = 0;
  const postHeaders: Record<string, string>[] = [];
  let releaseUnauthorized: ((value: unknown) => void) | null = null;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": JSON.stringify(oidc) },
    network: routesWithoutPostMessages({
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        if (request.headers["x-dev-user"] === "u2") {
          return { body: { id: "u2", user_name: "bob", display_name: "Bob" } };
        }
        return { body: { id: userId, user_name: "alice", display_name: "Alice" } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u-alice", { channel_id: "c1", user_id: "u-alice" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/messages": (request: StubRequest) => {
        postCount += 1;
        postHeaders.push(request.headers);
        return new Promise((resolve) => {
          releaseUnauthorized = resolve;
        });
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "from alice");
  await app.press("text:Send");
  await app.waitUntil(() => postCount === 1);
  await app.press("text:Settings");
  await app.waitFor("text:Sign out");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", "u2");
  await app.press("text:Sign in");
  await app.waitFor("text:general");
  releaseUnauthorized!({ status: 401, body: { error: "unauthorized" } });
  await app.wait(150);
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<
    string,
    unknown
  >;
  expect(stored.mode).toBe("dev");
  expect(stored.devUserId).toBe("u2");
  expect(postCount).toBe(1);
  expect(postHeaders[0]["x-dev-user"]).toBeUndefined();
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.value("id:composer")).toBe("");
  expect(JSON.stringify(app.storage())).not.toContain("from alice");
});

test("does not restore an old account's draft when token refresh is superseded by another login", async () => {
  const userId = "u-alice";
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    userId,
    tokens: {
      access_token: "alice-access",
      refresh_token: "alice-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
    },
  };
  let postCount = 0;
  let refreshStarted = false;
  let releaseRefresh: ((value: unknown) => void) | null = null;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": JSON.stringify(oidc) },
    network: routesWithoutPostMessages({
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": () => {
        refreshStarted = true;
        return new Promise((resolve) => {
          releaseRefresh = resolve;
        });
      },
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        if (request.headers["x-dev-user"] === "u2") {
          return { body: { id: "u2", user_name: "bob", display_name: "Bob" } };
        }
        return { body: { id: userId, user_name: "alice", display_name: "Alice" } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u-alice", { channel_id: "c1", user_id: "u-alice" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/messages": () => {
        postCount += 1;
        return { status: 401, body: { error: "unauthorized" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "from alice");
  await app.press("text:Send");
  await app.waitUntil(() => refreshStarted);
  await app.press("text:Settings");
  await app.waitFor("text:Sign out");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", "u2");
  await app.press("text:Sign in");
  await app.waitFor("text:general");
  releaseRefresh!({
    body: {
      access_token: "alice-new-access",
      refresh_token: "alice-new-refresh",
      expires_in: 3600,
      token_type: "Bearer",
    },
  });
  await app.wait(150);
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<
    string,
    unknown
  >;
  expect(stored.mode).toBe("dev");
  expect(stored.devUserId).toBe("u2");
  expect(postCount).toBe(1);
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.value("id:composer")).toBe("");
  expect(JSON.stringify(app.storage())).not.toContain("from alice");
});

async function runExpiredTokenLogout(mode: "success" | "failure" | "hang") {
  const now = 1_800_000_000_000;
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    userId: "u1",
    tokens: {
      access_token: "old-access",
      refresh_token: "refresh-1",
      expires_at: Math.floor(now / 1000) + 63,
      token_type: "Bearer",
    },
  };
  const cacheKey = cacheStorageKey(oidc as never, "u1");
  const cache = {
    version: 1,
    userId: "u1",
    me: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: false, is_guest: false },
    channels: [
      {
        id: "c1",
        channel_name: "general",
        description: "General chat",
        is_private: false,
        is_dm: false,
        encrypted: false,
        membership_epoch: 1,
        archive_at: null,
        deleted_at: null,
        created_at: null,
      },
    ],
    users: [],
    memberships: { "c1:u1": true },
    messagesByChannel: {},
    activeChannelId: "c1",
    drafts: { c1: "draft to erase on logout" },
    pendingSends: [],
    recoveredSends: {},
    savedAt: now,
  };
  let tokenCalls = 0;
  let releaseHangingToken: ((value: unknown) => void) | null = null;
  const pushDeleteAuth: (string | undefined)[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    platform: "web",
    clock: { time: now },
    storage: {
      "zoo.nsh.auth": JSON.stringify(oidc),
      [cacheKey]: JSON.stringify(cache),
    },
    host: {
      handlers: {
        "push.unsubscribe": () => ({
          unsubscribed: true,
          endpoint: "https://push.test/sub-logout",
        }),
      },
    },
    network: baseRoutes({
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": () => {
        tokenCalls += 1;
        if (mode === "failure") {
          return { status: 400, body: { error: "invalid_grant" } };
        }
        if (mode === "hang") {
          return new Promise((resolve) => {
            releaseHangingToken = resolve;
          });
        }
        return {
          body: {
            access_token: "new-access",
            refresh_token: "new-refresh",
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "DELETE https://zoo.test/api/push/subscriptions": (request: StubRequest) => {
        pushDeleteAuth.push(request.headers["authorization"]);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:Sign out");
  await app.clock!.fastForward(4000);
  await app.press("text:Sign out");
  if (mode === "hang") await app.clock!.fastForward(3000);
  await app.waitFor("text:Sign in to Zoo");
  expect(app.shows("text:Your session expired. Please sign in again.")).toBe(false);
  expect(tokenCalls).toBe(1);
  expect(pushDeleteAuth).toEqual(mode === "success" ? ["Bearer new-access"] : []);
  const stored = app.storage();
  expect(stored["zoo.nsh.auth"]).toBeUndefined();
  expect(stored[cacheKey]).toBeUndefined();
  expect(stored["zoo.nsh.reauth.cache"]).toBeUndefined();
  if (mode === "hang") {
    releaseHangingToken!({ status: 503, body: { error: "temporarily_unavailable" } });
    await app.wait(30);
  }
}

test("logs out locally with an expired token and removes the cached state", async () => {
  await runExpiredTokenLogout("success");
});

test("logs out locally when token refresh is rejected during logout", async () => {
  await runExpiredTokenLogout("failure");
});

test("bounds the wait for a hanging token refresh during logout", async () => {
  await runExpiredTokenLogout("hang");
});

test("removes the preserved reauth cache when logging out from the identity failure screen", async () => {
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    tokens: {
      access_token: "fresh-access",
      refresh_token: "fresh-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
    },
  };
  const cacheKey = cacheStorageKey(oidc as never, "u1");
  const cache = {
    version: 1,
    userId: "u1",
    me: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: false, is_guest: false },
    channels: [],
    users: [],
    memberships: {},
    messagesByChannel: {},
    activeChannelId: null,
    drafts: { c1: "draft on failure screen" },
    pendingSends: [],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": JSON.stringify(oidc),
      "zoo.nsh.reauth.cache": cacheKey,
      [cacheKey]: JSON.stringify(cache),
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        status: 503,
        body: { error: "unavailable" },
      },
    }),
  });
  await app.waitFor("text:Sign out");
  expect(app.storage()[cacheKey]).toBeDefined();
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  const stored = app.storage();
  expect(stored["zoo.nsh.auth"]).toBeUndefined();
  expect(stored[cacheKey]).toBeUndefined();
  expect(stored["zoo.nsh.reauth.cache"]).toBeUndefined();
});
