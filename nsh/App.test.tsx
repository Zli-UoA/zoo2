import { expect, open, test } from "nsh/test";
import { E2eeStore, Zoo } from "zoo-native";
import { DEFAULTS } from "./src/auth";
import { e2eeStorageKeys } from "./src/e2ee";
import { apnsRegistrationId } from "./src/nativePush";
import {
  decodeNotificationKeywordsResponse,
  encodeAddNotificationKeyword,
  encodeGetNotificationKeywordsRequest,
  encodeRemoveNotificationKeyword,
  encodeSetNotificationKeywordDelivery,
} from "./src/rpc";

interface StubRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | null;
}

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.signature`;
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function expectConfirmDialog(
  app: Awaited<ReturnType<typeof open>>,
  title: string,
  actionLabel: string,
  actionId: string,
) {
  let answered = false;
  app.onDialog((dialog) => {
    expect(dialog.title).toBe(title);
    answered = true;
    return actionLabel;
  });
  return async () => {
    await app.waitUntil(
      () => answered || app.shows("id:confirm-dialog"),
    );
    if (app.shows("id:confirm-dialog")) {
      expect(app.texts("id:confirm-dialog-title")).toEqual([title]);
      await app.press(`id:confirm-action-${actionId}`);
      answered = true;
    }
    expect(answered).toBe(true);
  };
}

function shapeResponse(messages: unknown[], upToDate = true) {
  return {
    status: 200,
    headers: {
      "content-type": "application/json",
      "electric-handle": "handle-1",
      "electric-offset": "0_0",
      ...(upToDate ? { "electric-up-to-date": "" } : {}),
    },
    body: messages,
  };
}

function insert(key: string, value: Record<string, unknown>) {
  return { headers: { operation: "insert" }, key, value };
}

function channelShape(request: StubRequest) {
  const url = new URL(request.url);
  if (url.searchParams.get("live") === "true") {
    // Keep the long-poll open like the real Electric proxy does.
    return { status: 204, delay: 60000 };
  }
  if (url.pathname === "/api/shapes/channels") {
    return shapeResponse([
      insert("c1", {
        id: "c1",
        channel_name: "general",
        description: "General chat",
        is_private: "f",
        is_dm: "f",
        encrypted: "f",
        deleted_at: null,
        archive_at: null,
      }),
      insert("c2", {
        id: "c2",
        channel_name: "random",
        description: null,
        is_private: "f",
        is_dm: "f",
        encrypted: "f",
        deleted_at: null,
        archive_at: null,
      }),
      insert("c3", {
        id: "c3",
        channel_name: "secret-room",
        description: null,
        is_private: "t",
        is_dm: "f",
        encrypted: "t",
        deleted_at: null,
        archive_at: null,
      }),
    ]);
  }
  if (url.pathname === "/api/shapes/users") {
    return shapeResponse([
      insert("u1", {
        id: "u1",
        user_name: "alice",
        display_name: "Alice",
        avatar_url: null,
        is_bot: "f",
        is_guest: "f",
      }),
      insert("u2", {
        id: "u2",
        user_name: "bob",
        display_name: "Bob",
        avatar_url: null,
        is_bot: "f",
        is_guest: "f",
      }),
    ]);
  }
  if (url.pathname === "/api/shapes/channel_users") {
    const userId = request.headers["x-dev-user"] ?? "u1";
    return shapeResponse([
      insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
      insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
      insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
      insert("dm1:u2", { channel_id: "dm1", user_id: "u2" }),
      // E2EE のテストは u1 ではない開発ユーザー ID を使うため、general に参加済みにする。
      ...(userId === "u1"
        ? []
        : [insert(`c1:${userId}`, { channel_id: "c1", user_id: userId })]),
    ]);
  }
  if (url.pathname === "/api/shapes/notifications") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/user_pinned_channels") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/channel_notification_settings") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/call_invites") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/messages") {
    const channelId = url.searchParams.get("channel_id");
    if (channelId === "c1") {
      return shapeResponse([
        insert("m1", {
          id: "m1",
          user_id: "u2",
          channel_id: "c1",
          content: "hello from shape",
          created_at: "2026-12-30 01:02:03.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: {
            author: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
            },
            reply_count: 1,
          },
        }),
        insert("r1", {
          id: "r1",
          user_id: "u2",
          channel_id: "c1",
          content: "thread reply",
          created_at: "2026-12-30 01:02:30.000",
          updated_at: null,
          deleted_at: null,
          parent_id: "m1",
          display_data: {
            author: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
            },
          },
        }),
        insert("m2", {
          id: "m2",
          user_id: "u1",
          channel_id: "c1",
          content: "older message",
          created_at: "2026-12-30 01:00:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: null,
        }),
        insert("m-emoji", {
          id: "m-emoji",
          user_id: "u2",
          channel_id: "c1",
          content: ":party_alt: :embedded_hi: :smile: :missing:",
          created_at: "2026-12-30 01:02:40.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: {
            author: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
            },
            emojis: {
              embedded_hi: {
                url: "/api/emoji-images/embedded.png",
                width: 1,
                height: 1,
              },
            },
            reactions: [
              {
                id: "re-emoji",
                message_id: "m-emoji",
                user_id: "u2",
                emoji: ":party_alt:",
                display_name: "Bob",
              },
            ],
          },
        }),
        insert("m-link", {
          id: "m-link",
          user_id: "u2",
          channel_id: "c1",
          content: "Read https://example.com/article",
          created_at: "2026-12-30 01:02:50.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: {
            author: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
            },
          },
        }),
        insert("m-sensitive", {
          id: "m-sensitive",
          user_id: "u2",
          channel_id: "c1",
          content: "",
          created_at: "2026-12-30 01:03:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: {
            author: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
            },
            attachments: [
              {
                id: "att-sensitive",
                file_name: "secret.png",
                file_size: 1234,
                content_type: "image/png",
                width: 400,
                height: 300,
                is_sensitive: true,
              },
            ],
          },
        }),
      ]);
    }
    if (channelId === "c2") {
      return shapeResponse([
        insert("m3", {
          id: "m3",
          user_id: "u1",
          channel_id: "c2",
          content: "random message",
          created_at: "2026-12-30 01:05:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: null,
        }),
      ]);
    }
    return shapeResponse([]);
  }
  return { status: 404, body: { error: "unknown shape" } };
}

function routesWithoutPostMessages(extra: Record<string, unknown> = {}) {
  const { ["POST https://zoo.test/api/messages*"]: _removed, ...rest } = baseRoutes();
  return { ...rest, ...extra } as ReturnType<typeof baseRoutes>;
}

function baseRoutes(extra: Record<string, unknown> = {}) {
  return {
    "GET https://zoo.test/api/users/me": {
      body: { id: "u1", user_name: "alice", display_name: "Alice" },
    },
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => channelShape(request),
    "GET https://zoo.test/api/attachments/att-sensitive/url": {
      status: 200,
      body: { data: { download_url: "https://files.test/secret.png" } },
    },
    "POST https://zoo.test/api/channels/*/read-state": { status: 200, body: {} },
    "GET https://zoo.test/api/channel-read-states*": { status: 200, body: [] },
    "GET https://zoo.test/api/workspace/theme-topics": {
      status: 200,
      body: { topics: [] },
    },
    "GET https://zoo.test/api/emojis": { status: 200, body: [] },
    "GET https://zoo.test/api/emoji-shortcodes": { status: 200, body: { shortcodes: {} } },
    "GET https://zoo.test/api/emoji-accounts": { status: 200, body: { accounts: [] } },
    "GET https://zoo.test/summaly-endpoint": {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "",
    },
    "GET https://zoo.test/media-proxy-endpoint": {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "",
    },
    "POST https://zoo.test/api/notifications/read": { status: 200, body: {} },
    "GET https://zoo.test/api/activitypub/notifications*": {
      status: 200,
      body: { items: [], unread_count: 0, next_cursor: null },
    },
    "POST https://zoo.test/api/activitypub/notifications/read": {
      status: 200,
      body: { ok: true },
    },
    "GET https://zoo.test/api/activitypub/profile": {
      status: 200,
      body: {
        display_name: "",
        default_display_name: "Alice",
        summary: "",
        federation_enabled: false,
      },
    },
    "PUT https://zoo.test/api/activitypub/profile": {
      status: 200,
      body: {
        display_name: "",
        default_display_name: "Alice",
        summary: "",
        federation_enabled: false,
      },
    },
    "GET https://zoo.test/api/emoji-service": {
      status: 200,
      body: { url: null },
    },
    "POST https://zoo.test/api/messages*": (request: StubRequest) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/api/messages") {
        return { status: 200, body: { data: {}, txid: "47" } };
      }
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      if (String(body.content).includes("boom")) {
        return { status: 500, body: { error: "server exploded" } };
      }
      return {
        status: 200,
        body: {
          data: {
            id: body.id,
            channel_id: body.channel_id,
            content: body.content,
          },
          txid: "42",
        },
      };
    },
    "PATCH https://zoo.test/api/messages/*": (request: StubRequest) => ({
      status: 200,
      body: { data: JSON.parse(request.body ?? "{}"), txid: "45" },
    }),
    "DELETE https://zoo.test/api/messages/*": { status: 200, body: { data: {}, txid: "46" } },
    ...extra,
  };
}

test("signs in with a dev server and reads a channel", async () => {
  const app = await open("./App.tsx", { network: baseRoutes(), locale: "en-US" });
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
  const app = await open("./App.tsx", {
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
  const app = await open("./App.tsx", {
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
  const app = await open("./App.tsx", {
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
  const app = await open("./App.tsx", {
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
  const app = await open("./App.tsx", {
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
  const app = await open("./App.tsx", {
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

test("opens a thread, shows replies and sends a reply with parent_id", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:thread reply")).toBe(false);
  expect(app.shows("text:Replies · 1")).toBe(true);
  await app.press("text:Replies · 1");
  await app.waitFor("text:thread reply");
  expect(app.shows("text:Thread")).toBe(true);

  await app.type("id:composer", "thread answer");
  await app.press("text:Send");
  await app.waitFor("text:thread answer");
  const post = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(post).toBeDefined();
  const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(body.parent_id).toBe("m1");
  expect(body.channel_id).toBe("c1");
  expect(body.content).toBe("thread answer");
  await app.waitFor("text:Sending…", { state: "gone" });

  await app.press("text:Close");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:thread reply")).toBe(false);
});

test("does not offer plaintext sending in an encrypted channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");
  expect(app.count("id:composer")).toBe(0);
});

test("edits, deletes and reacts to messages", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");

  await app.press("id:message-m2 >> text:Edit");
  await app.waitFor("text:Editing message");
  expect(app.value("id:composer")).toBe("older message");
  await app.clear("id:composer");
  await app.type("id:composer", "edited message");
  await app.press("text:Save");
  await app.waitFor("text:edited message");
  const editRequest = app
    .requests()
    .find((request) => request.method === "PATCH");
  expect(editRequest).toBeDefined();
  expect(editRequest!.url).toContain("/api/messages/m2");
  expect(JSON.parse(editRequest!.body ?? "{}").content).toBe("edited message");
  await app.waitFor("text:Editing message", { state: "gone" });
  await app.waitFor("id:edited-m2");
  expect(app.shows("label:Edited")).toBe(true);

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-m1 >> text:👍");
  await app.waitFor("label:👍 1");
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(reactionPost).toBeDefined();
  expect(JSON.parse(reactionPost!.body ?? "{}").emoji).toBe("👍");
  expect(typeof JSON.parse(reactionPost!.body ?? "{}").id).toBe("string");

  await app.press("label:👍 1");
  await app.waitFor("label:👍 1", { state: "gone" });
  const reactionDelete = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" &&
        request.url.includes("/api/messages/m1/reactions?emoji="),
    );
  expect(reactionDelete).toBeDefined();

  const answerDeleteMessage = expectConfirmDialog(
    app,
    "Delete this message?",
    "Delete",
    "delete",
  );
  await app.press("id:message-m2 >> text:Delete");
  await answerDeleteMessage();
  await app.waitFor("id:message-m2", { state: "gone" });
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" && request.url.endsWith("/api/messages/m2"),
    );
  expect(deleteRequest).toBeDefined();
});

test("uploads an attachment and sends its id with the message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          body: {
            data: {
              attachment_id: "att-1",
              upload_url: "https://upload.test/att-1",
              storage_key: `attachments/c1/${String(body.file_name)}`,
            },
            txid: null,
          },
        };
      },
      "PUT https://upload.test/att-1": { status: 200, body: "" },
      "GET https://zoo.test/api/attachments/att-1/url": {
        status: 200,
        body: {
          data: {
            id: "att-1",
            download_url: "https://files.test/att-1",
            file_name: "photo.png",
            file_size: 4,
            content_type: "image/png",
          },
        },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");

  app.onPick(() => [
    { name: "photo.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) },
  ]);
  await app.press("label:Attach files");
  await app.waitFor("text:photo.png");
  const presign = app
    .requests()
    .find((request) => request.url.endsWith("/api/attachments/presign"));
  expect(presign).toBeDefined();
  const presignBody = JSON.parse(presign!.body ?? "{}") as Record<string, unknown>;
  expect(presignBody.channel_id).toBe("c1");
  expect(presignBody.file_name).toBe("photo.png");
  expect(presignBody.file_size).toBe(4);
  const upload = app
    .requests()
    .find((request) => request.method === "PUT" && request.url === "https://upload.test/att-1");
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("image/png");

  await app.press("text:Send");
  await app.waitUntil(() =>
    app.requests().some((request) =>
      request.method === "POST" && request.url.endsWith("/api/messages"),
    ),
  );
  const post = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(body.attachment_ids).toEqual(["att-1"]);
  expect(body.content).toBe("");
  await app.waitUntil(() =>
    app.requests().some((request) => request.url.endsWith("/api/attachments/att-1/url")),
  );
  await app.waitFor("text:Sending…", { state: "gone" });
});

test("renders MFM spans and opens links", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m1", {
              id: "m1",
              user_id: "u2",
              channel_id: "c1",
              content: "hello **bold** :smile: [site](https://example.com) $[jelly jump]",
              created_at: "2026-12-30 01:02:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: {
                  id: "u2",
                  user_name: "bob",
                  display_name: "Bob",
                  avatar_url: null,
                },
              },
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("hello bold 😄 site <https://example.com>")),
  );
  await app.waitFor("text:jump");
  expect(app.shows("id:mfm-effect-jelly")).toBe(true);
  expect(app.texts().some((text) => text.includes("bold"))).toBe(true);
  await app.press("text:site");
  expect(app.openedUrls()).toEqual(["https://example.com"]);
});

test("searches messages and opens the result's channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/search*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("type") === "files") {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "att-9",
                  kind: "file",
                  channel_id: "c1",
                  channel_name: "general",
                  is_dm: false,
                  message_id: "m1",
                  author: { display_name: "Bob", user_name: "bob" },
                  file_name: "notes.pdf",
                  snippet: "notes.pdf",
                  created_at: "2026-12-30 01:02:03.000",
                },
              ],
              next_cursor: null,
              searched_until: "2026-12",
            },
          };
        }
        return {
          status: 200,
          body: {
            items: [
              {
                id: "m1",
                kind: "message",
                channel_id: "c1",
                channel_name: "general",
                is_dm: false,
                author: { display_name: "Bob", user_name: "bob" },
                snippet: "hello from shape",
                created_at: "2026-12-30 01:02:03.000",
              },
            ],
            next_cursor: "cursor-2",
            searched_until: "2026-12",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Search");
  await app.waitFor("id:search-input");
  await app.type("id:search-input", "hello");
  await app.press("id:search-run");
  await app.waitFor("text:hello from shape");
  const searchRequest = app
    .requests()
    .find((request) => request.url.includes("/api/search?"));
  expect(searchRequest).toBeDefined();
  expect(new URL(searchRequest!.url).searchParams.get("q")).toBe("hello");
  expect(new URL(searchRequest!.url).searchParams.get("type")).toBe("all");
  expect(app.shows("text:Load more")).toBe(true);

  await app.press("text:Files");
  await app.waitFor("text:notes.pdf");
  const fileRequest = app
    .requests()
    .filter((request) => request.url.includes("/api/search?"))
    .at(-1);
  expect(new URL(fileRequest!.url).searchParams.get("type")).toBe("files");

  await app.press("text:notes.pdf");
  await app.waitFor("text:hello from shape");
  expect(app.shows("id:search-results")).toBe(false);
});

test("creates a channel and starts a direct message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "c-new",
              channel_name: body.channel_name,
              description: body.description,
              is_private: body.is_private,
            },
            txid: "50",
          },
        };
      },
      "POST https://zoo.test/api/dms": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        expect(body.encrypted).toBe(false);
        return {
          status: 201,
          body: {
            data: {
              id: "dm-new",
              channel_name: "dm:u1:u2",
              description: null,
              is_private: true,
              encrypted: false,
            },
            txid: "51",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.type("id:create-channel-name", "design");
  await app.type("id:create-channel-description", "Design team");
  await app.press("text:Private channel");
  await app.press("id:create-channel-submit");
  await app.waitFor("text:design");
  const channelRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/channels"));
  expect(channelRequest).toBeDefined();
  expect(JSON.parse(channelRequest!.body ?? "{}")).toEqual({
    channel_name: "design",
    description: "Design team",
    is_private: true,
  });

  await app.press("label:Back");
  await app.waitFor("text:design");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.press("text:Direct message");
  await app.press("id:dm-user-u2");
  await app.press("id:create-dm-submit");
  await app.waitFor("text:Bob");
  const dmRequest = app.requests().find((request) => request.url.endsWith("/api/dms"));
  expect(dmRequest).toBeDefined();
  expect(JSON.parse(dmRequest!.body ?? "{}")).toEqual({
    target_user_ids: ["u2"],
    encrypted: false,
  });
});

test("creates an encrypted channel and an encrypted direct message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "c-vault",
              channel_name: body.channel_name,
              description: body.description,
              is_private: body.is_private,
              encrypted: body.encrypted === true,
              membership_epoch: "1",
            },
            txid: "52",
          },
        };
      },
      "POST https://zoo.test/api/dms": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "dm-secret",
              channel_name: "edm:u1:u2",
              description: null,
              is_private: true,
              encrypted: body.encrypted === true,
              membership_epoch: "1",
            },
            txid: "53",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.type("id:create-channel-name", "vault");
  await app.press("text:Private channel");
  await app.press("id:create-channel-encrypted");
  await app.press("id:create-channel-submit");
  await app.waitFor("text:vault");
  const channelRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/channels"));
  expect(channelRequest).toBeDefined();
  expect(JSON.parse(channelRequest!.body ?? "{}")).toEqual({
    channel_name: "vault",
    description: null,
    is_private: true,
    encrypted: true,
  });

  await app.press("label:Back");
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.press("text:Direct message");
  await app.press("id:dm-user-u2");
  await app.press("id:create-dm-encrypted");
  const answerEncryptDm = expectConfirmDialog(
    app,
    "Encrypt this DM?",
    "Encrypt",
    "encrypt",
  );
  await app.press("id:create-dm-submit");
  await answerEncryptDm();
  await app.waitFor("text:Bob");
  const dmRequest = app.requests().find((request) => request.url.endsWith("/api/dms"));
  expect(dmRequest).toBeDefined();
  expect(JSON.parse(dmRequest!.body ?? "{}")).toEqual({
    target_user_ids: ["u2"],
    encrypted: true,
  });
});

test("pins and unpins a channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let pinned = false;
  let version = 1;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channel-pins": () => ({
        status: 200,
        body: {
          pins: pinned ? [{ channel_id: "c1", position: 0 }] : [],
          version,
        },
      }),
      "POST https://zoo.test/api/channel-pins": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          channel_id: "c1",
          expected_version: 1,
        });
        pinned = true;
        version = 2;
        return { status: 200, body: { data: { version: 2 }, txid: "60" } };
      },
      "DELETE https://zoo.test/api/channel-pins/*": (request: StubRequest) => {
        expect(request.url).toContain("/api/channel-pins/c1?expected_version=2");
        pinned = false;
        version = 3;
        return { status: 200, body: { data: { version: 3 }, txid: "61" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.press("text:Pin");
  await app.waitFor("text:Unpin");
  expect(pinned).toBe(true);
  await app.press("text:Unpin");
  await app.waitFor("text:Pin");
  expect(pinned).toBe(false);
});

test("changes the notification level for a channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patches: Record<string, unknown>[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/channel_notification_settings": () =>
        shapeResponse([
          insert("u1:c1", {
            user_id: "u1",
            channel_id: "c1",
            notification_level: "mentions",
          }),
        ]),
      "PATCH https://zoo.test/api/channels/c1/notification-settings": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patches.push(body);
        if (body.level === "mute") {
          return { status: 500, body: { error: "cannot change" } };
        }
        return {
          status: 200,
          body: { data: { level: body.level }, txid: "70" },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("id:channel-notify >> text:Mentions")).toBe(true);

  await app.press("id:channel-notify");
  await app.waitFor("text:Channel notification settings");
  await app.waitFor("text:Account · general");
  await app.press("text:All messages");
  await app.waitFor("id:channel-notify >> text:All");
  expect(patches).toEqual([{ level: "all" }]);

  await app.press("text:Mute");
  await app.waitFor("text:Could not update the notification setting. cannot change");
  expect(patches).toEqual([{ level: "all" }, { level: "mute" }]);
  expect(app.shows("id:channel-notify >> text:All")).toBe(true);
  await app.press("text:Close");
  await app.waitFor("text:Channel notification settings", { state: "gone" });
});

test("encodes and decodes keyword notification RPC messages", () => {
  expect(encodeGetNotificationKeywordsRequest().length).toBe(0);
  expect(Array.from(encodeAddNotificationKeyword({ keyword: "Zoo", in_app_only: false }))).toEqual([
    0x0a, 0x05, 0x0a, 0x03, 0x5a, 0x6f, 0x6f,
  ]);
  expect(
    Array.from(encodeSetNotificationKeywordDelivery({ keyword: "Zoo", in_app_only: true })),
  ).toEqual([0x1a, 0x07, 0x0a, 0x03, 0x5a, 0x6f, 0x6f, 0x10, 0x01]);
  expect(Array.from(encodeRemoveNotificationKeyword("Zoo"))).toEqual([
    0x12, 0x03, 0x5a, 0x6f, 0x6f,
  ]);
  const response = new Uint8Array([
    0x0a, 0x08, 0x0a, 0x04, 0x5a, 0x6f, 0x6f, 0x32, 0x10, 0x01,
    0x0a, 0x05, 0x0a, 0x03, 0x61, 0x79, 0x61,
  ]);
  expect(decodeNotificationKeywordsResponse(response)).toEqual([
    { keyword: "Zoo2", in_app_only: true },
    { keyword: "aya", in_app_only: false },
  ]);
});

test("manages notification keywords in settings", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let keywords: { keyword: string; in_app_only: boolean }[] = [];
  const updates: string[] = [];
  const encodeResponse = () => {
    const bytes: number[] = [];
    for (const item of keywords) {
      const word = [...item.keyword].map((char) => char.charCodeAt(0));
      const inner = [0x0a, word.length, ...word];
      if (item.in_app_only) inner.push(0x10, 0x01);
      bytes.push(0x0a, inner.length, ...inner);
    }
    return String.fromCharCode(...bytes);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/rpc/zoo.keywords.v1.KeywordService/GetNotificationKeywords": (
        request: StubRequest,
      ) => {
        expect(request.headers["content-type"]).toBe("application/proto");
        expect(request.headers["connect-protocol-version"]).toBe("1");
        return {
          status: 200,
          headers: { "content-type": "application/proto" },
          body: encodeResponse(),
        };
      },
      "POST https://zoo.test/api/rpc/zoo.keywords.v1.KeywordService/UpdateNotificationKeyword": (
        request: StubRequest,
      ) => {
        const body = request.body ?? "";
        updates.push(body);
        const first = body.charCodeAt(0);
        if (first === 0x0a) {
          expect(body).toContain("Zoo");
          if (!keywords.some((item) => item.keyword === "Zoo")) {
            keywords.push({ keyword: "Zoo", in_app_only: false });
          }
        } else if (first === 0x1a) {
          expect(body).toContain("Zoo");
          expect(body.charCodeAt(body.length - 1)).toBe(1);
          keywords = keywords.map((item) => ({ ...item, in_app_only: true }));
        } else if (first === 0x12) {
          expect(body).toContain("Zoo");
          keywords = [];
        }
        return {
          status: 200,
          headers: { "content-type": "application/proto" },
          body: encodeResponse(),
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.press("id:settings-keywords");
  await app.waitFor("id:keyword-input");
  await app.waitFor("text:Account · 0/10");
  expect(app.shows("text:You can register up to 10 keywords.")).toBe(false);

  await app.type("id:keyword-input", "Zoo");
  await app.press("id:keyword-add");
  await app.waitFor("text:Zoo");
  expect(app.value("id:keyword-input")).toBe("");
  expect(app.accessibility("id:keyword-device-Zoo")?.checked).toBe("true");

  await app.press("id:keyword-device-Zoo");
  await app.waitFor("text:Account · 1/10");
  await app.waitFor("id:keyword-device-Zoo");
  expect(app.accessibility("id:keyword-device-Zoo")?.checked).toBe("false");

  await app.type("id:keyword-input", "Zoo");
  await app.waitFor("text:This keyword is already registered.");
  await app.press("id:keyword-remove-Zoo");
  await app.waitFor("id:keyword-remove-Zoo", { state: "gone" });
  await app.waitFor("text:Account · 0/10");
  expect(updates.length).toBe(3);
  expect(updates[0].charCodeAt(0)).toBe(0x0a);
  expect(updates[1].charCodeAt(0)).toBe(0x1a);
  expect(updates[2].charCodeAt(0)).toBe(0x12);
});

test("shows device notifications for new unread notifications and cleans them up", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const shown: Record<string, unknown>[] = [];
  const closed: string[] = [];
  const badges: number[] = [];
  const queuedLive: unknown[] = [];
  const liveWaiters: ((response: unknown) => void)[] = [];
  const deliverLive = (messages: unknown[]) => {
    const response = shapeResponse(messages);
    const waiter = liveWaiters.shift();
    if (waiter) waiter(response);
    else queuedLive.push(response);
  };
  const liveResponse = () =>
    queuedLive.length > 0
      ? queuedLive.shift()
      : new Promise((resolve) => liveWaiters.push(resolve));
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: {
        "Notifications.permission": () => "granted",
        "Notifications.requestPermission": () => "granted",
        "Notifications.show": (options: unknown) => {
          shown.push(options as Record<string, unknown>);
          return true;
        },
        "Notifications.close": (id: string) => {
          closed.push(id);
        },
        "Notifications.closeAll": () => undefined,
        "Notifications.setBadge": (count: number) => {
          badges.push(count);
        },
        "Notifications.on": () => () => {},
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me/profile": {
        status: 200,
        body: { dnd_until: null },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
        if (url.searchParams.get("live") === "true") return liveResponse();
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitUntil(() =>
    app.requests().some((request) => request.url.endsWith("/api/users/me/profile")),
  );
  await app.wait(20);
  const notification = (overrides: Record<string, unknown> = {}) => ({
    id: "n1",
    user_id: "u1",
    actor_id: "u2",
    channel_id: "c1",
    message_id: "m1",
    notification_type: "mention",
    is_read: "f",
    created_at: "2026-12-30 01:02:03.000",
    in_app_only: "f",
    display_data: {
      actor: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
      channel: { id: "c1", channel_name: "general", is_dm: false, encrypted: false },
      message: { id: "m1", user_id: "u2", content: "hello there" },
    },
    ...overrides,
  });
  const n1 = notification();
  deliverLive([insert("n1", n1)]);
  await app.waitUntil(() => shown.length === 1);
  const showId1 = String(shown[0].id);
  expect(showId1.startsWith("zoo:")).toBe(true);
  expect(shown[0].title).toBe("Bob · #general");
  expect(shown[0].body).toBe("hello there");
  await app.waitUntil(() => badges.includes(1));

  // The open channel does not notify while the app is active.
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  deliverLive([
    insert("n2", notification({ id: "n2", display_data: {
      actor: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
      channel: { id: "c1", channel_name: "general", is_dm: false, encrypted: false },
      message: { id: "m1", user_id: "u2", content: "focused channel" },
    } })),
  ]);
  deliverLive([insert("n3", notification({ id: "n3", in_app_only: "t" }))]);
  await app.wait(60);
  expect(shown.length).toBe(1);

  deliverLive([
    insert("n4", notification({
      id: "n4",
      channel_id: "c2",
      message_id: "m3",
      display_data: {
        actor: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
        channel: { id: "c2", channel_name: "random", is_dm: false, encrypted: false },
        message: { id: "m3", user_id: "u2", content: "random alert" },
      },
    })),
  ]);
  await app.waitUntil(() => shown.length === 2);
  expect(shown[1].title).toBe("Bob · #random");
  expect(shown[1].body).toBe("random alert");

  deliverLive([
    {
      headers: { operation: "update" },
      key: "n1",
      value: { ...n1, is_read: "t" },
    },
  ]);
  await app.waitUntil(() => closed.includes(showId1));

  await app.press("label:Notifications");
  await app.waitFor("id:notification-n4");
  await app.press("id:notification-n4");
  await app.waitFor("text:random message");
  await app.waitUntil(() =>
    app.requests().some((request) => {
      if (request.method !== "POST" || !request.url.endsWith("/api/notifications/read")) return false;
      const body = JSON.parse(request.body ?? "{}") as { ids?: string[] };
      return body.ids?.includes("n4") === true;
    }),
  );
  expect(closed.includes(String(shown[1].id))).toBe(true);
});

test("updates device notification permission, settings, keyword delivery and DND", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const shown: Record<string, unknown>[] = [];
  let permission = "default";
  let requestPermissionCalls = 0;
  let closeAllCalls = 0;
  let dndUntil: string | null = null;
  let profileRequests = 0;
  const queuedLive: unknown[] = [];
  const liveWaiters: ((response: unknown) => void)[] = [];
  const deliverLive = (messages: unknown[]) => {
    const response = shapeResponse(messages);
    const waiter = liveWaiters.shift();
    if (waiter) waiter(response);
    else queuedLive.push(response);
  };
  const liveResponse = () =>
    queuedLive.length > 0
      ? queuedLive.shift()
      : new Promise((resolve) => liveWaiters.push(resolve));
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: {
        "Notifications.permission": () => permission,
        "Notifications.requestPermission": () => {
          requestPermissionCalls += 1;
          permission = "granted";
          return permission;
        },
        "Notifications.show": (options: unknown) => {
          shown.push(options as Record<string, unknown>);
          return true;
        },
        "Notifications.close": () => undefined,
        "Notifications.closeAll": () => {
          closeAllCalls += 1;
        },
        "Notifications.setBadge": () => undefined,
        "Notifications.on": () => () => {},
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me/profile": () => {
        profileRequests += 1;
        return { status: 200, body: { dnd_until: dndUntil } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
        if (url.searchParams.get("live") === "true") return liveResponse();
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitUntil(() => profileRequests > 0);
  await app.wait(20);
  await app.press("text:Settings");
  await app.waitFor("id:device-notifications-settings");
  expect(app.shows("text:Turn on device notifications to allow them in your system settings.")).toBe(true);
  expect(app.accessibility("id:device-notifications-toggle")?.checked).toBe("false");
  await app.press("id:device-notifications-toggle");
  await app.waitUntil(() => requestPermissionCalls === 1);
  await app.waitFor("id:device-notifications-toggle");
  expect(app.accessibility("id:device-notifications-toggle")?.checked).toBe("true");
  expect(app.storage()["zoo.nsh.notifications.enabled"]).toBe("true");
  await app.press("id:settings-close");
  await app.waitFor("id:device-notifications-settings", { state: "gone" });

  const keyword = (id: string, inAppOnly: string) => ({
    id,
    user_id: "u1",
    actor_id: "u2",
    channel_id: "c2",
    message_id: "m3",
    notification_type: "keyword",
    is_read: "f",
    created_at: "2026-12-30 01:02:03.000",
    in_app_only: inAppOnly,
    display_data: {
      actor: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
      channel: { id: "c2", channel_name: "random", is_dm: false, encrypted: false },
      message: { id: "m3", user_id: "u2", content: "" },
    },
  });
  deliverLive([insert("quiet", keyword("quiet", "t"))]);
  deliverLive([insert("loud", keyword("loud", "f"))]);
  await app.waitUntil(() => shown.length === 1);
  expect(shown[0].title).toBe("Bob · #random");
  expect(shown[0].body).toBe("Bob posted a message");

  await app.press("text:Settings");
  await app.waitFor("id:device-notifications-settings");
  await app.press("id:device-notifications-toggle");
  await app.waitUntil(() => closeAllCalls > 0);
  expect(app.storage()["zoo.nsh.notifications.enabled"]).toBe("false");
  await app.waitFor("id:device-notifications-toggle");
  expect(app.accessibility("id:device-notifications-toggle")?.checked).toBe("false");
  await app.press("id:settings-close");
  await app.waitFor("id:device-notifications-settings", { state: "gone" });
  deliverLive([insert("off", keyword("off", "f"))]);
  await app.wait(60);
  expect(shown.length).toBe(1);

  await app.press("text:Settings");
  await app.waitFor("id:device-notifications-settings");
  await app.press("id:device-notifications-toggle");
  await app.waitFor("id:device-notifications-toggle");
  expect(app.accessibility("id:device-notifications-toggle")?.checked).toBe("true");
  await app.press("id:settings-close");
  await app.waitFor("id:device-notifications-settings", { state: "gone" });

  dndUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const beforeDnd = profileRequests;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(() => profileRequests > beforeDnd);
  await app.wait(20);
  deliverLive([insert("dnd", keyword("dnd", "f"))]);
  await app.wait(60);
  expect(shown.length).toBe(1);

  dndUntil = null;
  const beforeClear = profileRequests;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(() => profileRequests > beforeClear);
  await app.wait(20);
  deliverLive([insert("after-dnd", keyword("after-dnd", "f"))]);
  await app.waitUntil(() => shown.length === 2);
});

test("renders custom emoji images and server shortcodes in MFM", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emojis": {
        status: 200,
        body: [
          {
            name: "party",
            url: "/api/emoji-images/party.png",
            aliases: ["party_alt"],
            category: "",
            width: 2,
            height: 1,
          },
        ],
      },
      "GET https://zoo.test/api/emoji-shortcodes": {
        status: 200,
        body: { shortcodes: { smile: "😄" } },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:message-m-emoji");
  await app.waitFor("id:emoji-image-party_alt");
  await app.waitFor("id:emoji-image-embedded_hi");
  expect(app.shows("label::party_alt:")).toBe(true);
  expect(app.shows("id:emoji-image-missing")).toBe(false);
  expect(app.texts().some((text) => text.includes(":missing:"))).toBe(true);
  expect(app.texts().some((text) => text.includes("😄"))).toBe(true);
});

test("hides a sensitive image until tapped and can hide it again", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:message-m-sensitive");
  await app.waitFor("id:sensitive-cover");
  expect(app.shows("text:Sensitive image")).toBe(true);
  expect(app.shows("id:attachment-image-att-sensitive")).toBe(false);

  await app.press("id:sensitive-cover");
  await app.waitFor("id:attachment-image-att-sensitive");
  expect(app.shows("id:sensitive-cover")).toBe(false);
  await app.press("id:sensitive-hide");
  await app.waitFor("id:sensitive-cover");
  expect(app.shows("id:attachment-image-att-sensitive")).toBe(false);
});

test("translates a message when the Labs feature is enabled", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let calls = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/translate": (request: StubRequest) => {
        calls += 1;
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          message_id: "m1",
          target_lang: "en",
        });
        return {
          status: 200,
          body: {
            data: { translated_text: "Hello translated", target_lang: "en" },
            txid: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:Message translation");
  await app.press("id:labs-translation");
  await app.waitFor("id:labs-translation");
  expect(app.accessibility("id:labs-translation")?.checked).toBe("true");
  await app.press("text:Close");
  await app.waitFor("text:Message translation", { state: "gone" });
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("id:translate-m1");

  await app.press("id:translate-m1");
  await app.waitFor("text:Hello translated");
  await app.waitFor("text:Translated by PLaMo 3 Translate");
  expect(calls).toBe(1);
  expect(app.shows("text:Show original")).toBe(true);

  await app.press("id:translate-m1");
  await app.waitFor("id:translation-m1", { state: "gone" });
  expect(app.shows("text:Show translation")).toBe(true);
  await app.press("id:translate-m1");
  await app.waitFor("id:translation-m1");
  expect(calls).toBe(1);
});

test("translates a plaintext composer draft and restores it with undo", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const bodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.labs.translation": "true",
    },
    network: baseRoutes({
      "POST https://zoo.test/api/translate": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        bodies.push(body);
        const text = body.target_lang === "ja" ? "こんにちは" : "Hello draft";
        return {
          status: 200,
          body: {
            data: { translated_text: text, target_lang: body.target_lang },
            txid: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:composer");
  await app.waitFor("id:composer-translate");
  expect(app.enabled("id:composer-translate")).toBe(false);
  await app.type("id:composer", "draft text");
  expect(app.enabled("id:composer-translate")).toBe(true);

  await app.press("id:composer-translate");
  await app.waitFor("id:composer-translate-sheet");
  await app.press("id:composer-translate-option-en");
  await app.waitUntil(() => app.value("id:composer") === "Hello draft");
  expect(bodies[0]).toEqual({
    channel_id: "c1",
    text: "draft text",
    target_lang: "en",
  });
  await app.waitFor("id:composer-translate-undo");
  await app.press("id:composer-translate-undo");
  await app.waitUntil(() => app.value("id:composer") === "draft text");
  await app.waitFor("id:composer-translate-undo", { state: "gone" });

  await app.press("id:composer-translate");
  await app.waitFor("id:composer-translate-sheet");
  await app.press("id:composer-translate-option-ja-polite");
  await app.waitUntil(() => app.value("id:composer") === "こんにちは");
  expect(bodies[1]).toEqual({
    channel_id: "c1",
    text: "draft text",
    target_lang: "ja",
    form: "polite",
  });
});

test("inserts standard and custom emoji from the composer picker", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emojis": {
        status: 200,
        body: [
          {
            name: "party",
            url: "/api/emoji-images/party.png",
            aliases: [],
            category: "",
            width: 1,
            height: 1,
          },
        ],
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "hi");
  await app.press("id:composer-emoji");
  await app.waitFor("text:Choose emoji");
  await app.press("id:emoji-pick-custom-party");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hi:party:");
  await app.press("id:composer-emoji");
  await app.press("id:emoji-pick-😀");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hi:party:😀");
});

test("shows a link preview card through Summaly and the media proxy", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let summalyRequests = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://summaly.test/url",
      },
      "GET https://zoo.test/media-proxy-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://media.test/proxy",
      },
      "GET https://summaly.test/url*": (request: StubRequest) => {
        summalyRequests += 1;
        const url = new URL(request.url);
        expect(url.searchParams.get("url")).toBe("https://example.com/article");
        expect(request.headers["authorization"]).toBeUndefined();
        return {
          status: 200,
          body: {
            title: "Example title",
            description: "Example description",
            sitename: "Example Site",
            thumbnail: "https://img.test/thumb.png",
            icon: "https://img.test/icon.png",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Example title");
  await app.waitFor("text:Example description");
  expect(app.shows("text:Example Site")).toBe(true);
  expect(app.shows("id:link-preview-image")).toBe(true);
  expect(summalyRequests).toBe(1);
});

test("creates, reads, edits and deletes channel notes", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let notes = [
    {
      id: "n1",
      channel_id: "c1",
      title: "Runbook",
      content: "Body with **bold** $[clickable.ev=note Press]",
      position: 0,
      version: 1,
      created_user_id: "u1",
      created_at: "2026-12-30T01:00:00.000",
      updated_at: "2026-12-30T01:00:00.000",
      order_token: "tok",
    },
  ];
  let patchBody: Record<string, unknown> | null = null;
  let deleteBody: Record<string, unknown> | null = null;
  let createBody: Record<string, unknown> | null = null;
  const summary = (note: typeof notes[number]) => ({
    id: note.id,
    channel_id: note.channel_id,
    title: note.title,
    position: note.position,
    version: note.version,
    created_user_id: note.created_user_id,
    created_at: note.created_at,
    updated_at: note.updated_at,
    order_token: note.order_token,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: notes.map(summary), txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/notes/n1": () => ({
        status: 200,
        body: { data: notes[0], txid: null },
      }),
      "PATCH https://zoo.test/api/channels/c1/notes/n1": (request: StubRequest) => {
        patchBody = JSON.parse(request.body ?? "{}");
        notes[0] = {
          ...notes[0],
          title: String(patchBody!.title),
          content: String(patchBody!.content),
          version: 2,
        };
        return { status: 200, body: { data: notes[0], txid: "80" } };
      },
      "DELETE https://zoo.test/api/channels/c1/notes/n1": (request: StubRequest) => {
        deleteBody = JSON.parse(request.body ?? "{}");
        notes = [];
        return { status: 200, body: { data: { deleted: true }, txid: "81" } };
      },
      "POST https://zoo.test/api/channels/c1/notes": (request: StubRequest) => {
        createBody = JSON.parse(request.body ?? "{}");
        const note = {
          id: "n2",
          channel_id: "c1",
          title: String(createBody!.title),
          content: String(createBody!.content),
          position: 0,
          version: 1,
          created_user_id: "u1",
          created_at: "2026-12-30T02:00:00.000",
          updated_at: "2026-12-30T02:00:00.000",
          order_token: "tok2",
        };
        notes = [note];
        return { status: 201, body: { data: note, txid: "82" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.press("id:channel-notes");
  await app.waitFor("text:Runbook");
  await app.press("id:note-row-n1");
  await app.waitFor("id:note-edit");
  expect(app.texts().some((text) => text.includes("bold"))).toBe(true);
  expect(app.shows("id:mfm-clickable-note")).toBe(false);
  expect(app.texts().some((text) => text.includes("Press"))).toBe(true);

  await app.press("id:note-edit");
  await app.waitFor("id:note-title-input");
  await app.clear("id:note-title-input");
  await app.type("id:note-title-input", "Runbook updated");
  await app.clear("id:note-content-input");
  await app.type("id:note-content-input", "Updated body");
  await app.press("id:note-save");
  await app.waitFor("text:Updated body");
  expect(patchBody).toEqual({
    title: "Runbook updated",
    content: "Updated body",
    version: 1,
  });

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this note?");
    return "Delete";
  });
  await app.press("id:note-delete");
  await app.waitFor("text:No notes yet.");
  expect(deleteBody).toEqual({ version: 2, permanent: true });

  await app.press("id:note-new");
  await app.waitFor("id:note-title-input");
  await app.type("id:note-title-input", "Second note");
  await app.type("id:note-content-input", "Hello note body");
  await app.press("id:note-save");
  await app.waitFor("text:Hello note body");
  expect(createBody).toEqual({ title: "Second note", content: "Hello note body" });
});

test("shows the Home timeline, posts and deletes a post", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let posted = false;
  let edited = false;
  let deleted = false;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        expect(url.searchParams.get("timeline")).toBe("home");
        const posts: Record<string, unknown>[] = [
          {
            id: "p1",
            user_id: "u2",
            user_name: "bob",
            display_name: "Bob",
            content: "Home post from test",
            created_at: "2026-12-30 01:02:03.000",
            apub: true,
            visibility: "unlisted",
            remote: false,
            replies: 2,
            reposts: 1,
            likes: 3,
          },
        ];
        if (posted && !deleted) {
          posts.unshift({
            id: "p-new",
            user_id: "u1",
            user_name: "alice",
            display_name: "Alice",
            content: edited ? "edited post" : "new post",
            created_at: "2026-12-30 01:10:00.000",
            apub: true,
            visibility: "public",
            remote: false,
            replies: 0,
            reposts: 0,
            likes: 0,
          });
        }
        return { status: 200, body: posts };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        expect(body).toEqual({
          content: "new post",
          visibility: "public",
          apub: true,
        });
        posted = true;
        return { status: 201, body: { id: "p-new" } };
      },
      "PATCH https://zoo.test/api/home/p-new": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({ content: "edited post" });
        edited = true;
        return { status: 204, body: "" };
      },
      "DELETE https://zoo.test/api/home/p-new": () => {
        deleted = true;
        return { status: 204, body: "" };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Home post from test");
  expect(app.shows("text:Reply · 2")).toBe(true);
  expect(app.shows("text:Repost · 1")).toBe(true);
  expect(app.shows("text:Like · 3")).toBe(true);

  await app.type("id:home-composer", "new post");
  await app.press("text:Public");
  await app.press("id:home-post");
  await app.waitFor("text:new post");
  expect(posted).toBe(true);

  await app.press("id:home-edit-p-new");
  await app.waitFor("id:home-edit-input-p-new");
  await app.clear("id:home-edit-input-p-new");
  await app.type("id:home-edit-input-p-new", "edited post");
  await app.press("id:home-edit-save-p-new");
  await app.waitFor("text:edited post");
  expect(edited).toBe(true);
  expect(app.shows("id:home-edit-form-p-new")).toBe(false);
  expect(
    app.requests().some(
      (request) => request.method === "PATCH" && request.url.endsWith("/api/home/p-new"),
    ),
  ).toBe(true);

  const answerDeletePost = expectConfirmDialog(
    app,
    "Delete this post?",
    "Delete",
    "delete",
  );
  await app.press("id:home-post-p-new >> text:Delete");
  await answerDeletePost();
  await app.waitFor("id:home-post-p-new", { state: "gone" });
  expect(deleted).toBe(true);
  expect(
    app.requests().some(
      (request) => request.method === "DELETE" && request.url.endsWith("/api/home/p-new"),
    ),
  ).toBe(true);
});

test("likes, reposts and replies to Home posts", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let liked = false;
  let reposted = false;
  let replyPosted = false;
  const reactionBodies: { method: string; body: Record<string, unknown> }[] = [];
  const repostBodies: { method: string; body: Record<string, unknown> }[] = [];
  let replyBody: Record<string, unknown> | null = null;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": () => ({
        status: 200,
        body: [
          {
            id: "p1",
            user_id: "u2",
            user_name: "bob",
            display_name: "Bob",
            content: "Interactive Home post",
            created_at: "2026-12-30 01:02:03.000",
            apub: true,
            visibility: "public",
            remote: false,
            replies: replyPosted ? 3 : 2,
            reposts: reposted ? 2 : 1,
            reposted,
            likes: liked ? 4 : 3,
            liked,
            my_reaction: liked ? "❤️" : null,
            reactions: [
              { reaction: "❤️", count: liked ? 4 : 3, selected: liked },
            ],
          },
        ],
      }),
      "POST https://zoo.test/api/activitypub/reactions": (request: StubRequest) => {
        reactionBodies.push({
          method: "POST",
          body: JSON.parse(request.body ?? "{}"),
        });
        liked = true;
        return { status: 200, body: { ok: true } };
      },
      "DELETE https://zoo.test/api/activitypub/reactions": (request: StubRequest) => {
        reactionBodies.push({
          method: "DELETE",
          body: JSON.parse(request.body ?? "{}"),
        });
        liked = false;
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/activitypub/reposts": (request: StubRequest) => {
        repostBodies.push({
          method: "POST",
          body: JSON.parse(request.body ?? "{}"),
        });
        reposted = true;
        return { status: 200, body: { ok: true } };
      },
      "DELETE https://zoo.test/api/activitypub/reposts": (request: StubRequest) => {
        repostBodies.push({
          method: "DELETE",
          body: JSON.parse(request.body ?? "{}"),
        });
        reposted = false;
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        replyBody = JSON.parse(request.body ?? "{}");
        replyPosted = true;
        return { status: 201, body: { id: "p-reply" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Interactive Home post");
  await app.waitFor("id:home-like-p1 >> text:Like · 3");
  await app.waitFor("label:❤️ 3");

  await app.press("id:home-like-p1");
  await app.waitFor("id:home-like-p1 >> text:Liked · 4");
  await app.press("id:home-like-p1");
  await app.waitFor("id:home-like-p1 >> text:Like · 3");
  expect(reactionBodies).toEqual([
    { method: "POST", body: { post_id: "p1", reaction: "❤️" } },
    { method: "DELETE", body: { post_id: "p1", reaction: "❤️" } },
  ]);

  await app.press("id:home-repost-p1");
  await app.waitFor("id:home-repost-p1 >> text:Undo repost · 2");
  await app.press("id:home-repost-p1");
  await app.waitFor("id:home-repost-p1 >> text:Repost · 1");
  expect(repostBodies).toEqual([
    { method: "POST", body: { post_id: "p1" } },
    { method: "DELETE", body: { post_id: "p1" } },
  ]);

  await app.press("id:home-reply-p1");
  await app.waitFor("text:Replying to Bob");
  await app.type("id:home-composer", "my reply");
  await app.press("id:home-post");
  await app.waitFor("id:home-reply-p1 >> text:Reply · 3");
  expect(replyBody).toEqual({
    content: "my reply",
    visibility: "unlisted",
    apub: true,
    in_reply_to: "p1",
  });
});

test("shows unread state and a notification inbox", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const notificationShape = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    return shapeResponse([
      insert("n1", {
        id: "n1",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m1",
        notification_type: "mention",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:05:00.000",
        display_data: {
          message: { id: "m1", user_id: "u2", content: "hello from shape" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
        },
      }),
      insert("n2", {
        id: "n2",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m1",
        notification_type: "reaction",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:06:00.000",
        display_data: {
          message: { id: "m1", user_id: "u2", content: "" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
          reactions: [{ id: "r1", user_id: "u2", emoji: "👍" }],
        },
      }),
    ]);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": notificationShape,
      "GET https://zoo.test/api/channel-read-states*": {
        status: 200,
        body: [
          {
            channel_id: "c1",
            has_unread: true,
            last_read_at: null,
            unread_count: 3,
            unread_count_truncated: false,
            first_unread_at: "2026-12-30 01:00:00.000",
          },
        ],
      },
    }),
  });
  await app.waitFor("text:general");
  expect(app.shows("text:3")).toBe(true);
  expect(app.shows("text:2")).toBe(true);
  await app.press("label:Notifications");
  await app.waitFor("text:Bob mentioned you in #general");
  expect(app.shows("text:Bob reacted to your message in #general")).toBe(true);
  expect(app.shows("text:👍")).toBe(true);

  await app.press("text:Mark all read");
  const readRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/notifications/read"));
  expect(readRequest).toBeDefined();
  const readBody = JSON.parse(readRequest!.body ?? "{}") as Record<string, unknown>;
  expect((readBody.ids as string[]).sort()).toEqual(["n1", "n2"]);

  await app.press("text:Bob mentioned you in #general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("label:Notifications");
});

test("caches channels, messages and drafts, and restores them offline", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "unsent draft");
  await app.wait(600);
  const storage = app.storage();
  const saved = JSON.parse(storage["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
  expect(saved.userId).toBe("u1");
  expect(saved.activeChannelId).toBe("c1");
  const drafts = saved.drafts as Record<string, string>;
  expect(drafts.c1).toBe("unsent draft");
  const cachedMessages = (saved.messagesByChannel as Record<string, unknown[]>).c1;
  expect(cachedMessages.length).toBeGreaterThan(0);
  app.dispose();

  const offline = await open("./App.tsx", {
    locale: "en-US",
    storage,
    network: {},
  });
  await offline.waitFor("text:hello from shape");
  expect(offline.shows("text:older message")).toBe(true);
  expect(offline.value("id:composer")).toBe("unsent draft");
  expect(offline.shows("id:composer")).toBe(true);
});

test("persists a plaintext pending send, resolves it after restart, and reuses its id", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          delay: 60000,
          body: { data: { id: body.id, channel_id: body.channel_id, content: body.content }, txid: "42" },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "pending hello");
  await app.press("text:Send");
  await app.waitUntil(() => app.value("id:composer") === "");
  expect(app.shows("text:Sending…")).toBe(true);
  const saved = JSON.parse(app.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
  const pending = saved.pendingSends as Record<string, unknown>[];
  expect(pending.length).toBe(1);
  const pendingId = pending[0].id as string;
  expect(pending[0].text).toBe("pending hello");
  expect(pending[0].channel_id).toBe("c1");
  expect(pending[0].thread_root_id).toBeNull();
  expect(pending[0].key).toBe("c1");
  expect(pending[0].status).toBe("sending");
  expect((saved.drafts as Record<string, string>).c1).toBeUndefined();
  const storage = app.storage();
  app.dispose();

  let resolveCalls = 0;
  const reopened = await open("./App.tsx", {
    locale: "en-US",
    storage,
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages/forwards/resolve": (request: StubRequest) => {
        resolveCalls += 1;
        const body = JSON.parse(request.body ?? "{}") as { ids: string[] };
        expect(body.ids).toContain(pendingId);
        return {
          status: 200,
          body: { data: { items: { [pendingId]: { status: "unavailable" } } } },
        };
      },
      "POST https://zoo.test/api/messages": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          body: { data: { id: body.id, channel_id: body.channel_id, content: body.content }, txid: "42" },
        };
      },
    }),
  });
  await reopened.waitFor("text:pending hello");
  await reopened.waitFor(`id:pending-restore-${pendingId}`);
  expect(reopened.shows(`id:pending-unconfirmed-${pendingId}`)).toBe(true);
  expect(resolveCalls).toBeGreaterThan(0);
  await reopened.waitUntil(() => {
    const cache = JSON.parse(reopened.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
    const list = cache.pendingSends as Record<string, unknown>[];
    return list.length === 1 && list[0].status === "failed";
  });

  await reopened.press(`id:pending-restore-${pendingId}`);
  await reopened.waitFor(`id:message-${pendingId}`, { state: "gone" });
  await reopened.waitFor("text:general");
  expect(reopened.value("id:composer")).toBe("pending hello");
  const recovered = JSON.parse(reopened.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
  expect((recovered.drafts as Record<string, string>).c1).toBe("pending hello");
  expect((recovered.recoveredSends as Record<string, { id: string }>).c1.id).toBe(pendingId);
  expect(recovered.pendingSends).toEqual([]);

  await reopened.press("text:Send");
  await reopened.waitUntil(() =>
    reopened.requests().some((request) =>
      request.method === "POST" && request.url.endsWith("/api/messages"),
    ),
  );
  const post = reopened
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(JSON.parse(post!.body ?? "{}").id).toBe(pendingId);
  await reopened.waitFor("text:pending hello");
  expect(reopened.value("id:composer")).toBe("");
  await reopened.waitUntil(() => {
    const cache = JSON.parse(reopened.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
    return (
      (cache.pendingSends as unknown[]).length === 0 &&
      !(("c1" in ((cache.recoveredSends as Record<string, unknown>) ?? {})))
    );
  });
});

test("keeps an unconfirmed send on resolve failure, retries, and drops the reused id after editing", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const makeCache = (pending: Record<string, unknown>) => JSON.stringify({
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
    messagesByChannel: { c1: [] },
    activeChannelId: "c1",
    drafts: {},
    pendingSends: [pending],
    recoveredSends: {},
    savedAt: Date.now(),
  });
  let failResolve = true;
  let resolveCalls = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.cache.v1": makeCache({
        id: "p-retry",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "retry me",
        created_at: "2026-12-30 01:02:03.000",
        status: "sending",
        attachments: [],
      }),
    },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages/forwards/resolve": (request: StubRequest) => {
        resolveCalls += 1;
        if (failResolve) return { status: 503, body: { error: "resolve unavailable" } };
        const body = JSON.parse(request.body ?? "{}") as { ids: string[] };
        return {
          status: 200,
          body: {
            data: {
              items: Object.fromEntries(body.ids.map((id) => [id, { status: "ok" }])),
            },
          },
        };
      },
    }),
  });
  await app.waitFor("text:retry me");
  await app.waitFor("id:pending-recheck-p-retry");
  expect(app.shows("id:pending-restore-p-retry")).toBe(false);
  expect(app.shows("id:pending-unconfirmed-p-retry")).toBe(true);
  const attempts = resolveCalls;
  failResolve = false;
  await app.press("id:pending-recheck-p-retry");
  await app.waitUntil(() => resolveCalls > attempts);
  await app.waitFor("id:message-p-retry", { state: "gone" });
  await app.waitUntil(() => {
    const cache = JSON.parse(app.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
    return (cache.pendingSends as unknown[]).length === 0;
  });
  app.dispose();

  let sentBody: Record<string, unknown> | null = null;
  const edited = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.cache.v1": makeCache({
        id: "p-edit",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "draft body",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [],
      }),
    },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages/forwards/resolve": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as { ids: string[] };
        return {
          status: 200,
          body: {
            data: {
              items: Object.fromEntries(body.ids.map((id) => [id, { status: "unavailable" }])),
            },
          },
        };
      },
      "POST https://zoo.test/api/messages": (request: StubRequest) => {
        sentBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { id: sentBody.id }, txid: "42" } };
      },
    }),
  });
  await edited.waitFor("id:pending-restore-p-edit");
  await edited.press("id:pending-restore-p-edit");
  await edited.waitFor("id:message-p-edit", { state: "gone" });
  expect(edited.value("id:composer")).toBe("draft body");
  await edited.type("id:composer", " edited");
  await edited.press("text:Send");
  await edited.waitUntil(() => sentBody !== null);
  expect(sentBody!.content).toBe("draft body edited");
  expect(sentBody!.id).not.toBe("p-edit");
  await edited.waitFor("text:draft body edited");
});

test("waits for current connection membership before marking an unavailable send failed", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const liveWaiters: ((response: unknown) => void)[] = [];
  let resolveCalls = 0;
  const cache = {
    version: 1,
    userId: "u1",
    me: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: false, is_guest: false },
    channels: [
      {
        id: "c1",
        channel_name: "general",
        description: "General chat",
        is_private: true,
        is_dm: false,
        encrypted: false,
        membership_epoch: 1,
        archive_at: null,
        deleted_at: null,
        created_at: null,
      },
    ],
    users: [],
    memberships: {},
    messagesByChannel: { c1: [] },
    activeChannelId: "c1",
    drafts: {},
    pendingSends: [
      {
        id: "p-member",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "member wait",
        created_at: "2026-12-30 01:02:03.000",
        status: "sending",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: routesWithoutPostMessages({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          if (url.searchParams.get("live") === "true") {
            return new Promise((resolve) => liveWaiters.push(resolve));
          }
          return shapeResponse([insert("c3:u1", { channel_id: "c3", user_id: "u1" })]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/messages/forwards/resolve": () => {
        resolveCalls += 1;
        return {
          status: 200,
          body: { data: { items: { "p-member": { status: "unavailable" } } } },
        };
      },
    }),
  });
  await app.waitFor("text:member wait");
  await app.waitFor("id:pending-recheck-p-member");
  expect(app.shows("id:pending-restore-p-member")).toBe(false);
  await app.waitUntil(() => liveWaiters.length > 0);
  const delivered = shapeResponse([insert("c1:u1", { channel_id: "c1", user_id: "u1" })]);
  liveWaiters.shift()!(delivered);
  await app.waitFor("id:pending-restore-p-member");
  expect(resolveCalls).toBeGreaterThanOrEqual(2);
  expect(app.shows("id:pending-unconfirmed-p-member")).toBe(true);
});

test("blocks returning a pending send to a non-empty composer", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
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
    messagesByChannel: { c1: [] },
    activeChannelId: "c1",
    drafts: {},
    pendingSends: [
      {
        id: "p-blocked",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "recover me",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages/forwards/resolve": () => ({
        status: 200,
        body: { data: { items: { "p-blocked": { status: "unavailable" } } } },
      }),
    }),
  });
  await app.waitFor("id:pending-restore-p-blocked");
  await app.type("id:composer", "typing now");
  await app.press("id:pending-restore-p-blocked");
  await app.waitFor("text:Send the draft you're editing first");
  expect(app.value("id:composer")).toBe("typing now");
  expect(app.shows("id:pending-restore-p-blocked")).toBe(true);
  await app.clear("id:composer");
  await app.press("id:pending-restore-p-blocked");
  await app.waitFor("id:message-p-blocked", { state: "gone" });
  await app.waitUntil(() => app.value("id:composer") === "recover me");
});

test("shows the edited indicator with an accessible label and edit time", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("m-edited", {
              id: "m-edited",
              user_id: "u2",
              channel_id: "c1",
              content: "edited text",
              created_at: "2026-12-30 01:02:03.000",
              updated_at: "2026-12-30 02:03:04.000",
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
            insert("m-plain", {
              id: "m-plain",
              user_id: "u2",
              channel_id: "c1",
              content: "plain text",
              created_at: "2026-12-30 01:02:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:edited text");
  await app.waitFor("id:edited-m-edited");
  expect(app.shows("label:Edited")).toBe(true);
  expect(app.texts("id:edited-m-edited").join("")).toContain("Edited");
  expect(app.shows("id:edited-m-plain")).toBe(false);
});

test("removes restored pending sends when resolve reports they were delivered or deleted", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let releaseResolve: (() => void) | null = null;
  const resolveGate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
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
    messagesByChannel: { c1: [] },
    activeChannelId: "c1",
    drafts: {},
    pendingSends: [
      {
        id: "p-ok",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "delivered somewhere",
        created_at: "2026-12-30 01:02:03.000",
        status: "sending",
        attachments: [],
      },
      {
        id: "p-deleted",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "deleted elsewhere",
        created_at: "2026-12-30 01:02:04.000",
        status: "sending",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages/forwards/resolve": async (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as { ids: string[] };
        expect(body.ids.slice().sort()).toEqual(["p-deleted", "p-ok"]);
        await resolveGate;
        return {
          status: 200,
          body: {
            data: {
              items: {
                "p-ok": { status: "ok" },
                "p-deleted": { status: "deleted" },
              },
            },
          },
        };
      },
    }),
  });
  await app.waitFor("text:delivered somewhere");
  await app.waitFor("text:deleted elsewhere");
  expect(app.shows("id:pending-restore-p-ok")).toBe(false);
  releaseResolve!();
  await app.waitFor("text:delivered somewhere", { state: "gone" });
  await app.waitFor("text:deleted elsewhere", { state: "gone" });
  await app.waitUntil(() => {
    const stored = JSON.parse(app.storage()["zoo.nsh.cache.v1"] ?? "null") as Record<string, unknown>;
    return (stored.pendingSends as unknown[]).length === 0;
  });
  expect(app.value("id:composer")).toBe("");
});

test("restores pending attachments with the draft and resends them with the original id", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let sentBody: Record<string, unknown> | null = null;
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
    messagesByChannel: { c1: [] },
    activeChannelId: "c1",
    drafts: {},
    pendingSends: [
      {
        id: "p-att",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "caption",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [
          {
            id: "att-1",
            file_name: "photo.png",
            file_size: 4,
            content_type: "image/png",
          },
        ],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: routesWithoutPostMessages({
      "GET https://zoo.test/api/attachments/att-1/url": {
        status: 200,
        body: { data: { download_url: "https://files.test/photo.png" } },
      },
      "POST https://zoo.test/api/messages/forwards/resolve": () => ({
        status: 200,
        body: { data: { items: { "p-att": { status: "unavailable" } } } },
      }),
      "POST https://zoo.test/api/messages": (request: StubRequest) => {
        sentBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { id: sentBody.id }, txid: "42" } };
      },
    }),
  });
  await app.waitFor("id:pending-restore-p-att");
  await app.press("id:pending-restore-p-att");
  await app.waitFor("id:message-p-att", { state: "gone" });
  await app.waitUntil(() => app.value("id:composer") === "caption");
  await app.waitFor("text:photo.png");
  await app.press("text:Send");
  await app.waitUntil(() => sentBody !== null);
  expect(sentBody!.id).toBe("p-att");
  expect(sentBody!.content).toBe("caption");
  expect(sentBody!.attachment_ids).toEqual(["att-1"]);
});

test("drops stale cached messages when the first shape snapshot arrives", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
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
        archive_at: null,
        deleted_at: null,
        created_at: null,
      },
    ],
    users: [],
    memberships: { "c1:u1": true },
    messagesByChannel: {
      c1: [
        {
          id: "stale",
          channel_id: "c1",
          user_id: "u2",
          content: "stale cached message",
          created_at: "2026-12-30 00:00:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          message_kind: "message",
          ciphertext: null,
          display_data: {},
        },
      ],
    },
    activeChannelId: "c1",
    drafts: {},
    savedAt: Date.now(),
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: baseRoutes(),
  });
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:stale cached message")).toBe(false);
});

test("encrypts with Megolm and decrypts on another device through Olm", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as Record<string, unknown>;
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const cross = plan.crossSigning as Record<string, unknown>;
    const signature = plan.deviceSignature as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const oneTimeKeys = registration.one_time_keys as Record<string, unknown>;
    return {
      recovery: begin.recoveryKey as string,
      cross,
      signature,
      device,
      oneTimeKeys,
      deviceId: store.deviceId(),
    };
  };
  const sa = setup(a);
  const sb = setup(b);
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const snapshot = {
    channel_id: "c1",
    membership_epoch: 1,
    user_ids: [userA, userB],
    device_keys: {
      [userA]: { [sa.deviceId]: sa.device },
      [userB]: { [sb.deviceId]: sb.device },
    },
    master_keys: {
      [userA]: sa.cross.master_key,
      [userB]: sb.cross.master_key,
    },
    self_signing_keys: {
      [userA]: sa.cross.self_signing_key,
      [userB]: sb.cross.self_signing_key,
    },
    user_signing_keys: {
      [userA]: sa.cross.user_signing_key,
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };

  let evaluated = JSON.parse(
    a.megolmEvaluate("c1", JSON.stringify([snapshot])),
  ) as Record<string, unknown>;
  let newPins = evaluated.newPins as Record<string, unknown>[];
  expect(newPins.length).toBe(1);
  a.megolmSettlePins(JSON.stringify(newPins), "[]");
  evaluated = JSON.parse(
    a.megolmEvaluate("c1", JSON.stringify([snapshot])),
  ) as Record<string, unknown>;
  expect((evaluated.newPins as unknown[]).length).toBe(0);
  expect(evaluated.deviceCount).toBe(1);

  const start = JSON.parse(a.megolmStart("c1", Date.now())) as Record<string, unknown>;
  expect(start.pending).toBe(1);
  expect(start.claim).toEqual({ [userB]: [sb.deviceId] });
  const oneTimeKeyId = Object.keys(sb.oneTimeKeys)[0];
  const claimed = {
    [userB]: {
      [sb.deviceId]: { [oneTimeKeyId]: sb.oneTimeKeys[oneTimeKeyId] },
    },
  };
  const share = JSON.parse(
    a.megolmShare("c1", JSON.stringify(claimed)),
  ) as Record<string, unknown>;
  expect((share.missing as unknown[]).length).toBe(0);
  const messages = share.messages as Record<string, Record<string, unknown>>;
  expect(messages[userB][sb.deviceId]).toBeDefined();
  a.megolmMarkShared("c1", JSON.stringify([{ user_id: userB, device_id: sb.deviceId }]));

  const mentions = JSON.parse(
    Zoo.encryptedMentions("@bob hello", JSON.stringify({ [userB]: "bob" })),
  );
  expect(mentions.user_ids).toEqual([userB]);
  const attachmentPlaintext = new TextEncoder().encode("attachment from A");
  const encryptedAttachment = a.encryptAttachment(attachmentPlaintext);
  const attachmentFile = JSON.parse(encryptedAttachment.file) as Record<string, unknown>;
  const attachmentInfo = {
    attachment_id: "4c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e83",
    name: "note.txt",
    mimetype: "text/plain",
    size: attachmentPlaintext.byteLength,
    file: attachmentFile,
  };
  expect(a.decryptAttachment(encryptedAttachment.file, encryptedAttachment.ciphertext)).toEqual(
    attachmentPlaintext,
  );
  const encrypted = JSON.parse(
    a.megolmEncrypt(
      "c1",
      JSON.stringify({
        message_id: "m1",
        parent_id: null,
        revision: 0,
        body: "hello from encrypted",
        kind: "message",
        mentions,
        attachments: [attachmentInfo],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  expect(encrypted.epoch).toBe(1);
  expect(JSON.stringify(encrypted.ciphertext)).not.toContain("hello from encrypted");
  expect(JSON.stringify(encrypted.ciphertext)).not.toContain("note.txt");

  const query = {
    device_keys: snapshot.device_keys,
    master_keys: snapshot.master_keys,
    self_signing_keys: snapshot.self_signing_keys,
    user_signing_keys: snapshot.user_signing_keys,
    signatures: snapshot.signatures,
    tofu_pins: {},
  };
  const processed = JSON.parse(
    b.processToDevice(
      JSON.stringify([
        {
          id: "td1",
          sender_user_id: userA,
          type: "m.room.encrypted",
          content: messages[userB][sb.deviceId],
        },
      ]),
      JSON.stringify(query),
    ),
  ) as Record<string, unknown>;
  expect(processed.processed).toEqual(["td1"]);
  expect(processed.roomKeys).toBe(1);
  expect(processed.dropped).toBe(0);

  const row = {
    channel_id: "c1",
    message_id: "m1",
    parent_id: null,
    user_id: userA,
    message_kind: "message",
    epoch: encrypted.epoch,
    revision: 0,
    ciphertext: encrypted.ciphertext,
  };
  const decrypted = JSON.parse(b.decryptMessage(JSON.stringify(row))) as Record<string, unknown>;
  expect(decrypted.status).toBe("decrypted");
  expect(decrypted.body).toBe("hello from encrypted");
  expect(decrypted.sender).toBe("unverified");
  expect(decrypted.attachments).toEqual([attachmentInfo]);

  const restoredKey = b.storageKey();
  const restoredState = b.stateJson();
  const restored = new E2eeStore(userB, restoredState, restoredKey);
  expect(restored.deviceId()).toBe(sb.deviceId);
  expect(restored.secretsRevision()).toBe(1);
  const decryptedAgain = JSON.parse(
    restored.decryptMessage(JSON.stringify(row)),
  ) as Record<string, unknown>;
  expect(decryptedAgain.status).toBe("decrypted");
  expect(decryptedAgain.body).toBe("hello from encrypted");
  expect(decryptedAgain.attachments).toEqual([attachmentInfo]);
});

test("encrypts attachments with a fresh key and rejects tampered ciphertext", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const store = new E2eeStore(userA, null, null);
  const plaintext = new Uint8Array([0, 1, 2, 253, 254, 255, 65, 66, 67]);
  const encrypted = store.encryptAttachment(plaintext);
  expect(encrypted.ciphertext.length).toBe(plaintext.length);
  expect(encrypted.ciphertext).not.toEqual(plaintext);
  const file = JSON.parse(encrypted.file) as Record<string, unknown>;
  expect(file.v).toBe("v2");
  const key = file.key as Record<string, unknown>;
  expect(key.kty).toBe("oct");
  expect(key.alg).toBe("A256CTR");
  expect(key.ext).toBe(true);
  expect(key.key_ops).toEqual(["encrypt", "decrypt"]);
  const k = key.k as string;
  expect(k.includes("+")).toBe(false);
  expect(k.includes("/")).toBe(false);
  expect(k.includes("=")).toBe(false);
  expect(store.decryptAttachment(encrypted.file, encrypted.ciphertext)).toEqual(plaintext);
  const tampered = encrypted.ciphertext.slice();
  tampered[0] ^= 1;
  expect(() => store.decryptAttachment(encrypted.file, tampered)).toThrow();
  const second = store.encryptAttachment(plaintext);
  const file2 = JSON.parse(second.file) as Record<string, unknown>;
  const key2 = file2.key as Record<string, unknown>;
  expect(key2.k).not.toBe(key.k);
  expect(file2.iv).not.toBe(file.iv);
  expect(second.ciphertext).not.toEqual(encrypted.ciphertext);
});

test("uploads room keys to the key backup and imports them on a new device", () => {
  const userA = "44444444-4444-4444-8444-444444444444";
  const userB = "55555555-5555-4555-8555-555555555555";
  const channelId = "66666666-6666-4666-8666-666666666666";
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as {
      recoveryKey: string;
      keyId: string;
      secretStorageRequest: Record<string, unknown>;
    };
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      begin,
      plan,
      registration,
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setup(a);
  const infoB = setup(b);
  a.markRegistered();
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const snapshotFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });
  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)])),
  ) as Record<string, unknown>;
  expect(evaluated.deviceCount).toBe(1);
  b.megolmStart(channelId, Date.now());
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const share = JSON.parse(
    b.megolmShare(
      channelId,
      JSON.stringify({
        [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
      }),
    ),
  ) as Record<string, unknown>;
  const messages = share.messages as Record<string, Record<string, unknown>>;
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );
  const processedA = JSON.parse(
    a.processToDevice(
      JSON.stringify([
        {
          id: "td-to-a",
          sender_user_id: userB,
          type: "m.room.encrypted",
          content: messages[userA][infoA.deviceId],
        },
      ]),
      JSON.stringify({
        ...baseKeys,
        user_signing_keys: { [userA]: infoA.cross.user_signing_key },
      }),
    ),
  ) as Record<string, unknown>;
  expect(processedA.roomKeys).toBe(1);
  const encrypted = JSON.parse(
    b.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-backup",
        parent_id: null,
        revision: 0,
        body: "Backup secret",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };

  const planBackup = infoA.plan.backupVersion as Record<string, unknown>;
  const uploadKey = (
    JSON.parse(a.deviceKeys()).keys as Record<string, string>
  )["curve25519:" + infoA.deviceId];
  const currentVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: planBackup.auth_data,
    count: 0,
    upload_key: uploadKey,
  };
  const prepared = JSON.parse(
    a.prepareBackupUpload(JSON.stringify(currentVersion), 1000),
  ) as Record<string, unknown>;
  expect(prepared.status).toBe("upload");
  expect(prepared.version).toBe("1");
  expect(typeof prepared.proof).toBe("string");
  const sessions = (prepared.body as Record<string, unknown>).sessions as unknown[];
  expect(sessions.length).toBe(1);
  a.backupUploadSucceeded(Number(prepared.uploadId));
  expect(
    (JSON.parse(a.prepareBackupUpload(JSON.stringify(currentVersion), 1000)) as Record<string, unknown>)
      .status,
  ).toBe("none");

  const c = new E2eeStore(userA, null, null);
  const deviceC = JSON.parse(c.deviceKeys()) as Record<string, unknown>;
  const keysForC = {
    ...baseKeys,
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device, [c.deviceId()]: deviceC },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
  };
  const secretStorage = {
    default_key_id: infoA.begin.keyId,
    keys: {
      [infoA.begin.keyId]: infoA.begin.secretStorageRequest.key,
    },
    secrets: infoA.begin.secretStorageRequest.secrets,
    secrets_revision: 1,
    slots: infoA.begin.secretStorageRequest.slots,
  };
  c.unlockWithRecoveryKey(JSON.stringify(secretStorage), infoA.begin.recoveryKey);
  c.planResume(
    JSON.stringify(keysForC),
    JSON.stringify({
      versions: [
        {
          version: "1",
          algorithm: currentVersion.algorithm,
          auth_data: currentVersion.auth_data,
          deleted: false,
        },
      ],
    }),
  );
  c.completeSetup(1);
  const importStart = JSON.parse(
    c.prepareBackupImport(JSON.stringify(currentVersion)),
  ) as Record<string, unknown>;
  expect(importStart.status).toBe("import");
  expect(importStart.version).toBe("1");
  expect(c.importBackupPage("1", JSON.stringify(sessions), null)).toBe(1);
  const decrypted = JSON.parse(
    c.decryptMessage(
      JSON.stringify({
        channel_id: channelId,
        message_id: "m-backup",
        parent_id: null,
        user_id: userB,
        message_kind: "message",
        epoch: encrypted.epoch,
        revision: 0,
        ciphertext: encrypted.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decrypted.status).toBe("decrypted");
  expect(decrypted.body).toBe("Backup secret");
  expect(decrypted.sender).toBe("unauthenticated");
  expect(
    (JSON.parse(c.prepareBackupImport(JSON.stringify(currentVersion))) as Record<string, unknown>)
      .status,
  ).toBe("done");
});

test("decrypts and sends end-to-end encrypted messages through the UI", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const setupStore = (store: E2eeStore) => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      backupVersion: plan.backupVersion as Record<string, unknown>,
      registration,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setupStore(a);
  const infoB = setupStore(b);
  a.markRegistered();

  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const recipientsFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });

  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)])),
  ) as Record<string, unknown>;
  expect(evaluated.deviceCount).toBe(1);
  const start = JSON.parse(b.megolmStart(channelId, Date.now())) as Record<string, unknown>;
  expect(start.pending).toBe(1);
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const claimedForA = {
    [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
  };
  const share = JSON.parse(
    b.megolmShare(channelId, JSON.stringify(claimedForA)),
  ) as Record<string, unknown>;
  const messagesToA = share.messages as Record<string, Record<string, unknown>>;
  const toADeviceContent = messagesToA[userA][infoA.deviceId];
  expect(toADeviceContent).toBeDefined();
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );
  const encryptedFromB = JSON.parse(
    b.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-enc",
        parent_id: null,
        revision: 0,
        body: "Welcome to encrypted",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };

  const evaluatedA = JSON.parse(
    a.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userA)])),
  ) as Record<string, unknown>;
  a.megolmSettlePins(JSON.stringify(evaluatedA.newPins), "[]");
  a.megolmStart(channelId, Date.now());
  const encryptedOwn = JSON.parse(
    a.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-own",
        parent_id: null,
        revision: 0,
        body: "original secret",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const stateA = a.stateJson();
  const keyA = a.storageKey();

  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert(channelId, {
          id: channelId,
          channel_name: "secret-room",
          description: null,
          is_private: "t",
          is_dm: "f",
          encrypted: "t",
          membership_epoch: "1",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert(userA, {
          id: userA,
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
        insert(userB, {
          id: userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/channel_users") {
      return shapeResponse([
        insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
        insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
      ]);
    }
    if (url.pathname === "/api/shapes/messages") {
      if (url.searchParams.get("channel_id") === channelId) {
        return shapeResponse([
          insert("m-enc", {
            id: "m-enc",
            user_id: userB,
            channel_id: channelId,
            content: "",
            created_at: "2026-12-30 01:02:03.000",
            updated_at: null,
            deleted_at: null,
            parent_id: null,
            message_kind: "message",
            epoch: String(encryptedFromB.epoch),
            revision: 0,
            ciphertext: encryptedFromB.ciphertext,
            display_data: {
              author: {
                id: userB,
                user_name: "bob",
                display_name: "Bob",
                avatar_url: null,
              },
            },
          }),
          insert("m-own", {
            id: "m-own",
            user_id: userA,
            channel_id: channelId,
            content: "",
            created_at: "2026-12-30 01:03:00.000",
            updated_at: null,
            deleted_at: null,
            parent_id: null,
            message_kind: "message",
            epoch: String(encryptedOwn.epoch),
            revision: 0,
            ciphertext: encryptedOwn.ciphertext,
            display_data: {
              author: {
                id: userA,
                user_name: "alice",
                display_name: "Alice",
                avatar_url: null,
              },
            },
          }),
        ]);
      }
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([
        insert("101", {
          id: "101",
          sender_user_id: userB,
          sender_device_id: infoB.deviceId,
          type: "m.room.encrypted",
          content: toADeviceContent,
        }),
      ]);
    }
    if (
      url.pathname === "/api/shapes/notifications" ||
      url.pathname === "/api/shapes/user_pinned_channels" ||
      url.pathname === "/api/shapes/channel_notification_settings"
    ) {
      return shapeResponse([]);
    }
    return { status: 404, body: { error: "unknown shape" } };
  };

  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
  const bDeviceKeys = JSON.parse(b.deviceKeys()) as {
    keys: Record<string, string>;
  };
  const backupVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: infoA.backupVersion.auth_data,
    count: 0,
    upload_key: bDeviceKeys.keys[`curve25519:${infoB.deviceId}`],
  };
  const appKeysQuery = {
    ...baseKeys,
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
  };
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateA,
      [storageKeys.keyKey]: keyA,
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": shapes,
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: appKeysQuery,
      },
      "GET https://zoo.test/api/e2ee/channels/c3/recipients": {
        status: 200,
        body: { data: recipientsFor(userA), txid: null },
      },
      "POST https://zoo.test/api/e2ee/tofu_pins": {
        status: 200,
        body: { data: { pins: [] }, txid: null },
      },
      "POST https://zoo.test/api/e2ee/keys/claim": {
        status: 200,
        body: {
          data: {
            one_time_keys: {
              [userB]: {
                [infoB.deviceId]: { [bKeyId]: bOneTimeKeys[bKeyId] },
              },
            },
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/to_device": {
        status: 200,
        body: { data: { undelivered: [] }, txid: "10" },
      },
      "POST https://zoo.test/api/e2ee/to_device/ack": {
        status: 200,
        body: { data: { deleted: 1 }, txid: "11" },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 200,
        body: backupVersion,
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions: [], next: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { data: { count: 1 }, txid: "12" },
      },
    },
  });

  await app.waitFor("text:secret-room");
  expect(app.shows("text:Encrypted message")).toBe(true);
  await app.press("text:secret-room");
  await app.waitFor("text:Welcome to encrypted");
  await app.waitFor("text:original secret");
  expect(app.shows("text:Unverified sender")).toBe(false);

  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press("text:Close");
  await app.waitFor("text:This device is unlocked", { state: "gone" });

  await app.type("id:composer", "hi @bob");
  await app.press("text:Send");
  await app.waitUntil(() => app.value("id:composer") === "");
  expect(app.shows("text:hi @bob")).toBe(true);

  const messagePost = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(messagePost).toBeDefined();
  const sentBody = JSON.parse(messagePost!.body ?? "{}") as Record<string, unknown>;
  expect(sentBody.channel_id).toBe(channelId);
  expect(sentBody.content).toBe("");
  expect(sentBody.kind).toBe("message");
  expect(sentBody.epoch).toBe(1);
  expect(sentBody.revision).toBe(0);
  expect(typeof sentBody.ciphertext).toBe("object");
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("hi @bob");
  const mentions = sentBody.mentions as Record<string, unknown>;
  expect(mentions.user_ids).toEqual([userB]);

  const toDevicePost = app
    .requests()
    .find(
      (request) => request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  expect(toDevicePost).toBeDefined();
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    messages?: Record<string, Record<string, unknown>>;
  };
  const deliveredToB = toDeviceBody.messages?.[userB]?.[infoB.deviceId];
  expect(deliveredToB).toBeDefined();

  const processed = JSON.parse(
    b.processToDevice(
      JSON.stringify([
        {
          id: "td-from-a",
          sender_user_id: userA,
          type: "m.room.encrypted",
          content: deliveredToB,
        },
      ]),
      JSON.stringify({
        ...baseKeys,
        user_signing_keys: { [userB]: infoB.cross.user_signing_key },
      }),
    ),
  ) as Record<string, unknown>;
  expect(processed.processed).toEqual(["td-from-a"]);
  expect(processed.roomKeys).toBe(1);
  const decryptedByB = JSON.parse(
    b.decryptMessage(
      JSON.stringify({
        channel_id: channelId,
        message_id: sentBody.id,
        parent_id: null,
        user_id: userA,
        message_kind: "message",
        epoch: sentBody.epoch,
        revision: 0,
        ciphertext: sentBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedByB.status).toBe("decrypted");
  expect(decryptedByB.body).toBe("hi @bob");
  expect(app.requests().some((request) => request.url.endsWith("/api/e2ee/to_device/ack"))).toBe(
    true,
  );
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" && request.url.includes("/api/e2ee/key_backup/keys"),
      ),
  );
  const backupPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.includes("/api/e2ee/key_backup/keys"),
    );
  expect(backupPost).toBeDefined();
  const backupUrl = new URL(backupPost!.url);
  expect(backupUrl.searchParams.get("version")).toBe("1");
  expect(backupUrl.searchParams.get("secrets_revision")).toBe("1");
  expect(backupPost!.headers["x-zoo-backup-proof"]).toBeTruthy();
  const backupBody = JSON.parse(backupPost!.body ?? "{}") as { sessions?: unknown[] };
  expect((backupBody.sessions ?? []).length).toBeGreaterThanOrEqual(1);

  await app.press("id:message-m-own >> text:Edit");
  await app.waitFor("text:Editing message");
  expect(app.value("id:composer")).toBe("original secret");
  await app.clear("id:composer");
  await app.type("id:composer", "edited secret @bob");
  await app.press("text:Save");
  await app.waitFor("text:edited secret @bob");
  await app.waitFor("text:Editing message", { state: "gone" });
  const patchRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "PATCH" && request.url.endsWith("/api/messages/m-own"),
    );
  expect(patchRequest).toBeDefined();
  const patchBody = JSON.parse(patchRequest!.body ?? "{}") as Record<string, unknown>;
  expect(patchBody.content).toBe("");
  expect(patchBody.epoch).toBe(1);
  expect(patchBody.revision).toBe(1);
  expect(typeof patchBody.ciphertext).toBe("object");
  expect(JSON.stringify(patchBody.ciphertext)).not.toContain("edited secret");
  expect(patchBody.mentions).toBeUndefined();
});

test("imports past messages from the key backup on a new device", async () => {
  const userA = "77777777-7777-4777-8777-777777777777";
  const userB = "88888888-8888-4888-8888-888888888888";
  const channelId = "99999999-9999-4999-8999-999999999999";
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as {
      recoveryKey: string;
      keyId: string;
      secretStorageRequest: Record<string, unknown>;
    };
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      begin,
      plan,
      registration,
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setup(a);
  const infoB = setup(b);
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const snapshotFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });
  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)]));
  b.megolmStart(channelId, Date.now());
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const share = JSON.parse(
    b.megolmShare(
      channelId,
      JSON.stringify({
        [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
      }),
    ),
  ) as Record<string, unknown>;
  const messages = share.messages as Record<string, Record<string, unknown>>;
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );
  a.processToDevice(
    JSON.stringify([
      {
        id: "td-backup-a",
        sender_user_id: userB,
        type: "m.room.encrypted",
        content: messages[userA][infoA.deviceId],
      },
    ]),
    JSON.stringify({
      ...baseKeys,
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    }),
  );
  const encrypted = JSON.parse(
    b.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-backup",
        parent_id: null,
        revision: 0,
        body: "Backup secret",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const planBackup = infoA.plan.backupVersion as Record<string, unknown>;
  const aDeviceKeys = JSON.parse(a.deviceKeys()) as { keys: Record<string, string> };
  const currentVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: planBackup.auth_data,
    count: 1,
    upload_key: aDeviceKeys.keys[`curve25519:${infoA.deviceId}`],
  };
  const prepared = JSON.parse(
    a.prepareBackupUpload(JSON.stringify(currentVersion), 1000),
  ) as Record<string, unknown>;
  const sessions = (prepared.body as Record<string, unknown>).sessions as unknown[];

  const c = new E2eeStore(userA, null, null);
  const deviceC = JSON.parse(c.deviceKeys()) as Record<string, unknown>;
  c.unlockWithRecoveryKey(
    JSON.stringify({
      default_key_id: infoA.begin.keyId,
      keys: { [infoA.begin.keyId]: infoA.begin.secretStorageRequest.key },
      secrets: infoA.begin.secretStorageRequest.secrets,
      secrets_revision: 1,
      slots: infoA.begin.secretStorageRequest.slots,
    }),
    infoA.begin.recoveryKey,
  );
  c.planResume(
    JSON.stringify({
      ...baseKeys,
      device_keys: {
        [userA]: { [infoA.deviceId]: infoA.device, [c.deviceId()]: deviceC },
        [userB]: { [infoB.deviceId]: infoB.device },
      },
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    }),
    JSON.stringify({
      versions: [
        {
          version: "1",
          algorithm: currentVersion.algorithm,
          auth_data: currentVersion.auth_data,
          deleted: false,
        },
      ],
    }),
  );
  c.completeSetup(1);
  c.markRegistered();
  const stateC = c.stateJson();
  const keyC = c.storageKey();
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);

  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateC,
      [storageKeys.keyKey]: keyC,
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert(channelId, {
              id: channelId,
              channel_name: "secret-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert(userA, {
              id: userA,
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
            insert(userB, {
              id: userB,
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
            insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          if (url.searchParams.get("channel_id") === channelId) {
            return shapeResponse([
              insert("m-backup", {
                id: "m-backup",
                user_id: userB,
                channel_id: channelId,
                content: "",
                created_at: "2026-12-30 02:03:04.000",
                updated_at: null,
                deleted_at: null,
                parent_id: null,
                message_kind: "message",
                epoch: String(encrypted.epoch),
                revision: 0,
                ciphertext: encrypted.ciphertext,
                display_data: {
                  author: {
                    id: userB,
                    user_name: "bob",
                    display_name: "Bob",
                    avatar_url: null,
                  },
                },
              }),
            ]);
          }
          return shapeResponse([]);
        }
        return shapeResponse([]);
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 200,
        body: currentVersion,
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions, next: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { data: { count: 0 }, txid: null },
      },
    },
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:Backup secret");
  expect(app.shows("text:Sender can't be confirmed")).toBe(true);
  expect(
    app
      .requests()
      .some((request) => request.method === "GET" && request.url.includes("/api/e2ee/key_backup/keys")),
  ).toBe(true);
});

test("offers encryption setup and keeps the recovery key on screen", async () => {
  const userA = "33333333-3333-4333-8333-333333333333";
  const channelId = "c3";
  let deviceRegistered = false;
  let setupPosts = 0;
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert(channelId, {
              id: channelId,
              channel_name: "secret-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert(userA, {
              id: userA,
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
          ]);
        }
        return shapeResponse([]);
      },
      "POST https://zoo.test/api/e2ee/devices": () => {
        deviceRegistered = true;
        return {
          status: 200,
          body: {
            data: {
              device_id: "device",
              one_time_key_counts: { signed_curve25519: 50 },
              unused_fallback_key_types: ["signed_curve25519"],
            },
            txid: "1",
          },
        };
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: { default_key_id: null },
      },
      "POST https://zoo.test/api/e2ee/secret_storage/keys": () => {
        setupPosts += 1;
        return {
          status: 403,
          body: { error: "Re-authentication required", code: "E2EE_REAUTH_REQUIRED" },
        };
      },
      "GET https://zoo.test/api/e2ee/channels/c3/recipients": {
        status: 200,
        body: { data: { channel_id: channelId, membership_epoch: 1, user_ids: [userA] }, txid: null },
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor(
    "text:Encryption isn't set up yet. Set it up in Settings to send to encrypted channels.",
  );
  expect(app.count("id:composer")).toBe(0);
  expect(deviceRegistered).toBe(true);
  await app.press("id:open-encryption-settings");
  await app.waitFor("id:e2ee-setup");
  await app.press("id:e2ee-setup");
  await app.waitFor("id:e2ee-recovery-key");
  const keyTexts = app.texts("id:e2ee-recovery-key");
  expect(keyTexts.length).toBe(1);
  expect(keyTexts[0].split(" ").length).toBe(12);
  await app.press("id:e2ee-copy-recovery");
  await app.waitFor("text:Copied");
  await app.press("id:e2ee-confirm-recovery");
  await app.waitFor("text:Re-authenticate to save encryption keys.");
  expect(setupPosts).toBe(1);
  expect(app.shows("id:e2ee-recovery-key")).toBe(true);
});

test("deletes the encryption device and clears its local keys on sign out", async () => {
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const store = new E2eeStore(userId, null, null);
  JSON.parse(store.beginSetup());
  store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] }));
  store.completeSetup(1);
  store.markRegistered();
  const state = store.stateJson();
  const storageKey = store.storageKey();
  const deviceId = store.deviceId();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: state,
      [keys.keyKey]: storageKey,
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "DELETE https://zoo.test/api/e2ee/devices/*": {
        status: 200,
        body: { data: {}, txid: "20" },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" && request.url.endsWith(`/api/e2ee/devices/${deviceId}`),
    );
  expect(deleteRequest).toBeDefined();
  const saved = app.storage();
  expect(saved[keys.stateKey]).toBeUndefined();
  expect(saved[keys.keyKey]).toBeUndefined();
  expect(saved["zoo.nsh.auth"]).toBeUndefined();
});

test("uses a single-pane layout on a phone and a split layout on desktop", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    locale: "ja",
  });
  await app.waitFor("text:general");
  expect(app.shows("text:Sign in to Zoo")).toBe(false);
  expect(app.shows("text:Choose a channel to read messages.")).toBe(false);
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:random")).toBe(false);
  await app.press("label:戻る");
  await app.waitFor("id:sidebar-browse");
  expect(app.shows("text:random")).toBe(false);

  await app.setViewport(1080, 760);
  await app.waitFor("text:general");
  expect(app.shows("text:チャンネルを選ぶとメッセージが表示されます。")).toBe(true);
});

interface EncryptedAttachmentTestInfo {
  device: Record<string, unknown>;
  cross: Record<string, unknown>;
  signature: Record<string, unknown>;
  backupVersion: Record<string, unknown>;
  registration: Record<string, unknown>;
  deviceId: string;
}

function setupEncryptedAttachmentWorld() {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const setupStore = (store: E2eeStore): EncryptedAttachmentTestInfo => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      backupVersion: plan.backupVersion as Record<string, unknown>,
      registration,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setupStore(a);
  const infoB = setupStore(b);
  a.markRegistered();
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const recipientsFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });

  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)]));
  b.megolmStart(channelId, Date.now());
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const shareToA = JSON.parse(
    b.megolmShare(
      channelId,
      JSON.stringify({
        [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
      }),
    ),
  ) as Record<string, unknown>;
  const messagesToA = shareToA.messages as Record<string, Record<string, unknown>>;
  const toADeviceContent = messagesToA[userA][infoA.deviceId];
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );

  const evaluatedA = JSON.parse(
    a.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userA)])),
  ) as Record<string, unknown>;
  a.megolmSettlePins(JSON.stringify(evaluatedA.newPins), "[]");
  a.megolmStart(channelId, Date.now());

  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
  const bDeviceKeys = JSON.parse(b.deviceKeys()) as { keys: Record<string, string> };
  const backupVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: infoA.backupVersion.auth_data,
    count: 0,
    upload_key: bDeviceKeys.keys[`curve25519:${infoB.deviceId}`],
  };
  return {
    userA,
    userB,
    channelId,
    a,
    b,
    infoA,
    infoB,
    baseKeys,
    recipientsFor,
    toADeviceContent,
    bOneTimeKeys,
    bKeyId,
    backupVersion,
    appKeysQuery: {
      ...baseKeys,
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    },
  };
}

function encryptedAttachmentRoutes(
  world: ReturnType<typeof setupEncryptedAttachmentWorld>,
  shapes: (request: StubRequest) => unknown,
): Record<string, unknown> {
  return {
    ...baseRoutes(),
    "GET https://zoo.test/api/users/me": {
      body: { id: world.userA, user_name: "alice", display_name: "Alice" },
    },
    "GET https://zoo.test/api/shapes/*": shapes,
    "POST https://zoo.test/api/e2ee/keys/upload": {
      status: 200,
      body: {
        data: {
          one_time_key_counts: { signed_curve25519: 50 },
          unused_fallback_key_types: ["signed_curve25519"],
        },
        txid: null,
      },
    },
    "POST https://zoo.test/api/e2ee/keys/query": {
      status: 200,
      body: world.appKeysQuery,
    },
    [`GET https://zoo.test/api/e2ee/channels/${world.channelId}/recipients`]: {
      status: 200,
      body: { data: world.recipientsFor(world.userA), txid: null },
    },
    "POST https://zoo.test/api/e2ee/tofu_pins": {
      status: 200,
      body: { data: { pins: [] }, txid: null },
    },
    "POST https://zoo.test/api/e2ee/keys/claim": {
      status: 200,
      body: {
        data: {
          one_time_keys: {
            [world.userB]: {
              [world.infoB.deviceId]: {
                [world.bKeyId]: world.bOneTimeKeys[world.bKeyId],
              },
            },
          },
        },
        txid: null,
      },
    },
    "POST https://zoo.test/api/e2ee/to_device": {
      status: 200,
      body: { data: { undelivered: [] }, txid: "10" },
    },
    "POST https://zoo.test/api/e2ee/to_device/ack": {
      status: 200,
      body: { data: { deleted: 1 }, txid: "11" },
    },
    "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
      status: 200,
      body: world.backupVersion,
    },
    "GET https://zoo.test/api/e2ee/key_backup/keys*": {
      status: 200,
      body: { sessions: [], next: null },
    },
    "POST https://zoo.test/api/e2ee/key_backup/keys*": {
      status: 200,
      body: { data: { count: 1 }, txid: "12" },
    },
  };
}

function encryptedAttachmentShapes(
  world: ReturnType<typeof setupEncryptedAttachmentWorld>,
  rows: Record<string, unknown>[],
) {
  return (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert(world.channelId, {
          id: world.channelId,
          channel_name: "secret-room",
          description: null,
          is_private: "t",
          is_dm: "f",
          encrypted: "t",
          membership_epoch: "1",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert(world.userA, {
          id: world.userA,
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
        insert(world.userB, {
          id: world.userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/channel_users") {
      return shapeResponse([
        insert(`${world.channelId}:${world.userA}`, {
          channel_id: world.channelId,
          user_id: world.userA,
        }),
        insert(`${world.channelId}:${world.userB}`, {
          channel_id: world.channelId,
          user_id: world.userB,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/messages") {
      if (url.searchParams.get("channel_id") === world.channelId) {
        return shapeResponse(rows.map((row) => insert(String(row.id), row)));
      }
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([
        insert("101", {
          id: "101",
          sender_user_id: world.userB,
          sender_device_id: world.infoB.deviceId,
          type: "m.room.encrypted",
          content: world.toADeviceContent,
        }),
      ]);
    }
    if (
      url.pathname === "/api/shapes/notifications" ||
      url.pathname === "/api/shapes/user_pinned_channels" ||
      url.pathname === "/api/shapes/channel_notification_settings"
    ) {
      return shapeResponse([]);
    }
    return { status: 404, body: { error: "unknown shape" } };
  };
}

test("decrypts and opens encrypted attachments without caching plaintext", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const encryptAscii = (plaintext: Uint8Array) => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const candidate = world.b.encryptAttachment(plaintext);
      let ascii = true;
      for (const byte of candidate.ciphertext) {
        if (byte >= 128) {
          ascii = false;
          break;
        }
      }
      if (ascii) return candidate;
    }
    return null;
  };
  const plaintext = utf8.encode("hello");
  const encryptedAttachment = encryptAscii(plaintext);
  expect(encryptedAttachment).not.toBeNull();
  const file = JSON.parse(encryptedAttachment!.file) as Record<string, unknown>;
  const imagePlaintext = new Uint8Array([120]);
  const imageEncrypted = encryptAscii(imagePlaintext);
  expect(imageEncrypted).not.toBeNull();
  const imageFile = JSON.parse(imageEncrypted!.file) as Record<string, unknown>;
  const goodId = "0b0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e7f";
  const blockedId = "1c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e80";
  const badId = "2c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e81";
  const sizeBadId = "3c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e84";
  const imageId = "4c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e85";
  const info = (
    attachmentId: string,
    name: string,
    mimetype: string,
  ): Record<string, unknown> => ({
    attachment_id: attachmentId,
    name,
    mimetype,
    size: plaintext.byteLength,
    file,
  });
  const goodInfo = info(goodId, "note.txt", "text/plain");
  const blockedInfo = info(blockedId, "malware.exe", "application/octet-stream");
  const badInfo = info(badId, "bad.txt", "text/plain");
  const sizeBadInfo = {
    ...info(sizeBadId, "short.txt", "text/plain"),
    size: plaintext.byteLength + 1,
  };
  const imageInfo = {
    attachment_id: imageId,
    name: "photo.png",
    mimetype: "image/png",
    size: imagePlaintext.byteLength,
    width: 10,
    height: 10,
    file: imageFile,
  };
  const encryptFromB = (
    messageId: string,
    body: string,
    attachments: Record<string, unknown>[],
  ) => {
    return JSON.parse(
      world.b.megolmEncrypt(
        world.channelId,
        JSON.stringify({
          message_id: messageId,
          parent_id: null,
          revision: 0,
          body,
          kind: "message",
          mentions: { user_ids: [], channel: false, here: false },
          attachments,
        }),
      ),
    ) as { ciphertext: Record<string, unknown>; epoch: number };
  };
  const mText = encryptFromB("m-att-text", "here is a file", [goodInfo]);
  const mBlocked = encryptFromB("m-att-blocked", "danger", [blockedInfo]);
  const mBad = encryptFromB("m-att-bad", "tampered", [badInfo]);
  const mSizeBad = encryptFromB("m-att-size", "size mismatch", [sizeBadInfo]);
  const mImage = encryptFromB("m-att-image", "photo", [imageInfo]);
  const row = (
    id: string,
    encrypted: { ciphertext: Record<string, unknown>; epoch: number },
    createdAt: string,
    serverAttachments: Record<string, unknown>[],
  ) => ({
    id,
    user_id: world.userB,
    channel_id: world.channelId,
    content: "",
    created_at: createdAt,
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: "message",
    epoch: String(encrypted.epoch),
    revision: 0,
    ciphertext: encrypted.ciphertext,
    display_data: {
      author: {
        id: world.userB,
        user_name: "bob",
        display_name: "Bob",
        avatar_url: null,
      },
      attachments: serverAttachments,
    },
  });
  const serverAttachment = (id: string, sensitive: boolean) => ({
    id,
    file_name: "encrypted.bin",
    content_type: "application/octet-stream",
    is_sensitive: sensitive,
  });
  const rows = [
    row("m-att-text", mText, "2026-12-30 01:05:00.000", [
      serverAttachment(goodId, true),
    ]),
    row("m-att-blocked", mBlocked, "2026-12-30 01:04:00.000", [
      serverAttachment(blockedId, false),
    ]),
    row("m-att-bad", mBad, "2026-12-30 01:03:00.000", [
      serverAttachment(badId, false),
    ]),
    row("m-att-size", mSizeBad, "2026-12-30 01:02:00.000", [
      serverAttachment(sizeBadId, false),
    ]),
    row("m-att-image", mImage, "2026-12-30 01:06:00.000", [
      serverAttachment(imageId, true),
    ]),
  ];
  const ciphertextBody = String.fromCharCode(...encryptedAttachment!.ciphertext);
  const imageCiphertextBody = String.fromCharCode(...imageEncrypted!.ciphertext);
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const network = {
    ...encryptedAttachmentRoutes(world, encryptedAttachmentShapes(world, rows)),
    "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith(`/${goodId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/good" } } };
      }
      if (path.endsWith(`/${blockedId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/blocked" } } };
      }
      if (path.endsWith(`/${badId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/bad" } } };
      }
      if (path.endsWith(`/${sizeBadId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/size-bad" } } };
      }
      if (path.endsWith(`/${imageId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/image" } } };
      }
      return { status: 404, body: { error: "unknown attachment" } };
    },
    "GET https://files.test/good": { status: 200, body: ciphertextBody },
    "GET https://files.test/bad": { status: 200, body: "no!" },
    "GET https://files.test/size-bad": { status: 200, body: ciphertextBody },
    "GET https://files.test/image": { status: 200, body: imageCiphertextBody },
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: world.a.stateJson(),
      [storageKeys.keyKey]: world.a.storageKey(),
    },
    network,
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:here is a file");
  await app.waitFor("id:encrypted-sensitive-cover-" + imageId);
  expect(
    app.requests().some((request) => request.url === "https://files.test/image"),
  ).toBe(false);
  await app.press("id:encrypted-sensitive-cover-" + imageId);
  await app.waitUntil(() =>
    app.requests().some((request) => request.url === "https://files.test/image"),
  );
  await app.waitUntil(
    () =>
      app.shows("id:encrypted-attachment-image-" + imageId) ||
      app.shows("id:encrypted-attachment-file-" + imageId),
  );
  await app.waitFor("id:encrypted-sensitive-cover-" + goodId);
  expect(app.shows("text:Sensitive attachment")).toBe(true);
  expect(app.requests().some((request) => request.url.includes(goodId))).toBe(false);
  await app.press("id:encrypted-sensitive-cover-" + goodId);
  await app.waitFor("id:encrypted-attachment-file-" + goodId);
  await app.waitFor("text:note.txt");
  expect(app.requests().some((request) => request.url.includes(goodId))).toBe(false);
  await app.press("id:encrypted-attachment-file-" + goodId);
  await app.waitFor("text:hello");
  expect(
    app.requests().some(
      (request) => request.method === "GET" && request.url === "https://files.test/good",
    ),
  ).toBe(true);
  expect(
    app.requests().some((request) => request.url.includes(`${goodId}/url`)),
  ).toBe(true);
  await app.press("text:Close");
  await app.waitFor("text:hello", { state: "gone" });

  await app.waitFor("id:encrypted-attachment-file-" + blockedId);
  expect(app.shows("text:malware.exe")).toBe(true);
  expect(app.shows("text:For safety, this kind of file can't be opened.")).toBe(true);
  expect(app.requests().some((request) => request.url.includes(blockedId))).toBe(false);

  await app.press("id:encrypted-attachment-file-" + badId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  await app.waitFor("id:encrypted-attachment-viewer-retry");
  expect(
    app.requests().filter(
      (request) => request.method === "GET" && request.url === "https://files.test/bad",
    ).length,
  ).toBe(1);
  await app.press("text:Close");
  await app.waitFor("text:Couldn't decrypt this attachment.", { state: "gone" });
  await app.press("id:encrypted-attachment-file-" + badId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  expect(
    app.requests().filter(
      (request) => request.method === "GET" && request.url === "https://files.test/bad",
    ).length,
  ).toBe(1);
  await app.press("text:Close");

  await app.waitFor("id:encrypted-attachment-file-" + sizeBadId);
  await app.press("id:encrypted-attachment-file-" + sizeBadId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  expect(
    app.requests().some(
      (request) =>
        request.method === "GET" && request.url === "https://files.test/size-bad",
    ),
  ).toBe(true);
  expect(app.shows("text:hello")).toBe(false);
  const stored = JSON.stringify(app.storage());
  expect(stored).not.toContain("hello");
  expect(stored).not.toContain("note.txt");
});

test("sends an encrypted attachment and keeps it when editing the message", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const ownPlaintext = utf8.encode("own file");
  const ownEncryptedAttachment = world.a.encryptAttachment(ownPlaintext);
  const ownFile = JSON.parse(ownEncryptedAttachment.file) as Record<string, unknown>;
  const ownAttachmentId = "3c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e82";
  const ownInfo = {
    attachment_id: ownAttachmentId,
    name: "own.txt",
    mimetype: "text/plain",
    size: ownPlaintext.byteLength,
    file: ownFile,
  };
  const ownEncrypted = JSON.parse(
    world.a.megolmEncrypt(
      world.channelId,
      JSON.stringify({
        message_id: "m-own-att",
        parent_id: null,
        revision: 0,
        body: "original attachment message",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
        attachments: [ownInfo],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const stateA = world.a.stateJson();
  const keyA = world.a.storageKey();
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const ownRow = {
    id: "m-own-att",
    user_id: world.userA,
    channel_id: world.channelId,
    content: "",
    created_at: "2026-12-30 01:03:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: "message",
    epoch: String(ownEncrypted.epoch),
    revision: 0,
    ciphertext: ownEncrypted.ciphertext,
    display_data: {
      author: {
        id: world.userA,
        user_name: "alice",
        display_name: "Alice",
        avatar_url: null,
      },
      attachments: [
        {
          id: ownAttachmentId,
          file_name: "encrypted.bin",
          content_type: "application/octet-stream",
          is_sensitive: false,
        },
      ],
    },
  };
  const sentAttachmentId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const uploadUrl = "https://upload.test/encrypted";
  const network = {
    ...encryptedAttachmentRoutes(
      world,
      encryptedAttachmentShapes(world, [ownRow]),
    ),
    "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        body: {
          data: {
            attachment_id: sentAttachmentId,
            upload_url: uploadUrl,
            storage_key: `attachments/${String(body.channel_id)}/encrypted.bin`,
          },
          txid: null,
        },
      };
    },
    [`PUT ${uploadUrl}`]: { status: 200, body: "" },
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateA,
      [storageKeys.keyKey]: keyA,
    },
    network,
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:original attachment message");
  await app.waitFor("text:own.txt");
  expect(app.shows("text:encrypted.bin")).toBe(false);

  await app.press("id:message-m-own-att >> text:Edit");
  await app.waitFor("text:Editing message");
  await app.clear("id:composer");
  await app.type("id:composer", "edited attachment caption");
  await app.press("text:Save");
  await app.waitFor("text:edited attachment caption");
  const patchRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "PATCH" &&
        request.url.endsWith("/api/messages/m-own-att"),
    );
  expect(patchRequest).toBeDefined();
  const patchBody = JSON.parse(patchRequest!.body ?? "{}") as Record<string, unknown>;
  expect(patchBody.content).toBe("");
  expect(patchBody.revision).toBe(1);
  expect(patchBody.attachment_ids).toBeUndefined();
  expect(JSON.stringify(patchBody.ciphertext)).not.toContain("edited attachment caption");
  const savedAfterEdit = app.storage();
  const verifier = new E2eeStore(
    world.userA,
    savedAfterEdit[storageKeys.stateKey],
    savedAfterEdit[storageKeys.keyKey],
  );
  const decryptedEdit = JSON.parse(
    verifier.decryptMessage(
      JSON.stringify({
        channel_id: world.channelId,
        message_id: "m-own-att",
        parent_id: null,
        user_id: world.userA,
        message_kind: "message",
        epoch: patchBody.epoch,
        revision: patchBody.revision,
        ciphertext: patchBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedEdit.status).toBe("decrypted");
  expect(decryptedEdit.body).toBe("edited attachment caption");
  expect(decryptedEdit.attachments).toEqual([ownInfo]);

  app.onPick(() => [
    { name: "evil.exe", type: "application/octet-stream", data: utf8.encode("MZ") },
  ]);
  await app.press("label:Attach files");
  await app.waitFor("text:This kind of file can't be attached.");
  expect(
    app.requests().some((request) => request.url.endsWith("/api/attachments/presign")),
  ).toBe(false);
  const payload = utf8.encode("secret payload");
  app.onPick(() => [{ name: "secret.txt", type: "text/plain", data: payload }]);
  await app.press("label:Attach files");
  await app.waitFor("text:secret.txt");
  const presign = app
    .requests()
    .find((request) => request.url.endsWith("/api/attachments/presign"));
  expect(presign).toBeDefined();
  const presignBody = JSON.parse(presign!.body ?? "{}") as Record<string, unknown>;
  expect(presignBody.channel_id).toBe(world.channelId);
  expect(presignBody.file_name).toBe("encrypted.bin");
  expect(presignBody.content_type).toBe("application/octet-stream");
  expect(presignBody.file_size).toBe(payload.byteLength);
  const upload = app
    .requests()
    .find((request) => request.method === "PUT" && request.url === uploadUrl);
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("application/octet-stream");
  expect(upload!.body ?? "").not.toContain("secret payload");
  expect(upload!.body ?? "").not.toContain("secret.txt");

  await app.type("id:composer", "see attached");
  await app.press("text:Send");
  await app.waitUntil(() =>
    app.requests().some(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    ),
  );
  const post = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    );
  const sentBody = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(sentBody.channel_id).toBe(world.channelId);
  expect(sentBody.content).toBe("");
  expect(sentBody.attachment_ids).toEqual([sentAttachmentId]);
  expect(sentBody.sensitive).toBeUndefined();
  expect(sentBody.sensitive_attachment_ids).toBeUndefined();
  expect(sentBody.epoch).toBe(1);
  expect(sentBody.revision).toBe(0);
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("secret payload");
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("secret.txt");

  await app.waitUntil(() =>
    app.requests().some(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    ),
  );
  const toDevicePost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    messages?: Record<string, Record<string, unknown>>;
  };
  const deliveredToB =
    toDeviceBody.messages?.[world.userB]?.[world.infoB.deviceId];
  expect(deliveredToB).toBeDefined();
  world.b.processToDevice(
    JSON.stringify([
      {
        id: "td-att-send",
        sender_user_id: world.userA,
        type: "m.room.encrypted",
        content: deliveredToB,
      },
    ]),
    JSON.stringify({
      ...world.baseKeys,
      user_signing_keys: { [world.userB]: world.infoB.cross.user_signing_key },
    }),
  );
  const decryptedByB = JSON.parse(
    world.b.decryptMessage(
      JSON.stringify({
        channel_id: world.channelId,
        message_id: sentBody.id,
        parent_id: null,
        user_id: world.userA,
        message_kind: "message",
        epoch: sentBody.epoch,
        revision: 0,
        ciphertext: sentBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedByB.status).toBe("decrypted");
  expect(decryptedByB.body).toBe("see attached");
  const attachments = decryptedByB.attachments as Record<string, unknown>[];
  expect(attachments.length).toBe(1);
  expect(attachments[0].attachment_id).toBe(sentAttachmentId);
  expect(attachments[0].name).toBe("secret.txt");
  expect(attachments[0].mimetype).toBe("text/plain");
  expect(attachments[0].size).toBe(payload.byteLength);
  expect(attachments[0].width).toBeUndefined();
  const sentFile = attachments[0].file as Record<string, unknown>;
  expect(sentFile.v).toBe("v2");
  const sentKey = sentFile.key as Record<string, unknown>;
  expect(sentKey.kty).toBe("oct");
  expect(sentKey.alg).toBe("A256CTR");
  expect(sentKey.ext).toBe(true);
  expect(sentKey.key_ops).toEqual(["encrypt", "decrypt"]);
  expect(typeof sentKey.k).toBe("string");
  const sentHashes = sentFile.hashes as Record<string, unknown>;
  expect(typeof sentHashes.sha256).toBe("string");

  const stored = JSON.stringify(app.storage());
  expect(stored).not.toContain("secret payload");
  expect(stored).not.toContain("secret.txt");
});

test("reauthenticates before saving initial encryption setup", async () => {
  const userId = "d1111111-1111-4111-8111-111111111111";
  let tokenPosts = 0;
  let savePosts = 0;
  let reauthHeaderSeen = false;
  let crossSigningReauth = false;
  let expectedNonce = "";
  let reauthIdToken = "";
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zoo.test",
    clientId: "zoo-reauth-client",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    tokens: {
      access_token: "access-old",
      refresh_token: "refresh-old",
      expires_at: 4102444800,
      token_type: "Bearer",
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        if (new URL(request.url).pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert(`c1:${userId}`, { channel_id: "c1", user_id: userId }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "GET https://account.zoo.test/.well-known/openid-configuration": {
        body: {
          issuer: "https://account.zoo.test",
          authorization_endpoint: "https://account.zoo.test/authorize",
          token_endpoint: "https://account.zoo.test/token",
          device_authorization_endpoint: "https://account.zoo.test/device",
          revocation_endpoint: "https://account.zoo.test/revoke",
        },
      },
      "POST https://account.zoo.test/token": (request: StubRequest) => {
        tokenPosts += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("reauth-code-1");
        expect(form.get("redirect_uri")).toBe("works.zli.zoo.nsh://oauth/reauth");
        expect(form.get("client_id")).toBe("zoo-reauth-client");
        expect((form.get("code_verifier") ?? "").length).toBeGreaterThan(30);
        reauthIdToken = unsignedJwt({
          iss: "https://account.zoo.test",
          aud: "zoo-reauth-client",
          exp: 4102444800,
          nonce: expectedNonce,
        });
        return {
          status: 200,
          body: {
            access_token: "reauth-access",
            id_token: reauthIdToken,
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: [],
      },
      "POST https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: {
          data: {
            device_id: "device",
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: "1",
        },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: { default_key_id: null },
      },
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        savePosts += 1;
        if (request.headers["x-zoo-reauth"] !== reauthIdToken) {
          return {
            status: 403,
            body: { error: "Re-authentication required", code: "E2EE_REAUTH_REQUIRED" },
          };
        }
        reauthHeaderSeen = true;
        return { status: 200, body: { data: { secrets_revision: 1 }, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { versions: [] },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        expect(request.headers["x-zoo-reauth"]).toBe(reauthIdToken);
        crossSigningReauth = true;
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": {
        status: 200,
        body: { data: {}, txid: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { data: { version: "1" }, txid: null },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:e2ee-setup");
  await app.press("id:e2ee-setup");
  await app.waitFor("id:e2ee-recovery-key");
  await app.press("id:e2ee-confirm-recovery");
  await app.waitUntil(() => app.openedUrls().length > 0);
  const authorize = new URL(app.openedUrls()[0]);
  expect(authorize.origin + authorize.pathname).toBe("https://account.zoo.test/authorize");
  expect(authorize.searchParams.get("response_type")).toBe("code");
  expect(authorize.searchParams.get("max_age")).toBe("0");
  expect(authorize.searchParams.get("prompt")).toBeNull();
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
  expect(authorize.searchParams.get("redirect_uri")).toBe("works.zli.zoo.nsh://oauth/reauth");
  expect(authorize.searchParams.get("client_id")).toBe("zoo-reauth-client");
  expect(authorize.searchParams.get("scope")).toBe("openid profile offline_access");
  const state = authorize.searchParams.get("state") ?? "";
  expectedNonce = authorize.searchParams.get("nonce") ?? "";
  expect(state).not.toBe("");
  expect(expectedNonce).not.toBe("");
  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/reauth?code=reauth-code-1&state=${encodeURIComponent(state)}`,
  );
  await app.waitFor("text:This device is unlocked");
  expect(tokenPosts).toBe(1);
  expect(savePosts).toBe(1);
  expect(reauthHeaderSeen).toBe(true);
  expect(crossSigningReauth).toBe(true);
  expect(reauthIdToken).not.toBe("");
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  const tokens = stored.tokens as Record<string, unknown>;
  expect(tokens.access_token).toBe("access-old");
});

test("resets encryption when Secret Storage can't be unlocked", async () => {
  const userId = "d2222222-2222-4222-8222-222222222222";
  const oldKeyId = "11111111-1111-4111-8111-111111111111";
  let storageCreate: Record<string, unknown> | null = null;
  let crossSigningBody: Record<string, unknown> | null = null;
  let backupVersionBody: Record<string, unknown> | null = null;
  const otherDeviceId = "66666666-6666-4666-8666-666666666666";
  let devices = [
    {
      device_id: otherDeviceId,
      display_name: "Unknown device",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: {
          data: {
            device_id: "device",
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: "1",
        },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: oldKeyId,
          keys: {},
          secrets: {},
          secrets_revision: 5,
          slots: [],
        },
      },
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        storageCreate = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { secrets_revision: 6 }, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { versions: [] },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        crossSigningBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": {
        status: 200,
        body: { data: {}, txid: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": (request: StubRequest) => {
        backupVersionBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { version: "1" }, txid: null } };
      },
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: null } };
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device isn't unlocked yet");
  await app.waitFor(`id:e2ee-reset-device-${otherDeviceId}`);
  await app.press(`id:e2ee-reset-device-${otherDeviceId}`);
  await app.press("id:e2ee-reset-devices-confirm");
  await app.waitFor("id:e2ee-reset");
  app.onDialog(() => "Reset encryption");
  await app.press("id:e2ee-reset");
  await app.waitFor("id:e2ee-recovery-key");
  const keyTexts = app.texts("id:e2ee-recovery-key");
  expect(keyTexts[0].split(" ").length).toBe(12);
  await app.press("id:e2ee-confirm-recovery");
  await app.waitFor("text:This device is unlocked");
  expect(
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`),
      ),
  ).toBe(true);
  expect(storageCreate).not.toBeNull();
  expect(storageCreate!.expected_default_key_id).toBe(oldKeyId);
  expect(storageCreate!.expected_secrets_revision).toBe(5);
  const newKeyId = String(storageCreate!.key_id);
  expect(newKeyId).not.toBe(oldKeyId);
  const secrets = storageCreate!.secrets as Record<string, unknown>;
  for (const name of [
    "m.cross_signing.master",
    "m.cross_signing.self_signing",
    "m.cross_signing.user_signing",
    "m.megolm_backup.v1",
  ]) {
    expect(secrets[name]).toBeDefined();
  }
  const slots = storageCreate!.slots as Record<string, unknown>[];
  expect(slots.length).toBeGreaterThanOrEqual(1);
  expect(slots.some((slot) => slot.kind === "recovery")).toBe(true);
  expect(crossSigningBody).not.toBeNull();
  expect(crossSigningBody!.expected_default_key_id).toBe(newKeyId);
  expect(crossSigningBody!.expected_keys).toEqual({
    master: null,
    self_signing: null,
    user_signing: null,
  });
  expect(crossSigningBody!.master_key).toBeDefined();
  expect(backupVersionBody).not.toBeNull();
  expect(backupVersionBody!.expected_default_key_id).toBe(newKeyId);
  expect(backupVersionBody!.expected_current_version).toBeNull();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const saved = app.storage();
  expect(saved[keys.stateKey]).toBeDefined();
  expect(saved[keys.keyKey]).toBeDefined();
  const savedState = JSON.parse(saved[keys.stateKey] ?? "{}") as Record<string, unknown>;
  expect(typeof savedState.own_keys).toBe("string");
});

test("lists, renames and deletes own encryption devices", async () => {
  const userId = "d3333333-3333-4333-8333-333333333333";
  const otherDeviceId = "44444444-4444-4444-8444-444444444444";
  const store = new E2eeStore(userId, null, null);
  JSON.parse(store.beginSetup());
  const plan = JSON.parse(
    store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
  ) as Record<string, unknown>;
  store.completeSetup(1);
  store.markRegistered();
  const currentDeviceId = store.deviceId();
  const cross = plan.crossSigning as Record<string, unknown>;
  const selfSigning = cross.self_signing_key as {
    keys: Record<string, string>;
  };
  const selfSigningPublicKey = Object.values(selfSigning.keys)[0];
  let devices = [
    {
      device_id: currentDeviceId,
      display_name: "Phone",
      device_keys: {},
      created_at: "2026-12-29 01:00:00.000",
      last_seen_at: "2026-12-30 01:00:00.000",
    },
    {
      device_id: otherDeviceId,
      display_name: "Old laptop",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "PATCH https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.map((device) =>
          device.device_id === deviceId
            ? { ...device, display_name: String(body.display_name ?? "") }
            : device,
        );
        return { status: 200, body: { data: {}, txid: "30" } };
      },
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: "31" } };
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: { [userId]: cross.master_key },
          self_signing_keys: { [userId]: cross.self_signing_key },
          user_signing_keys: { [userId]: cross.user_signing_key },
          signatures: [
            {
              signer_user_id: userId,
              signer_key_id: `ed25519:${selfSigningPublicKey}`,
              target_user_id: userId,
              target_key_id: currentDeviceId,
              signature: "sig",
            },
          ],
          tofu_pins: {},
        },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-device-${otherDeviceId}`);
  await app.waitFor("text:Old laptop");
  expect(app.shows("text:This device")).toBe(true);
  expect(app.shows("text:Not signed yet")).toBe(true);
  expect(app.shows(`id:e2ee-device-delete-${currentDeviceId}`)).toBe(false);
  await app.press(`id:e2ee-device-rename-${otherDeviceId}`);
  await app.clear(`id:e2ee-device-name-${otherDeviceId}`);
  await app.type(`id:e2ee-device-name-${otherDeviceId}`, "Laptop");
  await app.press(`id:e2ee-device-save-${otherDeviceId}`);
  await app.waitFor("text:Laptop");
  const patch = app
    .requests()
    .find((request) => request.method === "PATCH" && request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`));
  expect(patch).toBeDefined();
  expect(JSON.parse(patch!.body ?? "{}")).toEqual({ display_name: "Laptop" });
  app.onDialog(() => "Delete");
  await app.press(`id:e2ee-device-delete-${otherDeviceId}`);
  await app.waitUntil(() =>
    app.requests().some((request) => request.method === "DELETE" && request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`)),
  );
  await app.waitFor(`id:e2ee-device-${otherDeviceId}`, { state: "gone" });
});

test("revokes encryption keys with a new recovery key and verified readback", async () => {
  const userId = "d4444444-4444-4444-8444-444444444444";
  const otherDeviceId = "55555555-5555-4555-8555-555555555555";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
    secretStorageRequest: Record<string, unknown>;
  };
  const plan = JSON.parse(
    store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
  ) as Record<string, unknown>;
  store.completeSetup(1);
  store.markRegistered();
  const currentDeviceId = store.deviceId();
  const beforeOwnKeys = (JSON.parse(store.stateJson()) as Record<string, unknown>).own_keys;
  const secretRequest = begin.secretStorageRequest;
  const initialKeyId = begin.keyId;
  const makeSsss = (
    keyId: string,
    request: Record<string, unknown>,
  ): Record<string, unknown> => {
    const secrets: Record<string, unknown> = {};
    for (const [name, secret] of Object.entries(
      (request.secrets as Record<string, unknown>) ?? {},
    )) {
      secrets[name] = { ...(secret as Record<string, unknown>), key_id: keyId };
    }
    return {
      default_key_id: keyId,
      keys: { [keyId]: request.key },
      secrets,
      slots: ((request.slots as Record<string, unknown>[]) ?? []).map((slot) => ({
        ...slot,
        key_id: keyId,
      })),
    };
  };
  let serverSsss = makeSsss(initialKeyId, secretRequest);
  let secretsRevision = 1;
  let crossSigning: Record<string, Record<string, unknown> | null> = {
    master: null,
    self_signing: null,
    user_signing: null,
  };
  let signatures: Record<string, unknown>[] = [];
  let versions: Record<string, unknown>[] = [];
  let devices = [
    {
      device_id: currentDeviceId,
      display_name: "Phone",
      device_keys: {},
      created_at: "2026-12-29 01:00:00.000",
      last_seen_at: "2026-12-30 01:00:00.000",
    },
    {
      device_id: otherDeviceId,
      display_name: "Lost laptop",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
  let createStorageBody: Record<string, unknown> | null = null;
  let crossSigningBody: Record<string, unknown> | null = null;
  let backupVersionBody: Record<string, unknown> | null = null;
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: "40" } };
      },
      "GET https://zoo.test/api/e2ee/secret_storage": () => ({
        status: 200,
        body: { ...serverSsss, secrets_revision: secretsRevision },
      }),
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createStorageBody = body;
        const newKeyId = String(body.key_id);
        serverSsss = makeSsss(newKeyId, body);
        secretsRevision += 1;
        return {
          status: 200,
          body: { data: { secrets_revision: secretsRevision }, txid: null },
        };
      },
      "POST https://zoo.test/api/e2ee/keys/query": () => ({
        status: 200,
        body: {
          device_keys: {},
          master_keys: crossSigning.master ? { [userId]: crossSigning.master } : {},
          self_signing_keys: crossSigning.self_signing
            ? { [userId]: crossSigning.self_signing }
            : {},
          user_signing_keys: crossSigning.user_signing
            ? { [userId]: crossSigning.user_signing }
            : {},
          signatures,
          tofu_pins: {},
        },
      }),
      "GET https://zoo.test/api/e2ee/tofu_pins*": {
        status: 200,
        body: { pins: [], next: null },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        crossSigningBody = body;
        if (body.master_key) crossSigning.master = body.master_key as Record<string, unknown>;
        if (body.self_signing_key) {
          crossSigning.self_signing = body.self_signing_key as Record<string, unknown>;
        }
        if (body.user_signing_key) {
          crossSigning.user_signing = body.user_signing_key as Record<string, unknown>;
        }
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        for (const signature of (body.signatures as Record<string, unknown>[]) ?? []) {
          signatures = [...signatures, { signer_user_id: userId, ...signature }];
        }
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/tofu_pins": {
        status: 200,
        body: { data: { pins: [] }, txid: null },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: {
          versions: versions.map(({ upload_key: _uploadKey, ...version }) => version),
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": () => {
        const current = versions.length > 0 ? versions[versions.length - 1] : null;
        if (!current) return { status: 404, body: { error: "not found" } };
        return { status: 200, body: { ...current, count: 0 } };
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/*": (request: StubRequest) => {
        const version = new URL(request.url).pathname.split("/").pop();
        const found = versions.find((entry) => entry.version === version && !entry.deleted);
        if (!found) return { status: 404, body: { error: "not found" } };
        return { status: 200, body: found };
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        backupVersionBody = body;
        const version = String(versions.length + 1);
        versions = [
          ...versions,
          {
            version,
            algorithm: body.algorithm,
            auth_data: body.auth_data,
            deleted: false,
            upload_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          },
        ];
        return { status: 200, body: { data: { version }, txid: null } };
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions: [], next: null },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-revocation-device-${otherDeviceId}`);
  await app.press(`id:e2ee-revocation-device-${otherDeviceId}`);
  await app.type("id:e2ee-revocation-recovery-key", begin.recoveryKey);
  await app.press("id:e2ee-revocation-start");
  await app.waitFor("id:e2ee-revocation-new-key");
  const newKeyTexts = app.texts("id:e2ee-revocation-new-key");
  expect(newKeyTexts[0].split(" ").length).toBe(12);
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Unfinished revocation");
    return "Cancel";
  });
  await app.press("text:Sign out");
  await app.waitFor("text:Unfinished revocation", { state: "gone" });
  await app.press("id:e2ee-revocation-confirm");
  await app.waitFor("id:e2ee-revocation-success");
  expect(app.shows("text:Revocation completed. Other devices need to unlock again.")).toBe(true);
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" &&
        request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`),
    );
  expect(deleteRequest).toBeDefined();
  expect(createStorageBody).not.toBeNull();
  expect(createStorageBody!.expected_default_key_id).toBe(initialKeyId);
  expect(createStorageBody!.expected_secrets_revision).toBe(1);
  const newKeyId = String(createStorageBody!.key_id);
  expect(newKeyId).not.toBe(initialKeyId);
  expect(
    ((createStorageBody!.slots as Record<string, unknown>[]) ?? []).some(
      (slot) => slot.kind === "recovery",
    ),
  ).toBe(true);
  expect(crossSigningBody).not.toBeNull();
  expect(crossSigningBody!.expected_default_key_id).toBe(newKeyId);
  expect(crossSigningBody!.expected_keys).toEqual({
    master: null,
    self_signing: null,
    user_signing: null,
  });
  expect(crossSigningBody!.master_key).toBeDefined();
  expect(backupVersionBody).not.toBeNull();
  expect(backupVersionBody!.expected_default_key_id).toBe(newKeyId);
  expect(backupVersionBody!.expected_current_version).toBeNull();
  expect(signatures.length).toBeGreaterThanOrEqual(1);
  const saved = app.storage();
  const savedState = JSON.parse(saved[keys.stateKey] ?? "{}") as Record<string, unknown>;
  expect(savedState.own_keys).not.toBe(beforeOwnKeys);
  expect(savedState.revocation ?? null).toBeNull();
  const postRequests = app.requests().map((request) => `${request.method} ${new URL(request.url).pathname}`);
  expect(postRequests.indexOf(`DELETE /api/e2ee/devices/${otherDeviceId}`)).toBeLessThan(
    postRequests.indexOf("POST /api/e2ee/secret_storage/keys"),
  );
});

test("shows the encryption boundary and warns about plaintext messages after it", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const messageRow = (
    id: string,
    channelId: string,
    userId: string,
    userName: string,
    createdAt: string,
    options: {
      content?: string;
      ciphertext?: unknown;
      epoch?: string | null;
      parentId?: string | null;
      replyCount?: number;
    } = {},
  ) => ({
    id,
    user_id: userId,
    channel_id: channelId,
    content: options.content ?? "",
    created_at: createdAt,
    updated_at: null,
    deleted_at: null,
    parent_id: options.parentId ?? null,
    message_kind: "message",
    epoch: options.epoch ?? null,
    revision: 0,
    ciphertext: options.ciphertext ?? null,
    display_data: {
      author: {
        id: userId,
        user_name: userName,
        display_name: userName === "alice" ? "Alice" : "Bob",
        avatar_url: null,
      },
      reply_count: options.replyCount ?? 0,
    },
  });
  const encryptedPayload = {
    algorithm: "m.megolm.v1.aes-sha2",
    sender_key: "sender-key",
    device_id: "device",
    session_id: "session",
    ciphertext: "ciphertext",
  };
  const rowsC3 = [
    messageRow("m-old-1", "c3", "u1", "alice", "2026-12-30 01:00:00.000", {
      content: "before one",
    }),
    messageRow("m-old-2", "c3", "u1", "alice", "2026-12-30 01:01:00.000", {
      content: "before two",
    }),
    messageRow("m-cipher", "c3", "u2", "bob", "2026-12-30 01:02:00.000", {
      epoch: "1",
      ciphertext: encryptedPayload,
    }),
    messageRow("m-after", "c3", "u2", "bob", "2026-12-30 01:03:00.000", {
      content: "after encryption",
    }),
  ];
  const rowsC4 = [
    messageRow("r-root", "c4", "u1", "alice", "2026-12-30 00:50:00.000", {
      content: "thread root plain",
      replyCount: 3,
    }),
    messageRow("r-r1", "c4", "u2", "bob", "2026-12-30 00:51:00.000", {
      content: "reply before",
      parentId: "r-root",
    }),
    messageRow("r-r2", "c4", "u2", "bob", "2026-12-30 00:52:00.000", {
      parentId: "r-root",
      epoch: "1",
      ciphertext: encryptedPayload,
    }),
    messageRow("r-r3", "c4", "u2", "bob", "2026-12-30 00:53:00.000", {
      content: "reply after",
      parentId: "r-root",
    }),
  ];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c3", {
              id: "c3",
              channel_name: "secret-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
            insert("c4", {
              id: "c4",
              channel_name: "thread-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
            insert("u2", {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
            insert("c4:u1", { channel_id: "c4", user_id: "u1" }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          const channelId = url.searchParams.get("channel_id");
          if (channelId === "c3") {
            return shapeResponse(rowsC3.map((row) => insert(row.id, row)));
          }
          if (channelId === "c4") {
            return shapeResponse(rowsC4.map((row) => insert(row.id, row)));
          }
          return shapeResponse([]);
        }
        return shapeResponse([]);
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:before one");
  await app.waitFor("text:after encryption");
  expect(app.count("text:Messages below are encrypted")).toBe(1);
  expect(app.count("text:Not encrypted")).toBe(1);
  expect(app.shows("id:encryption-divider-m-cipher")).toBe(true);
  expect(app.shows("id:encryption-divider-m-old-1")).toBe(false);
  expect(app.shows("id:encryption-divider-m-old-2")).toBe(false);
  expect(app.shows("id:encryption-divider-m-after")).toBe(false);
  expect(app.shows("id:unencrypted-badge-m-after")).toBe(true);
  expect(app.shows("id:unencrypted-badge-m-old-1")).toBe(false);
  expect(app.shows("id:unencrypted-badge-m-old-2")).toBe(false);
  expect(app.shows("id:message-m-old-1 >> text:Edit")).toBe(false);

  await app.press("label:Back");
  await app.waitFor("text:thread-room");
  await app.press("text:thread-room");
  await app.waitFor("text:thread root plain");
  expect(app.count("text:Messages below are encrypted")).toBe(0);
  expect(app.count("text:Not encrypted")).toBe(0);
  await app.press("text:Replies · 3");
  await app.waitFor("text:reply before");
  expect(app.count("text:Messages below are encrypted")).toBe(1);
  expect(app.count("text:Not encrypted")).toBe(1);
  expect(app.shows("id:encryption-divider-r-r2-thread")).toBe(true);
  expect(app.shows("id:encryption-divider-r-root-thread")).toBe(false);
  expect(app.shows("id:encryption-divider-r-r1-thread")).toBe(false);
  expect(app.shows("id:encryption-divider-r-r3-thread")).toBe(false);
  expect(app.shows("id:unencrypted-badge-r-r3-thread")).toBe(true);
  expect(app.shows("id:unencrypted-badge-r-root-thread")).toBe(false);
  expect(app.shows("id:unencrypted-badge-r-r1-thread")).toBe(false);
});

test("lists ways to unlock, removes a passkey slot, and replaces the recovery key", async () => {
  const userId = "d5555555-5555-4555-8555-555555555555";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
    secretStorageRequest: Record<string, unknown>;
  };
  JSON.parse(store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })));
  store.completeSetup(1);
  store.markRegistered();
  const makeSsss = (
    keyId: string,
    request: Record<string, unknown>,
  ): Record<string, unknown> => {
    const secrets: Record<string, unknown> = {};
    for (const [name, secret] of Object.entries(
      (request.secrets as Record<string, unknown>) ?? {},
    )) {
      secrets[name] = { ...(secret as Record<string, unknown>), key_id: keyId };
    }
    return {
      default_key_id: keyId,
      keys: { [keyId]: request.key },
      secrets,
      slots: ((request.slots as Record<string, unknown>[]) ?? []).map((slot) => ({
        ...slot,
        created_at: "2026-12-27 01:00:00.000",
        last_used_at: "2026-12-29 01:00:00.000",
      })),
    };
  };
  const serverSsss = makeSsss(begin.keyId, begin.secretStorageRequest);
  const serverSlots = serverSsss.slots as Record<string, unknown>[];
  const initialRecoverySlot = serverSlots.find((slot) => slot.kind === "recovery")!;
  const initialRecoverySlotId = String(initialRecoverySlot.id);
  const passkeySlot = {
    id: "77777777-7777-4777-8777-777777777777",
    key_id: begin.keyId,
    kind: "passkey",
    credential_id: "credential-id",
    prf_salt: "salt",
    nonce: "nonce",
    ciphertext: "ciphertext",
    label: "Laptop passkey",
    created_at: "2026-12-28 01:00:00.000",
    last_used_at: null,
  };
  serverSlots.push(passkeySlot);
  let addSlotBody: Record<string, unknown> | null = null;
  const deletedSlotIds: string[] = [];
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
      "GET https://zoo.test/api/e2ee/secret_storage": () => ({
        status: 200,
        body: {
          ...serverSsss,
          slots: serverSlots.map((slot) => ({ ...slot })),
          secrets_revision: 1,
        },
      }),
      "POST https://zoo.test/api/e2ee/secret_storage/slots": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        addSlotBody = body;
        const nextSlot = {
          ...body,
          created_at: "2026-12-30 03:00:00.000",
          last_used_at: null,
        };
        const index = serverSlots.findIndex((slot) => slot.kind === "recovery");
        if (index >= 0) serverSlots.splice(index, 1, nextSlot);
        else serverSlots.push(nextSlot);
        return { status: 200, body: { data: nextSlot, txid: null } };
      },
      "DELETE https://zoo.test/api/e2ee/secret_storage/slots/*": (request: StubRequest) => {
        const slotId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        deletedSlotIds.push(slotId);
        const index = serverSlots.findIndex((slot) => slot.id === slotId);
        if (index < 0) return { status: 404, body: { error: "Slot not found" } };
        if (serverSlots.length <= 1) {
          return { status: 400, body: { error: "last slot", code: "E2EE_SLOTS_REQUIRED" } };
        }
        serverSlots.splice(index, 1);
        return { status: 200, body: { data: { id: slotId }, txid: null } };
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-slot-${initialRecoverySlotId}`);
  await app.waitFor(`id:e2ee-slot-${passkeySlot.id}`);
  expect(app.shows("text:Laptop passkey")).toBe(true);
  expect(app.shows("text:Recovery key")).toBe(true);
  expect(app.enabled(`id:e2ee-slot-delete-${passkeySlot.id}`)).toBe(true);
  expect(app.enabled(`id:e2ee-slot-delete-${initialRecoverySlotId}`)).toBe(true);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove this passkey?");
    return "Remove";
  });
  await app.press(`id:e2ee-slot-delete-${passkeySlot.id}`);
  await app.waitUntil(() => deletedSlotIds.includes(passkeySlot.id));
  await app.waitFor(`id:e2ee-slot-${passkeySlot.id}`, { state: "gone" });

  await app.press("id:e2ee-regenerate-recovery");
  await app.type("id:e2ee-regenerate-recovery-input", "not-a-key");
  await app.press("id:e2ee-regenerate-recovery-start");
  await app.waitFor("id:e2ee-slots-error");
  expect(app.shows("text:That recovery key isn't valid. Check for typos.")).toBe(true);
  await app.clear("id:e2ee-regenerate-recovery-input");
  await app.type("id:e2ee-regenerate-recovery-input", begin.recoveryKey);
  await app.press("id:e2ee-regenerate-recovery-start");
  await app.waitFor("id:e2ee-new-recovery-key");
  const newKey = app.texts("id:e2ee-new-recovery-key")[0];
  expect(newKey.split(" ").length).toBe(12);
  expect(newKey).not.toBe(begin.recoveryKey);
  await app.press("id:e2ee-save-new-recovery");
  await app.waitUntil(() => addSlotBody !== null);
  expect(addSlotBody!.kind).toBe("recovery");
  expect(addSlotBody!.key_id).toBe(begin.keyId);
  expect(addSlotBody!.id).not.toBe(initialRecoverySlotId);
  await app.waitFor("id:e2ee-new-recovery-key", { state: "gone" });
  await app.waitFor(`id:e2ee-slot-${initialRecoverySlotId}`, { state: "gone" });
  const newSlotId = String(addSlotBody!.id);
  await app.waitFor(`id:e2ee-slot-${newSlotId}`);
  expect(serverSlots.length).toBe(1);
  expect(app.enabled(`id:e2ee-slot-delete-${newSlotId}`)).toBe(false);

  const probeOld = new E2eeStore(userId, store.stateJson(), store.storageKey());
  expect(() =>
    probeOld.unlockWithRecoveryKey(
      JSON.stringify({ ...serverSsss, secrets_revision: 1 }),
      begin.recoveryKey,
    ),
  ).toThrow();
  const probeNew = new E2eeStore(userId, store.stateJson(), store.storageKey());
  const unlocked = JSON.parse(
    probeNew.unlockWithRecoveryKey(
      JSON.stringify({ ...serverSsss, secrets_revision: 1 }),
      newKey,
    ),
  ) as Record<string, unknown>;
  expect(unlocked.keyId).toBe(begin.keyId);
});

test("turns on encryption for an existing private channel and DM", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let dmBlocked = true;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c-private", {
              id: "c-private",
              channel_name: "private-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
            insert("dm-plain", {
              id: "dm-plain",
              channel_name: "dm:u1:u2",
              description: null,
              is_private: "t",
              is_dm: "t",
              encrypted: "f",
              membership_epoch: "2",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
            insert("u2", {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c-private:u1", { channel_id: "c-private", user_id: "u1" }),
            insert("dm-plain:u1", { channel_id: "dm-plain", user_id: "u1" }),
            insert("dm-plain:u2", { channel_id: "dm-plain", user_id: "u2" }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([]);
        }
        return shapeResponse([]);
      },
      "POST https://zoo.test/api/channels/c-private/encrypt": {
        status: 200,
        body: {
          data: {
            id: "c-private",
            channel_name: "private-room",
            description: null,
            is_private: true,
            is_dm: false,
            encrypted: true,
            membership_epoch: "2",
          },
          txid: "60",
        },
      },
      "POST https://zoo.test/api/channels/dm-plain/encrypt": () => {
        if (dmBlocked) {
          return {
            status: 409,
            body: {
              error: "blocked",
              code: "E2EE_CONVERSION_BLOCKED",
              blockers: ["apps", "webhooks"],
            },
          };
        }
        return {
          status: 200,
          body: {
            data: {
              id: "dm-plain",
              channel_name: "edm:u1:u2",
              description: null,
              is_private: true,
              is_dm: true,
              encrypted: true,
              membership_epoch: "3",
            },
            txid: "61",
          },
        };
      },
    },
  });
  await app.waitFor("text:private-room");
  await app.press("text:private-room");
  await app.waitFor("id:channel-notes");
  await app.press("id:channel-notify");
  await app.waitFor("id:channel-encrypt");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Encrypt this channel?");
    return "Encrypt";
  });
  await app.press("id:channel-encrypt");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname === "/api/channels/c-private/encrypt",
      ),
  );
  await app.waitFor("text:Encryption turned on");
  await app.waitFor("id:channel-encrypt", { state: "gone" });
  await app.waitFor("id:channel-notes", { state: "gone" });
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");

  await app.press("label:Back");
  await app.waitFor("text:Bob");
  await app.press("text:Bob");
  await app.waitFor("id:channel-notes");
  await app.press("id:channel-notify");
  await app.waitFor("id:channel-encrypt");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Encrypt this DM?");
    return "Encrypt";
  });
  await app.press("id:channel-encrypt");
  await app.waitFor("id:channel-encrypt-error");
  expect(
    app.shows(
      "An app (bot) is a member. Remove it from the channel first. The channel has incoming webhooks. Delete them first.",
    ),
  ).toBe(true);
  expect(app.shows("id:channel-notes")).toBe(true);

  dmBlocked = false;
  await app.press("id:channel-encrypt");
  await app.waitUntil(() =>
    app
      .requests()
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname === "/api/channels/dm-plain/encrypt",
      ).length === 2,
  );
  await app.waitFor("id:channel-encrypt", { state: "gone" });
  await app.waitFor("id:channel-notes", { state: "gone" });
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");
});

test("shows AuthZ steps and requires acknowledgement before starting revocation", async () => {
  const userId = "d6666666-6666-4666-8666-666666666666";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
  };
  JSON.parse(store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })));
  store.completeSetup(1);
  store.markRegistered();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zoo.test/api/auth",
    clientId: "zoo-client",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    tokens: {
      access_token: "access-old",
      refresh_token: "refresh-old",
      expires_at: 4102444800,
      token_type: "Bearer",
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        if (new URL(request.url).pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert(`c1:${userId}`, { channel_id: "c1", user_id: userId }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: begin.keyId,
          keys: {},
          secrets: {},
          secrets_revision: 1,
          slots: [],
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor("id:e2ee-authz-before");
  expect(app.shows("id:e2ee-authz-after")).toBe(false);
  expect(app.shows("text:Before you start, in AuthZ")).toBe(true);
  await app.type("id:e2ee-revocation-recovery-key", begin.recoveryKey);
  expect(app.enabled("id:e2ee-revocation-start")).toBe(false);
  await app.press("id:e2ee-revocation-authz-confirm");
  expect(app.enabled("id:e2ee-revocation-start")).toBe(true);
});

test("verifies another user with emoji SAS through to-device messages", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as Record<string, unknown>;
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const cross = plan.crossSigning as Record<string, unknown>;
    const signature = plan.deviceSignature as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const oneTimeKeys = registration.one_time_keys as Record<string, unknown>;
    return {
      recovery: begin.recoveryKey as string,
      cross,
      signature,
      device,
      oneTimeKeys,
      deviceId: store.deviceId(),
    };
  };
  const sa = setup(a);
  const sb = setup(b);
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const query = {
    device_keys: {
      [userA]: { [sa.deviceId]: sa.device },
      [userB]: { [sb.deviceId]: sb.device },
    },
    master_keys: {
      [userA]: sa.cross.master_key,
      [userB]: sb.cross.master_key,
    },
    self_signing_keys: {
      [userA]: sa.cross.self_signing_key,
      [userB]: sb.cross.self_signing_key,
    },
    user_signing_keys: {
      [userA]: sa.cross.user_signing_key,
      [userB]: sb.cross.user_signing_key,
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };
  const claimedFor = (
    userId: string,
    info: ReturnType<typeof setup>,
  ): Record<string, unknown> => {
    const keyId = Object.keys(info.oneTimeKeys)[0];
    return {
      [userId]: {
        [info.deviceId]: { [keyId]: info.oneTimeKeys[keyId] },
      },
    };
  };
  const claimedA = claimedFor(userA, sa);
  const claimedB = claimedFor(userB, sb);
  let td = 0;
  const sendOutgoing = (from: "a" | "b", outgoing: Record<string, unknown>[], now: number) => {
    for (const item of outgoing) {
      const fromStore = from === "a" ? a : b;
      const toStore = from === "a" ? b : a;
      const claimed = from === "a" ? claimedB : claimedA;
      const senderId = from === "a" ? userA : userB;
      let encrypted = JSON.parse(
        fromStore.sasEncrypt(JSON.stringify(item), "null"),
      ) as Record<string, unknown>;
      if (!Array.isArray(encrypted.batches) || encrypted.batches.length === 0) {
        encrypted = JSON.parse(
          fromStore.sasEncrypt(JSON.stringify(item), JSON.stringify(claimed)),
        ) as Record<string, unknown>;
      }
      expect((encrypted.missing as unknown[] | undefined)?.length ?? 0).toBe(0);
      for (const batch of (encrypted.batches as Record<string, unknown>[]) ?? []) {
        const content = Object.values(
          Object.values(batch)[0] as Record<string, unknown>,
        )[0];
        const processed = JSON.parse(
          toStore.processToDevice(
            JSON.stringify([
              {
                id: `td-${td++}`,
                sender_user_id: senderId,
                type: "m.room.encrypted",
                content,
              },
            ]),
            JSON.stringify(query),
            now,
          ),
        ) as Record<string, unknown>;
        for (const rawUpdate of (processed.verificationUpdates as Record<string, unknown>[]) ?? []) {
          const replyOutgoing = (rawUpdate.outgoing as Record<string, unknown>[]) ?? [];
          if (replyOutgoing.length > 0) {
            sendOutgoing(from === "a" ? "b" : "a", replyOutgoing, now);
          }
        }
      }
    }
  };
  const now = 1_700_000_000_000;
  const request = JSON.parse(a.sasRequest(userB, JSON.stringify(query), now)) as Record<string, unknown>;
  const requestView = request.view as Record<string, unknown>;
  expect(requestView.phase).toBe("requested");
  expect(requestView.qr_code).toBe(true);
  const qr = requestView.qr as { size: number; rows: string[] };
  expect(qr.rows.length).toBe(qr.size);
  expect(qr.rows[0].length).toBe(qr.size);
  const txn = String(requestView.transaction_id);
  sendOutgoing("a", request.outgoing as Record<string, unknown>[], now);
  const bIncoming = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(bIncoming.phase).toBe("incoming");

  const accept = JSON.parse(b.sasAccept(txn)) as Record<string, unknown>;
  sendOutgoing("b", accept.outgoing as Record<string, unknown>[], now);
  const aChoose = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  expect(aChoose.phase).toBe("choose_method");
  expect(aChoose.can_scan_qr_code).toBe(true);
  expect(aChoose.can_start_sas).toBe(true);

  const start = JSON.parse(a.sasStartSas(txn)) as Record<string, unknown>;
  sendOutgoing("a", start.outgoing as Record<string, unknown>[], now);
  const aCompare = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  const bCompare = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(aCompare.phase).toBe("compare");
  expect(bCompare.phase).toBe("compare");
  expect(aCompare.emoji).toEqual(bCompare.emoji);
  expect((aCompare.emoji as number[]).length).toBe(7);

  const confirmA = JSON.parse(a.sasConfirm(txn)) as Record<string, unknown>;
  sendOutgoing("a", confirmA.outgoing as Record<string, unknown>[], now);
  const confirmB = JSON.parse(b.sasConfirm(txn)) as Record<string, unknown>;
  sendOutgoing("b", confirmB.outgoing as Record<string, unknown>[], now);
  const aDone = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  const bDone = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(aDone.phase).toBe("done");
  expect(bDone.phase).toBe("done");
  const masterPublicKey = (key: Record<string, unknown>): string => {
    const keys = key.keys as Record<string, string>;
    return Object.values(keys)[0];
  };
  expect(aDone.verified_master_key).toBe(masterPublicKey(sb.cross.master_key as Record<string, unknown>));
  expect(bDone.verified_master_key).toBe(masterPublicKey(sa.cross.master_key as Record<string, unknown>));

  const accepted = JSON.parse(
    a.sasSignMasterKey(txn, JSON.stringify(sb.cross.master_key)),
  ) as Record<string, unknown>;
  expect(accepted.target_user_id).toBe(userB);
  expect((accepted.pin as Record<string, unknown>).target_user_id).toBe(userB);
  expect(accepted.signature).toBeDefined();
  a.sasConfirmAccepted(userB, String(accepted.master_key));
  a.sasForget(txn);
  expect(JSON.parse(a.sasViews())).toEqual([]);
});

test("starts user verification from encryption settings and shows the QR code", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const setupStore = (store: E2eeStore) => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      registration,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setupStore(a);
  const infoB = setupStore(b);
  a.markRegistered();
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert(channelId, {
          id: channelId,
          channel_name: "secret-room",
          description: null,
          is_private: "t",
          is_dm: "f",
          encrypted: "t",
          membership_epoch: "1",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert(userA, {
          id: userA,
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
        insert(userB, {
          id: userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/channel_users") {
      return shapeResponse([
        insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
        insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
      ]);
    }
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/messages") {
      return shapeResponse([]);
    }
    return shapeResponse([]);
  };
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: a.stateJson(),
      [storageKeys.keyKey]: a.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": shapes,
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: baseKeys,
      },
      "POST https://zoo.test/api/e2ee/keys/claim": {
        status: 200,
        body: {
          data: {
            one_time_keys: {
              [userB]: {
                [infoB.deviceId]: { [bKeyId]: bOneTimeKeys[bKeyId] },
              },
            },
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/to_device": {
        status: 200,
        body: { data: { undelivered: [] }, txid: "10" },
      },
      "POST https://zoo.test/api/e2ee/to_device/ack": {
        status: 200,
        body: { data: { deleted: 1 }, txid: "11" },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: "33333333-3333-4333-8333-333333333333",
          keys: {},
          secrets: {},
          secrets_revision: 1,
          slots: [],
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-verify-${userB}`);
  await app.press(`id:e2ee-verify-${userB}`);
  await app.waitFor("id:sas-qr");
  expect(app.shows("text:Verify Bob")).toBe(true);
  expect(app.shows("id:sas-use-emoji")).toBe(true);
  expect(app.shows("id:sas-pick-qr")).toBe(false);

  const toDevicePost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  expect(toDevicePost).toBeDefined();
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    type?: string;
    messages?: Record<string, Record<string, unknown>>;
  };
  expect(toDeviceBody.type).toBe("m.room.encrypted");
  const deliveredToB = toDeviceBody.messages?.[userB]?.[infoB.deviceId];
  expect(deliveredToB).toBeDefined();
  expect(JSON.stringify(deliveredToB)).not.toContain("m.key.verification.request");

  await app.press("id:sas-cancel");
  await app.waitFor("text:Verification stopped");
  await app.press("id:sas-done-close");
  await app.waitFor("id:sas-qr", { state: "gone" });
});

test("scans a verification QR with the Web browser camera host", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const setup = (store: E2eeStore) => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    return {
      device: JSON.parse(store.deviceKeys()) as Record<string, unknown>,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      oneTimeKeys: registration.one_time_keys as Record<string, unknown>,
      deviceId: store.deviceId(),
    };
  };
  const sa = setup(a);
  const sb = setup(b);
  a.markRegistered();
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [sa.deviceId]: sa.device },
      [userB]: { [sb.deviceId]: sb.device },
    },
    master_keys: {
      [userA]: sa.cross.master_key,
      [userB]: sb.cross.master_key,
    },
    self_signing_keys: {
      [userA]: sa.cross.self_signing_key,
      [userB]: sb.cross.self_signing_key,
    },
    user_signing_keys: {
      [userA]: sa.cross.user_signing_key,
      [userB]: sb.cross.user_signing_key,
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };
  const claimedA = (() => {
    const keyId = Object.keys(sa.oneTimeKeys)[0];
    return {
      [userA]: {
        [sa.deviceId]: { [keyId]: sa.oneTimeKeys[keyId] },
      },
    };
  })();
  const shapeWaiters: ((response: ReturnType<typeof shapeResponse>) => void)[] = [];
  const pendingShapeRows: ReturnType<typeof insert>[] = [];
  const queueShapeRow = (row: Record<string, unknown>) => {
    const message = insert(String(row.id), row);
    const waiter = shapeWaiters.shift();
    if (waiter) waiter(shapeResponse([message]));
    else pendingShapeRows.push(message);
  };
  let td = 0;
  let accepted = false;
  let acceptError: unknown = null;
  const acceptFromBob = (body: Record<string, unknown>) => {
    if (accepted) return;
    const messages = (body.messages ?? {}) as Record<string, Record<string, unknown>>;
    const content = messages[userB]?.[sb.deviceId];
    if (!content) return;
    const processed = JSON.parse(
      b.processToDevice(
        JSON.stringify([
          {
            id: "td-request",
            sender_user_id: userA,
            type: "m.room.encrypted",
            content,
          },
        ]),
        JSON.stringify(baseKeys),
        Date.now(),
      ),
    ) as Record<string, unknown>;
    const update = (processed.verificationUpdates as Record<string, unknown>[])[0];
    if (!update) throw new Error("Bob did not receive the verification request");
    const txn = String((update.view as Record<string, unknown>).transaction_id);
    const accept = JSON.parse(b.sasAccept(txn)) as Record<string, unknown>;
    for (const item of accept.outgoing as Record<string, unknown>[]) {
      let encrypted = JSON.parse(
        b.sasEncrypt(JSON.stringify(item), "null"),
      ) as Record<string, unknown>;
      if (!Array.isArray(encrypted.batches) || encrypted.batches.length === 0) {
        encrypted = JSON.parse(
          b.sasEncrypt(JSON.stringify(item), JSON.stringify(claimedA)),
        ) as Record<string, unknown>;
      }
      for (const batch of (encrypted.batches as Record<string, unknown>[]) ?? []) {
        const replyContent = Object.values(
          Object.values(batch)[0] as Record<string, unknown>,
        )[0];
        const id = `td-accept-${td++}`;
        queueShapeRow({
          id,
          sender_user_id: userB,
          type: "m.room.encrypted",
          content: replyContent,
        });
      }
    }
    accepted = true;
  };
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      if (pendingShapeRows.length > 0) {
        return shapeResponse(pendingShapeRows.splice(0));
      }
      if (url.searchParams.get("live") === "true") {
        return new Promise<ReturnType<typeof shapeResponse>>((resolve) => {
          shapeWaiters.push(resolve);
        });
      }
      return shapeResponse([]);
    }
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert(channelId, {
          id: channelId,
          channel_name: "secret-room",
          description: null,
          is_private: "t",
          is_dm: "f",
          encrypted: "t",
          membership_epoch: "1",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert(userA, {
          id: userA,
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
        insert(userB, {
          id: userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/channel_users") {
      return shapeResponse([
        insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
        insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
      ]);
    }
    return shapeResponse([]);
  };
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    platform: "web",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: a.stateJson(),
      [storageKeys.keyKey]: a.storageKey(),
    },
    host: {
      handlers: {
        "camera.startQr": () => undefined,
        "camera.stopQr": () => undefined,
      },
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": shapes,
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: baseKeys,
      },
      "POST https://zoo.test/api/e2ee/keys/claim": {
        status: 200,
        body: {
          data: {
            one_time_keys: {
              [userB]: {
                [sb.deviceId]: { [Object.keys(sb.oneTimeKeys)[0]]: sb.oneTimeKeys[Object.keys(sb.oneTimeKeys)[0]] },
              },
            },
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/to_device": (request: StubRequest) => {
        try {
          acceptFromBob(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        } catch (error) {
          acceptError = error;
        }
        return { status: 200, body: { data: { undelivered: [] }, txid: "10" } };
      },
      "POST https://zoo.test/api/e2ee/to_device/ack": {
        status: 200,
        body: { data: { deleted: 1 }, txid: "11" },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: "33333333-3333-4333-8333-333333333333",
          keys: {},
          secrets: {},
          secrets_revision: 1,
          slots: [],
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press(`id:e2ee-verify-${userB}`);
  await app.waitFor("id:sas-scan-qr");
  expect(acceptError).toBeNull();
  expect(app.shows("id:sas-pick-qr")).toBe(true);
  const posts = (name: string) =>
    app.host.posts().filter((post) => post.name === name);
  await app.press("id:sas-scan-qr");
  await app.waitFor("id:sas-scan-qr-stop");
  await app.waitUntil(() => posts("camera.startQr").length === 1);
  expect(app.shows("text:Starting the camera…")).toBe(true);
  expect(posts("camera.stopQr").length).toBe(0);

  await app.host.send("camera.qrFrame", { data: btoa("not a qr image") });
  await app.waitFor(
    "text:Point the camera at the QR code on the other person's screen.",
  );
  await app.host.send("camera.qrFrame", { data: "%%%" });
  expect(app.shows("id:sas-scan-qr-stop")).toBe(true);
  expect(posts("camera.stopQr").length).toBe(0);

  await app.host.send("camera.qrError", { code: "denied" });
  await app.waitFor("id:sas-qr-camera-error");
  expect(app.shows("id:sas-scan-qr-stop")).toBe(false);
  expect(app.shows("id:sas-scan-qr")).toBe(true);
  await app.waitUntil(() => posts("camera.stopQr").length === 1);
  expect(
    app.shows(
      "text:Camera access wasn't allowed. Allow it in your device settings, or verify with emoji.",
    ),
  ).toBe(true);

  await app.press("id:sas-scan-qr");
  await app.waitUntil(() => posts("camera.startQr").length === 2);
  await app.press("id:sas-scan-qr-stop");
  await app.waitUntil(() => posts("camera.stopQr").length === 2);
  expect(app.shows("id:sas-scan-qr-stop")).toBe(false);

  await app.press("id:sas-cancel");
  await app.waitFor("text:Verification stopped");
});

test("quotes a Home post, shows the quote card, and opens post detail with replies", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let quotePosted = false;
  let quoteBody: Record<string, unknown> | null = null;
  const rootPost = {
    id: "p1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "original post",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 1,
    reposts: 0,
    likes: 0,
  };
  const replyPost = {
    id: "p1-reply",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "thread reply",
    created_at: "2026-12-30 01:05:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    parent_id: "p1",
    tree_depth: 1,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/home/p1/thread") {
          return { status: 200, body: [rootPost, replyPost] };
        }
        const posts: Record<string, unknown>[] = [];
        if (quotePosted) {
          posts.push({
            id: "p-quote",
            user_id: "u1",
            user_name: "alice",
            display_name: "Alice",
            content: "my comment\n\nRE: <https://zoo.test/api/activitypub/notes/p1>",
            created_at: "2026-12-30 01:10:00.000",
            apub: true,
            visibility: "unlisted",
            remote: false,
            replies: 0,
            reposts: 0,
            likes: 0,
            quote: {
              uri: "https://zoo.test/api/activitypub/notes/p1",
              local: true,
              post: rootPost,
            },
          });
        }
        posts.push(rootPost);
        return { status: 200, body: posts };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        quoteBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        quotePosted = true;
        return { status: 201, body: { id: "p-quote" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:original post");
  await app.press("id:home-quote-p1");
  await app.waitFor("id:home-quote-preview");
  expect(app.shows("text:Quoting Bob")).toBe(true);
  await app.type("id:home-composer", "my comment");
  await app.press("id:home-post");
  await app.waitFor("text:my comment");
  await app.waitFor("id:home-quote-card-p-quote");
  expect(quoteBody).not.toBeNull();
  expect(quoteBody!.quote_post_id).toBe("p1");
  expect(quoteBody!.content).toBe("my comment");
  expect(app.shows("text:https://zoo.test/api/activitypub/notes/p1")).toBe(false);

  await app.press("id:home-quote-open-p-quote");
  await app.waitFor("id:home-detail-list");
  await app.waitFor("text:thread reply");
  expect(app.shows("text:original post")).toBe(true);
  await app.press("id:home-detail-back");
  await app.waitFor("text:my comment");
  expect(app.shows("id:home-detail-list")).toBe(false);
});

test("shows one Home link preview and excludes the quoted post URL", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const previewed: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            {
              id: "p-preview",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content:
                "Read https://quoted.example/notes/1 then https://example.com/article and https://second.example/page",
              created_at: "2026-12-30 01:00:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
              quote: {
                uri: "https://quoted.example/notes/1",
                local: false,
                post: null,
              },
            },
          ],
        };
      },
      "GET https://zoo.test/summaly-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://summaly.test/url",
      },
      "GET https://zoo.test/media-proxy-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://media.test/proxy",
      },
      "GET https://summaly.test/url*": (request: StubRequest) => {
        const url = new URL(request.url);
        previewed.push(url.searchParams.get("url") ?? "");
        return {
          status: 200,
          body: {
            title: "Example title",
            description: "Example description",
            sitename: "Example Site",
            thumbnail: null,
            icon: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Example title");
  expect(previewed).toEqual(["https://example.com/article"]);
  expect(app.count("id:link-preview")).toBe(1);
  expect(app.shows("text:This quoted post is unavailable")).toBe(true);
});

test("attaches, describes and marks Home images sensitive and renders post images", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let uploadCount = 0;
  let postBody: Record<string, unknown> | null = null;
  let posted = false;
  const uploadBodies: Record<string, unknown>[] = [];
  const deletedImages: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: posted
            ? [
                {
                  id: "p-img",
                  user_id: "u1",
                  user_name: "alice",
                  display_name: "Alice",
                  content: "with photos",
                  created_at: "2026-12-30 01:10:00.000",
                  apub: true,
                  visibility: "unlisted",
                  remote: false,
                  replies: 0,
                  reposts: 0,
                  likes: 0,
                  media: [
                    {
                      url: "/api/home/images/home-img-1",
                      name: "a.png",
                      media_type: "image/png",
                      width: 640,
                      height: 480,
                      blurhash: "hash",
                      is_sensitive: true,
                      description: "first caption",
                    },
                  ],
                },
              ]
            : [],
        };
      },
      "POST https://zoo.test/api/home/images": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        uploadBodies.push(body);
        uploadCount += 1;
        return {
          status: 200,
          body: {
            id: `home-img-${uploadCount}`,
            width: 640,
            height: 480,
            blurhash: "hash",
          },
        };
      },
      "DELETE https://zoo.test/api/home/images/*": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/").pop() ?? "";
        deletedImages.push(id);
        return { status: 204, body: "" };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        postBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        posted = true;
        return { status: 201, body: { id: "p-img" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:No posts yet.");
  app.onPick(() => [
    { name: "a.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) },
    { name: "b.png", type: "image/png", data: new Uint8Array([5, 6, 7, 8]) },
  ]);
  await app.press("id:home-add-images");
  await app.waitFor("id:home-pending-image-img-2");
  expect(app.picks().some((pick) => pick.kind === "images")).toBe(true);
  expect(uploadBodies.length).toBe(2);
  expect(uploadBodies[0]).toEqual({
    name: "a.png",
    content_type: "image/png",
    data: "AQIDBA==",
  });

  await app.type("id:home-image-description-img-1", "first caption");
  await app.press("id:home-image-sensitive-img-1");
  await app.press("id:home-image-remove-img-2");
  await app.waitFor("id:home-pending-image-img-2", { state: "gone" });
  await app.waitUntil(() => deletedImages.includes("home-img-2"));

  await app.type("id:home-composer", "with photos");
  await app.press("id:home-post");
  await app.waitFor("text:with photos");
  expect(postBody).not.toBeNull();
  expect(postBody!.image_ids).toEqual(["home-img-1"]);
  expect(postBody!.image_descriptions).toEqual({ "home-img-1": "first caption" });
  expect(postBody!.sensitive_image_ids).toEqual(["home-img-1"]);
  await app.waitFor("id:home-image-p-img-0");
  expect(app.shows("id:home-sensitive-cover-p-img-0")).toBe(true);
  expect(app.shows("id:home-image-view-p-img-0")).toBe(false);
  await app.press("id:home-sensitive-cover-p-img-0");
  await app.waitFor("id:home-image-view-p-img-0");
  await app.waitFor("text:first caption");
});

test("plays plain video and audio inline and previews PDFs in the app", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const pdfRequests: string[] = [];
  const mediaMessage = insert("m-media", {
    id: "m-media",
    user_id: "u2",
    channel_id: "c1",
    content: "",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: {
        id: "u2",
        user_name: "bob",
        display_name: "Bob",
        avatar_url: null,
      },
      attachments: [
        {
          id: "att-video",
          file_name: "clip.mp4",
          file_size: 100,
          content_type: "video/mp4",
        },
        {
          id: "att-audio",
          file_name: "voice.mp3",
          file_size: 100,
          content_type: "audio/mpeg",
        },
        {
          id: "att-pdf",
          file_name: "report.pdf",
          file_size: 8,
          content_type: "application/pdf",
        },
        {
          id: "att-big-pdf",
          file_name: "big.pdf",
          file_size: 12 * 1024 * 1024 + 1,
          content_type: "application/pdf",
        },
        {
          id: "att-secret-video",
          file_name: "secret.mp4",
          file_size: 100,
          content_type: "video/mp4",
          is_sensitive: true,
        },
      ],
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([mediaMessage]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://files.test/att-pdf": (request: StubRequest) => {
        pdfRequests.push(request.url);
        return {
          status: 200,
          headers: { "content-type": "application/pdf" },
          body: "%PDF-1.4\nbody",
        };
      },
      "GET https://files.test/att-big-pdf": (request: StubRequest) => {
        pdfRequests.push(request.url);
        return { status: 200, body: "%PDF-1.4\nbody" };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:message-m-media");

  await app.waitFor("id:attachment-video-att-video");
  expect(app.shows("id:attachment-video-att-video-video")).toBe(false);
  await app.press("id:attachment-video-att-video-play");
  await app.waitFor("id:attachment-video-att-video-video");
  expect(app.layout("id:attachment-video-att-video-video")).not.toBeNull();

  await app.waitFor("id:attachment-audio-att-audio");
  expect(app.audio().some((call) => call.command === "resume")).toBe(false);
  await app.press("id:attachment-audio-att-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some(
      (call) =>
        call.command === "resume" &&
        call.src === "https://files.test/att-audio",
    ),
  );
  await app.waitFor("label:Pause audio");
  await app.press("id:attachment-audio-att-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "pause"),
  );
  await app.waitFor("label:Play audio");

  await app.waitFor("id:sensitive-cover");
  await app.press("id:sensitive-cover");
  await app.waitFor("id:attachment-video-att-secret-video");
  expect(app.shows("id:attachment-video-att-secret-video-video")).toBe(false);
  await app.press("id:sensitive-hide");
  await app.waitFor("id:sensitive-cover");

  expect(pdfRequests).toEqual([]);
  await app.waitFor("id:attachment-pdf-preview-att-pdf");
  await app.press("id:attachment-pdf-preview-att-pdf");
  await app.waitFor("id:plain-pdf-webview");
  expect(pdfRequests).toEqual(["https://files.test/att-pdf"]);
  await app.press("id:plain-attachment-close");
  await app.waitFor("id:plain-pdf-webview", { state: "gone" });

  await app.press("id:attachment-pdf-preview-att-big-pdf");
  await app.waitFor("text:This attachment is too large to open.");
  expect(pdfRequests).toEqual(["https://files.test/att-pdf"]);
  await app.press("id:plain-attachment-close");
});

test("previews encrypted video, audio and PDF attachments after opening them", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const encryptAscii = (plaintext: Uint8Array) => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const candidate = world.b.encryptAttachment(plaintext);
      let ascii = true;
      for (const byte of candidate.ciphertext) {
        if (byte >= 128) {
          ascii = false;
          break;
        }
      }
      if (ascii) return candidate;
    }
    return null;
  };
  const plaintext = utf8.encode("media");
  const encrypted = encryptAscii(plaintext);
  expect(encrypted).not.toBeNull();
  const file = JSON.parse(encrypted!.file) as Record<string, unknown>;
  const videoId = "5c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e90";
  const audioId = "6c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e91";
  const pdfId = "7c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e92";
  const bigPdfId = "8c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e93";
  const info = (id: string, name: string, mimetype: string) => ({
    attachment_id: id,
    name,
    mimetype,
    size: plaintext.byteLength,
    file,
  });
  const encryptedMessage = JSON.parse(
    world.b.megolmEncrypt(
      world.channelId,
      JSON.stringify({
        message_id: "m-media-encrypted",
        parent_id: null,
        revision: 0,
        body: "media files",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
        attachments: [
          info(videoId, "clip.mp4", "video/mp4"),
          info(audioId, "voice.mp3", "audio/mpeg"),
          info(pdfId, "report.pdf", "application/pdf"),
          { ...info(bigPdfId, "big.pdf", "application/pdf"), size: 12 * 1024 * 1024 + 1 },
        ],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const serverAttachment = (id: string) => ({
    id,
    file_name: "encrypted.bin",
    content_type: "application/octet-stream",
    is_sensitive: false,
  });
  const rows = [
    {
      id: "m-media-encrypted",
      user_id: world.userB,
      channel_id: world.channelId,
      content: "",
      created_at: "2026-12-30 01:07:00.000",
      updated_at: null,
      deleted_at: null,
      parent_id: null,
      message_kind: "message",
      epoch: String(encryptedMessage.epoch),
      revision: 0,
      ciphertext: encryptedMessage.ciphertext,
      display_data: {
        author: {
          id: world.userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
        },
        attachments: [
          serverAttachment(videoId),
          serverAttachment(audioId),
          serverAttachment(pdfId),
          serverAttachment(bigPdfId),
        ],
      },
    },
  ];
  const ciphertextBody = String.fromCharCode(...encrypted!.ciphertext);
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: world.a.stateJson(),
      [storageKeys.keyKey]: world.a.storageKey(),
    },
    network: {
      ...encryptedAttachmentRoutes(world, encryptedAttachmentShapes(world, rows)),
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://files.test/*": (request: StubRequest) => {
        return { status: 200, body: ciphertextBody };
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:media files");
  await app.waitFor(`id:encrypted-attachment-file-${videoId}`);
  expect(
    app.requests().some((request) => request.url.startsWith("https://files.test/")),
  ).toBe(false);

  await app.press(`id:encrypted-attachment-file-${videoId}`);
  await app.waitFor("id:encrypted-attachment-video-play");
  await app.press("id:encrypted-attachment-video-play");
  await app.waitFor("id:encrypted-attachment-video-video");
  await app.press("text:Close");
  await app.waitFor("id:encrypted-attachment-video", { state: "gone" });

  await app.press(`id:encrypted-attachment-file-${audioId}`);
  await app.waitFor("id:encrypted-attachment-audio");
  await app.press("id:encrypted-attachment-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some(
      (call) => call.command === "resume" && call.src.startsWith("blob:"),
    ),
  );
  await app.press("text:Close");
  await app.waitFor("id:encrypted-attachment-audio", { state: "gone" });

  await app.press(`id:encrypted-attachment-file-${pdfId}`);
  await app.waitFor("id:encrypted-pdf-webview");
  expect(
    app.requests().some((request) => request.url.startsWith("https://files.test/")),
  ).toBe(true);
  expect(JSON.stringify(app.storage())).not.toContain("media");
  await app.press("text:Close");
  await app.waitFor("id:encrypted-pdf-webview", { state: "gone" });

  const downloads = () =>
    app.requests().filter((request) =>
      request.url.startsWith("https://files.test/"),
    ).length;
  const beforeLargePdf = downloads();
  await app.press(`id:encrypted-attachment-file-${bigPdfId}`);
  await app.waitFor("text:This attachment is too large to open.");
  expect(downloads()).toBe(beforeLargePdf);
  expect(app.shows("id:encrypted-attachment-viewer-retry")).toBe(false);
  await app.press("text:Close");
});

test("opens a profile from a Home author and searches local users with more posts", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const homeRequests: string[] = [];
  const accountRequests: string[] = [];
  const localAccount = {
    id: "u2",
    user_name: "bob",
    display_name: "Bob",
    summary: "local bio",
    avatar_url: null,
    remote: false,
    emojis: [],
    url: "https://zoo.test/api/activitypub/users/u2",
  };
  const timelinePost = {
    id: "tl1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "timeline post",
    created_at: "2026-12-30 01:10:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const bobPostOne = {
    id: "bob-p2",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "Bob post one",
    created_at: "2026-12-30 01:05:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const bobPostTwo = {
    id: "bob-p1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "Bob post two",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        const timeline = url.searchParams.get("timeline") ?? "";
        const author = url.searchParams.get("author") ?? "";
        const before = url.searchParams.get("before") ?? "";
        homeRequests.push(`${timeline}:${author}:${before}`);
        if (author === "u2") {
          if (before === "bob-p2") return { status: 200, body: [bobPostTwo] };
          if (before === "bob-p1") return { status: 200, body: [] };
          return { status: 200, body: [bobPostOne] };
        }
        return { status: 200, body: [timelinePost] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": (request: StubRequest) => {
        const actor = new URL(request.url).searchParams.get("actor") ?? "";
        accountRequests.push(actor);
        if (actor === "u2") return { status: 200, body: localAccount };
        return { status: 404, body: { error: "missing" } };
      },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query === "bob") {
          return {
            status: 200,
            body: [
              {
                id: "u2",
                user_name: "bob",
                display_name: "Bob",
                created_at: "2025-05-01T12:00:00Z",
                avatar_url: null,
                remote: false,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: {
          enabled: true,
          actor: "https://zoo.test/api/activitypub/users/u1",
          delivery: { pending: 0, failed: 0 },
        },
      },
      "GET https://zoo.test/api/activitypub/follows": { status: 200, body: [] },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:timeline post");

  await app.press("id:home-author-name-tl1");
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:local bio");
  await app.waitFor("text:Bob post one");
  expect(app.shows("text:@bob")).toBe(true);
  expect(accountRequests).toEqual(["u2"]);
  expect(homeRequests).toContain("social:u2:");
  expect(app.shows("text:Bob post two")).toBe(false);

  await app.press("id:profile-load-more");
  await app.waitFor("text:Bob post two");
  expect(homeRequests).toContain("social:u2:bob-p2");
  await app.press("id:profile-load-more");
  await app.waitFor("id:profile-load-more", { state: "gone" });
  expect(homeRequests).toContain("social:u2:bob-p1");

  await app.press("id:profile-back");
  await app.waitFor("text:timeline post");
  await app.waitFor("id:profile-account-card", { state: "gone" });

  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "bob");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-user-0");
  expect(app.shows("text:Bob")).toBe(true);
  expect(app.shows("text:@bob")).toBe(true);
  expect(app.shows("id:apub-search-follow-0")).toBe(false);

  await app.clear("id:apub-search-input");
  await app.type("id:apub-search-input", "nobody");
  await app.press("id:apub-search-submit");
  await app.waitFor("text:No users found");

  await app.clear("id:apub-search-input");
  await app.type("id:apub-search-input", "bob");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-open-0");
  await app.press("id:apub-search-open-0");
  await app.waitFor("id:apub-search-input", { state: "gone" });
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:local bio");
});

test("searches remote accounts and follows and unfollows from search and profile", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const actor = "https://remote.test/users/carol";
  const avatarId = "c".repeat(64);
  const emojiImageId = "b".repeat(64);
  let following: boolean | null = null;
  let failAction: "POST" | "DELETE" | null = null;
  const followCalls: { method: string; body: Record<string, unknown> }[] = [];
  const emojis = [
    {
      name: ":cat:",
      url: "https://remote.test/cat.png",
      image_id: emojiImageId,
      width: 32,
      height: 32,
    },
  ];
  const accountResponse = () => ({
    id: actor,
    user_name: "carol",
    display_name: "Carol :cat:",
    summary: "remote bio",
    avatar: { image_id: avatarId },
    emojis,
    remote: true,
    url: actor,
    following,
  });
  const remotePost = {
    id: "https://remote.test/notes/1",
    user_id: actor,
    user_name: "carol@remote.test",
    display_name: "Carol",
    content: "remote hello",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: true,
    avatar_url: null,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const followRows = () =>
    following === null
      ? []
      : [
          {
            actor_id: actor,
            activity_id: "act-1",
            accepted: following === true,
            direction: "outgoing",
            user_name: "carol",
            display_name: "Carol",
          },
        ];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        if (url.searchParams.get("author") === actor) {
          return { status: 200, body: [remotePost] };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: { enabled: true, actor: "https://zoo.test/api/activitypub/users/u1" },
      },
      "GET https://zoo.test/api/activitypub/follows": () => ({
        status: 200,
        body: followRows(),
      }),
      "POST https://zoo.test/api/activitypub/follows": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        followCalls.push({ method: "POST", body });
        if (failAction === "POST") {
          return { status: 500, body: { error: "server exploded" } };
        }
        following = false;
        return { status: 200, body: { actor_id: actor } };
      },
      "DELETE https://zoo.test/api/activitypub/follows": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        followCalls.push({ method: "DELETE", body });
        if (failAction === "DELETE") {
          return { status: 500, body: { error: "server exploded" } };
        }
        following = null;
        return { status: 204, body: "" };
      },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query.includes("carol")) {
          return {
            status: 200,
            body: [
              {
                id: actor,
                user_name: "carol",
                display_name: "Carol :cat:",
                emojis,
                avatar: { image_id: avatarId },
                remote: true,
                url: actor,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": () => ({
        status: 200,
        body: accountResponse(),
      }),
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:home-people");
  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "@carol@remote.test");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-user-0");
  expect(app.shows("text:@carol@remote.test")).toBe(true);
  await app.waitUntil(() => app.enabled("id:apub-search-follow-0"));

  failAction = "POST";
  await app.press("id:apub-search-follow-0");
  await app.waitFor("id:apub-follow-error");
  expect(app.shows("id:apub-search-status-0")).toBe(false);
  expect(app.shows("text:Follow")).toBe(true);
  failAction = null;

  await app.waitUntil(() => app.enabled("id:apub-search-follow-0"));
  await app.press("id:apub-search-follow-0");
  await app.waitUntil(() => followCalls.length === 2);
  expect(followCalls[1]).toEqual({ method: "POST", body: { actor } });
  await app.waitFor("text:Awaiting acceptance");

  await app.press("id:apub-search-open-0");
  await app.waitFor("id:apub-search-input", { state: "gone" });
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:remote bio");
  await app.waitFor("text:remote hello");
  expect(app.shows("text:@carol@remote.test")).toBe(true);
  expect(app.shows("id:apub-emoji-image-cat")).toBe(true);
  expect(app.shows("id:profile-original")).toBe(true);
  await app.waitFor("id:profile-follow-status");
  expect(app.shows("text:Awaiting acceptance")).toBe(true);

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  await app.press("id:profile-follow");
  await app.waitUntil(() => followCalls.length === 3);
  expect(followCalls[2]).toEqual({ method: "DELETE", body: { actor } });
  await app.waitFor("id:profile-follow-status", { state: "gone" });
  expect(app.shows("text:Follow")).toBe(true);

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  failAction = "POST";
  await app.press("id:profile-follow");
  await app.waitFor("text:Couldn't update the follow. Try again.");
  expect(app.shows("id:profile-follow-status")).toBe(false);
  failAction = null;

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  await app.press("id:profile-follow");
  await app.waitFor("id:profile-follow-status");
  expect(app.shows("text:Awaiting acceptance")).toBe(true);
  expect(followCalls.filter((call) => call.method === "POST").length).toBe(4);
  expect(followCalls.filter((call) => call.method === "DELETE").length).toBe(1);

  await app.press("id:profile-back");
  await app.waitFor("id:profile-account-card", { state: "gone" });
  await app.waitFor("id:home-people");
});

test("shows ActivityPub notifications, approves and rejects follows, pages older items, and opens a post", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let readAll = false;
  const readIds = new Set<string>();
  const responded = new Map<string, boolean>();
  const channelReadBodies: Record<string, unknown>[] = [];
  const apubReadBodies: Record<string, unknown>[] = [];
  const respondCalls: Record<string, unknown>[] = [];
  let failRespond = false;
  let beforeRequests = 0;
  const actor = (id: string) => `https://remote.test/users/${id}`;
  const headItems = () => {
    const items = [
      {
        id: "ap-req-1",
        actor_id: actor("dave"),
        display_name: "Dave",
        actor_emojis: [],
        avatar: null,
        kind: "follow_request",
        activity_id: "follow-1",
        post_id: null,
        target_post_id: null,
        content: null,
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:10:00.000",
        pending: true,
        reaction: null,
        emoji: null,
      },
      {
        id: "ap-req-2",
        actor_id: actor("erin"),
        display_name: "Erin",
        actor_emojis: [],
        avatar: null,
        kind: "follow_request",
        activity_id: "follow-2",
        post_id: null,
        target_post_id: null,
        content: null,
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:08:00.000",
        pending: true,
        reaction: null,
        emoji: null,
      },
      {
        id: "ap-mirror",
        actor_id: "local:u2",
        display_name: "Bob",
        actor_emojis: [],
        avatar: null,
        kind: "like",
        activity_id: "like-1",
        post_id: "post-local-1",
        target_post_id: "post-local-1",
        content: "",
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:05:00.000",
        pending: false,
        reaction: "👍",
        emoji: null,
      },
      {
        id: "ap-reply",
        actor_id: actor("carol"),
        display_name: "Carol",
        actor_emojis: [],
        avatar: null,
        kind: "reply",
        activity_id: "reply-1",
        post_id: "reply-local-1",
        target_post_id: "reply-local-1",
        content: "reply from carol",
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:03:00.000",
        pending: false,
        reaction: null,
        emoji: null,
      },
    ];
    return items.map((item) => {
      const decision = responded.get(item.activity_id);
      const read = readAll || readIds.has(item.id);
      return {
        ...item,
        pending: decision === undefined ? item.pending : false,
        is_read: item.is_read || read || decision !== undefined,
      };
    });
  };
  const olderItem = () => ({
    id: "ap-old",
    actor_id: actor("frank"),
    display_name: "Frank",
    actor_emojis: [],
    avatar: null,
    kind: "repost",
    activity_id: "repost-1",
    post_id: "https://remote.test/notes/old",
    target_post_id: "https://remote.test/notes/old",
    content: null,
    content_emojis: [],
    is_read: true,
    created_at: "2026-12-30 00:50:00.000",
    pending: false,
    reaction: null,
    emoji: null,
  });
  const apubUnread = (items: Record<string, unknown>[]) =>
    items.filter((item) => item.is_read !== true).length;
  const notificationShape = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    return shapeResponse([
      insert("n-mirror", {
        id: "n-mirror",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "post-local-1",
        notification_type: "reaction",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:05:00.000",
        display_data: {
          message: { id: "post-local-1", user_id: "u2", content: "" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
          reactions: [{ id: "r1", user_id: "u2", emoji: "👍" }],
        },
      }),
      insert("n-old", {
        id: "n-old",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m-old",
        notification_type: "mention",
        in_app_only: "t",
        is_read: "t",
        created_at: "2026-12-30 00:40:00.000",
        display_data: {
          message: { id: "m-old", user_id: "u2", content: "old channel post" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
        },
      }),
    ]);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": notificationShape,
      "POST https://zoo.test/api/notifications/read": (request: StubRequest) => {
        channelReadBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/activitypub/notifications*": (request: StubRequest) => {
        const url = new URL(request.url);
        const before = url.searchParams.get("before");
        if (before !== null) {
          beforeRequests += 1;
          return {
            status: 200,
            body: { items: [olderItem()], unread_count: apubUnread(headItems()), next_cursor: null },
          };
        }
        const items = headItems();
        return {
          status: 200,
          body: {
            items,
            unread_count: apubUnread(items),
            next_cursor: "ap-page-2",
          },
        };
      },
      "POST https://zoo.test/api/activitypub/notifications/read": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        apubReadBodies.push(body);
        if (Array.isArray(body.ids)) {
          for (const id of body.ids) readIds.add(String(id));
        } else {
          readAll = true;
        }
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/activitypub/follows/respond": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        respondCalls.push(body);
        if (failRespond) return { status: 500, body: { error: "server exploded" } };
        responded.set(String(body.activity_id), body.accept === true);
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/home/reply-local-1/thread") {
          return {
            status: 200,
            body: [
              {
                id: "reply-local-1",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                content: "reply post body",
                created_at: "2026-12-30 01:02:00.000",
                apub: true,
                visibility: "public",
                remote: false,
                replies: 0,
                reposts: 0,
                likes: 0,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitUntil(() => unreadBadgeShown(app));
  await app.press("label:Notifications");
  await app.waitFor("text:requested to follow you");
  await app.waitFor("text:Bob reacted to your message in #general");
  expect(app.shows("id:notification-n-mirror")).toBe(true);
  expect(app.shows("id:apub-notification-ap-mirror")).toBe(false);
  expect(app.shows("text:Bob mentioned you in #general")).toBe(false);

  await app.press("text:Mark all read");
  await app.waitUntil(
    () => channelReadBodies.length === 1 && apubReadBodies.length === 1,
  );
  expect((channelReadBodies[0].ids as string[]).sort()).toEqual(["n-mirror"]);
  expect(apubReadBodies[0]).toEqual({});

  await app.press("id:apub-notifications-more");
  await app.waitUntil(() => beforeRequests === 1);
  await app.waitFor("text:reposted your post");
  await app.waitFor("text:Bob mentioned you in #general");
  await app.waitFor("id:apub-notifications-more", { state: "gone" });

  await app.press("id:apub-notification-approve-ap-req-1");
  await app.waitUntil(() => respondCalls.length === 1);
  expect(respondCalls[0]).toEqual({
    actor: actor("dave"),
    activity_id: "follow-1",
    accept: true,
  });
  await app.waitFor("id:apub-notification-approve-ap-req-1", { state: "gone" });

  failRespond = true;
  await app.press("id:apub-notification-reject-ap-req-2");
  await app.waitFor("id:apub-notification-error-ap-req-2");
  expect(app.shows("id:apub-notification-reject-ap-req-2")).toBe(true);
  failRespond = false;
  await app.press("id:apub-notification-reject-ap-req-2");
  await app.waitFor("id:apub-notification-reject-ap-req-2", { state: "gone" });
  expect(respondCalls[2]).toEqual({
    actor: actor("erin"),
    activity_id: "follow-2",
    accept: false,
  });
  expect(app.shows("id:apub-notifications-more")).toBe(false);

  await app.press("id:apub-notification-open-ap-reply");
  await app.waitFor("text:reply post body");
  await app.waitUntil(() =>
    apubReadBodies.some(
      (body) => Array.isArray(body.ids) && (body.ids as string[]).includes("ap-reply"),
    ),
  );
  expect(app.shows("id:home-detail-list")).toBe(true);
});

function unreadBadgeShown(app: Awaited<ReturnType<typeof open>>): boolean {
  return app.shows("text:4");
}

test("edits the ActivityPub profile with validation, retries, and updates the public profile", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let savedProfile = {
    display_name: "",
    default_display_name: "Alice",
    summary: "old bio",
    federation_enabled: true,
  };
  let failPut = false;
  const putBodies: Record<string, unknown>[] = [];
  const profileForAccount = () => ({
    id: "u1",
    user_name: "alice",
    display_name:
      savedProfile.display_name.trim() || savedProfile.default_display_name,
    summary: savedProfile.summary,
    avatar_url: null,
    remote: false,
    emojis: [],
    url: "https://zoo.test/api/activitypub/users/u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: { enabled: true, actor: "https://zoo.test/api/activitypub/users/u1" },
      },
      "GET https://zoo.test/api/activitypub/follows": { status: 200, body: [] },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query === "alice") {
          return {
            status: 200,
            body: [
              {
                id: "u1",
                user_name: "alice",
                display_name: profileForAccount().display_name,
                created_at: "2025-05-01T12:00:00Z",
                avatar_url: null,
                remote: false,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": () => ({
        status: 200,
        body: profileForAccount(),
      }),
      "GET https://zoo.test/api/activitypub/profile": () => ({
        status: 200,
        body: savedProfile,
      }),
      "PUT https://zoo.test/api/activitypub/profile": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        putBodies.push(body);
        if (failPut) return { status: 500, body: { error: "server exploded" } };
        savedProfile = {
          display_name: String(body.display_name).trim(),
          default_display_name: "Alice",
          summary: String(body.summary),
          federation_enabled: true,
        };
        return { status: 200, body: savedProfile };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:home-people");
  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "alice");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-open-0");
  await app.press("id:apub-search-open-0");
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:old bio");
  expect(app.shows("text:Alice")).toBe(true);
  await app.waitFor("id:profile-edit");
  await app.press("id:profile-edit");
  await app.waitFor("id:apub-profile-form");
  expect(app.value("id:apub-profile-display-name")).toBe("");
  expect(app.value("id:apub-profile-summary")).toBe("old bio");

  await app.type("id:apub-profile-display-name", "a".repeat(101));
  await app.waitFor("id:apub-profile-display-name-error");
  expect(app.texts("id:apub-profile-display-name-error")[0]).toBe(
    "ActivityPub display name must be 100 characters or fewer.",
  );
  expect(app.enabled("id:apub-profile-save")).toBe(false);
  await app.clear("id:apub-profile-display-name");
  await app.type("id:apub-profile-display-name", "Alice AP");
  await app.waitFor("id:apub-profile-display-name-error", { state: "gone" });

  await app.clear("id:apub-profile-summary");
  await app.type("id:apub-profile-summary", "b".repeat(1001));
  await app.waitFor("id:apub-profile-summary-error");
  expect(app.texts("id:apub-profile-summary-error")[0]).toBe(
    "Bio must be 1000 characters or fewer.",
  );
  expect(app.enabled("id:apub-profile-save")).toBe(false);
  await app.clear("id:apub-profile-summary");
  await app.type("id:apub-profile-summary", "Hello from AP");
  await app.waitFor("id:apub-profile-summary-error", { state: "gone" });
  expect(app.enabled("id:apub-profile-save")).toBe(true);

  failPut = true;
  await app.press("id:apub-profile-save");
  await app.waitFor("id:apub-profile-save-error");
  expect(app.shows("id:apub-profile-saved")).toBe(false);
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.value("id:apub-profile-summary")).toBe("Hello from AP");
  failPut = false;

  await app.press("id:apub-profile-save");
  await app.waitFor("id:apub-profile-saved");
  const savedBody = putBodies[putBodies.length - 1];
  expect(savedBody).toEqual({
    display_name: "Alice AP",
    summary: "Hello from AP",
  });
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.value("id:apub-profile-summary")).toBe("Hello from AP");

  await app.clear("id:apub-profile-display-name");
  await app.type("id:apub-profile-display-name", "Temporary");
  await app.press("id:apub-profile-cancel");
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.shows("id:apub-profile-saved")).toBe(false);

  await app.press("id:settings-close");
  await app.waitFor("id:apub-profile-form", { state: "gone" });
  await app.waitFor("text:Alice AP");
  await app.waitFor("text:Hello from AP");
  expect(app.shows("text:old bio")).toBe(false);
});

test("manages custom emoji with image validation, permissions, and failures", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const initialEmoji = {
    name: "party",
    url: "/api/emoji-images/party-id",
    category: "Fun",
    aliases: ["celebrate"],
  };
  let emojis: { name: string; url: string; category: string; aliases: string[] }[] = [
    { ...initialEmoji },
  ];
  let failSaveStatus: number | null = null;
  let failDeleteStatus: number | null = null;
  let emojiSeq = 0;
  const uploadedBodies: Record<string, unknown>[] = [];
  const savedBodies: Record<string, unknown>[] = [];
  const deletedNames: string[] = [];
  const validPng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
  ]);
  const validPngBase64 = btoa(String.fromCharCode(...validPng));
  const authRoutes = baseRoutes({
    "GET https://zoo.test/api/emoji-service": {
      status: 200,
      body: { url: null },
    },
    "GET https://zoo.test/api/emojis": () => ({ status: 200, body: emojis }),
    "POST https://zoo.test/api/emojis/upload": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      uploadedBodies.push(body);
      emojiSeq += 1;
      const created = {
        name: String(body.name),
        url: `/api/emoji-images/upload-${emojiSeq}`,
        category: String(body.category ?? ""),
        aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
      };
      emojis = emojis.map((item) =>
        item.name === body.previous_name
          ? { ...item, ...created, aliases: created.aliases }
          : item,
      );
      if (!emojis.some((item) => item.name === created.name)) {
        emojis.push(created);
      }
      return { status: 200, body: created };
    },
    "POST https://zoo.test/api/emojis": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      savedBodies.push(body);
      if (failSaveStatus !== null) {
        return { status: failSaveStatus, body: { error: "emoji write failed" } };
      }
      const previous = String(body.previous_name ?? body.name);
      const updated = {
        name: String(body.name),
        url: String(body.url),
        category: String(body.category ?? ""),
        aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
      };
      emojis = emojis.map((item) =>
        item.name === previous ? { ...updated } : item,
      );
      return { status: 200, body: updated };
    },
    "DELETE https://zoo.test/api/emojis/*": (request: StubRequest) => {
      const name = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
      deletedNames.push(name);
      if (failDeleteStatus !== null) {
        return { status: failDeleteStatus, body: { error: "emoji delete failed" } };
      }
      emojis = emojis.filter((item) => item.name !== name);
      return { status: 200, body: { ok: true } };
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: authRoutes,
  });
  await app.waitFor("text:general");
  await app.press("label:Settings");
  await app.waitFor("id:settings-emojis");
  await app.press("id:settings-emojis");
  await app.waitFor("id:emoji-form");
  await app.waitFor("id:emoji-row-party");

  app.onPick(() => [
    { name: "bad.svg", type: "image/svg+xml", data: new Uint8Array([1, 2, 3]) },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:Choose a PNG, JPEG, GIF or WebP image up to 2 MiB.");

  app.onPick(() => [
    { name: "mismatch.png", type: "image/jpeg", data: validPng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:The image format doesn't match its type.");

  const hugePng = new Uint8Array(2 * 1024 * 1024 + 1);
  hugePng.set(validPng.subarray(0, 8));
  app.onPick(() => [
    { name: "huge.png", type: "image/png", data: hugePng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:The image must be 2 MiB or smaller.");

  app.onPick(() => [
    { name: "wave.png", type: "image/png", data: validPng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("id:emoji-selected-image");
  await app.waitFor("id:emoji-image-error", { state: "gone" });

  await app.type("id:emoji-form-name", "Bad Name!");
  await app.waitFor("id:emoji-name-error");
  expect(app.enabled("id:emoji-form-save")).toBe(false);
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "wave");
  await app.waitFor("id:emoji-name-error", { state: "gone" });

  await app.type("id:emoji-form-category", "x".repeat(101));
  await app.waitFor("id:emoji-category-error");
  await app.clear("id:emoji-form-category");
  await app.type("id:emoji-form-category", "Reactions");
  await app.waitFor("id:emoji-category-error", { state: "gone" });

  await app.type("id:emoji-form-aliases", "bad:alias");
  await app.waitFor("id:emoji-aliases-error");
  await app.clear("id:emoji-form-aliases");
  await app.type("id:emoji-form-aliases", "hi, hey");
  await app.waitFor("id:emoji-aliases-error", { state: "gone" });
  expect(app.enabled("id:emoji-form-save")).toBe(true);

  await app.press("id:emoji-form-save");
  await app.waitUntil(() => uploadedBodies.length === 1);
  expect(uploadedBodies[0]).toEqual({
    name: "wave",
    previous_name: null,
    category: "Reactions",
    aliases: ["hi", "hey"],
    content_type: "image/png",
    data: validPngBase64,
  });
  await app.waitFor("id:emoji-row-wave");
  expect(app.shows("text:Reactions · hi, hey")).toBe(true);

  await app.press("id:emoji-edit-party");
  await app.waitFor("id:emoji-row-party");
  expect(app.value("id:emoji-form-name")).toBe("party");
  expect(app.value("id:emoji-form-category")).toBe("Fun");
  expect(app.value("id:emoji-form-aliases")).toBe("celebrate");
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "party2");
  await app.clear("id:emoji-form-category");
  await app.type("id:emoji-form-category", "Favorites");
  await app.clear("id:emoji-form-aliases");
  await app.type("id:emoji-form-aliases", "celebrate, party2");
  await app.press("id:emoji-form-save");
  await app.waitUntil(() => savedBodies.length === 1);
  expect(savedBodies[0]).toEqual({
    name: "party2",
    previous_name: "party",
    category: "Favorites",
    aliases: ["celebrate", "party2"],
    url: "/api/emoji-images/party-id",
  });
  await app.waitFor("id:emoji-row-party2");
  await app.waitFor("id:emoji-row-party", { state: "gone" });

  await app.press("id:emoji-edit-party2");
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "party3");
  failSaveStatus = 403;
  await app.press("id:emoji-form-save");
  await app.waitFor("text:You don't have permission to manage this emoji.");
  expect(app.value("id:emoji-form-name")).toBe("party3");
  failSaveStatus = 500;
  await app.press("id:emoji-form-save");
  await app.waitFor("text:Couldn't save this emoji. Check the name, category, aliases, and try again.");
  failSaveStatus = null;
  await app.press("id:emoji-form-save");
  await app.waitFor("id:emoji-row-party3");
  await app.waitFor("id:emoji-row-party2", { state: "gone" });

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete :wave:?");
    return "Delete";
  });
  failDeleteStatus = 503;
  await app.press("id:emoji-delete-wave");
  await app.waitFor("text:Custom emoji changes are paused right now. Try again later.");
  expect(app.shows("id:emoji-row-wave")).toBe(true);
  failDeleteStatus = null;
  await app.press("id:emoji-delete-wave");
  await app.waitFor("id:emoji-row-wave", { state: "gone" });
  expect(deletedNames).toEqual(["wave", "wave"]);
  expect(app.shows("id:emoji-row-party3")).toBe(true);

  await app.press("id:emoji-settings-close");
  await app.waitFor("id:emoji-form", { state: "gone" });
  await app.press("text:general");
  await app.waitFor("id:composer-emoji");
  await app.press("id:composer-emoji");
  await app.waitFor("id:emoji-pick-custom-party3");
  expect(app.shows("id:emoji-pick-custom-party3")).toBe(true);
});

test("links to the emoji service and syncs when the shared service is configured", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const syncBodies: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-service": {
        status: 200,
        body: { url: "https://emojis.example/manage" },
      },
      "POST https://zoo.test/api/emojis/sync": () => {
        syncBodies.push("");
        return { status: 200, body: { etag: "\"1\"" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Settings");
  await app.waitFor("id:settings-emojis");
  await app.press("id:settings-emojis");
  await app.waitFor("id:emoji-service-mode");
  await app.press("id:emoji-service-open");
  expect(app.openedUrls()).toEqual(["https://emojis.example/manage"]);
  await app.press("id:emoji-sync");
  await app.waitUntil(() => syncBodies.length === 1);
  expect(app.requests().some((request) => request.method === "POST" && request.url.endsWith("/api/emojis/sync"))).toBe(true);
});

test("uses Kitchen combinations in message text and reactions with image fallback", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("id:composer");

  await app.press("id:composer-emoji");
  await app.waitFor("id:emoji-picker-tab-kitchen");
  await app.press("id:emoji-picker-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.waitFor("id:kitchen-preview-image");
  expect(app.shows("id:kitchen-preview-image")).toBe(true);

  await app.press("id:kitchen-slot-right");
  await app.type("id:kitchen-search", "smiley");
  await app.waitFor("id:kitchen-emoji-1f603");
  await app.press("id:kitchen-emoji-1f603");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  expect(app.value("id:composer")).toBe(":kitchen_1f600_1f603:");

  await app.press("label:Send");
  const sendRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        new URL(request.url).pathname === "/api/messages",
    );
  expect(sendRequest).toBeDefined();
  expect(JSON.parse(sendRequest!.body ?? "{}").content).toBe(
    ":kitchen_1f600_1f603:",
  );
  await app.waitFor("id:kitchen-inline-kitchen_1f600_1f603-image");
  expect(app.shows("text::kitchen_1f600_1f603:")).toBe(false);

  await app.failImages("https://www.gstatic.com/android/keyboard/emojikitchen/*");
  await app.waitFor("id:kitchen-inline-kitchen_1f600_1f603-image", { state: "gone" });
  await app.waitFor("text:😀 + 😃");
  expect(app.shows("text::kitchen_1f600_1f603:")).toBe(false);

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-reaction-more-m1");
  await app.waitFor("id:message-react-m1-tab-kitchen");
  await app.press("id:message-react-m1-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.waitFor("id:kitchen-preview-fallback");
  await app.press("id:kitchen-slot-right");
  await app.type("id:kitchen-search", "smiley");
  await app.press("id:kitchen-emoji-1f603");
  await app.waitFor("id:kitchen-preview-notice");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  await app.waitUntil(() => app.shows("label:kitchen:1f600_1f603 1"));
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(reactionPost).toBeDefined();
  expect(JSON.parse(reactionPost!.body ?? "{}").emoji).toBe(
    "kitchen:1f600_1f603",
  );
  await app.waitFor("id:kitchen-reaction");
  expect(app.texts("id:kitchen-reaction")).toContain("😀");

  await app.press("label:kitchen:1f600_1f603 1");
  await app.waitFor("label:kitchen:1f600_1f603 1", { state: "gone" });

  await app.press("label:Home");
  await app.waitFor("id:home-composer");
  await app.press("id:home-composer-emoji");
  await app.press("id:emoji-picker-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  expect(app.value("id:home-composer")).toBe(":kitchen_1f431_1f600:");
});

test("renders MFM math, ruby and AuthZ account emojis from the shared directory", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-accounts": {
        status: 200,
        body: {
          accounts: [
            {
              username: "alice",
              display_name: "AuthZ Name",
              avatar_url: "https://emoji.test/alice.png",
            },
            { username: "bob", display_name: "", avatar_url: null },
          ],
        },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-math", {
              id: "m-math",
              user_id: "u2",
              channel_id: "c1",
              content:
                "before \\(x^2\\) after $[ruby **漢字** かんじ] :@alice: @alice @@alice :@bob: @bob :@unknown: :@channel:",
              created_at: "2026-12-30 01:04:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-block", {
              id: "m-block",
              user_id: "u2",
              channel_id: "c1",
              content: "\\[\\frac{a}{b}\\]",
              created_at: "2026-12-30 01:04:01.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-invalid", {
              id: "m-invalid",
              user_id: "u2",
              channel_id: "c1",
              content: "\\(\\frac{a}\\)",
              created_at: "2026-12-30 01:04:02.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-code", {
              id: "m-code",
              user_id: "u2",
              channel_id: "c1",
              content:
                "`:@alice: \\(x^2\\) $[ruby 漢字 かんじ]` <plain>:@alice: @alice</plain>",
              created_at: "2026-12-30 01:04:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:account-emoji-alice");
  await app.waitFor("id:account-mention-alice");
  await app.waitFor("id:account-emoji-bob");
  await app.waitFor("id:account-mention-bob");
  // One shared directory request resolves every message and mention.
  expect(
    app.requests().filter((request) => request.url.endsWith("/api/emoji-accounts")).length,
  ).toBe(1);
  expect(app.shows("label::@alice:")).toBe(true);
  expect(app.texts().some((text) => text.includes("AuthZ Name"))).toBe(true);
  expect(app.texts().some((text) => text.includes("@@AuthZ Name"))).toBe(true);
  expect(app.texts().some((text) => text.includes(":@unknown:"))).toBe(true);
  // Code and plain blocks keep account codes and math literal.
  expect(app.texts().some((text) => text.includes(":@alice: @alice"))).toBe(true);
  expect(app.count("id:account-emoji-alice")).toBe(1);

  // Native NSH TextView typesets inline and block math; invalid TeX falls back to text.
  expect(app.count("id:mfm-math-inline")).toBe(2);
  expect(app.count("id:mfm-math-block")).toBe(1);
  expect(app.texts("id:message-m-math").join("")).not.toContain("x^2");
  await app.waitUntil(() => app.texts().some((text) => text.includes("\\frac{a}")));
  expect(app.texts().some((text) => text.includes("\\frac{a}{b}"))).toBe(false);

  // Ruby keeps its reading above the base and grows within the paragraph line.
  await app.waitFor("id:mfm-ruby");
  expect(app.texts("id:mfm-ruby-base")).toEqual(["漢字"]);
  expect(app.texts("id:mfm-ruby-reading")).toEqual(["かんじ"]);
  expect(app.spanStyle("id:mfm-ruby-base >> text:漢字").fontWeight).toBe(700);
  const rubyLine = app.layout("id:mfm-ruby");
  const rubyBase = app.layout("id:mfm-ruby-base");
  const rubyReading = app.layout("id:mfm-ruby-reading");
  expect(rubyLine).not.toBeNull();
  expect(rubyLine!.height).toBeLessThanOrEqual(26);
  expect(rubyReading!.y).toBeLessThan(rubyBase!.y);

  // Avatar fallback follows AuthZ profile and survives image failures.
  await app.failImages("https://emoji.test/*");
  await app.waitUntil(() => app.texts("id:account-emoji-alice").includes("A"));
  expect(app.texts("id:account-emoji-bob")).toEqual(["b"]);
});

test("refreshes the shared account directory after 60 seconds and drops stale profiles on failure", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let directoryCalls = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    clock: {},
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-accounts": () => {
        directoryCalls += 1;
        if (directoryCalls === 1) {
          return {
            status: 200,
            body: {
              accounts: [
                {
                  username: "alice",
                  display_name: "First Name",
                  avatar_url: "https://emoji.test/alice.png",
                },
              ],
            },
          };
        }
        if (directoryCalls === 2) {
          return { status: 503, body: { error: "unavailable" } };
        }
        return {
          status: 200,
          body: {
            accounts: [
              {
                username: "alice",
                display_name: "Updated Name",
                avatar_url: null,
              },
            ],
          },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-dir", {
              id: "m-dir",
              user_id: "u2",
              channel_id: "c1",
              content: ":@alice: @alice",
              created_at: "2026-12-30 01:04:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:account-emoji-alice");
  expect(app.texts().some((text) => text.includes("First Name"))).toBe(true);
  expect(directoryCalls).toBe(1);

  await app.clock!.fastForward(60_000);
  await app.waitUntil(() => directoryCalls === 2);
  await app.waitUntil(() => !app.shows("id:account-emoji-alice"));
  expect(app.texts().some((text) => text.includes(":@alice:"))).toBe(true);
  expect(app.texts().some((text) => text.includes("First Name"))).toBe(false);

  await app.clock!.fastForward(60_000);
  await app.waitUntil(() => directoryCalls === 3);
  await app.waitFor("id:account-emoji-alice");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Updated Name")));
});

test("renders MFM headings and highlighted code blocks", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-heading", {
              id: "m-heading",
              user_id: "u2",
              channel_id: "c1",
              content: "# Title #\n## **Sub**\n> # 引用は見出しにしない",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-code", {
              id: "m-code",
              user_id: "u2",
              channel_id: "c1",
              content: "```rust\nfn main() {\n    let x = 1;\n}\n```",
              created_at: "2026-12-30 01:05:01.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:mfm-heading-1");
  await app.waitFor("id:mfm-heading-2");
  expect(app.texts("id:mfm-heading-1")).toEqual(["Title"]);
  expect(app.texts("id:mfm-heading-2")).toEqual(["Sub"]);
  expect(app.spanStyle("id:mfm-heading-1 >> text:Title").fontSize).toBe(28);
  expect(app.spanStyle("id:mfm-heading-1 >> text:Title").fontWeight).toBe(700);
  expect(app.spanStyle("id:mfm-heading-2 >> text:Sub").fontSize).toBe(24);
  const headingNode = app.accessibility("id:mfm-heading-1");
  expect(headingNode?.role).toBe("header");
  expect(headingNode?.level).toBe(1);
  expect(app.texts().some((text) => text.includes("# Title"))).toBe(false);
  expect(app.texts().some((text) => text.includes("# 引用は見出しにしない"))).toBe(true);

  await app.waitFor("id:mfm-code-block");
  const codeTexts = app.texts("id:mfm-code-block");
  expect(codeTexts.join("\n")).toContain("fn main() {");
  expect(codeTexts.join("\n")).toContain("let x = 1;");
  expect(codeTexts.join("\n")).not.toContain("```");
  expect(JSON.stringify(app.layoutTree())).toContain('"type":"scroll"');
  const keywordStyle = app.spanStyle("id:mfm-code-block >> text:fn");
  const functionStyle = app.spanStyle("id:mfm-code-block >> text:main");
  const numberStyle = app.spanStyle("id:mfm-code-block >> text:1");
  expect(keywordStyle.fontFamily).toBe("monospace");
  expect(keywordStyle.color).not.toBe(functionStyle.color);
  expect(numberStyle.color).not.toBe(functionStyle.color);
});

test("renders MFM function effects with native NSH views and animations", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-effects", {
              id: "m-effects",
              user_id: "u2",
              channel_id: "c1",
              content:
                "$[x2 big] $[fg.color=00f blue] $[bg.color=ff0 yellow] $[border.width=2,style=dashed,color=f00,radius=4 boxed] $[font.monospace mono] $[clickable.ev=test pressable] $[unknown raw]\n$[jelly.speed=2s hi] $[spin.x,left,speed=2s star] $[rainbow color] $[sparkle shine] $[blur hidden]\n$[flip.v flipped] $[position.x=1,y=-1 moved] $[rotate.deg=45 rotated] $[scale.x=2,y=0.5 scaled] $[x4 $[x4 nested]] `$[jelly code]` <plain>$[jelly plain]</plain>",
              created_at: "2026-12-30 01:05:02.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitUntil(() => app.texts().some((text) => text.includes("big")));
  expect(app.spanStyle("text:big").fontSize).toBe(32);
  expect(app.spanStyle("text:blue").color).toBe("#0000ffff");
  expect(app.spanStyle("text:yellow").backgroundColor).toBe("#ffff00ff");
  await app.waitFor("id:mfm-effect-border");
  const border = app.viewStyle("id:mfm-effect-border");
  expect(border?.borderWidths).toEqual([2, 2, 2, 2]);
  expect(border?.borderColors).toEqual(["#ff0000ff", "#ff0000ff", "#ff0000ff", "#ff0000ff"]);
  expect(border?.cornerRadii).toEqual([4, 4, 4, 4]);
  expect(app.spanStyle("text:mono").fontFamily).toBe("monospace");
  expect(app.texts().some((text) => text.includes("$[unknown raw]"))).toBe(true);
  expect(app.texts().some((text) => text.includes("pressable"))).toBe(true);
  expect(app.texts().some((text) => text.includes("$[jelly code]"))).toBe(true);
  expect(app.texts().some((text) => text.includes("$[jelly plain]"))).toBe(true);

  expect(app.shows("id:mfm-effect-jelly")).toBe(true);
  expect(app.shows("id:mfm-effect-spin")).toBe(true);
  expect(app.shows("id:mfm-effect-rainbow")).toBe(true);
  expect(app.shows("id:mfm-effect-sparkle")).toBe(true);
  expect(app.shows("id:mfm-effect-blur")).toBe(true);
  expect(app.shows("id:mfm-effect-flip")).toBe(true);
  expect(app.shows("id:mfm-effect-position")).toBe(true);
  expect(app.shows("id:mfm-effect-rotate")).toBe(true);
  expect(app.shows("id:mfm-effect-scale")).toBe(true);
  expect(app.spanStyle("text:nested").fontSize).toBe(16 * 8);
});

test("renders MFM center, unixtime and clickable host events", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    host: { handlers: { "mfm.click": () => undefined } },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-mfm-extra", {
              id: "m-mfm-extra",
              user_id: "u2",
              channel_id: "c1",
              content:
                "<center>Centered line</center>\nNormal line\n$[clickable.ev=ping Press me]\n$[unixtime 0] $[unixtime invalid]",
              created_at: "2026-12-30 01:05:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:mfm-center");
  expect(app.texts("id:mfm-center").join("")).toContain("Centered line");
  const outer = app.layout("id:mfm-center")!;
  const inner = app.layout("id:mfm-center-text")!;
  expect(outer).not.toBeNull();
  expect(inner).not.toBeNull();
  expect(inner.x).toBeGreaterThan(outer.x);

  await app.waitFor("id:mfm-clickable-ping");
  expect(app.accessibility("id:mfm-clickable-ping")?.role).toBe("button");
  await app.press("id:mfm-clickable-ping");
  expect(app.host.posts()).toContainEqual({
    name: "mfm.click",
    data: { event: "ping" },
  });

  await app.waitFor("id:mfm-unixtime");
  expect(app.count("id:mfm-unixtime")).toBe(1);
  const label = app.texts("id:mfm-unixtime-label")[0] ?? "";
  expect(label.length).toBeGreaterThan(10);
  expect(label).not.toBe("1970-01-01 00:00");
  expect(app.viewStyle("id:mfm-unixtime")?.borderWidths).toEqual([1, 1, 1, 1]);
  const accessible = app.accessibility("id:mfm-unixtime");
  expect(accessible?.role).toBe("timer");
  expect(accessible?.label).toBe(label);
  expect(accessible?.description).toBe("1970-01-01T00:00:00.000Z");
  expect(app.texts().some((text) => text.includes("invalid"))).toBe(true);
});

test("embeds channel links from shared data and navigates inside the app without Summaly", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const c2Target = {
    id: "tgt",
    user_id: "u1",
    channel_id: "c2",
    content: "**target body** text",
    card: null,
    components: null,
    app_blocks: null,
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: null,
    ciphertext: null,
    epoch: null,
    revision: 1,
    forwarded_message_ids: [],
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "src",
    user_id: "u2",
    channel_id: "c1",
    content:
      "Channel https://zoo.test/channels/c2 and message https://zoo.test/channels/c2?message=tgt and [label](https://zoo.test/channels/c2?message=tgt)",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  let summalyRequests = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": () => {
        summalyRequests += 1;
        return { status: 200, headers: { "content-type": "text/plain" }, body: "" };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        const channelId = url.searchParams.get("channel_id");
        if (url.searchParams.has("subset__where")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          const row = id === "tgt" ? c2Target : null;
          return shapeResponse(row ? [insert(id, row)] : []);
        }
        if (url.searchParams.get("log") === "changes_only") {
          return shapeResponse([]);
        }
        if (channelId === "c1") return shapeResponse([insert("src", source)]);
        if (channelId === "c2") return shapeResponse([insert("tgt", c2Target)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-channel");
  await app.waitFor("id:channel-link-card-c2-tgt");
  expect(app.shows("text:Alice: #random")).toBe(true);
  expect(app.shows("text:label")).toBe(true);
  expect(app.shows("text:target body text")).toBe(true);
  expect(summalyRequests).toBe(0);
  const subsetRequests = app
    .requests()
    .filter(
      (request) =>
        request.url.includes("/api/shapes/messages") &&
        request.url.includes("subset__where=id+%3D+%241"),
    );
  expect(subsetRequests.length).toBe(1);

  // 本文中の URL を置き換えた短い表示からも、同じアプリ内で移動する。
  await app.press("text:Alice: #random");
  await app.waitFor("id:message-tgt");
  await app.press("text:‹");
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-tgt");
  await app.press("id:channel-link-card-c2-tgt");
  await app.waitFor("id:message-tgt");
  expect(app.shows("id:message-highlight-tgt")).toBe(true);
  expect(
    app
      .requests()
      .some(
        (request) =>
          request.url.includes("/api/shapes/messages") &&
          request.url.includes("channel_id=c2") &&
          !request.url.includes("subset__where"),
      ),
  ).toBe(true);
});

test("renders channel link states, unavailable destinations, encrypted and app message cards", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const base = {
    user_id: "u2",
    channel_id: "c2",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const encryptedTarget = {
    ...base,
    id: "sec",
    channel_id: "c3",
    content: "secret plaintext",
    ciphertext: { ciphertext: "abc" },
    display_data: null,
  };
  const appTarget = {
    ...base,
    id: "app",
    content: "",
    components: JSON.stringify({ flags: 32768, components: [{ type: 1 }] }),
  };
  const attachmentTarget = {
    ...base,
    id: "att",
    content: "",
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
      attachments: [{ id: "a1", file_name: "file.txt" }],
    },
  };
  const forwardedTarget = {
    ...base,
    id: "fwd",
    content: "",
    forwarded_message_ids: ["origin"],
  };
  const sources = [
    {
      ...base,
      id: "s-enc",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c3?message=sec",
    },
    {
      ...base,
      id: "s-app",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=app",
    },
    {
      ...base,
      id: "s-att",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=att",
    },
    {
      ...base,
      id: "s-fwd",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=fwd",
    },
    {
      ...base,
      id: "s-missing",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=missing",
    },
    {
      ...base,
      id: "s-ghost",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/ghost",
    },
  ];
  const targetById: Record<string, unknown> = {
    sec: encryptedTarget,
    app: appTarget,
    att: attachmentTarget,
    fwd: forwardedTarget,
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          const row = targetById[id];
          return shapeResponse(row ? [insert(id, row as Record<string, unknown>)] : []);
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse(sources.map((row) => insert(row.id, row)));
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:This message is encrypted");
  await app.waitFor("text:App message");
  await app.waitFor("text:1 attachment");
  await app.waitFor("text:Forwarded a message");
  await app.waitFor("text:Message not found");
  await app.waitFor("text:Unable to display this channel");
  // 暗号化チャンネルの平文を、カードの本文として出さない。
  expect(app.shows("text:secret plaintext")).toBe(false);
  // 見られないチャンネルの名前を出さない。
  expect(app.shows("text:ghost")).toBe(false);
  // 行き先がないカードは押せる要素にしない（存在・削除・権限の理由を区別せず案内だけを出す）。
  expect(app.shows("id:channel-link-card-c2-missing")).toBe(true);
  expect(app.shows("text:random message")).toBe(false);
});

test("opens channel link threads and replies in the active channel without extra message requests", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const base = {
    user_id: "u2",
    channel_id: "c1",
    created_at: "2026-12-30 01:02:03.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const rows = [
    {
      ...base,
      id: "thread-src",
      content: "Open https://zoo.test/channels/c1?thread=m1 and reply https://zoo.test/channels/c1?message=r1",
    },
    { ...base, id: "m1", content: "thread root" },
    { ...base, id: "r1", content: "thread reply", parent_id: "m1" },
  ];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("channel_id") === "c1" && !url.searchParams.has("subset__where")) {
          return shapeResponse(rows.map((row) => insert(row.id, row)));
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c1-m1");
  await app.waitFor("id:channel-link-card-c1-r1");
  await app.press("id:channel-link-card-c1-m1");
  await app.waitFor("id:message-m1-thread");
  await app.waitFor("text:thread reply");
  expect(app.shows("id:thread-list")).toBe(true);
  expect(
    app.requests().some((request) => request.url.includes("subset__where")),
  ).toBe(false);
  await app.press("text:Close");
  await app.waitFor("id:channel-link-card-c1-r1");
  await app.press("id:channel-link-card-c1-r1");
  await app.waitFor("id:message-r1-thread");
  await app.waitFor("text:thread reply");
  expect(
    app.requests().some((request) => request.url.includes("subset__where")),
  ).toBe(false);
});

test("channel note links are excluded from cards and Summaly", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const summalyUrls: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://summaly.test/url",
      },
      "GET https://summaly.test/url*": (request: StubRequest) => {
        const url = new URL(request.url);
        summalyUrls.push(url.searchParams.get("url") ?? "");
        return {
          status: 200,
          body: { title: "Example", description: "", sitename: "Example", thumbnail: null },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("note-link", {
              id: "note-link",
              user_id: "u2",
              channel_id: "c1",
              content:
                "Note https://zoo.test/channels/c2?notes=active and web https://example.com/article and own https://zoo.test/api/health",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Example");
  expect(app.shows("id:channel-link-card-c2-channel")).toBe(false);
  expect(summalyUrls).toEqual(["https://example.com/article"]);
});

test("shows link loading timeout and recovers when the linked message arrives", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    clock: {},
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where")) {
          return {
            status: 200,
            headers: {
              "content-type": "application/json",
              "electric-handle": "handle-1",
              "electric-offset": "0_0",
            },
            body: shapeResponse([
              insert("slow", {
                id: "slow",
                user_id: "u1",
                channel_id: "c2",
                content: "arrived later",
                created_at: "2026-12-30 01:04:00.000",
                updated_at: null,
                deleted_at: null,
                parent_id: null,
                display_data: {
                  author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
                },
              }),
            ]).body,
            delay: 15_000,
          };
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("slow-src", {
              id: "slow-src",
              user_id: "u2",
              channel_id: "c1",
              content: "Slow https://zoo.test/channels/c2?message=slow",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-slow");
  expect(app.shows("text:Couldn't load the linked item")).toBe(false);
  await app.clock!.runFor(10_000);
  await app.waitFor("text:Couldn't load the linked item");
  await app.clock!.runFor(6_000);
  await app.waitFor("text:arrived later");
});

test("a permanent link fetch error is shown without waiting for the timeout", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let subsetRequests = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where")) {
          subsetRequests += 1;
          return { status: 403, body: { error: "not allowed" } };
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("denied-src", {
              id: "denied-src",
              user_id: "u2",
              channel_id: "c1",
              content: "Denied https://zoo.test/channels/c2?message=denied",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Couldn't load the linked item");
  expect(subsetRequests).toBe(1);
});

test("opens a channel link card from Home in the channels pane", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const target = {
    id: "home-target",
    user_id: "u1",
    channel_id: "c2",
    content: "from home link",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            {
              id: "p-link",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content: "Open https://zoo.test/channels/c2?message=home-target",
              created_at: "2026-12-30 01:00:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
            },
          ],
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "home-target" ? [insert(id, target)] : []);
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c2") {
          return shapeResponse([insert("home-target", target)]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:channel-link-card-c2-home-target");
  await app.press("id:channel-link-card-c2-home-target");
  await app.waitFor("id:message-home-target");
  expect(app.shows("id:channel-link-card-c2-home-target")).toBe(false);
});

test("shows a valid BlurHash on sensitive image covers and falls back for invalid metadata", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const blurhash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
  const base = {
    user_id: "u2",
    channel_id: "c1",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const message = (id: string, attachment: Record<string, unknown>) => ({
    ...base,
    id,
    content: "",
    display_data: {
      ...base.display_data,
      attachments: [attachment],
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert(
              "m-blur",
              message("m-blur", {
                id: "att-blur",
                file_name: "blurred.png",
                file_size: 100,
                content_type: "image/png",
                width: 640,
                height: 480,
                blurhash,
                is_sensitive: true,
              }),
            ),
            insert(
              "m-bad",
              message("m-bad", {
                id: "att-bad",
                file_name: "fallback.png",
                file_size: 100,
                content_type: "image/png",
                width: 400,
                height: 400,
                blurhash: "hash",
                is_sensitive: true,
              }),
            ),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            {
              id: "p-blur",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content: "with a hidden photo",
              created_at: "2026-12-30 01:10:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
              media: [
                {
                  url: "/api/home/images/p-blur-1",
                  name: "blurred.png",
                  media_type: "image/png",
                  width: 640,
                  height: 480,
                  blurhash,
                  is_sensitive: true,
                  description: "hidden photo",
                },
              ],
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:attachment-blurhash-att-blur");
  expect(app.shows("id:attachment-blurhash-att-bad")).toBe(false);
  expect(app.shows("id:attachment-image-att-blur")).toBe(false);
  await app.press("id:message-m-blur >> id:sensitive-cover");
  await app.waitFor("id:attachment-image-att-blur");
  expect(app.shows("id:attachment-blurhash-att-blur")).toBe(false);
  await app.press("id:message-m-blur >> id:sensitive-hide");
  await app.waitFor("id:attachment-blurhash-att-blur");

  await app.press("label:Home");
  await app.waitFor("id:home-blurhash-p-blur-0");
  expect(app.shows("id:home-image-view-p-blur-0")).toBe(false);
  await app.press("id:home-sensitive-cover-p-blur-0");
  await app.waitFor("id:home-image-view-p-blur-0");
  await app.press("id:home-sensitive-hide-p-blur-0");
  await app.waitFor("id:home-blurhash-p-blur-0");
});

test("updates and deletes a hidden-channel link card from its changes-only subscription", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const targetRow = {
    id: "live-target",
    user_id: "u1",
    channel_id: "c2",
    content: "**first** version",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "live-source",
    user_id: "u2",
    channel_id: "c1",
    content: "Watch https://zoo.test/channels/c2?message=live-target",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const waiters: ((response: Record<string, unknown>) => void)[] = [];
  const queued: unknown[][] = [];
  const deliverLive = (changes: unknown[]) => {
    const response = shapeResponse(changes);
    const waiter = waiters.shift();
    if (waiter) waiter(response);
    else queued.push(changes);
  };
  const liveResponse = () => {
    const changes = queued.shift();
    if (changes) return shapeResponse(changes);
    return new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        const channelId = url.searchParams.get("channel_id");
        if (channelId === "c2" && url.searchParams.get("live") === "true") {
          return liveResponse();
        }
        if (url.searchParams.has("subset__where")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "live-target" ? [insert("key-live", targetRow)] : []);
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (channelId === "c1") return shapeResponse([insert("live-source", source)]);
        if (channelId === "c2") return shapeResponse([insert("live-target", targetRow)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-live-target");
  await app.waitFor("text:first version");

  deliverLive([
    {
      headers: { operation: "update" },
      key: "key-live",
      value: {
        content: "**second** version",
        updated_at: "2026-12-30 01:06:00.000",
        revision: 2,
      },
    },
  ]);
  await app.waitFor("text:second version");
  expect(app.shows("text:first version")).toBe(false);

  deliverLive([{ headers: { operation: "delete" }, key: "key-live" }]);
  await app.waitFor("text:Message not found");
  expect(app.shows("text:second version")).toBe(false);
  expect(
    app
      .requests()
      .filter(
        (request) =>
          request.url.includes("/api/shapes/messages") &&
          request.url.includes("channel_id=c2") &&
          request.url.includes("log=changes_only") &&
          !request.url.includes("subset__where") &&
          !request.url.includes("live=true"),
      ).length,
  ).toBe(1);
});

test("a fatal hidden-channel subscription error hides the cached link card", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const targetRow = {
    id: "fatal-target",
    user_id: "u1",
    channel_id: "c2",
    content: "shown before error",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "fatal-source",
    user_id: "u2",
    channel_id: "c1",
    content: "Watch https://zoo.test/channels/c2?message=fatal-target",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const waiters: ((response: { status: number; body: unknown }) => void)[] = [];
  const queued: { status: number; body: unknown }[] = [];
  const deliverLive = (response: { status: number; body: unknown }) => {
    const waiter = waiters.shift();
    if (waiter) waiter(response);
    else queued.push(response);
  };
  const liveResponse = () => {
    const response = queued.shift();
    if (response) return response;
    return new Promise<{ status: number; body: unknown }>((resolve) => waiters.push(resolve));
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        const channelId = url.searchParams.get("channel_id");
        if (channelId === "c2" && url.searchParams.get("live") === "true") {
          return liveResponse();
        }
        if (url.searchParams.has("subset__where")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "fatal-target" ? [insert("key-fatal", targetRow)] : []);
        }
        if (url.searchParams.get("log") === "changes_only") return shapeResponse([]);
        if (channelId === "c1") return shapeResponse([insert("fatal-source", source)]);
        if (channelId === "c2") return shapeResponse([insert("fatal-target", targetRow)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:shown before error");
  deliverLive({ status: 403, body: { error: "not allowed" } });
  await app.waitFor("text:Couldn't load the linked item");
  expect(app.shows("text:shown before error")).toBe(false);
  expect(app.shows("id:channel-link-card-c2-fatal-target")).toBe(true);
});

test("imports a Zeee page, handles account linking, and stops sync", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let connected = false;
  let imported = false;
  let listCursorSeen = "";
  let searchQuerySeen = "";
  let importBody: Record<string, unknown> | null = null;
  let unlinkBody: Record<string, unknown> | null = null;
  let oauthStarted = 0;
  const notes = [
    {
      id: "n1",
      channel_id: "c1",
      title: "Runbook",
      content: "Existing note",
      position: 0,
      version: 1,
      created_user_id: "u1",
      created_at: "2026-12-30T01:00:00.000",
      updated_at: "2026-12-30T01:00:00.000",
      order_token: "tok",
    },
  ];
  const summary = (note: (typeof notes)[number]) => ({
    id: note.id,
    channel_id: note.channel_id,
    title: note.title,
    position: note.position,
    version: note.version,
    created_user_id: note.created_user_id,
    created_at: note.created_at,
    updated_at: note.updated_at,
    order_token: note.order_token,
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": () => ({
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: connected,
          ...(connected ? { zeee_revision: "rev-1" } : {}),
        },
      }),
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: notes.map(summary), txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/notes/n-zeee": () => ({
        status: 200,
        body: {
          data: {
            id: "n-zeee",
            channel_id: "c1",
            title: "Imported Title",
            content: "Imported body",
            position: 1,
            version: 1,
            created_user_id: "u1",
            created_at: "2026-12-30T02:00:00.000",
            updated_at: "2026-12-30T02:00:00.000",
            zeee: { page_id: "p1", failed: false },
          },
          txid: null,
        },
      }),
      "POST https://zoo.test/api/channels/c1/zeee-oauth": () => {
        oauthStarted += 1;
        return {
          status: 200,
          body: { data: { authorize_url: "https://auth.example.test/oauth2/authorize?state=abc" } },
        };
      },
      "GET https://zoo.test/api/channels/c1/zeee-notes*": (request: StubRequest) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get("cursor") ?? "";
        if (cursor) listCursorSeen = cursor;
        else searchQuerySeen = url.searchParams.get("query") ?? "";
        if (!connected) {
          return {
            status: 403,
            body: {
              error: "Sign in to Zeee with the same AuthZ account",
              code: "ZEEE_ACCOUNT_REQUIRED",
              connected: false,
            },
          };
        }
        if (cursor === "next") {
          return {
            status: 200,
            body: {
              data: {
                pages: [{ id: "p3", title: "Third page", author: "Dana", linked: false }],
                cursor: null,
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            data: {
              pages: [
                { id: "p1", title: "First page", author: "Bob", linked: false },
                { id: "p2", title: "Already synced page", author: "Carol", linked: true },
              ],
              cursor: "next",
            },
          },
        };
      },
      "POST https://zoo.test/api/channels/c1/zeee-notes": (request: StubRequest) => {
        importBody = JSON.parse(request.body ?? "{}");
        imported = true;
        return {
          status: 201,
          body: {
            data: {
              id: "n-zeee",
              channel_id: "c1",
              title: "Imported Title",
              content: "Imported body",
              position: 1,
              version: 1,
              created_user_id: "u1",
              created_at: "2026-12-30T02:00:00.000",
              updated_at: "2026-12-30T02:00:00.000",
              zeee: { page_id: "p1", failed: false },
            },
            txid: "90",
          },
        };
      },
      "DELETE https://zoo.test/api/channels/c1/notes/n-zeee/zeee": (request: StubRequest) => {
        unlinkBody = JSON.parse(request.body ?? "{}");
        return {
          status: 200,
          body: {
            data: {
              id: "n-zeee",
              channel_id: "c1",
              title: "Imported Title",
              content: "Imported body",
              position: 1,
              version: 2,
              created_user_id: "u1",
              created_at: "2026-12-30T02:00:00.000",
              updated_at: "2026-12-30T02:05:00.000",
            },
            txid: "91",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("text:Runbook");
  await app.waitFor("id:note-zeee-import");
  await app.press("id:note-zeee-import");
  await app.waitFor("text:Sign in to Zeee with your Zoo account and authorize ongoing access in AuthZ.");
  await app.waitFor("id:zeee-connect");
  await app.press("id:zeee-connect");
  await app.waitUntil(() =>
    app.openedUrls().includes("https://auth.example.test/oauth2/authorize?state=abc"),
  );
  expect(oauthStarted).toBe(1);

  connected = true;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitFor("id:zeee-page-p1");
  expect(app.texts().some((text) => text.includes("Already synced"))).toBe(true);
  expect(app.enabled("id:zeee-page-p2")).toBe(false);
  expect(searchQuerySeen).toBe("");

  await app.press("id:zeee-load-more");
  await app.waitFor("id:zeee-page-p3");
  expect(listCursorSeen).toBe("next");

  await app.press("id:zeee-page-p1");
  await app.press("id:zeee-start");
  await app.waitFor("text:Imported body");
  expect(importBody).toEqual({ page_id: "p1" });
  expect(imported).toBe(true);
  await app.waitFor("id:note-zeee-link");
  expect(app.shows("id:note-edit")).toBe(false);
  await app.press("id:note-zeee-open");
  expect(app.openedUrls()).toContain("https://zeee.zli.works/pages/p1");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Stop sync");
    return "Stop sync";
  });
  await app.press("id:note-zeee-unlink");
  await app.waitFor("id:note-edit");
  expect(unlinkBody).toEqual({ version: 1 });
  expect(app.shows("id:note-zeee-link")).toBe(false);
});

test("reorders channel notes and reloads after a 409 order conflict", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let order = ["n1", "n2", "n3"];
  const titles: Record<string, string> = {
    n1: "Alpha",
    n2: "Bravo",
    n3: "Charlie",
  };
  const patchBodies: Record<string, unknown>[] = [];
  let patchCount = 0;
  let reorderListRequests = 0;
  const summary = (id: string, position: number) => ({
    id,
    channel_id: "c1",
    title: titles[id],
    position,
    version: 1,
    created_user_id: "u1",
    created_at: "2026-12-30T01:00:00.000",
    updated_at: "2026-12-30T01:00:00.000",
    order_token: "tok",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channels/c1/notes*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("limit") === "200") reorderListRequests += 1;
        return {
          status: 200,
          body: {
            data: order.map((id, index) => summary(id, index)),
            txid: null,
          },
        };
      },
      "PATCH https://zoo.test/api/channels/c1/notes/order": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patchBodies.push(body);
        patchCount += 1;
        if (patchCount === 1) {
          order = ["n3", "n1", "n2"];
          return { status: 409, body: { error: "Note order changed" } };
        }
        order = body.note_ids as string[];
        return { status: 200, body: { data: { updated: true }, txid: "93" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("id:note-row-n1");
  await app.press("id:note-reorder");
  await app.waitFor("id:note-reorder-save");
  expect(app.enabled("id:note-reorder-save")).toBe(false);
  expect(reorderListRequests).toBe(1);

  await app.press("id:note-move-down-n1");
  expect(app.enabled("id:note-reorder-save")).toBe(true);
  await app.press("id:note-reorder-save");
  await app.waitFor("text:The note order changed elsewhere. Reload the latest order.");
  expect(patchBodies[0]).toEqual({
    expected_note_ids: ["n1", "n2", "n3"],
    note_ids: ["n2", "n1", "n3"],
  });

  await app.press("id:note-reorder-reload");
  await app.waitFor("text:The note order changed elsewhere. Reload the latest order.", {
    state: "gone",
  });
  await app.waitFor("id:note-move-down-n3");
  expect(reorderListRequests).toBe(2);
  expect(app.enabled("id:note-reorder-save")).toBe(false);

  await app.press("id:note-move-down-n3");
  expect(app.enabled("id:note-reorder-save")).toBe(true);
  await app.press("id:note-reorder-reset");
  await app.waitFor("id:note-reorder-reset");
  expect(app.enabled("id:note-reorder-save")).toBe(false);
  await app.press("id:note-move-down-n3");
  await app.press("id:note-reorder-save");
  await app.waitFor("id:note-new");
  expect(patchBodies[1]).toEqual({
    expected_note_ids: ["n3", "n1", "n2"],
    note_ids: ["n1", "n3", "n2"],
  });
  await app.waitFor("id:note-row-n1");
  const first = app.layout("id:note-row-n1");
  const second = app.layout("id:note-row-n3");
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first!.y).toBeLessThan(second!.y);
});

test("disconnects a Zeee account with its revision and shows the revocation warning", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let connected = true;
  let deletedUrl = "";
  let deleteCount = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": () => ({
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: connected,
          ...(connected ? { zeee_revision: "rev-123" } : {}),
        },
      }),
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: [], txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/zeee-notes*": () => ({
        status: 200,
        body: {
          data: {
            pages: [{ id: "p1", title: "Page", author: "Bob", linked: false }],
            cursor: null,
          },
        },
      }),
      "DELETE https://zoo.test/api/zeee/oauth*": (request: StubRequest) => {
        deletedUrl = request.url;
        deleteCount += 1;
        connected = false;
        return {
          status: 200,
          body: { data: { connected: false, revocation_confirmed: false, already_disconnected: false } },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("text:No notes yet.");
  await app.press("id:note-zeee-import");
  await app.waitFor("id:zeee-page-p1");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Disconnect account");
    return "Disconnect account";
  });
  await app.press("id:zeee-disconnect");
  await app.waitFor("text:Zoo disconnected this account but could not confirm revocation. Check your connected services in AuthZ.");
  expect(deleteCount).toBe(1);
  expect(deletedUrl).toContain("/api/zeee/oauth?expected_revision=rev-123");
});

test("shows a paused Zeee sync in a private channel without the import button", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: true,
          zeee_revision: "rev-1",
        },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c2/notes": () => ({
        status: 200,
        body: {
          data: [
            {
              id: "n-sync",
              channel_id: "c2",
              title: "Synced note",
              position: 0,
              version: 4,
              created_user_id: "u1",
              created_at: "2026-12-30T01:00:00.000",
              updated_at: "2026-12-30T01:00:00.000",
              order_token: "tok",
            },
          ],
          txid: null,
        },
      }),
      "GET https://zoo.test/api/channels/c2/notes/n-sync": () => ({
        status: 200,
        body: {
          data: {
            id: "n-sync",
            channel_id: "c2",
            title: "Synced note",
            content: "Last copy",
            position: 0,
            version: 4,
            created_user_id: "u1",
            created_at: "2026-12-30T01:00:00.000",
            updated_at: "2026-12-30T01:00:00.000",
            zeee: { page_id: "ps", failed: true },
          },
          txid: null,
        },
      }),
    }),
  });
  await app.waitFor("text:random");
  await app.press("text:random");
  await app.press("id:channel-notes");
  await app.waitFor("text:Synced note");
  expect(app.shows("id:note-zeee-import")).toBe(false);
  await app.press("id:note-row-n-sync");
  await app.waitFor("id:note-zeee-link");
  await app.waitFor("text:Last copy");
  expect(
    app.shows("text:Sync is paused in private channels. The last copy is shown."),
  ).toBe(true);
  expect(app.shows("id:note-zeee-open")).toBe(false);
  expect(app.shows("id:note-zeee-unlink")).toBe(true);
  expect(app.shows("id:note-edit")).toBe(false);
});

test("toggles Web Push subscription in the Web settings", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let currentSubscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  } | null = null;
  const subscribedKeys: string[] = [];
  let unsubscribeCalls = 0;
  const savedBodies: unknown[] = [];
  const deletedBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    platform: "web",
    storage: { "zoo.nsh.auth": auth },
    host: {
      handlers: {
        "push.status": () => ({
          supported: true,
          permission: "granted",
          subscription: currentSubscription,
        }),
        "push.subscribe": (args: unknown) => {
          const key = (args as { key?: string } | null)?.key ?? "";
          subscribedKeys.push(key);
          currentSubscription = {
            endpoint: "https://push.test/sub-1",
            keys: { p256dh: "p256dh-key", auth: "auth-key" },
          };
          return currentSubscription;
        },
        "push.unsubscribe": () => {
          unsubscribeCalls += 1;
          const endpoint = currentSubscription?.endpoint ?? null;
          currentSubscription = null;
          return { unsubscribed: endpoint !== null, endpoint };
        },
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/push/config": {
        status: 200,
        body: { publicKey: "server-key" },
      },
      "POST https://zoo.test/api/push/subscriptions": (request: StubRequest) => {
        savedBodies.push(JSON.parse(request.body ?? "{}"));
        return { status: 200, body: { ok: true } };
      },
      "DELETE https://zoo.test/api/push/subscriptions": (request: StubRequest) => {
        deletedBodies.push(JSON.parse(request.body ?? "{}"));
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:web-push-settings");
  await app.waitFor("id:web-push-toggle");
  await app.waitUntil(() => app.accessibility("id:web-push-toggle")?.checked === "false");
  await app.press("id:web-push-toggle");
  await app.waitUntil(() => savedBodies.length === 1);
  expect(subscribedKeys).toEqual(["server-key"]);
  expect(savedBodies[0]).toEqual({
    endpoint: "https://push.test/sub-1",
    keys: { p256dh: "p256dh-key", auth: "auth-key" },
  });
  await app.waitUntil(() => app.accessibility("id:web-push-toggle")?.checked === "true");
  await app.press("id:web-push-toggle");
  await app.waitUntil(() => deletedBodies.length === 1);
  expect(unsubscribeCalls).toBe(1);
  expect(deletedBodies[0]).toEqual({ endpoint: "https://push.test/sub-1" });
  await app.waitUntil(() => app.accessibility("id:web-push-toggle")?.checked === "false");
});

test("unsubscribes a Web Push endpoint owned by another account", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let currentSubscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  } | null = {
    endpoint: "https://push.test/other-account",
    keys: { p256dh: "p256dh-key", auth: "auth-key" },
  };
  let unsubscribeCalls = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    platform: "web",
    storage: { "zoo.nsh.auth": auth },
    host: {
      handlers: {
        "push.status": () => ({
          supported: true,
          permission: "granted",
          subscription: currentSubscription,
        }),
        "push.unsubscribe": () => {
          unsubscribeCalls += 1;
          const endpoint = currentSubscription?.endpoint ?? null;
          currentSubscription = null;
          return { unsubscribed: endpoint !== null, endpoint };
        },
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/push/config": {
        status: 200,
        body: { publicKey: "server-key" },
      },
      "POST https://zoo.test/api/push/subscriptions": {
        status: 409,
        body: { error: "subscription belongs to another user" },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:web-push-settings");
  await app.waitUntil(() => unsubscribeCalls === 1);
  await app.waitFor("id:web-push-toggle");
  expect(app.accessibility("id:web-push-toggle")?.checked).toBe("false");
});

test("opens the pushed conversation and marks its notification read", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const readBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    platform: "web",
    storage: { "zoo.nsh.auth": auth },
    host: { handlers: {} },
    network: baseRoutes({
      "POST https://zoo.test/api/notifications/read": (request: StubRequest) => {
        readBodies.push(JSON.parse(request.body ?? "{}"));
        return { status: 200, body: {} };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m1", {
              id: "m1",
              user_id: "u2",
              channel_id: "c1",
              content: "push target message",
              created_at: "2026-12-30 01:02:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.host.send("push.click", {
    url: "/channels/c1?message=m1",
    tag: "zoo-notification-1",
    notificationType: "mention",
  });
  await app.waitFor("text:push target message");
  await app.waitUntil(() => readBodies.length > 0);
  expect(readBodies[0]).toEqual({ ids: ["notification-1"] });
});

test("hides administration settings from non-administrators", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:Alice");
  expect(app.shows("id:settings-admin-section")).toBe(false);
  expect(app.shows("id:settings-admin")).toBe(false);
});

test("administrators change member roles and see last-admin protection", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const adminBodies: unknown[] = [];
  let patchCount = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/users/admins": {
        body: { user_ids: ["u1"], protected_user_ids: [] },
      },
      "PATCH https://zoo.test/api/users/u2/admin": (request: StubRequest) => {
        patchCount += 1;
        adminBodies.push(JSON.parse(request.body ?? "{}"));
        if (patchCount === 2) {
          return { status: 409, body: { error: "last admin cannot be removed" } };
        }
        return {
          status: 200,
          body: {
            data: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              is_admin: true,
            },
            txid: "1",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-roles");
  await app.press("id:admin-menu-roles");
  await app.waitFor("id:admin-role-row-u2");
  await app.waitFor("id:admin-role-badge-u1");
  await app.waitUntil(() => app.enabled("id:admin-role-action-u2"));
  expect(app.enabled("id:admin-role-action-u1")).toBe(false);
  expect(app.texts("id:admin-role-row-u2").join(" ")).toContain("Bob");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Make administrator");
    expect(dialog.message ?? "").toContain("Bob");
    return "Make administrator";
  });
  await app.press("id:admin-role-action-u2");
  await app.waitUntil(() => patchCount === 1);
  expect(adminBodies[0]).toEqual({ is_admin: true });
  await app.waitFor("id:admin-role-badge-u2");
  await app.waitFor("text:Remove administrator");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove administrator");
    return "Remove administrator";
  });
  await app.press("id:admin-role-action-u2");
  await app.waitUntil(() => patchCount === 2);
  expect(adminBodies[1]).toEqual({ is_admin: false });
  await app.waitFor("id:admin-roles-error");
  expect(app.texts("id:admin-roles-error").join(" ")).toContain(
    "The last administrator or fixed development administrator cannot be removed.",
  );

  await app.type("id:admin-roles-search", "bob");
  await app.waitFor("id:admin-role-row-u1", { state: "gone" });
  expect(app.shows("id:admin-role-row-u2")).toBe(true);
});

test("saves default channels and reloads after an unavailable channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patchBodies: unknown[] = [];
  let getCount = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/workspace/default-channels": () => {
        getCount += 1;
        return {
          status: 200,
          body:
            getCount === 1
              ? {
                  channel_ids: ["c1"],
                  channels: [
                    { id: "c1", channel_name: "general" },
                    { id: "c2", channel_name: "random" },
                  ],
                }
              : {
                  channel_ids: ["c1"],
                  channels: [{ id: "c1", channel_name: "general" }],
                },
        };
      },
      "PATCH https://zoo.test/api/workspace/default-channels": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          channel_ids: string[];
        };
        patchBodies.push(body);
        if (patchBodies.length === 1) {
          return {
            status: 400,
            body: {
              code: "default_channel_unavailable",
              error: "Default channels must be active public channels",
            },
          };
        }
        return {
          status: 200,
          body: {
            channel_ids: body.channel_ids,
            channels: [{ id: "c1", channel_name: "general" }],
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-defaults");
  await app.press("id:admin-menu-defaults");
  await app.waitFor("id:admin-default-channel-c2");
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c1")?.checked === "true",
  );
  expect(app.accessibility("id:admin-default-channel-c2")?.checked).toBe("false");
  await app.press("id:admin-default-channel-c2");
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c2")?.checked === "true",
  );
  await app.press("id:admin-defaults-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toEqual({ channel_ids: ["c1", "c2"] });
  await app.waitFor("id:admin-defaults-refreshed");
  await app.waitFor("id:admin-default-channel-c2", { state: "gone" });
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c1")?.checked === "true",
  );
  await app.waitUntil(() => app.enabled("id:admin-defaults-save"));
  await app.press("id:admin-defaults-save");
  await app.waitUntil(() => patchBodies.length === 2);
  expect(patchBodies[1]).toEqual({ channel_ids: ["c1"] });
  await app.waitFor("id:admin-defaults-saved");
});

test("validates and saves theme topics", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patchBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/workspace/theme-topics": {
        body: { topics: [{ prefix: "z-", name: "Zoo" }] },
      },
      "PATCH https://zoo.test/api/workspace/theme-topics": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          topics: { prefix: string; name: string }[];
        };
        patchBodies.push(body);
        return { status: 200, body };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-topics");
  await app.press("id:admin-menu-topics");
  await app.waitFor("id:admin-topic-prefix-0");
  expect(app.value("id:admin-topic-prefix-0")).toBe("z-");
  expect(app.value("id:admin-topic-name-0")).toBe("Zoo");
  await app.press("id:admin-topic-add");
  await app.waitFor("id:admin-topic-prefix-1");
  await app.type("id:admin-topic-prefix-1", "bad prefix");
  await app.type("id:admin-topic-name-1", "Design");
  await app.press("id:admin-topic-save");
  await app.waitFor("id:admin-topics-invalid");
  expect(patchBodies.length).toBe(0);
  await app.clear("id:admin-topic-prefix-1");
  await app.type("id:admin-topic-prefix-1", "d-");
  await app.press("id:admin-topic-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toEqual({
    topics: [
      { prefix: "z-", name: "Zoo" },
      { prefix: "d-", name: "Design" },
    ],
  });
  await app.waitFor("id:admin-topics-saved");
});

test("updates the local timeline rule and app posting settings", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const putBodies: unknown[] = [];
  const appPatchBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/home/settings": {
        body: { ltl_channel_pattern: "^public-", can_manage: true },
      },
      "PUT https://zoo.test/api/home/settings": (request: StubRequest) => {
        putBodies.push(JSON.parse(request.body ?? "{}"));
        if (putBodies.length === 1) {
          return { status: 400, body: { error: "Invalid channel regular expression" } };
        }
        return { status: 200, body: { ltl_channel_pattern: "^public-.*$" } };
      },
      "GET https://zoo.test/api/workspace/app-settings": {
        body: { unjoined_posts_enabled: true },
      },
      "PATCH https://zoo.test/api/workspace/app-settings": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          unjoined_posts_enabled: boolean;
        };
        appPatchBodies.push(body);
        return { status: 200, body };
      },
      "GET https://zoo.test/api/apps": { status: 200, body: [] },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-ltl");
  await app.press("id:admin-menu-ltl");
  await app.waitFor("id:admin-ltl-input");
  expect(app.value("id:admin-ltl-input")).toBe("^public-");
  await app.clear("id:admin-ltl-input");
  await app.type("id:admin-ltl-input", "^public-.*$");
  await app.press("id:admin-ltl-save");
  await app.waitUntil(() => putBodies.length === 1);
  expect(putBodies[0]).toEqual({ ltl_channel_pattern: "^public-.*$" });
  await app.waitFor("id:admin-ltl-error");
  expect(app.texts("id:admin-ltl-error").join(" ")).toContain(
    "Enter a valid regular expression of up to 200 characters.",
  );
  await app.press("id:admin-ltl-save");
  await app.waitUntil(() => putBodies.length === 2);
  await app.waitFor("id:admin-ltl-saved");

  await app.press("id:admin-back");
  await app.waitFor("id:admin-menu-apps");
  await app.press("id:admin-menu-apps");
  await app.waitFor("id:admin-app-posting-toggle");
  await app.waitUntil(
    () => app.accessibility("id:admin-app-posting-toggle")?.checked === "true",
  );
  await app.press("id:admin-app-posting-toggle");
  await app.waitUntil(() => appPatchBodies.length === 1);
  expect(appPatchBodies[0]).toEqual({ unjoined_posts_enabled: false });
  await app.waitUntil(
    () => app.accessibility("id:admin-app-posting-toggle")?.checked === "false",
  );
  await app.waitFor("id:admin-app-posting-saved");
  await app.press("id:admin-app-posting-open-apps");
  await app.waitFor("id:admin-apps-refresh");
});

test("loads integration status with retry", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let getCount = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/integrations/status": () => {
        getCount += 1;
        if (getCount === 1) {
          return { status: 500, body: { error: "boom" } };
        }
        return {
          status: 200,
          body: [
            {
              id: "slack",
              name: "Slack",
              enabled: true,
              configured: false,
              worker_mode: "dedicated",
              queue: { due: 100, capped: true },
            },
            {
              id: "activitypub",
              name: "ActivityPub",
              enabled: false,
              configured: true,
              worker_mode: "off",
              queue: null,
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-integrations");
  await app.press("id:admin-menu-integrations");
  await app.waitFor("id:admin-integrations-error");
  await app.press("id:admin-integrations-retry");
  await app.waitFor("id:admin-integration-slack");
  const slackTexts = app.texts("id:admin-integration-slack").join(" ");
  expect(slackTexts).toContain("Slack");
  expect(slackTexts).toContain("Account linking configuration");
  expect(slackTexts).toContain("Unconfigured");
  expect(slackTexts).toContain("Dedicated process");
  expect(slackTexts).toContain("More than 100");
  const apubTexts = app.texts("id:admin-integration-activitypub").join(" ");
  expect(apubTexts).toContain("ActivityPub");
  expect(apubTexts).toContain("Configuration");
  expect(apubTexts).toContain("Configured");
  expect(apubTexts).toContain("Off");
  expect(apubTexts).toContain("Unavailable");
});

test("uploads, maps, and starts a Slack import", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const uploadBody = (status: "uploading" | "ready" | "importing" | "completed") => ({
    id: status === "importing" || status === "completed" ? "run-1" : "exp-1",
    status,
    file_name: "export.zip",
    file_size: 4,
    team_id: "T1",
    analysis:
      status === "ready"
        ? {
            team_id: "T1",
            user_count: 2,
            channels: [
              {
                slack_channel_id: "C1",
                name: "general",
                is_private: false,
                is_archived: false,
                members: 3,
                creator: "U1",
                message_count: 10,
                suggested_name: "slack-general",
                name_taken: false,
                existing_channel: null,
              },
            ],
          }
        : null,
    total_messages: status === "importing" ? 10 : 0,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
    error: null,
    created_at: "2026-12-30T00:00:00Z",
    finished_at: null,
    source_id: status === "importing" || status === "completed" ? "exp-1" : null,
  });
  let currentImports: unknown[] = [];
  const startBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/admin/slack-imports": () => ({
        status: 200,
        body: { imports: currentImports },
      }),
      "POST https://zoo.test/api/admin/slack-imports": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          file_name: "export.zip",
          file_size: 4,
        });
        return {
          status: 200,
          body: {
            import: uploadBody("uploading"),
            upload_url: "https://upload.test/slack-exp-1",
            upload_headers: { "content-type": "application/zip" },
          },
        };
      },
      "PUT https://upload.test/slack-exp-1": {
        status: 200,
        body: "",
      },
      "POST https://zoo.test/api/admin/slack-imports/exp-1/uploaded": {
        status: 200,
        body: uploadBody("ready"),
      },
      "POST https://zoo.test/api/admin/slack-imports/exp-1/start": (
        request: StubRequest,
      ) => {
        startBodies.push(JSON.parse(request.body ?? "{}"));
        const run = uploadBody("importing");
        currentImports = [run, uploadBody("ready")];
        return { status: 200, body: run };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-choose-file");
  app.onPick(() => [
    {
      name: "export.zip",
      type: "application/zip",
      data: new Uint8Array([1, 2, 3, 4]),
    },
  ]);
  await app.press("id:slack-choose-file");
  await app.waitFor("id:slack-channel-C1");
  const upload = app
    .requests()
    .find(
      (request) =>
        request.method === "PUT" &&
        request.url === "https://upload.test/slack-exp-1",
    );
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("application/zip");
  expect(
    app
      .requests()
      .some((request) =>
        request.url.endsWith("/api/admin/slack-imports/exp-1/uploaded"),
      ),
  ).toBe(true);
  await app.press("id:slack-action-C1-create");
  await app.waitUntil(
    () => app.value("id:slack-channel-name-C1") === "slack-general",
  );
  await app.clear("id:slack-channel-name-C1");
  await app.type("id:slack-channel-name-C1", "slack-general-jp");
  await app.press("id:slack-start");
  await app.waitUntil(() => startBodies.length === 1);
  expect(startBodies[0]).toEqual({
    mappings: [
      {
        slack_channel_id: "C1",
        action: "create",
        name: "slack-general-jp",
        is_private: false,
      },
    ],
  });
  await app.waitFor("id:slack-import-run-1");
  expect(app.texts("id:slack-import-status-run-1").join(" ")).toBe("Importing");
  expect(app.texts("id:slack-import-run-1").join(" ")).toContain("0 / 10 messages");
});

test("cancels a stored Slack ZIP and fetches attachments", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const readyExport = {
    id: "exp-2",
    status: "ready",
    file_name: "export.zip",
    file_size: 4,
    team_id: "T1",
    analysis: {
      team_id: "T1",
      user_count: 2,
      channels: [
        {
          slack_channel_id: "C1",
          name: "general",
          is_private: false,
          is_archived: false,
          members: 3,
          creator: "U1",
          message_count: 10,
          suggested_name: "slack-general",
          name_taken: false,
          existing_channel: null,
        },
        {
          slack_channel_id: "C2",
          name: "random",
          is_private: false,
          is_archived: false,
          members: 2,
          creator: "U2",
          message_count: 5,
          suggested_name: "slack-random",
          name_taken: false,
          existing_channel: { id: "c2", name: "random" },
        },
      ],
    },
    total_messages: 0,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
    error: null,
    created_at: "2026-12-30T00:00:00Z",
    finished_at: null,
    source_id: null,
  };
  const completedRun = {
    ...readyExport,
    id: "run-2",
    status: "completed",
    analysis: null,
    total_messages: 5,
    processed_messages: 5,
    pending_files: 1,
    failed_files: 1,
    source_id: "exp-2",
  };
  const cancelledExport = {
    ...readyExport,
    id: "exp-2",
    status: "cancelled",
    analysis: null,
  };
  const fetchingRun = {
    ...completedRun,
    status: "fetching_files",
    total_files: 2,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/admin/slack-imports": {
        status: 200,
        body: { imports: [readyExport, completedRun] },
      },
      "DELETE https://zoo.test/api/admin/slack-imports/exp-2": {
        status: 200,
        body: cancelledExport,
      },
      "POST https://zoo.test/api/admin/slack-imports/run-2/fetch-files": {
        status: 200,
        body: fetchingRun,
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-channel-C1");
  await app.waitFor("id:slack-channel-C2");
  await app.press("id:slack-bulk-create");
  await app.waitUntil(
    () => app.value("id:slack-channel-name-C1") === "slack-general",
  );
  expect(app.shows("id:slack-channel-name-C2")).toBe(false);
  await app.press("id:slack-action-C1-existing");
  await app.waitFor("id:slack-target-C1-c2");
  await app.press("id:slack-target-C1-c2");
  expect(app.shows("id:slack-channel-name-C1")).toBe(false);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete the stored ZIP?");
    return "Delete ZIP";
  });
  await app.press("id:slack-cancel-exp-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/admin/slack-imports/exp-2"),
      ),
  );
  await app.waitFor("id:slack-history-exp-2");
  await app.waitFor("id:slack-import-exp-2", { state: "gone" });

  await app.press("id:slack-fetch-files-run-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/admin/slack-imports/run-2/fetch-files"),
      ),
  );
  await app.waitFor("id:slack-import-run-2");
  await app.waitUntil(
    () => app.texts("id:slack-import-status-run-2").join(" ").length > 0,
  );
  await app.waitFor("text:0 / 2 attachments");
});

test("shows a forbidden error when Slack import listing is denied", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let getCount = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/admin/slack-imports": () => {
        getCount += 1;
        if (getCount === 1) {
          return {
            status: 403,
            body: { error: "Only workspace admins can import from Slack" },
          };
        }
        return { status: 200, body: { imports: [] } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-load-error");
  expect(app.texts("id:slack-load-error").join(" ")).toContain(
    "Only admins can import from Slack.",
  );
  await app.press("id:slack-retry");
  await app.waitFor("id:slack-load-error", { state: "gone" });
  await app.waitFor("id:slack-choose-file");
});

test("administrators review, approve, disable and resubmit apps", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let detail: Record<string, unknown> = {
    id: "review",
    name: "Deploy bot",
    description: "Deploys releases",
    icon_url: null,
    bot_user_id: "bot-1",
    owner_id: "u2",
    status: "pending",
    revision: 3,
    manifest: {
      scopes: ["messages:read", "messages:read.addressed", "messages:write.unjoined"],
      events: ["message.created"],
      notification_only: false,
      include_bot_events: false,
      dm_enabled: false,
      transport: "http",
      event_url: "https://deploy.example/events",
      redirect_uris: [],
      commands: ["deploy"],
      shortcuts: [],
      message_shortcuts: [],
      link_domains: [],
      functions: [],
      user_connections: false,
      command_availability: "workspace",
    },
    can_manage: true,
    role: "admin",
    system_key: null,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "deploy_bot",
    installation: null,
  };
  let appList: Record<string, unknown>[] = [
    {
      id: "review",
      name: "Deploy bot",
      description: "Deploys releases",
      icon_url: null,
      bot_user_id: "bot-1",
      owner_id: "u2",
      status: "pending",
      revision: 3,
      manifest: detail.manifest,
      can_manage: true,
      role: "admin",
      system_key: null,
    },
    {
      id: "mine",
      name: "My draft app",
      description: "",
      icon_url: null,
      bot_user_id: "bot-2",
      owner_id: "u1",
      status: "draft",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "shared",
      name: "Shared notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-3",
      owner_id: "u2",
      status: "installed",
      revision: 2,
      manifest: { notification_only: true },
      can_manage: false,
      role: null,
      system_key: null,
    },
    {
      id: "old",
      name: "Old disabled app",
      description: "",
      icon_url: null,
      bot_user_id: "bot-4",
      owner_id: "u3",
      status: "disabled",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
    {
      id: "wip",
      name: "Other draft",
      description: "",
      icon_url: null,
      bot_user_id: "bot-5",
      owner_id: "u3",
      status: "draft",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
  ];
  const actionBodies: { action: string; body: unknown }[] = [];
  const setStatus = (status: string) => {
    detail = { ...detail, status };
    appList = appList.map((app) =>
      app.id === "review" ? { ...app, status } : app,
    );
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/apps": () => ({
        status: 200,
        body: appList,
      }),
      "GET https://zoo.test/api/apps/review": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/review/actions/install": (
        request: StubRequest,
      ) => {
        actionBodies.push({
          action: "install",
          body: JSON.parse(request.body ?? "{}"),
        });
        detail = {
          ...detail,
          status: "installed",
          installation: {
            revision: 3,
            active: true,
            transport: "http",
            event_url: "https://deploy.example/events",
            endpoint_verified_at: null,
            rate_limit_per_minute: 60,
          },
        };
        setStatus("installed");
        return { status: 200, body: { status: "installed" } };
      },
      "POST https://zoo.test/api/apps/review/actions/disable": () => {
        actionBodies.push({ action: "disable", body: null });
        setStatus("disabled");
        const installation = detail.installation as Record<string, unknown> | null;
        detail = {
          ...detail,
          installation: installation
            ? { ...installation, active: false }
            : null,
        };
        return { status: 200, body: { status: "disabled" } };
      },
      "POST https://zoo.test/api/apps/review/actions/submit": () => {
        actionBodies.push({ action: "submit", body: null });
        setStatus("pending");
        return { status: 200, body: { status: "pending" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-apps-group-pending");
  expect(app.texts("id:admin-apps-group-pending").join(" ")).toContain("Deploy bot");
  expect(app.texts("id:admin-apps-group-mine").join(" ")).toContain("My draft app");
  const installedGroup = app.texts("id:admin-apps-group-installed").join(" ");
  expect(installedGroup).toContain("Shared notifier");
  expect(installedGroup).toContain("Notification only");
  expect(installedGroup).toContain("View only");
  const otherGroup = app.texts("id:admin-apps-group-other").join(" ");
  expect(otherGroup).toContain("Old disabled app");
  expect(otherGroup).toContain("Other draft");

  await app.press("id:admin-app-row-review");
  await app.waitFor("id:admin-app-info");
  await app.waitFor("id:admin-app-approval-warnings");
  expect(app.texts("id:admin-app-status").join(" ")).toBe("Pending approval");
  const infoText = app.texts("id:admin-app-info").join(" ");
  expect(infoText).toContain("Deploys releases");
  expect(infoText).toContain("Bob");
  expect(infoText).toContain("@deploy_bot");
  expect(infoText).toContain("Revision");
  expect(app.texts("id:admin-app-scopes").join(" ")).toContain("messages:read.addressed");
  expect(app.texts("id:admin-app-events").join(" ")).toContain("message.created");
  const configText = app.texts("id:admin-app-config").join(" ");
  expect(configText).toContain("HTTP (Request URL)");
  expect(configText).toContain("https://deploy.example/events");
  expect(configText).toContain("deploy");
  expect(configText).toContain("Every public channel people can see");
  const warningText = app.texts("id:admin-app-approval-warnings").join(" ");
  expect(warningText).toContain("messages:read.addressed");
  expect(warningText).toContain("messages:write.unjoined");
  expect(warningText).toContain("Commands work in every public channel");
  expect(app.shows("id:admin-app-warning-addressed")).toBe(true);
  expect(app.shows("id:admin-app-warning-workspaceCommands")).toBe(true);
  expect(app.shows("id:admin-app-warning-unjoined")).toBe(true);
  await app.press("id:admin-app-toggle-manifest");
  await app.waitFor("id:admin-app-manifest-json");
  expect(app.texts("id:admin-app-manifest-json").join(" ")).toContain(
    '"command_availability": "workspace"',
  );

  await app.press("id:admin-app-approve");
  await app.waitUntil(() => actionBodies.length === 1);
  expect(actionBodies[0]).toEqual({ action: "install", body: { revision: 3 } });
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Installed",
  );
  await app.waitFor("id:admin-app-rate-limit");
  expect(app.texts("id:admin-app-rate-limit").join(" ")).toContain(
    "App API limit: 60 requests per minute",
  );
  expect(app.texts("id:admin-app-installed-revision").join(" ")).toBe(
    "Installed revision 3",
  );
  await app.waitFor("id:admin-app-approve", { state: "gone" });

  await app.press("id:admin-app-back");
  await app.waitFor("id:admin-apps-group-pending");
  await app.waitUntil(() =>
    app.texts("id:admin-app-row-review").join(" ").includes("Installed"),
  );
  await app.press("id:admin-app-row-review");
  await app.waitFor("id:admin-app-approval");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Disable Deploy bot?");
    return "Disable";
  });
  await app.press("id:admin-app-disable");
  await app.waitUntil(() => actionBodies.length === 2);
  expect(actionBodies[1].action).toBe("disable");
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Disabled",
  );
  await app.waitFor("id:admin-app-submit");
  await app.press("id:admin-app-submit");
  await app.waitUntil(() => actionBodies.length === 3);
  expect(actionBodies[2].action).toBe("submit");
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Pending approval",
  );
  await app.waitFor("id:admin-app-approve");
});

test("reloads an app after an approval revision conflict and keeps standard apps non-deletable", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let detail: Record<string, unknown> = {
    id: "std",
    name: "Zoo Bot",
    description: "Reminders and standard features",
    icon_url: null,
    bot_user_id: "bot-std",
    owner_id: "u2",
    status: "pending",
    revision: 4,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "admin",
    system_key: "zoobot",
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "zoo_bot",
    installation: null,
  };
  let listCalls = 0;
  const installBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/apps": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return { status: 500, body: { error: "temporary failure" } };
        }
        return {
          status: 200,
          body: [
            {
              id: "std",
              name: "Zoo Bot",
              description: "",
              icon_url: null,
              bot_user_id: "bot-std",
              owner_id: "u2",
              status: detail.status,
              revision: detail.revision,
              manifest: detail.manifest,
              can_manage: true,
              role: "admin",
              system_key: "zoobot",
            },
          ],
        };
      },
      "GET https://zoo.test/api/apps/std": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/std/actions/install": (
        request: StubRequest,
      ) => {
        installBodies.push(JSON.parse(request.body ?? "{}"));
        if (installBodies.length === 1) {
          detail = { ...detail, revision: 5 };
          return {
            status: 409,
            body: { error: "App configuration changed; review the current revision" },
          };
        }
        detail = {
          ...detail,
          status: "installed",
          installation: {
            revision: 5,
            active: true,
            transport: "websocket",
            event_url: null,
            endpoint_verified_at: null,
            rate_limit_per_minute: 30,
          },
        };
        return { status: 200, body: { status: "installed" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-apps-load-error");
  await app.press("id:admin-apps-retry");
  await app.waitFor("id:admin-app-row-std");
  await app.press("id:admin-app-row-std");
  await app.waitFor("id:admin-app-approval");
  expect(app.texts("id:admin-app-approve").join(" ")).toBe(
    "Approve and install revision 4",
  );
  expect(app.texts("id:admin-app-info").join(" ")).toContain("Standard app");
  expect(app.shows("id:admin-app-delete")).toBe(false);

  await app.press("id:admin-app-approve");
  await app.waitUntil(() => installBodies.length === 1);
  await app.waitFor("id:admin-app-action-error");
  expect(app.texts("id:admin-app-action-error").join(" ")).toContain(
    "The app configuration changed. The latest configuration was reloaded",
  );
  await app.waitUntil(
    () => app.texts("id:admin-app-approve").join(" ") === "Approve and install revision 5",
  );
  await app.press("id:admin-app-approve");
  await app.waitUntil(() => installBodies.length === 2);
  expect(installBodies).toEqual([{ revision: 4 }, { revision: 5 }]);
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Installed",
  );
  expect(app.texts("id:admin-app-rate-limit").join(" ")).toContain(
    "App API limit: 30 requests per minute",
  );
  expect(app.shows("id:admin-app-delete")).toBe(false);
});

test("deletes a non-standard app after confirmation and returns to the list", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let apps: Record<string, unknown>[] = [
    {
      id: "helper",
      name: "Helper",
      description: "",
      icon_url: null,
      bot_user_id: "bot-helper",
      owner_id: "u2",
      status: "installed",
      revision: 2,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
  ];
  const detail = {
    ...apps[0],
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "helper_bot",
    installation: null,
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/apps": () => ({ status: 200, body: apps }),
      "GET https://zoo.test/api/apps/helper": {
        status: 200,
        body: detail,
      },
      "POST https://zoo.test/api/apps/helper/actions/delete": () => {
        apps = [];
        return { status: 200, body: { status: "disabled" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-app-row-helper");
  await app.press("id:admin-app-row-helper");
  await app.waitFor("id:admin-app-delete");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete “Helper”?");
    return "Delete app";
  });
  await app.press("id:admin-app-delete");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/apps/helper/actions/delete"),
      ),
  );
  await app.waitFor("id:admin-app-info", { state: "gone" });
  await app.waitFor("id:admin-apps-refresh");
  await app.waitUntil(() => !app.shows("id:admin-app-row-helper"));
});

test("creates an app, edits its permissions and events, and handles an edit conflict", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const createBodies: unknown[] = [];
  const patchBodies: unknown[] = [];
  let detail: Record<string, unknown> | null = null;
  let appList: Record<string, unknown>[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": () => ({ status: 200, body: appList }),
      "GET https://zoo.test/api/apps/events": {
        status: 200,
        body: {
          native_events: [
            { name: "app.mentioned", scope: "messages:read", audience: "channel" },
            { name: "message.created", scope: "messages:read", audience: "channel" },
            { name: "message.updated", scope: "messages:read", audience: "channel" },
            { name: "reaction.added", scope: "reactions:write", audience: "channel" },
            { name: "member.joined", scope: "channels:read", audience: "channel" },
          ],
          aliases: [],
        },
      },
      "POST https://zoo.test/api/apps": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as {
          name: string;
          description: string;
          manifest: Record<string, unknown>;
        };
        createBodies.push(body);
        detail = {
          id: "new-app",
          name: body.name,
          description: body.description,
          icon_url: null,
          bot_user_id: "bot-new",
          owner_id: "u1",
          status: "draft",
          revision: 1,
          manifest: body.manifest,
          can_manage: true,
          role: "owner",
          system_key: null,
          updated_at: "2026-12-30T00:00:00Z",
          bot_username: "deploy_bot",
          installation: null,
        };
        appList = [
          {
            id: "new-app",
            name: body.name,
            description: body.description,
            icon_url: null,
            bot_user_id: "bot-new",
            owner_id: "u1",
            status: "draft",
            revision: 1,
            manifest: body.manifest,
            can_manage: true,
            role: "owner",
            system_key: null,
          },
        ];
        return {
          status: 200,
          body: { id: "new-app", bot_user_id: "bot-new", status: "draft" },
        };
      },
      "GET https://zoo.test/api/apps/new-app": () => ({
        status: 200,
        body: detail,
      }),
      "PATCH https://zoo.test/api/apps/new-app": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patchBodies.push(body);
        if (patchBodies.length === 2) {
          detail = {
            ...detail!,
            name: "Deploy bot server",
            updated_at: "2027-01-01T00:00:00Z",
          };
          return {
            status: 409,
            body: { error: "App was updated by someone else; reload before saving" },
          };
        }
        detail = {
          ...detail!,
          name: body.name,
          description: body.description,
          icon_url: body.icon_url,
          manifest: body.manifest,
          updated_at: "2026-12-31T00:00:00Z",
          revision: 2,
        };
        return {
          status: 200,
          body: {
            id: "new-app",
            status: "draft",
            updated_at: "2026-12-31T00:00:00Z",
            revision: 2,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-apps-refresh");
  expect(app.shows("id:admin-apps-group-pending")).toBe(false);
  await app.press("id:apps-create-open");
  await app.waitFor("id:apps-create-form");
  expect(app.enabled("id:apps-create-submit")).toBe(false);
  await app.type("id:apps-create-name", "Deploy bot");
  await app.type("id:apps-create-description", "Deploys releases");
  await app.press("id:apps-create-submit");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({
    name: "Deploy bot",
    description: "Deploys releases",
    manifest: {
      scopes: ["messages:read", "messages:write", "dm:write", "ui:write"],
      events: ["message.created", "app.mentioned"],
      transport: "websocket",
      dm_enabled: true,
    },
  });
  await app.waitFor("id:admin-app-info");
  await app.waitFor("id:apps-tab-edit");
  await app.press("id:apps-tab-edit");
  await app.waitFor("id:app-edit-panel");
  await app.waitFor("id:app-edit-event-filter");
  expect(app.value("id:app-edit-name")).toBe("Deploy bot");
  expect(app.accessibility("id:app-edit-scope-messages_read")?.checked).toBe("true");
  expect(app.enabled("id:app-edit-scope-messages_read")).toBe(false);
  await app.type("id:app-edit-event-filter", "reaction");
  await app.waitFor("id:app-edit-event-reaction_added");
  await app.waitUntil(
    () => app.accessibility("id:app-edit-event-reaction_added")?.checked === "false",
  );
  await app.press("id:app-edit-event-reaction_added");
  await app.waitUntil(
    () => app.accessibility("id:app-edit-scope-reactions_write")?.checked === "true",
  );
  await app.press("id:app-edit-availability-workspace");
  await app.waitUntil(
    () =>
      app.accessibility("id:app-edit-scope-messages_read_addressed")?.checked ===
      "true",
  );
  await app.press("id:app-edit-transport-http");
  await app.waitFor("id:app-edit-event-url");
  await app.type("id:app-edit-event-url", "https://deploy.example/events");
  await app.clear("id:app-edit-description");
  await app.type("id:app-edit-description", "Deploys safely");
  await app.type("id:app-edit-commands", "deploy");
  await app.press("id:app-edit-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toMatchObject({
    name: "Deploy bot",
    description: "Deploys safely",
    icon_url: null,
    bot_username: null,
    expected_updated_at: "2026-12-30T00:00:00Z",
  });
  const savedManifest = (patchBodies[0] as { manifest: Record<string, unknown> }).manifest;
  expect(savedManifest).toMatchObject({
    scopes: [
      "messages:read",
      "messages:write",
      "dm:write",
      "ui:write",
      "reactions:write",
      "messages:read.addressed",
    ],
    events: ["message.created", "app.mentioned", "reaction.added"],
    transport: "http",
    event_url: "https://deploy.example/events",
    dm_enabled: true,
    commands: ["deploy"],
    command_availability: "workspace",
  });
  await app.waitFor("id:app-edit-saved");
  await app.waitUntil(() => app.enabled("id:app-edit-save") === false);

  await app.clear("id:app-edit-name");
  await app.type("id:app-edit-name", "Deploy bot 2");
  await app.press("id:app-edit-save");
  await app.waitUntil(() => patchBodies.length === 2);
  expect((patchBodies[1] as Record<string, unknown>).expected_updated_at).toBe(
    "2026-12-31T00:00:00Z",
  );
  await app.waitFor("id:app-edit-conflict");
  await app.waitFor("id:app-edit-reload");
  await app.press("id:app-edit-reload");
  await app.waitFor("id:app-edit-conflict", { state: "gone" });
  await app.waitUntil(
    () => app.value("id:app-edit-name") === "Deploy bot server",
  );
});

test("shows app credentials, issues tokens and secrets, revokes credentials, and retries deliveries", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const detail = {
    id: "echo",
    name: "Echo",
    description: "Echo app",
    icon_url: null,
    bot_user_id: "bot-echo",
    owner_id: "u1",
    status: "installed",
    revision: 1,
    manifest: {
      scopes: ["messages:read", "messages:write"],
      events: ["message.created"],
      notification_only: false,
      dm_enabled: false,
      transport: "http",
      event_url: "https://echo.example/events",
    },
    can_manage: true,
    role: "owner",
    system_key: null,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "echo_bot",
    installation: {
      revision: 1,
      active: true,
      transport: "http",
      event_url: "https://echo.example/events",
      endpoint_verified_at: "2026-12-30T00:00:00Z",
      rate_limit_per_minute: 120,
    },
  };
  let credentials: Record<string, unknown>[] = [
    {
      id: "cred-1",
      user_id: null,
      scopes: ["messages:read"],
      expires_at: "2099-01-01T00:00:00Z",
      refresh_expires_at: "2099-01-02T00:00:00Z",
      revoked_at: null,
    },
    {
      id: "cred-old",
      user_id: "u2",
      scopes: ["dm:write"],
      expires_at: "2020-01-01T00:00:00Z",
      refresh_expires_at: "2020-01-02T00:00:00Z",
      revoked_at: "2025-01-01T00:00:00Z",
    },
  ];
  let deliveries: Record<string, unknown>[] = [    {
      id: "del-1",
      event_id: "e1",
      type: "message.created",
      attempts: 1,
      acked_at: "2026-12-30T00:01:00Z",
      last_error: null,
      created_at: "2026-12-30T00:00:00Z",
    },
    {
      id: "del-2",
      event_id: "e2",
      type: "reaction.added",
      attempts: 2,
      acked_at: null,
      last_error: "timeout",
      created_at: "2026-12-30T00:02:00Z",
    },
  ];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": {
        status: 200,
        body: [
          {
            id: "echo",
            name: "Echo",
            description: "Echo app",
            icon_url: null,
            bot_user_id: "bot-echo",
            owner_id: "u1",
            status: "installed",
            revision: 1,
            manifest: detail.manifest,
            can_manage: true,
            role: "owner",
            system_key: null,
          },
        ],
      },
      "GET https://zoo.test/api/apps/echo": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/echo/records/credentials": () => ({
        status: 200,
        body: credentials,
      }),
      "POST https://zoo.test/api/apps/echo/actions/token": () => {
        credentials = [
          {
            id: "cred-new",
            user_id: null,
            scopes: ["messages:read", "messages:write"],
            expires_at: "2099-01-03T00:00:00Z",
            refresh_expires_at: "2099-01-04T00:00:00Z",
            revoked_at: null,
          },
          ...credentials,
        ];
        return {
          status: 200,
          body: {
            access_token: "zoo_at_test",
            refresh_token: "zoo_rt_test",
            expires_in: 3600,
            token_type: "Bearer",
            scopes: ["messages:read", "messages:write"],
          },
        };
      },
      "POST https://zoo.test/api/apps/echo/actions/connection": {
        status: 200,
        body: { signing_secret: "zoo_sign_test" },
      },
      "POST https://zoo.test/api/apps/echo/actions/rotate-signing-secret": {
        status: 200,
        body: { signing_secret: "zoo_sign_new" },
      },
      "DELETE https://zoo.test/api/apps/echo/credentials/cred-1": () => {
        credentials = credentials.map((credential) =>
          credential.id === "cred-1"
            ? { ...credential, revoked_at: "2026-12-30T01:00:00Z" }
            : credential,
        );
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/apps/echo/deliveries": () => ({
        status: 200,
        body: deliveries,
      }),
      "POST https://zoo.test/api/apps/echo/deliveries/del-2/retry": () => {
        deliveries = deliveries.map((delivery) =>
          delivery.id === "del-2"
            ? { ...delivery, last_error: null }
            : delivery,
        );
        return { status: 200, body: { id: "del-2" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-echo");
  await app.press("id:admin-app-row-echo");
  await app.waitFor("id:apps-tab-credentials");
  await app.press("id:apps-tab-credentials");
  await app.waitFor("id:app-credentials");
  await app.waitFor("id:app-credential-cred-1");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("Bot");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("messages:read");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("Active");
  expect(app.texts("id:app-credential-cred-old").join(" ")).toContain("Revoked");
  expect(app.shows("id:app-credential-revoke-cred-old")).toBe(false);

  await app.press("id:app-issue-token");
  await app.waitUntil(() =>
    app.requests().some((request) => request.url.endsWith("/api/apps/echo/actions/token")),
  );
  await app.waitFor("id:app-token-value");
  expect(app.texts("id:app-token-value").join(" ")).toContain("zoo_at_test");
  expect(app.texts("id:app-credentials").join(" ")).toContain(
    "This value is shown only now.",
  );
  await app.waitFor("id:app-credential-cred-new");
  await app.press("id:app-show-secret");
  await app.waitFor("id:app-secret-value");
  expect(app.texts("id:app-secret-value").join(" ")).toBe("zoo_sign_test");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Regenerate");
    return "Regenerate";
  });
  await app.press("id:app-rotate-secret");
  await app.waitUntil(() =>
    app
      .requests()
      .some((request) => request.url.endsWith("/actions/rotate-signing-secret")),
  );
  await app.waitUntil(
    () => app.texts("id:app-secret-value").join(" ") === "zoo_sign_new",
  );
  await app.press("id:app-credential-revoke-cred-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/apps/echo/credentials/cred-1"),
      ),
  );
  await app.waitUntil(() =>
    app.texts("id:app-credential-cred-1").join(" ").includes("Revoked"),
  );
  expect(app.shows("id:app-credential-revoke-cred-1")).toBe(false);

  await app.press("id:apps-tab-deliveries");
  await app.waitFor("id:app-delivery-del-1");
  await app.waitFor("id:app-delivery-del-2");
  expect(app.texts("id:app-delivery-del-1").join(" ")).toContain("Delivered");
  const pendingText = app.texts("id:app-delivery-del-2").join(" ");
  expect(pendingText).toContain("Pending");
  expect(pendingText).toContain("timeout");
  await app.press("id:app-delivery-retry-del-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/apps/echo/deliveries/del-2/retry"),
      ),
  );
  await app.waitUntil(
    () => !app.texts("id:app-delivery-del-2").join(" ").includes("timeout"),
  );
});

test("manages personal SIP lines, edits contacts, and connects and declines incoming calls", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const peerId = "00000000-0000-4000-8000-000000000002";
  let lines: Record<string, unknown>[] = [
    {
      id: "personal",
      name: "Home",
      shared: false,
      owner_user_id: "u1",
      websocket_path: "/sip/ws",
      sip_domain: "pbx.example",
      username: "alice",
      phone_number: "0312345678",
      member_ids: [],
      phones: [{ id: "phone-1", name: "Home desk", extension: "101" }],
      can_manage: true,
      can_connect: true,
    },
  ];
  const createBodies: unknown[] = [];
  const updateBodies: unknown[] = [];
  const commandBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: {
        "WebView.available": () => false,
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/sip/lines": () => ({
        status: 200,
        body: { enabled: true, lines },
      }),
      "POST https://zoo.test/api/sip/lines": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createBodies.push(body);
        const phones = (body.phones as { name: string; extension: string }[]).map(
          (phone, index) => ({ ...phone, id: `phone-c${index + 1}` }),
        );
        lines = [
          ...lines,
          {
            ...body,
            id: "created-1",
            owner_user_id: "u1",
            can_manage: true,
            can_connect: true,
            phones,
          },
        ];
        return { status: 200, body: { data: { id: "created-1" }, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/personal": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        updateBodies.push(body);
        lines = lines.map((line) =>
          line.id === "personal" ? { ...line, ...body } : line,
        );
        return { status: 200, body: { data: { id: "personal" }, txid: null } };
      },
      "DELETE https://zoo.test/api/sip/lines/created-1": () => {
        lines = lines.filter((line) => line.id !== "created-1");
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/personal/connect": {
        status: 200,
        body: {
          data: {
            session_id: sessionId,
            peer_id: peerId,
            revision: "rev-1",
            ice_servers: [],
            relay_only: false,
          },
          txid: null,
        },
      },
      [`POST https://zoo.test/api/phone/sessions/${sessionId}/stream`]: {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: "event: registered\ndata: {}\n\n",
        parts: [
          {
            body: 'event: incoming\ndata: {"signal":{"type":"offer","sdp":"v=0"}}\n\n',
            delay: 300,
          },
        ],
        open: true,
      },
      [`POST https://zoo.test/api/phone/sessions/${sessionId}/command`]: (
        request: StubRequest,
      ) => {
        commandBodies.push(JSON.parse(request.body ?? "{}"));
        return { status: 200, body: { data: {}, txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-sip");
  await app.press("id:settings-sip");
  await app.waitFor("id:sip-refresh");
  await app.waitFor("id:sip-line-personal");
  const personalText = app.texts("id:sip-line-personal").join(" ");
  expect(personalText).toContain("Home");
  expect(personalText).toContain("Personal");
  expect(personalText).toContain("0312345678");
  expect(personalText).toContain("home-personal");
  expect(personalText).toContain("Home desk · 101");
  expect(personalText).toContain("phone-phone-1");
  expect(app.texts("id:sip-media-notice").join(" ")).toContain("WebRTC");

  await app.press("id:sip-add-line");
  await app.waitFor("id:sip-form");
  await app.press("id:sip-form-save");
  await app.waitFor("id:sip-form-error");
  expect(app.texts("id:sip-form-error").join(" ")).toContain(
    "Enter a line name of up to 100 characters.",
  );
  await app.type("id:sip-form-name", "Office");
  await app.type("id:sip-form-phone-number", "0311112222");
  await app.type("id:sip-form-sip-domain", "pbx.example");
  await app.type("id:sip-form-username", "office");
  await app.type("id:sip-form-password", "secret");
  await app.press("id:sip-phone-add");
  await app.waitFor("id:sip-phone-name-0");
  await app.type("id:sip-phone-name-0", "Desk");
  await app.type("id:sip-phone-extension-0", "201");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({
    name: "Office",
    shared: false,
    websocket_path: "/sip/ws",
    sip_domain: "pbx.example",
    username: "office",
    password: "secret",
    phone_number: "0311112222",
    member_ids: [],
    phones: [{ name: "Desk", extension: "201" }],
  });
  await app.waitFor("id:sip-line-created-1");

  await app.press("id:sip-edit-personal");
  await app.waitFor("id:sip-form");
  expect(app.value("id:sip-form-name")).toBe("Home");
  expect(app.value("id:sip-form-password")).toBe("");
  await app.clear("id:sip-form-name");
  await app.type("id:sip-form-name", "Home 2");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => updateBodies.length === 1);
  expect(updateBodies[0]).toMatchObject({
    name: "Home 2",
    shared: false,
    password: "",
    member_ids: [],
    phones: [{ id: "phone-1", name: "Home desk", extension: "101" }],
  });
  await app.waitUntil(() =>
    app.texts("id:sip-line-personal").join(" ").includes("Home 2"),
  );

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this line?");
    return "Delete";
  });
  await app.press("id:sip-delete-created-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/sip/lines/created-1"),
      ),
  );
  await app.waitFor("id:sip-line-created-1", { state: "gone" });

  await app.press("id:sip-line-select-personal");
  await app.press("id:sip-connect");
  await app.waitUntil(() =>
    app.requests().some((request) =>
      request.url.endsWith(`/api/phone/sessions/${sessionId}/stream`),
    ),
  );
  await app.waitFor("id:sip-status");
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Ready for calls",
  );
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Incoming call",
  );
  expect(app.enabled("id:sip-answer")).toBe(false);
  expect(app.enabled("id:sip-hangup")).toBe(true);
  await app.press("id:sip-hangup");
  await app.waitUntil(() =>
    commandBodies.some(
      (body) => (body as { action?: string }).action === "decline",
    ),
  );
  await app.press("id:sip-disconnect");
  await app.waitUntil(() =>
    commandBodies.some(
      (body) => (body as { action?: string }).action === "disconnect",
    ),
  );
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Disconnected",
  );
  await app.waitFor("id:sip-connect");
});

test("registers APNs push, sends a test notification, and revokes on disable", async () => {
  const user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const token = "ab".repeat(32);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: user,
  });
  const subscriptions: Record<string, unknown>[] = [];
  const revokes: Record<string, unknown>[] = [];
  const tests: Record<string, unknown>[] = [];
  let registeredId = "";
  const app = await open("./App.tsx", {
    locale: "en-US",
    platform: "ios",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      "nsh-extra": {
        "Push.available": () => true,
        "Push.register": () => ({ token }),
        "Push.on": () => () => {},
        "Push.setForegroundPresentation": () => undefined,
      },
      nsh: {
        "Notifications.permission": () => "granted",
        "Notifications.requestPermission": () => "granted",
        "Notifications.on": () => () => {},
        "WebView.available": () => false,
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        status: 200,
        body: { id: user, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/push/apns/config": {
        status: 200,
        body: { sandbox: true, production: true, voip: false },
      },
      "POST https://zoo.test/api/push/apns/subscriptions": async (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        subscriptions.push(body);
        registeredId = await apnsRegistrationId(
          "alert",
          body.environment === "production" ? "production" : "sandbox",
          token,
        );
        return { status: 200, body: { id: registeredId } };
      },
      "POST https://zoo.test/api/push/apns/test": (request: StubRequest) => {
        tests.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/push/apns/revoke": (request: StubRequest) => {
        revokes.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:native-push-settings");
  expect(app.texts("id:native-push-description").join(" ")).toContain(
    "Turn on to get notifications even when Zoo is closed.",
  );
  await app.press("id:native-push-toggle");
  await app.waitFor("id:native-push-test");
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({
    device_token: token,
    kind: "alert",
  });
  expect(["sandbox", "production"]).toContain(subscriptions[0].environment);
  expect(String(subscriptions[0].revocation_secret)).toMatch(/^[0-9a-f]{64}$/);
  expect(app.storage()["zoo.nsh.push.apns"]).toBeDefined();
  expect(app.texts("id:native-push-description").join(" ")).toContain(
    "Notifications arrive even when Zoo is closed.",
  );

  await app.press("id:native-push-test");
  await app.waitUntil(() => tests.length === 1);
  expect(tests[0]).toMatchObject({
    id: registeredId,
    revocation_secret: subscriptions[0].revocation_secret,
  });
  await app.waitUntil(() =>
    app.texts("id:native-push-test-status").join(" ").includes("Test notification sent."),
  );
  expect(tests[0]).toMatchObject({ id: registeredId });

  await app.press("id:native-push-toggle");
  await app.waitUntil(() => revokes.length === 1);
  expect(revokes[0]).toEqual({
    id: registeredId,
    revocation_secret: subscriptions[0].revocation_secret,
  });
  await app.waitUntil(() =>
    app.texts("id:native-push-description").join(" ").includes(
      "Turn on to get notifications even when Zoo is closed.",
    ),
  );
  expect(app.storage()["zoo.nsh.push.apns"]).toBeUndefined();
});

test("starts and joins a channel call, mutes, invites a member, and leaves", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const streamRequests: StubRequest[] = [];
  const stateBodies: Record<string, unknown>[] = [];
  const heartbeatBodies: Record<string, unknown>[] = [];
  const leaveBodies: Record<string, unknown>[] = [];
  const inviteBodies: Record<string, unknown>[] = [];
  const cancelRequests: string[] = [];
  let callSessionId = "";
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.callAudioProcessing": JSON.stringify({
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      }),
    },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u2", { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u3", { id: "u3", user_name: "carol", display_name: "Carol", avatar_url: null, is_bot: "f", is_guest: "f" }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
            insert("c1:u3", { channel_id: "c1", user_id: "u3" }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          ]);
        }
        if (url.pathname === "/api/shapes/call_invites") return shapeResponse([]);
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        streamRequests.push(request);
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
              {
                session_id: "22222222-2222-4222-8222-222222222222",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                is_muted: false,
                joined_at: "2026-12-31 00:00:01+00",
              },
            ],
            max_participants: 6,
            ice_servers: [],
            mode: "mesh",
            epoch: 1,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/state": (
        request: StubRequest,
      ) => {
        stateBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": (
        request: StubRequest,
      ) => {
        heartbeatBodies.push(
          JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        );
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": (
        request: StubRequest,
      ) => {
        leaveBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/invites": (
        request: StubRequest,
      ) => {
        inviteBodies.push(
          JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        );
        return {
          status: 200,
          body: { invites: [{ id: "invite-out-1", invitee_id: "u3" }] },
        };
      },
      "POST https://zoo.test/api/call-invites/invite-out-1/cancel": (
        request: StubRequest,
      ) => {
        cancelRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-call");
  await app.press("id:channel-call");
  await app.waitFor("id:call-bar");
  await app.waitUntil(() => streamRequests.length === 1);
  expect(streamRequests[0].url).toMatch(
    /\/api\/channels\/c1\/call\/stream\?session_id=[0-9a-f-]{36}&sfu=1$/,
  );
  expect(callSessionId).toMatch(/^[0-9a-f-]{36}$/);
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("2 in call"),
  );
  expect(app.texts("id:call-channel").join(" ")).toContain("general");
  expect(app.texts("id:call-participants").join(" ")).toContain("Alice");
  expect(app.texts("id:call-participants").join(" ")).toContain("Bob");
  const playCount = () => app.audio().filter((call) => call.command === "play").length;
  await app.waitUntil(() => playCount() >= 1);

  await app.press("id:call-audio-settings");
  await app.waitFor("id:call-audio-settings-sheet");
  expect(app.shows("id:call-mic-option-default")).toBe(true);
  expect(app.shows("id:call-speaker-unsupported")).toBe(true);
  expect(app.accessibility("id:call-denoise-rnnoise")?.checked).toBe("true");
  expect(app.accessibility("id:call-denoise-off")?.checked).toBe("false");
  expect(
    app.accessibility("id:call-audio-noise-suppression")?.checked,
  ).toBe("false");
  expect(
    app.accessibility("id:call-audio-echo-cancellation")?.checked,
  ).toBe("true");
  expect(app.accessibility("id:call-audio-auto-gain")?.checked).toBe("true");
  await app.press("id:call-denoise-off");
  await app.waitUntil(() =>
    (app.storage()["zoo.nsh.callAudioProcessing"] ?? "").includes(
      '"denoise":"off"',
    ),
  );
  expect(app.accessibility("id:call-denoise-off")?.checked).toBe("true");
  await app.press("id:call-audio-noise-suppression");
  await app.waitUntil(
    () =>
      app.accessibility("id:call-audio-noise-suppression")?.checked === "true",
  );
  await app.waitUntil(() =>
    (app.storage()["zoo.nsh.callAudioProcessing"] ?? "").includes(
      '"noiseSuppression":true',
    ),
  );
  await app.press("id:call-audio-settings-close");
  await app.waitFor("id:call-audio-settings-sheet", { state: "gone" });

  const playsBeforeMute = playCount();
  await app.press("id:call-mute");
  await app.waitUntil(() => stateBodies.length === 1);
  await app.waitUntil(() => playCount() > playsBeforeMute);
  expect(stateBodies[0]).toEqual({
    session_id: callSessionId,
    is_muted: true,
    is_video_on: false,
    is_screen_sharing: false,
  });
  expect(app.texts("id:call-mute").join(" ")).toContain("Unmute");

  await app.press("id:call-invite");
  await app.waitFor("id:call-invite-sheet");
  await app.press("id:call-invite-option-u3");
  await app.press("id:call-invite-submit");
  await app.waitUntil(() => inviteBodies.length === 1);
  expect(inviteBodies[0]).toEqual({ user_ids: ["u3"] });
  await app.waitFor("id:call-cancel-invite-invite-out-1");
  expect(app.shows("text:Calling Carol…")).toBe(true);
  await app.press("id:call-cancel-invite-invite-out-1");
  await app.waitUntil(() => cancelRequests.length === 1);
  await app.waitFor("id:call-cancel-invite-invite-out-1", { state: "gone" });

  const playsBeforeLeave = playCount();
  await app.press("id:call-leave");
  await app.waitUntil(() => leaveBodies.length === 1);
  await app.waitUntil(() => playCount() > playsBeforeLeave);
  expect(leaveBodies[0]).toEqual({ session_id: callSessionId });
  await app.waitFor("id:call-bar", { state: "gone" });
  for (const body of heartbeatBodies) {
    expect(body).toEqual({ session_id: callSessionId });
  }
});

test("joins a large SFU call, shows the SFU status, and reports join failures", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const joinCalls: Record<string, unknown>[] = [];
  const leaveBodies: Record<string, unknown>[] = [];
  let joinShouldFail = false;
  let callSessionId = "";
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u2", { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: "f", is_guest: "f" }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
          ]);
        }
        if (url.pathname === "/api/shapes/call_invites") return shapeResponse([]);
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
              {
                session_id: "22222222-2222-4222-8222-222222222222",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                is_muted: false,
                joined_at: "2026-12-31 00:00:01+00",
              },
            ],
            max_participants: 50,
            ice_servers: [],
            mode: "sfu",
            epoch: 2,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/sfu/join": (
        request: StubRequest,
      ) => {
        joinCalls.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        if (joinShouldFail) {
          return { status: 404, body: { error: "Call SFU is not enabled" } };
        }
        return {
          status: 200,
          body: { sfu: "cloudflare", epoch: 2, version: 1, tracks: [] },
        };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": (
        request: StubRequest,
      ) => {
        leaveBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": {
        status: 200,
        body: { ok: true },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-call");
  await app.press("id:channel-call");
  await app.waitFor("id:call-bar");
  await app.waitUntil(() => joinCalls.length === 1);
  expect(callSessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(joinCalls[0]).toEqual({
    session_id: callSessionId,
    cloudflare_only: true,
  });
  await app.waitFor("id:call-sfu-status");
  await app.waitUntil(() =>
    app.texts("id:call-sfu-status").join(" ").includes("Connecting to a large call"),
  );
  expect(app.shows("id:call-sfu-video-unavailable")).toBe(false);
  expect(app.shows("id:call-camera")).toBe(false);
  expect(app.shows("id:call-screen-share")).toBe(false);
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("2 in call"),
  );

  await app.press("id:call-leave");
  await app.waitUntil(() => leaveBodies.length === 1);
  await app.waitFor("id:call-bar", { state: "gone" });

  joinShouldFail = true;
  await app.press("id:channel-call");
  await app.waitFor("id:call-error");
  await app.waitUntil(() => joinCalls.length === 2);
  expect(app.texts("id:call-error").join(" ")).toContain(
    "Could not connect to the large call. Please try again.",
  );
  await app.waitUntil(() => leaveBodies.length === 2);
  expect(leaveBodies[1]).toEqual({ session_id: callSessionId });
  await app.press("id:call-dismiss-error");
  await app.waitFor("id:call-bar", { state: "gone" });
});

test("answers an incoming call invite and joins the call", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const invites = [
    {
      id: "invite-in-1",
      channel_id: "c1",
      inviter_id: "u2",
      invitee_id: "u1",
      status: "pending",
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 30_000).toISOString(),
    },
  ];
  const acceptRequests: string[] = [];
  const streamRequests: StubRequest[] = [];
  let callSessionId = "";
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse(
            invites.map((invite) => insert(invite.id, invite)),
          );
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-in-1/accept": (
        request: StubRequest,
      ) => {
        acceptRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        streamRequests.push(request);
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
            ],
            max_participants: 6,
            ice_servers: [],
            mode: "mesh",
            epoch: 1,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": {
        status: 200,
        body: { ok: true },
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": {
        status: 200,
        body: { ok: true },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  expect(app.texts("id:call-incoming").join(" ")).toContain(
    "Bob is inviting you to a call",
  );
  expect(app.texts("id:call-incoming-channel").join(" ")).toContain("general");
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "play"),
  );
  await app.press("id:call-incoming-accept");
  await app.waitUntil(() => acceptRequests.length === 1);
  await app.waitUntil(() => streamRequests.length === 1);
  await app.waitFor("id:call-bar");
  await app.waitFor("id:call-incoming", { state: "gone" });
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "stop"),
  );
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("1 in call"),
  );
  await app.press("id:call-leave");
  await app.waitFor("id:call-bar", { state: "gone" });
});

test("disables call sounds from settings and persists the preference", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.callSounds": "off",
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse([
            insert("invite-silent-1", {
              id: "invite-silent-1",
              channel_id: "c1",
              inviter_id: "u2",
              invitee_id: "u1",
              status: "pending",
              created_at: new Date(now).toISOString(),
              expires_at: new Date(now + 30_000).toISOString(),
            }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-silent-1/decline": {
        status: 200,
        body: { ok: true, channel_id: "c1" },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  await app.wait(100);
  expect(app.audio().filter((call) => call.command === "play")).toEqual([]);
  await app.press("id:call-incoming-decline");
  await app.waitFor("id:call-incoming", { state: "gone" });
  await app.press("text:Settings");
  await app.waitFor("id:call-sounds-settings");
  expect(app.accessibility("id:call-sounds-toggle")?.checked).toBe("false");
  await app.press("id:call-sounds-toggle");
  await app.waitUntil(() => app.storage()["zoo.nsh.callSounds"] === "on");
  expect(app.accessibility("id:call-sounds-toggle")?.checked).toBe("true");
});

test("declines an incoming call invite", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const declineRequests: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse([
            insert("invite-in-2", {
              id: "invite-in-2",
              channel_id: "c1",
              inviter_id: "u2",
              invitee_id: "u1",
              status: "pending",
              created_at: new Date(now).toISOString(),
              expires_at: new Date(now + 30_000).toISOString(),
            }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-in-2/decline": (
        request: StubRequest,
      ) => {
        declineRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  await app.press("id:call-incoming-decline");
  await app.waitUntil(() => declineRequests.length === 1);
  await app.waitFor("id:call-incoming", { state: "gone" });
});

test("administrators manage shared SIP lines with members and phones", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let lines: Record<string, unknown>[] = [
    {
      id: "shared-1",
      name: "Front desk",
      shared: true,
      owner_user_id: null,
      websocket_path: "/sip/ws",
      sip_domain: "pbx.example",
      username: "front",
      phone_number: "0310000000",
      member_ids: ["u2"],
      phones: [{ id: "phone-s1", name: "Lobby", extension: "100" }],
      can_manage: true,
      can_connect: false,
    },
  ];
  const createBodies: unknown[] = [];
  const updateBodies: unknown[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/sip/lines": () => ({
        status: 200,
        body: { enabled: true, lines },
      }),
      "POST https://zoo.test/api/sip/lines": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createBodies.push(body);
        lines = [
          ...lines,
          {
            ...body,
            id: "shared-new",
            owner_user_id: null,
            can_manage: true,
            can_connect: false,
            phones: [{ name: "Gate", extension: "200", id: "phone-n1" }],
          },
        ];
        return { status: 200, body: { data: { id: "shared-new" }, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/shared-1": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        updateBodies.push(body);
        lines = lines.map((line) =>
          line.id === "shared-1" ? { ...line, ...body } : line,
        );
        return { status: 200, body: { data: { id: "shared-1" }, txid: null } };
      },
      "DELETE https://zoo.test/api/sip/lines/shared-new": () => {
        lines = lines.filter((line) => line.id !== "shared-new");
        return { status: 200, body: { data: {}, txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-shared-sip");
  await app.press("id:admin-menu-shared-sip");
  await app.waitFor("id:sip-refresh");
  await app.waitFor("id:sip-line-shared-1");
  const sharedText = app.texts("id:sip-line-shared-1").join(" ");
  expect(sharedText).toContain("Front desk");
  expect(sharedText).toContain("Shared");
  expect(sharedText).toContain("Workspace (instance)");
  expect(sharedText).toContain("home-shared-1");
  expect(sharedText).toContain("Lobby · 100");
  expect(sharedText).toContain("phone-phone-s1");
  expect(app.shows("id:sip-call-panel")).toBe(false);

  await app.press("id:sip-add-line");
  await app.waitFor("id:sip-form");
  await app.press("id:sip-form-save");
  await app.waitFor("id:sip-form-error");
  await app.type("id:sip-form-name", "Gate line");
  await app.type("id:sip-form-sip-domain", "pbx.example");
  await app.type("id:sip-form-username", "gate");
  await app.type("id:sip-form-password", "shared-secret");
  await app.press("id:sip-member-u2");
  await app.press("id:sip-member-u1");
  await app.press("id:sip-phone-add");
  await app.waitFor("id:sip-phone-name-0");
  await app.type("id:sip-phone-name-0", "Gate");
  await app.type("id:sip-phone-extension-0", "200");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => createBodies.length === 1);
  const created = createBodies[0] as Record<string, unknown>;
  expect(created).toMatchObject({
    name: "Gate line",
    shared: true,
    websocket_path: "/sip/ws",
    sip_domain: "pbx.example",
    username: "gate",
    password: "shared-secret",
    phone_number: "",
    phones: [{ name: "Gate", extension: "200" }],
  });
  expect([...(created.member_ids as string[])].sort()).toEqual(["u1", "u2"]);
  await app.waitFor("id:sip-line-shared-new");

  await app.press("id:sip-edit-shared-1");
  await app.waitFor("id:sip-form");
  expect(app.value("id:sip-form-name")).toBe("Front desk");
  expect(app.accessibility("id:sip-member-u2")?.checked).toBe("true");
  expect(app.accessibility("id:sip-member-u1")?.checked).toBe("false");
  await app.clear("id:sip-form-name");
  await app.type("id:sip-form-name", "Reception");
  await app.press("id:sip-member-u1");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => updateBodies.length === 1);
  const updated = updateBodies[0] as Record<string, unknown>;
  expect(updated).toMatchObject({
    name: "Reception",
    shared: true,
    password: "",
    phones: [{ id: "phone-s1", name: "Lobby", extension: "100" }],
  });
  expect([...(updated.member_ids as string[])].sort()).toEqual(["u1", "u2"]);
  await app.waitUntil(() =>
    app.texts("id:sip-line-shared-1").join(" ").includes("Reception"),
  );

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this line?");
    return "Delete";
  });
  await app.press("id:sip-delete-shared-new");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/sip/lines/shared-new"),
      ),
  );
  await app.waitFor("id:sip-line-shared-new", { state: "gone" });
});

test("manages app collaborators with candidate filtering, errors, and removal", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "collab-app",
    name: "Collab bot",
    description: "Needs collaborators",
    icon_url: null,
    bot_user_id: "bot-collab",
    owner_id: "u1",
    status: "installed",
    revision: 1,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "owner",
    system_key: null,
  };
  const detail = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "collab_bot",
    installation: {
      revision: 1,
      active: true,
      transport: "websocket",
      event_url: null,
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  let collaborators: Record<string, unknown>[] = [
    { user_id: "u3", added_by: "u1", created_at: "2026-12-29T10:00:00Z" },
  ];
  const puts: string[] = [];
  const deletes: string[] = [];
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert("u1", {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u2", {
          id: "u2",
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u3", {
          id: "u3",
          user_name: "carol",
          display_name: "Carol",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u4", {
          id: "u4",
          user_name: "dave",
          display_name: "Dave",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "t",
        }),
        insert("u5", {
          id: "u5",
          user_name: "erin",
          display_name: "Erin",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("bot1", {
          id: "bot1",
          user_name: "helper_bot",
          display_name: "Helper Bot",
          avatar_url: null,
          is_bot: "t",
          is_guest: "f",
          is_deactivated: "f",
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/collab-app": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/collab-app/collaborators": () => ({
        status: 200,
        body: collaborators,
      }),
      "PUT https://zoo.test/api/apps/collab-app/collaborators/u2": () => {
        puts.push("u2");
        collaborators = [
          ...collaborators,
          {
            user_id: "u2",
            added_by: "u1",
            created_at: "2026-12-30T10:00:00Z",
          },
        ];
        return { status: 200, body: { ok: true } };
      },
      "PUT https://zoo.test/api/apps/collab-app/collaborators/u5": () => {
        puts.push("u5");
        return {
          status: 400,
          body: { error: "An app can have at most 20 collaborators" },
        };
      },
      "DELETE https://zoo.test/api/apps/collab-app/collaborators/u3": () => {
        deletes.push("u3");
        collaborators = collaborators.filter((entry) => entry.user_id !== "u3");
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-collab-app");
  await app.press("id:admin-app-row-collab-app");
  await app.waitFor("id:apps-tab-collaborators");
  expect(app.shows("id:apps-tab-webhooks")).toBe(false);
  await app.press("id:apps-tab-collaborators");
  await app.waitFor("id:app-collaborators");
  await app.waitFor("id:app-collaborator-u3");
  expect(app.texts("id:app-collaborator-developer").join(" ")).toBe(
    "Developer: Alice (@alice)",
  );
  const initial = app.texts("id:app-collaborator-u3").join(" ");
  expect(initial).toContain("Carol (@carol)");
  expect(initial).toContain("Added by Alice (@alice)");
  expect(app.texts("id:app-collaborator-action-u3").join(" ")).toBe("Remove");
  expect(app.shows("id:app-collaborators-add")).toBe(true);
  expect(app.shows("id:app-collaborator-u4")).toBe(false);
  expect(app.shows("id:app-collaborator-bot1")).toBe(false);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove Carol (@carol)?");
    expect(dialog.message ?? "").toContain("collaborator access");
    return "Remove";
  });
  await app.press("id:app-collaborator-action-u3");
  await app.waitUntil(() => deletes.length === 1);
  await app.waitFor("id:app-collaborator-u3", { state: "gone" });
  await app.waitFor("id:app-collaborators-empty");

  await app.type("id:app-collaborator-search", "dave");
  await app.waitFor("id:app-collaborator-no-match");
  await app.clear("id:app-collaborator-search");
  await app.type("id:app-collaborator-search", "bo");
  await app.waitFor("id:app-collaborator-candidate-u2");
  expect(app.shows("id:app-collaborator-candidate-bot1")).toBe(false);
  await app.press("id:app-collaborator-add-u2");
  await app.waitUntil(() => puts.length === 1);
  expect(app.value("id:app-collaborator-search")).toBe("");
  await app.waitFor("id:app-collaborator-u2");
  expect(app.texts("id:app-collaborator-u2").join(" ")).toContain("Bob (@bob)");

  await app.type("id:app-collaborator-search", "erin");
  await app.waitFor("id:app-collaborator-candidate-u5");
  await app.press("id:app-collaborator-add-u5");
  await app.waitUntil(() => puts.length === 2);
  await app.waitFor("id:app-collaborators-error");
  expect(app.texts("id:app-collaborators-error").join(" ")).toContain(
    "An app can have at most 20 collaborators",
  );
});

test("lets a collaborator leave an app and returns to the app list", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "shared-app",
    name: "Shared app",
    description: "",
    icon_url: null,
    bot_user_id: "bot-shared",
    owner_id: "u2",
    status: "draft",
    revision: 1,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "collaborator",
    system_key: null,
  };
  const detail = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "shared_bot",
    installation: null,
  };
  let removed = 0;
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/shared-app": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/shared-app/collaborators": {
        status: 200,
        body: [
          { user_id: "u1", added_by: "u2", created_at: "2026-12-29T10:00:00Z" },
        ],
      },
      "DELETE https://zoo.test/api/apps/shared-app/collaborators/u1": () => {
        removed += 1;
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-shared-app");
  await app.press("id:admin-app-row-shared-app");
  await app.waitFor("id:apps-tab-collaborators");
  expect(app.shows("id:apps-tab-edit")).toBe(true);
  await app.press("id:apps-tab-collaborators");
  await app.waitFor("id:app-collaborator-u1");
  expect(app.shows("id:app-collaborators-add")).toBe(false);
  expect(app.texts("id:app-collaborator-u1").join(" ")).toContain(
    "Alice (@alice)",
  );
  expect(app.texts("id:app-collaborator-action-u1").join(" ")).toBe("Leave");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Leave this app?");
    return "Leave";
  });
  await app.press("id:app-collaborator-action-u1");
  await app.waitUntil(() => removed === 1);
  await app.waitFor("id:admin-app-info", { state: "gone" });
  await app.waitFor("id:admin-apps-refresh");
});

test("shows app history, verifies the approved URL, and revokes consent", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "hist",
    name: "Deploy bot",
    description: "Deploys releases",
    icon_url: null,
    bot_user_id: "bot-hist",
    owner_id: "u1",
    status: "draft",
    revision: 3,
    manifest: {
      scopes: ["messages:read", "dm:write"],
      events: ["message.created"],
      transport: "http",
      event_url: "https://new.example/events",
      dm_enabled: true,
    },
    can_manage: true,
    role: "owner",
    system_key: null,
  };
  let detail: Record<string, unknown> = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "deploy_bot",
    installation: {
      revision: 2,
      active: true,
      transport: "http",
      event_url: "https://approved.example/events",
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  let verifyCalls = 0;
  let consentCalls = 0;
  let postsLoadMoreUrl: URL | null = null;
  const initialPosts = Array.from({ length: 100 }, (_, index) => ({
    id: `p${index + 1}`,
    actor_id: "u1",
    action: "unjoined.post",
    target_user_id: null,
    created_at:
      index === 99 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
  }));
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/users") {
      return shapeResponse([
        insert("u1", {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u2", {
          id: "u2",
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u3", {
          id: "u3",
          user_name: "carol",
          display_name: "Carol",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/hist": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/hist/actions/verify-endpoint": () => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return { status: 500, body: {} };
        }
        detail = {
          ...detail,
          installation: {
            ...(detail.installation as Record<string, unknown>),
            endpoint_verified_at: "2026-12-30T12:00:00Z",
          },
        };
        return {
          status: 200,
          body: { verified_at: "2026-12-30T12:00:00Z" },
        };
      },
      "DELETE https://zoo.test/api/apps/hist/authorization": () => {
        consentCalls += 1;
        if (consentCalls === 1) {
          return { status: 500, body: { error: "Consent revoke failed" } };
        }
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/apps/hist/records/versions": {
        status: 200,
        body: [
          {
            revision: 3,
            manifest: {
              scopes: ["messages:read", "dm:write"],
              events: ["message.created"],
              transport: "http",
              event_url: "https://new.example/events",
              dm_enabled: true,
            },
            created_at: "2026-12-30T00:02:00Z",
          },
          {
            revision: 2,
            manifest: {
              scopes: ["messages:read"],
              events: ["message.created"],
              transport: "http",
              event_url: "https://approved.example/events",
            },
            created_at: "2026-12-29T00:00:00Z",
          },
          {
            revision: 1,
            manifest: { scopes: [], events: [] },
            created_at: "2026-12-28T00:00:00Z",
          },
        ],
      },
      "GET https://zoo.test/api/apps/hist/records/audit*": (
        request: StubRequest,
      ) => {
        const url = new URL(request.url);
        if (url.searchParams.get("category") === "posts") {
          if (url.searchParams.get("before_at")) {
            postsLoadMoreUrl = url;
            return {
              status: 200,
              body: [
                {
                  id: "p101",
                  actor_id: "u1",
                  action: "unjoined.post",
                  target_user_id: null,
                  created_at: "2025-12-31T00:00:00Z",
                },
                {
                  id: "p102",
                  actor_id: "u2",
                  action: "unjoined.delete",
                  target_user_id: null,
                  created_at: "2025-12-30T00:00:00Z",
                },
              ],
            };
          }
          return { status: 200, body: initialPosts };
        }
        return {
          status: 200,
          body: [
            {
              id: "a1",
              actor_id: "u1",
              action: "app.updated",
              created_at: "2026-12-30T00:02:00Z",
            },
            {
              id: "a2",
              actor_id: "u2",
              action: "collaborator.added",
              target_user_id: "u3",
              created_at: "2026-12-29T00:00:00Z",
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-hist");
  await app.press("id:admin-app-row-hist");
  await app.waitFor("id:admin-app-verify");
  expect(app.texts("id:admin-app-verify-url").join(" ")).toBe(
    "https://approved.example/events",
  );
  expect(app.texts("id:admin-app-verify-verified-at").join(" ")).toBe(
    "Not verified",
  );
  expect(app.texts("id:admin-app-verify-pending").join(" ")).toContain(
    "https://new.example/events",
  );
  await app.press("id:admin-app-verify-button");
  await app.waitUntil(() => verifyCalls === 1);
  await app.waitFor("id:admin-app-verify-error");
  expect(app.texts("id:admin-app-verify-error").join(" ")).toContain(
    "Verification failed",
  );
  await app.press("id:admin-app-verify-button");
  await app.waitUntil(() => verifyCalls === 2);
  await app.waitFor("id:admin-app-verify-error", { state: "gone" });
  await app.waitUntil(
    () => app.texts("id:admin-app-verify-verified-at").join(" ") !== "Not verified",
  );

  await app.press("id:admin-app-revoke-consent");
  await app.waitUntil(() => consentCalls === 1);
  await app.waitFor("id:admin-app-consent-error");
  expect(app.texts("id:admin-app-consent-error").join(" ")).toContain(
    "Consent revoke failed",
  );
  await app.press("id:admin-app-revoke-consent");
  await app.waitUntil(() => consentCalls === 2);
  await app.waitFor("id:admin-app-consent-revoked");
  expect(app.texts("id:admin-app-consent-revoked").join(" ")).toContain(
    "revoked",
  );

  await app.press("id:apps-tab-history");
  await app.waitFor("id:app-history");
  await app.waitFor("id:app-version-3");
  await app.waitFor("id:app-version-2");
  await app.waitFor("id:app-version-1");
  expect(app.texts("id:app-version-3").join(" ")).toContain("Revision 3");
  expect(app.texts("id:app-version-3").join(" ")).not.toContain("approved");
  expect(app.texts("id:app-version-3").join(" ")).toContain(
    "scopes, dm_enabled, event_url",
  );
  expect(app.texts("id:app-version-2").join(" ")).toContain(
    "Revision 2 · approved",
  );
  expect(app.texts("id:app-version-2").join(" ")).toContain(
    "scopes, events, transport, event_url",
  );
  expect(app.texts("id:app-version-1").join(" ")).toContain("Revision 1");
  await app.waitFor("id:app-audit-entry-a1");
  expect(app.texts("id:app-audit-entry-a1").join(" ")).toContain("app.updated");
  expect(app.texts("id:app-audit-entry-a1").join(" ")).toContain(
    "Alice (@alice)",
  );
  const auditTarget = app.texts("id:app-audit-entry-a2").join(" ");
  expect(auditTarget).toContain("collaborator.added");
  expect(auditTarget).toContain("Bob (@bob)");
  expect(auditTarget).toContain("Carol (@carol)");
  await app.waitFor("id:app-post-audit");
  await app.waitFor("id:app-post-audit-entry-p1");
  await app.waitFor("id:app-post-audit-more");
  await app.press("id:app-post-audit-more");
  await app.waitUntil(() => postsLoadMoreUrl !== null);
  expect(postsLoadMoreUrl!.searchParams.get("category")).toBe("posts");
  expect(postsLoadMoreUrl!.searchParams.get("before_at")).toBe(
    "2026-01-01T00:00:00Z",
  );
  expect(postsLoadMoreUrl!.searchParams.get("before_id")).toBe("p100");
  await app.waitFor("id:app-post-audit-entry-p102");
  await app.waitFor("id:app-post-audit-more", { state: "gone" });
});

test("manages app incoming webhooks with channel filtering, rotation, app selection and deletion", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const baseManifest = {
    scopes: [],
    events: [],
    transport: "websocket",
    notification_only: true,
  };
  const apps = [
    {
      id: "hook-app",
      name: "Hook Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-hook",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "other-notify",
      name: "Other Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-other",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "regular",
      name: "Regular App",
      description: "",
      icon_url: null,
      bot_user_id: "bot-regular",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: { ...baseManifest, notification_only: false },
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "unmanaged",
      name: "Unmanaged Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-unmanaged",
      owner_id: "u2",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: false,
      role: null,
      system_key: null,
    },
  ];
  let detail: Record<string, unknown> = {
    ...apps[0],
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "hook_notifier",
    installation: {
      revision: 1,
      active: true,
      transport: "websocket",
      event_url: null,
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  type WebhookRow = {
    id: string;
    name: string;
    bot_user_id: string;
    path: string;
    created_at: string;
    channel_id: string;
    channel_name: string;
  };
  let webhooks: WebhookRow[] = [
    {
      id: "wh-1",
      name: "Alerts",
      bot_user_id: "bot-hook",
      path: "/api/webhooks/wh-1?token=old",
      created_at: "2026-12-30T00:00:00Z",
      channel_id: "c1",
      channel_name: "general",
    },
  ];
  const webhookFields = (hook: WebhookRow) => ({
    id: hook.id,
    name: hook.name,
    bot_user_id: hook.bot_user_id,
    path: hook.path,
    created_at: hook.created_at,
  });
  const createBodies: unknown[] = [];
  const appAssociations: unknown[] = [];
  let detailGets = 0;
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert("c1", {
          id: "c1",
          channel_name: "general",
          description: null,
          created_user_id: "u1",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
        insert("c2", {
          id: "c2",
          channel_name: "archived",
          description: null,
          created_user_id: "u1",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: "2026-01-01T00:00:00Z",
        }),
        insert("c3", {
          id: "c3",
          channel_name: "other-channel",
          description: null,
          created_user_id: "u2",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
        insert("dm1", {
          id: "dm1",
          channel_name: "dm:bob:dm1",
          description: null,
          created_user_id: "u1",
          is_private: "t",
          is_dm: "t",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: apps },
      "GET https://zoo.test/api/apps/hook-app": () => {
        detailGets += 1;
        return { status: 200, body: detail };
      },
      "GET https://zoo.test/api/apps/hook-app/webhooks": () => ({
        status: 200,
        body: {
          webhooks: webhooks.filter(
            (hook) => hook.bot_user_id === "bot-hook",
          ),
          hidden_count: 2,
        },
      }),
      "POST https://zoo.test/api/channels/c1/webhooks": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          name: string;
          app_id: string;
        };
        createBodies.push(body);
        const created: WebhookRow = {
          id: "wh-2",
          name: body.name,
          bot_user_id: "bot-hook",
          path: "/api/webhooks/wh-2?token=created",
          created_at: "2026-12-30T01:00:00Z",
          channel_id: "c1",
          channel_name: "general",
        };
        webhooks = [...webhooks, created];
        return {
          status: 200,
          body: { data: webhookFields(created), txid: null },
        };
      },
      "POST https://zoo.test/api/channels/c1/webhooks/wh-1/rotate-secret":
        () => {
          webhooks = webhooks.map((hook) =>
            hook.id === "wh-1"
              ? { ...hook, path: "/api/webhooks/wh-1?token=rotated" }
              : hook,
          );
          const updated = webhooks.find((hook) => hook.id === "wh-1")!;
          return {
            status: 200,
            body: { data: webhookFields(updated), txid: null },
          };
        },
      "POST https://zoo.test/api/channels/c1/webhooks/wh-1/app": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as { app_id: string };
        appAssociations.push(body);
        webhooks = webhooks.map((hook) =>
          hook.id === "wh-1"
            ? {
                ...hook,
                bot_user_id:
                  body.app_id === "other-notify" ? "bot-other" : "bot-hook",
              }
            : hook,
        );
        const updated = webhooks.find((hook) => hook.id === "wh-1")!;
        return {
          status: 200,
          body: { data: webhookFields(updated), txid: null },
        };
      },
      "DELETE https://zoo.test/api/channels/c1/webhooks/wh-2": () => {
        webhooks = webhooks.filter((hook) => hook.id !== "wh-2");
        return { status: 200, body: { data: "wh-2", txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-hook-app");
  await app.press("id:admin-app-row-hook-app");
  await app.waitFor("id:apps-tab-webhooks");
  await app.press("id:apps-tab-webhooks");
  await app.waitFor("id:app-webhooks");
  await app.waitFor("id:app-webhook-wh-1");
  const initial = app.texts("id:app-webhook-wh-1").join(" ");
  expect(initial).toContain("Alerts");
  expect(initial).toContain("#general");
  expect(app.texts("id:app-webhook-hidden").join(" ")).toContain(
    "2 more webhooks",
  );
  expect(app.texts("id:app-webhook-url-value-wh-1").join(" ")).not.toContain(
    "token=",
  );
  expect(app.accessibility("id:app-webhook-url-toggle-wh-1")?.label).toBe(
    "Show webhook URL",
  );
  await app.press("id:app-webhook-url-toggle-wh-1");
  await app.waitUntil(
    () =>
      app.texts("id:app-webhook-url-value-wh-1").join(" ") ===
      "https://zoo.test/api/webhooks/wh-1?token=old",
  );
  await app.press("id:app-webhook-url-copy-wh-1");
  await app.waitFor("id:app-webhook-copy-status-wh-1");
  expect(app.texts("id:app-webhook-copy-status-wh-1").join(" ")).toBe(
    "Copied",
  );

  expect(app.value("id:app-webhook-name")).toBe("Webhook");
  await app.press("id:app-webhook-channel-toggle");
  await app.waitFor("id:app-webhook-channel-options");
  expect(app.shows("id:app-webhook-channel-option-c1")).toBe(true);
  expect(app.shows("id:app-webhook-channel-option-c2")).toBe(false);
  expect(app.shows("id:app-webhook-channel-option-c3")).toBe(false);
  expect(app.shows("id:app-webhook-channel-option-dm1")).toBe(false);
  await app.press("id:app-webhook-channel-option-c1");
  await app.clear("id:app-webhook-name");
  await app.type("id:app-webhook-name", "Deploys");
  await app.press("id:app-webhook-create-submit");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({ name: "Deploys", app_id: "hook-app" });
  await app.waitFor("id:app-webhook-wh-2");
  expect(app.value("id:app-webhook-name")).toBe("Webhook");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Regenerate webhook URL");
    expect(dialog.message ?? "").toContain("current URL will stop working");
    return "Confirm";
  });
  await app.press("id:app-webhook-rotate-wh-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((request) =>
        request.url.endsWith("/api/channels/c1/webhooks/wh-1/rotate-secret"),
      ),
  );
  await app.waitUntil(
    () => app.texts("id:app-webhook-url-value-wh-1").join(" ") === "••••••••••••••••",
  );
  await app.press("id:app-webhook-url-toggle-wh-1");
  await app.waitUntil(
    () =>
      app.texts("id:app-webhook-url-value-wh-1").join(" ") ===
      "https://zoo.test/api/webhooks/wh-1?token=rotated",
  );

  await app.press("id:app-webhook-posting-toggle-wh-1");
  await app.waitFor("id:app-webhook-posting-options-wh-1");
  await app.waitFor("id:app-webhook-posting-option-wh-1-other-notify");
  expect(app.shows("id:app-webhook-posting-option-wh-1-hook-app")).toBe(true);
  expect(app.shows("id:app-webhook-posting-option-wh-1-regular")).toBe(false);
  expect(app.shows("id:app-webhook-posting-option-wh-1-unmanaged")).toBe(
    false,
  );
  await app.press("id:app-webhook-posting-option-wh-1-other-notify");
  await app.waitUntil(() => appAssociations.length === 1);
  expect(appAssociations[0]).toEqual({ app_id: "other-notify" });
  await app.waitFor("id:app-webhook-wh-1", { state: "gone" });
  await app.waitFor("id:app-webhook-wh-2");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete");
    expect(dialog.message ?? "").toContain("This URL will stop receiving");
    return "Confirm";
  });
  const detailRequestsBefore = app
    .requests()
    .filter((request) => request.url.endsWith("/api/apps/hook-app")).length;
  await app.press("id:app-webhook-delete-wh-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/channels/c1/webhooks/wh-2"),
      ),
  );
  await app.waitFor("id:app-webhook-wh-2", { state: "gone" });
  await app.waitFor("id:app-webhooks-empty");
  await app.waitUntil(
    () =>
      app
        .requests()
        .filter((request) => request.url.endsWith("/api/apps/hook-app"))
        .length > detailRequestsBefore,
  );
});


test("groups channels into pinned, theme folders, and DMs with unread filtering and saved collapse state", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const network = baseRoutes({
    "GET https://zoo.test/api/workspace/theme-topics": {
      status: 200,
      body: {
        topics: [
          { prefix: "z-", name: "Zoo" },
          { prefix: "z-d", name: "Design" },
        ],
      },
    },
    "GET https://zoo.test/api/channel-read-states*": {
      status: 200,
      body: [
        {
          channel_id: "c1",
          has_unread: true,
          last_read_at: null,
          unread_count: 3,
          unread_count_truncated: false,
          first_unread_at: null,
        },
        {
          channel_id: "c2",
          has_unread: true,
          last_read_at: null,
          unread_count: 1,
          unread_count_truncated: false,
          first_unread_at: null,
        },
      ],
    },
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
      if (url.pathname === "/api/shapes/channels") {
        return shapeResponse([
          insert("c1", {
            id: "c1",
            channel_name: "general",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c2", {
            id: "c2",
            channel_name: "z-design",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c3", {
            id: "c3",
            channel_name: "z-ops",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c4", {
            id: "c4",
            channel_name: "announcements",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("dm1", {
            id: "dm1",
            channel_name: "dm:u1:u2",
            description: null,
            is_private: "t",
            is_dm: "t",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("old", {
            id: "old",
            channel_name: "old-channel",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: "2026-12-01 00:00:00.000",
          }),
        ]);
      }
      if (url.pathname === "/api/shapes/users") {
        return shapeResponse([
          insert("u1", {
            id: "u1",
            user_name: "alice",
            display_name: "Alice",
            avatar_url: null,
            is_bot: "f",
            is_guest: "f",
          }),
          insert("u2", {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
            is_bot: "f",
            is_guest: "f",
          }),
        ]);
      }
      if (url.pathname === "/api/shapes/channel_users") {
        return shapeResponse([
          insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
          insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          insert("c4:u1", { channel_id: "c4", user_id: "u1" }),
          insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
          insert("dm1:u2", { channel_id: "dm1", user_id: "u2" }),
          insert("old:u1", { channel_id: "old", user_id: "u1" }),
        ]);
      }
      if (url.pathname === "/api/shapes/user_pinned_channels") {
        return shapeResponse([insert("pin-c4", { channel_id: "c4", position: 0 })]);
      }
      if (
        url.pathname === "/api/shapes/notifications" ||
        url.pathname === "/api/shapes/channel_notification_settings" ||
        url.pathname === "/api/shapes/call_invites" ||
        url.pathname === "/api/shapes/messages"
      ) {
        return shapeResponse([]);
      }
      return { status: 404, body: { error: "unknown shape" } };
    },
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network,
  });
  await app.waitFor("text:general");
  await app.waitFor("id:sidebar-folder-z-d");
  await app.waitFor("id:channel-unread-c1");
  expect(
    app.requests().some((request) => request.url.endsWith("/api/workspace/theme-topics")),
  ).toBe(true);
  expect(app.shows("id:sidebar-section-pinned")).toBe(true);
  expect(app.shows("id:sidebar-section-channels")).toBe(true);
  expect(app.shows("id:sidebar-section-dms")).toBe(true);
  expect(app.shows("id:channel-old")).toBe(false);
  expect(app.shows("id:channel-dm1")).toBe(true);

  const order = [
    "id:channel-c4",
    "id:channel-c1",
    "id:sidebar-folder-z-d",
    "id:channel-c2",
    "id:sidebar-folder-z-",
    "id:channel-c3",
    "id:sidebar-section-dms",
    "id:channel-dm1",
  ];
  let previousY = -Infinity;
  for (const selector of order) {
    const layout = app.layout(selector);
    expect(layout).not.toBeNull();
    expect(layout!.y).toBeGreaterThan(previousY);
    previousY = layout!.y;
  }

  await app.press("id:sidebar-filter-unread");
  await app.waitFor("id:channel-c3", { state: "gone" });
  expect(app.shows("id:channel-c1")).toBe(true);
  expect(app.shows("id:channel-c2")).toBe(true);
  expect(app.shows("id:channel-c4")).toBe(false);
  expect(app.shows("id:channel-dm1")).toBe(false);
  expect(app.shows("id:sidebar-folder-z-d")).toBe(true);
  expect(app.shows("id:sidebar-folder-z-")).toBe(false);
  expect(app.shows("id:sidebar-section-pinned")).toBe(false);
  expect(app.shows("id:sidebar-section-dms")).toBe(false);

  await app.press("id:sidebar-filter-all");
  await app.waitFor("id:channel-c3");
  await app.press("id:sidebar-folder-z-");
  await app.waitFor("id:channel-c3", { state: "gone" });
  expect(app.shows("id:channel-c2")).toBe(true);
  await app.waitUntil(() => {
    const raw = app.storage()["zoo.nsh.channelSidebar.v1"];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { folders?: Record<string, boolean> };
    return parsed.folders?.["z-"] === true;
  });

  await app.press("id:sidebar-section-dms");
  await app.waitFor("id:channel-dm1", { state: "gone" });
  await app.waitUntil(() => {
    const raw = app.storage()["zoo.nsh.channelSidebar.v1"];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { sections?: Record<string, boolean> };
    return parsed.sections?.dms === true;
  });

  const stored = app.storage();
  app.dispose();
  const reopened = await open("./App.tsx", {
    locale: "en-US",
    storage: stored,
    network,
  });
  await reopened.waitFor("text:general");
  await reopened.waitFor("id:sidebar-folder-z-d");
  await reopened.waitFor("id:sidebar-folder-z-");
  expect(reopened.shows("id:channel-c3")).toBe(false);
  expect(reopened.shows("id:channel-dm1")).toBe(false);
  expect(reopened.shows("id:channel-c2")).toBe(true);
});

test("browses, searches, sorts, and joins public channels", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const joinBodies: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels/*/join": (request: StubRequest) => {
        const channelId = decodeURIComponent(new URL(request.url).pathname.split("/")[3] ?? "");
        joinBodies.push(channelId);
        if (channelId === "c6") {
          return { status: 500, body: { error: "join denied" } };
        }
        return { status: 200, body: { data: {}, txid: "70" } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c1", {
              id: "c1",
              channel_name: "general",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 04:00:00.000",
            }),
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 01:00:00.000",
            }),
            insert("c3", {
              id: "c3",
              channel_name: "zeta",
              description: "Latest channel",
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 03:00:00.000",
            }),
            insert("c4", {
              id: "c4",
              channel_name: "archived-public",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: "2026-12-29 00:00:00.000",
              created_at: "2026-12-28 01:00:00.000",
            }),
            insert("c5", {
              id: "c5",
              channel_name: "secret-club",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 02:00:00.000",
            }),
            insert("c6", {
              id: "c6",
              channel_name: "alpha",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-29 01:00:00.000",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u2", { channel_id: "c2", user_id: "u2" }),
            insert("c3:u2", { channel_id: "c3", user_id: "u2" }),
            insert("c3:u3", { channel_id: "c3", user_id: "u3" }),
            insert("c6:u2", { channel_id: "c6", user_id: "u2" }),
            insert("c6:u3", { channel_id: "c6", user_id: "u3" }),
            insert("c6:u4", { channel_id: "c6", user_id: "u4" }),
          ]);
        }
        if (
          url.pathname === "/api/shapes/notifications" ||
          url.pathname === "/api/shapes/user_pinned_channels" ||
          url.pathname === "/api/shapes/channel_notification_settings" ||
          url.pathname === "/api/shapes/call_invites" ||
          url.pathname === "/api/shapes/messages"
        ) {
          return shapeResponse([]);
        }
        return { status: 404, body: { error: "unknown shape" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-browse");
  await app.waitFor("text:Browse channels");
  await app.waitFor("id:channel-browser-row-c3");
  expect(app.shows("id:channel-browser-row-c2")).toBe(true);
  expect(app.shows("id:channel-browser-row-c6")).toBe(true);
  expect(app.shows("id:channel-browser-row-c4")).toBe(false);
  expect(app.shows("id:channel-browser-row-c5")).toBe(false);
  expect(app.shows("text:Latest channel")).toBe(true);
  expect(app.shows("text:2 members")).toBe(true);
  expect(app.shows("text:3 members")).toBe(true);
  expect(app.shows("text:1 member")).toBe(true);

  const createdOrder = [
    app.layout("id:channel-browser-row-c3")!.y,
    app.layout("id:channel-browser-row-c2")!.y,
    app.layout("id:channel-browser-row-c6")!.y,
  ];
  expect(createdOrder[0]).toBeLessThan(createdOrder[1]);
  expect(createdOrder[1]).toBeLessThan(createdOrder[2]);

  await app.press("id:channel-sort-members-desc");
  const memberOrder = [
    app.layout("id:channel-browser-row-c6")!.y,
    app.layout("id:channel-browser-row-c3")!.y,
    app.layout("id:channel-browser-row-c2")!.y,
  ];
  expect(memberOrder[0]).toBeLessThan(memberOrder[1]);
  expect(memberOrder[1]).toBeLessThan(memberOrder[2]);

  await app.type("id:channel-browser-search", "zet");
  await app.waitFor("id:channel-browser-row-c2", { state: "gone" });
  expect(app.shows("id:channel-browser-row-c3")).toBe(true);
  expect(app.shows("id:channel-browser-row-c6")).toBe(false);
  await app.press("id:channel-browser-clear");
  await app.waitFor("id:channel-browser-row-c2");
  expect(app.value("id:channel-browser-search")).toBe("");

  await app.press("id:channel-browser-archived");
  await app.waitFor("id:channel-browser-row-c4");
  expect(app.shows("text:Archived")).toBe(true);
  expect(app.shows("id:channel-browser-join-c4")).toBe(false);
  expect(app.shows("id:channel-browser-row-c5")).toBe(false);
  await app.press("id:channel-browser-archived");
  await app.waitFor("id:channel-browser-row-c4", { state: "gone" });

  await app.press("id:channel-browser-join-c3");
  await app.waitUntil(() => joinBodies.length === 1);
  expect(joinBodies[0]).toBe("c3");
  await app.waitFor("id:channel-browser-row-c3", { state: "gone" });
  expect(app.shows("id:channel-browser-row-c2")).toBe(true);

  await app.press("id:channel-browser-join-c6");
  await app.waitFor("id:channel-browser-error");
  expect(app.texts("id:channel-browser-error").join(" ")).toContain(
    "Couldn't join this channel.",
  );
  expect(app.texts("id:channel-browser-error").join(" ")).toContain("join denied");
  expect(app.shows("id:channel-browser-row-c6")).toBe(true);
  expect(app.enabled("id:channel-browser-join-c6")).toBe(true);
  expect(joinBodies).toEqual(["c3", "c6"]);

  await app.press("id:channel-browser-open-c2");
  await app.waitFor("id:channel-browser-search", { state: "gone" });
  await app.waitFor("text:random");
});

test("lists joined threads, loads more, and opens a thread from the sidebar", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const threadRequests: string[] = [];
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/threads*": (request: StubRequest) => {
        threadRequests.push(request.url);
        const before = new URL(request.url).searchParams.get("before");
        if (!before) {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "m1",
                  channel_id: "c1",
                  content: "thread root",
                  thread_archive_at: null,
                  reply_count: 2,
                },
              ],
              next_cursor: "next-page",
            },
          };
        }
        if (before === "next-page") {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "m2",
                  channel_id: "c2",
                  content: "other root",
                  thread_archive_at: null,
                  reply_count: 1,
                },
              ],
              next_cursor: null,
            },
          };
        }
        return { status: 200, body: { items: [], next_cursor: null } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c1", {
              id: "c1",
              channel_name: "general",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          ]);
        }
        if (
          url.pathname === "/api/shapes/notifications" ||
          url.pathname === "/api/shapes/user_pinned_channels" ||
          url.pathname === "/api/shapes/channel_notification_settings" ||
          url.pathname === "/api/shapes/call_invites"
        ) {
          return shapeResponse([]);
        }
        if (url.pathname === "/api/shapes/messages") {
          const channelId = url.searchParams.get("channel_id");
          if (channelId === "c1") {
            return shapeResponse([
              insert("m1", {
                id: "m1",
                user_id: "u2",
                channel_id: "c1",
                content: "thread root",
                created_at: "2026-12-30 01:00:00.000",
                updated_at: null,
                deleted_at: null,
                parent_id: null,
                display_data: {
                  author: {
                    id: "u2",
                    user_name: "bob",
                    display_name: "Bob",
                    avatar_url: null,
                  },
                },
              }),
              insert("r1", {
                id: "r1",
                user_id: "u2",
                channel_id: "c1",
                content: "thread reply",
                created_at: "2026-12-30 01:01:00.000",
                updated_at: null,
                deleted_at: null,
                parent_id: "m1",
                display_data: {
                  author: {
                    id: "u2",
                    user_name: "bob",
                    display_name: "Bob",
                    avatar_url: null,
                  },
                },
              }),
            ]);
          }
          return shapeResponse([]);
        }
        return { status: 404, body: { error: "unknown shape" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-filter-threads");
  await app.waitFor("id:sidebar-thread-m1");
  expect(threadRequests.length).toBe(1);
  expect(threadRequests[0]).toContain("/api/threads");
  expect(threadRequests[0]).toContain("limit=100");
  expect(app.shows("id:sidebar-thread-m2")).toBe(false);

  await app.press("id:sidebar-threads-more");
  await app.waitFor("id:sidebar-thread-m2");
  expect(threadRequests.length).toBe(2);
  expect(threadRequests[1]).toContain("before=next-page");
  expect(app.shows("id:sidebar-threads-more")).toBe(false);

  await app.press("id:sidebar-thread-m1");
  await app.waitFor("id:thread-list");
  await app.waitFor("text:thread reply");
  expect(
    app.requests().some((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("live") !== "true"
      );
    }),
  ).toBe(true);
});


test("searches emoji in the composer and message reaction pickers", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");

  await app.type("id:composer", "hello ");
  await app.press("id:composer-emoji");
  await app.waitFor("label:Search emoji");
  expect(app.shows("text:Smileys & emotion")).toBe(true);
  await app.type("label:Search emoji", "grinning");
  await app.waitFor("id:emoji-pick-😀");
  await app.press("id:emoji-pick-😀");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hello 😀");

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-reaction-more-m1");
  await app.waitFor("label:Search emoji");
  expect(app.shows("text:Smileys & emotion")).toBe(true);
  await app.type("label:Search emoji", "grinning");
  await app.waitFor("id:message-react-m1-emoji-😀");
  await app.press("id:message-react-m1-emoji-😀");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/messages/m1/reactions"),
      ),
  );
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(JSON.parse(reactionPost!.body ?? "{}")).toMatchObject({ emoji: "😀" });
  await app.waitFor("label:😀 1");
});

test("aligns sidebar and conversation headers, avoids duplicate channel titles, and keeps the composer above the keyboard", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
  });
  await app.waitFor("text:general");
  const sidebarHeader = app.layout("id:sidebar-header");
  expect(sidebarHeader).not.toBeNull();
  await app.press("text:general");
  await app.waitFor("id:conversation-header");
  await app.waitFor("text:hello from shape");
  const conversationHeader = app.layout("id:conversation-header");
  expect(conversationHeader).not.toBeNull();
  expect(conversationHeader!.height).toBe(sidebarHeader!.height);
  expect(app.texts("id:conversation-header").join(" ")).toContain("general");
  expect(app.texts("id:topbar").join(" ")).not.toContain("general");
  expect(app.shows("text:Live")).toBe(false);
  expect(app.shows("text:Syncing…")).toBe(false);

  await app.setKeyboardHeight(300);
  const composer = app.layout("id:composer");
  expect(composer).not.toBeNull();
  expect(composer!.y + composer!.height).toBeLessThanOrEqual(844 - 300);
});

test("uses the Android back button to move back inside the app", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    platform: "android",
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.back();
  await app.waitFor("id:sidebar-header");
  expect(app.shows("id:conversation-header")).toBe(false);
});


test("keeps input placeholders visible in dark mode and centers single-line fields", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    colorScheme: "dark",
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-browse");
  await app.waitFor("id:channel-browser-search");
  expect(app.shows("text:Search by channel name")).toBe(true);
  const searchLayout = app.layout("id:channel-browser-search");
  expect(searchLayout).not.toBeNull();
  expect(searchLayout!.height).toBe(44);
  const searchDark = app.viewStyle("id:channel-browser-search");
  expect(searchDark?.backgroundColor).toBeTruthy();
  await app.press("id:channel-browser-close");
  await app.waitFor("id:channel-browser-search", { state: "gone" });

  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:Write to #general…")).toBe(true);
  const darkBackground = app.viewStyle("id:composer")?.backgroundColor;
  expect(darkBackground).toBeTruthy();
  await app.setColorScheme("light");
  expect(app.shows("text:Write to #general…")).toBe(true);
  const lightBackground = app.viewStyle("id:composer")?.backgroundColor;
  expect(lightBackground).toBeTruthy();
  expect(lightBackground).not.toBe(darkBackground);
  await app.setColorScheme("dark");
  expect(app.viewStyle("id:composer")?.backgroundColor).toBe(darkBackground);
});
