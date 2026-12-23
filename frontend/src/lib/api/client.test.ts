import { create, toBinary } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { GetBootstrapResponseSchema } from "./generated/zoo/session/v1/session_pb";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ApiError,
  buildAuthHeaders,
  createApiClient,
  createChannelNotificationSettingsApi,
  createChannelPinsApi,
  createConfiguredApiClient,
  unwrapEnvelope,
  type FetchLike,
} from "./client";
import {
  notifyAuthSessionEnded,
  resetTokenProvider,
  setAuthorizedHandler,
  setTokenProvider,
  setTokenRecovery,
  setUnauthorizedHandler,
} from "../auth";
import { resolveConfig } from "../config";
import { OidcClient } from "../oidc/client";

it("loads the signed-in user with binary Connect and the shared token provider", async () => {
  const token = vi.fn(async () => "test-token");
  const binary = toBinary(
    GetBootstrapResponseSchema,
    create(GetBootstrapResponseSchema, { self: { id: "alice", isAdmin: true } }),
  );
  const fetch: FetchLike = async (url, request) => {
    expect(url).toBe("https://zoo.example/api/rpc/zoo.session.v1.SessionService/GetBootstrap");
    expect(request?.method).toBe("POST");
    const headers = new Headers(request?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(headers.get("content-type")).toBe("application/proto");
    return new Response(new Uint8Array(binary), {
      headers: { "content-type": "application/proto" },
    });
  };
  const api = createApiClient({ baseUrl: "https://zoo.example", getToken: token, fetch });

  await expect(api.getBootstrap()).resolves.toMatchObject({ id: "alice", isAdmin: true });
  expect(token).toHaveBeenCalledExactlyOnceWith({ verifyViewer: true, signal: undefined });
});

it("reuses bootstrap authentication for a keepalive write", async () => {
  const getToken = vi.fn(async () => "bootstrap-token");
  const binary = toBinary(
    GetBootstrapResponseSchema,
    create(GetBootstrapResponseSchema, { self: { id: "alice" } }),
  );
  const fetch = vi.fn<FetchLike>(async (_url, request) =>
    request?.keepalive
      ? new Response(null, { status: 204 })
      : new Response(new Uint8Array(binary), { headers: { "content-type": "application/proto" } }),
  );
  const api = createApiClient({ baseUrl: "https://zoo.example", getToken, fetch });

  await api.getBootstrap();
  await api.keepalive!("/api/bubble", { session_id: "current", content: "", seq: 2 });

  const [url, request] = fetch.mock.lastCall!;
  expect(url).toBe("https://zoo.example/api/bubble");
  expect(request?.keepalive).toBe(true);
  expect(new Headers(request?.headers).get("Authorization")).toBe("Bearer bootstrap-token");
  expect(getToken).toHaveBeenCalledTimes(1);
});

it.each([
  ["replaced", () => setTokenProvider(() => "new-token")],
  ["reset", resetTokenProvider],
] as const)(
  "ignores an unauthenticated bootstrap response after the token provider is %s",
  async (_label, changeProvider) => {
    setTokenProvider(() => "old-token");
    let markSent!: () => void;
    let sendReply!: (response: Response) => void;
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    const reply = new Promise<Response>((resolve) => {
      sendReply = resolve;
    });
    const onUnauthorized = vi.fn();
    const api = createApiClient({
      baseUrl: "https://zoo.example",
      onUnauthorized,
      fetch: () => {
        markSent();
        return reply;
      },
    });

    const request = api.getBootstrap();
    await sent;
    changeProvider();
    sendReply(jsonResponse({ code: "unauthenticated" }, { status: 401 }));

    await expect(request).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(onUnauthorized).not.toHaveBeenCalled();
  },
);

it("discards a bootstrap response for an account that signed out while it was in flight", async () => {
  let markSent!: () => void;
  let sendReply!: (response: Response) => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  const reply = new Promise<Response>((resolve) => {
    sendReply = resolve;
  });
  const onAuthorized = vi.fn();
  const api = createApiClient({
    baseUrl: "https://zoo.example",
    getToken: () => "test-token",
    onAuthorized,
    fetch: () => {
      markSent();
      return reply;
    },
  });

  const request = api.getBootstrap();
  await sent;
  notifyAuthSessionEnded("logout");
  const binary = toBinary(
    GetBootstrapResponseSchema,
    create(GetBootstrapResponseSchema, { self: { id: "old-user" } }),
  );
  sendReply(
    new Response(new Uint8Array(binary), {
      headers: { "content-type": "application/proto" },
    }),
  );

  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(onAuthorized).not.toHaveBeenCalled();
});

afterEach(() => {
  resetTokenProvider();
  setTokenRecovery(null);
  setUnauthorizedHandler(null);
  setAuthorizedHandler(null);
});

it("retries a rejected read with the replacement bearer without replaying a rejected write", async () => {
  const tokenProvider = vi.fn(() => "previous");
  setTokenProvider(tokenProvider);
  setTokenRecovery({
    recover: async (rejected) => (rejected === "previous" ? "replacement" : null),
    stillRejected: async () => true,
  });
  const logout = vi.fn();
  setUnauthorizedHandler(logout);
  const calls: string[] = [];
  const api = createApiClient({
    baseUrl: "https://zoo.example",
    fetch: async (_url, request) => {
      const token = new Headers(request?.headers).get("Authorization");
      calls.push(`${request?.method} ${token}`);
      return token === "Bearer replacement"
        ? jsonResponse({ id: "alice" })
        : jsonResponse({}, { status: 401 });
    },
  });

  await expect(api.get("/api/users/me")).resolves.toEqual({ id: "alice" });
  await expect(api.post("/api/messages", { content: "one" })).rejects.toMatchObject({
    status: 401,
  });
  expect(calls).toEqual(["GET Bearer previous", "GET Bearer replacement", "POST Bearer previous"]);
  expect(tokenProvider).toHaveBeenCalledTimes(2);
  expect(logout).not.toHaveBeenCalled();
});

it("treats a late rejection of a replaced retry token as a transient verification failure", async () => {
  setTokenProvider(() => "previous");
  const logout = vi.fn();
  setUnauthorizedHandler(logout);
  setTokenRecovery({
    recover: async () => "replacement",
    stillRejected: async () => false,
  });
  const api = createApiClient({
    baseUrl: "https://zoo.example",
    fetch: async () => jsonResponse({}, { status: 401 }),
  });

  await expect(api.get("/api/users/me")).rejects.toMatchObject({
    name: "SessionVerificationError",
    verificationFailed: false,
  });
  expect(logout).not.toHaveBeenCalled();
});

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

describe("buildAuthHeaders", () => {
  it("adds Bearer and X-Dev-User when provided", async () => {
    const headers = await buildAuthHeaders({ getToken: () => "token-abc", devUserId: "dev-1" });
    expect(headers.get("Authorization")).toBe("Bearer token-abc");
    expect(headers.get("X-Dev-User")).toBe("dev-1");
  });

  it("returns no auth headers without credentials", async () => {
    const headers = await buildAuthHeaders({ getToken: () => null });
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("X-Dev-User")).toBe(false);
  });
});

describe("unwrapEnvelope", () => {
  it("extracts data and txid", () => {
    expect(unwrapEnvelope({ data: { id: "1" }, txid: "99" })).toEqual({
      data: { id: "1" },
      txid: "99",
    });
  });

  it("throws when the envelope is malformed", () => {
    expect(() => unwrapEnvelope({ data: {} })).toThrow();
    expect(() => unwrapEnvelope({ txid: "1" })).toThrow();
    expect(() => unwrapEnvelope(null)).toThrow();
  });

  it("accepts a no-op response with a null txid", () => {
    expect(unwrapEnvelope({ data: { id: "existing" }, txid: null })).toEqual({
      data: { id: "existing" },
      txid: null,
    });
  });

  it("rejects an envelope whose txid is neither a string nor null", () => {
    expect(() => unwrapEnvelope({ data: {}, txid: 1 })).toThrow();
  });
});

describe("createApiClient", () => {
  it("checks the send conditions after resolving credentials and stops before fetch", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const getToken = vi.fn(async () => "token");
    const client = createApiClient({ getToken, fetch: fetchMock });
    const beforeSend = vi.fn(() => {
      throw new Error("encrypted");
    });
    const pending = client.post("/api/messages", { content: "link" }, { beforeSend });
    expect(beforeSend).not.toHaveBeenCalled();
    await expect(pending).rejects.toThrow("encrypted");
    expect(getToken).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("injects Bearer, X-Dev-User, and JSON headers on writes", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { id: "m1" }, txid: "100" }),
    );
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      devUserId: "00000000-0000-0000-0000-000000000001",
      getToken: () => "token-abc",
      fetch: fetchMock,
    });

    const result = await client.post("/api/messages", { content: "hi" });

    expect(result).toEqual({ data: { id: "m1" }, txid: "100" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/api/messages");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ content: "hi" }));
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer token-abc");
    expect(headers.get("X-Dev-User")).toBe("00000000-0000-0000-0000-000000000001");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Accept")).toBe("application/json");
  });

  it("returns the raw body for read endpoints", async () => {
    const users = [{ id: "u1", user_name: "alice", display_name: "Alice" }];
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(users));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/users")).resolves.toEqual(users);
  });

  it("omits auth headers when no token or dev user is configured", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: {}, txid: "1" }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await client.post("/api/messages", {});

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("X-Dev-User")).toBe(false);
  });

  it("uses PATCH and DELETE and unwraps the envelope for each", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: { ok: true }, txid: "7" }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.patch("/api/messages/m1", { content: "edited" })).resolves.toEqual({
      data: { ok: true },
      txid: "7",
    });
    await expect(client.delete("/api/messages/m1")).resolves.toEqual({
      data: { ok: true },
      txid: "7",
    });

    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("DELETE");
  });

  it("returns null for an empty read body", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response("", { status: 200 }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/ping")).resolves.toBeNull();
  });

  it("keeps a non-JSON error body as text", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response("boom", { status: 500 }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/boom")).rejects.toMatchObject({ status: 500, body: "boom" });
  });

  it("forwards the abort signal", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: {}, txid: "1" }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await client.post("/api/messages", {}, { signal: controller.signal });

    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it("throws ApiError with the status and body on failure", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
    );
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/secrets")).rejects.toMatchObject({
      name: "ApiError",
      status: 403,
      body: { error: "forbidden" },
      path: "/api/secrets",
      method: "GET",
    });
    await expect(client.get("/api/secrets")).rejects.toBeInstanceOf(ApiError);
  });

  it("keeps the Retry-After header on ApiError in seconds", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response(JSON.stringify({ error: "busy", code: "THREAD_BUSY", retry_after: 5 }), {
          status: 503,
          headers: { "Retry-After": "5" },
        }),
    );
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.post("/api/messages", { id: "m1" })).rejects.toMatchObject({
      status: 503,
      retryAfter: 5,
      path: "/api/messages",
      method: "POST",
    });
  });

  it("leaves retryAfter null when the error has no Retry-After header", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
    );
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/boom")).rejects.toMatchObject({ retryAfter: null });
  });

  it("routes 401 responses to the default unauthorized handler", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    const fetchMock = vi.fn<FetchLike>(async () => new Response("", { status: 401 }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await expect(client.get("/api/users/me")).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("ignores a delayed 401 from before logout but handles a current-session 401", async () => {
    let releaseOldResponse!: (response: Response) => void;
    let oldRequestStarted!: () => void;
    const oldStarted = new Promise<void>((resolve) => {
      oldRequestStarted = resolve;
    });
    const fetchMock = vi.fn<FetchLike>(() => {
      if (fetchMock.mock.calls.length === 1) {
        oldRequestStarted();
        return new Promise((resolve) => {
          releaseOldResponse = resolve;
        });
      }
      return Promise.resolve(new Response("", { status: 401 }));
    });
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    const client = createApiClient({ getToken: () => "old-access-token", fetch: fetchMock });
    const oldRequest = client.get("/api/old-session");
    await oldStarted;

    const logoutStorage = new Map<string, string>();
    const oidcClient = new OidcClient({
      issuer: "https://id.example",
      clientId: "zoo",
      environment: {
        origin: "https://app.example",
        href: "https://app.example/",
        assign: () => {},
        replaceUrl: () => {},
        storage: {
          getItem: (key) => logoutStorage.get(key) ?? null,
          setItem: (key, value) => void logoutStorage.set(key, value),
          removeItem: (key) => void logoutStorage.delete(key),
        },
        fetch: async () =>
          jsonResponse({
            issuer: "https://id.example",
            authorization_endpoint: "https://id.example/authorize",
            token_endpoint: "https://id.example/token",
          }),
        now: () => Date.now(),
      },
    });
    await oidcClient.logout();
    releaseOldResponse(new Response("", { status: 401 }));

    await expect(oldRequest).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
    await expect(client.get("/api/current-session")).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("ignores a delayed success from before logout when notifying authorization", async () => {
    let releaseOldResponse!: (response: Response) => void;
    let oldRequestStarted!: () => void;
    const oldStarted = new Promise<void>((resolve) => {
      oldRequestStarted = resolve;
    });
    const fetchMock = vi.fn<FetchLike>(() => {
      if (fetchMock.mock.calls.length === 1) {
        oldRequestStarted();
        return new Promise((resolve) => {
          releaseOldResponse = resolve;
        });
      }
      return Promise.resolve(new Response("", { status: 200 }));
    });
    const onAuthorized = vi.fn();
    const client = createApiClient({
      getToken: () => "old-access-token",
      fetch: fetchMock,
      onAuthorized,
    });
    const oldRequest = client.get("/api/old-session");
    await oldStarted;

    const logoutStorage = new Map<string, string>();
    const oidcClient = new OidcClient({
      issuer: "https://id.example",
      clientId: "zoo",
      environment: {
        origin: "https://app.example",
        href: "https://app.example/",
        assign: () => {},
        replaceUrl: () => {},
        storage: {
          getItem: (key) => logoutStorage.get(key) ?? null,
          setItem: (key, value) => void logoutStorage.set(key, value),
          removeItem: (key) => void logoutStorage.delete(key),
        },
        fetch: async () =>
          jsonResponse({
            issuer: "https://id.example",
            authorization_endpoint: "https://id.example/authorize",
            token_endpoint: "https://id.example/token",
          }),
        now: () => Date.now(),
      },
    });
    await oidcClient.logout();
    releaseOldResponse(new Response("", { status: 200 }));

    await expect(oldRequest).resolves.toBeNull();
    expect(onAuthorized).not.toHaveBeenCalled();
    await expect(client.get("/api/current-session")).resolves.toBeNull();
    expect(onAuthorized).toHaveBeenCalledTimes(1);
  });

  it("accepts an explicit unauthorized handler", async () => {
    const onUnauthorized = vi.fn();
    const fetchMock = vi.fn<FetchLike>(async () => new Response("", { status: 401 }));
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      onUnauthorized,
      fetch: fetchMock,
    });

    await expect(client.get("/api/users/me")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("does not notify on non-401 failures", async () => {
    const onUnauthorized = vi.fn();
    const onAuthorized = vi.fn();
    const fetchMock = vi.fn<FetchLike>(async () => new Response("", { status: 403 }));
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      onUnauthorized,
      onAuthorized,
      fetch: fetchMock,
    });

    await expect(client.get("/api/secrets")).rejects.toMatchObject({ status: 403 });
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(onAuthorized).not.toHaveBeenCalled();
  });

  it("notifies the default authorized handler on success", async () => {
    const handler = vi.fn();
    setAuthorizedHandler(handler);
    const fetchMock = vi.fn<FetchLike>(async () => new Response("", { status: 200 }));
    const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

    await client.get("/api/ping");

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("waits for session verification for the read-only forward lookup POST", async () => {
    let release!: (token: string) => void;
    const verification = new Promise<string>((resolve) => {
      release = resolve;
    });
    const token = vi.fn((request?: { write?: boolean }) => {
      if (request?.write) throw new Error("Writing requires verification");
      return verification;
    });
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: {}, txid: null }));
    const client = createApiClient({ getToken: token, fetch: fetchMock });
    const lookup = client.post("/api/messages/forwards/resolve", { ids: ["m1"] });
    await expect(client.post("/api/messages", {})).rejects.toThrow("Writing requires verification");
    expect(fetchMock).not.toHaveBeenCalled();
    release("verified-token");
    await lookup;
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("aborts without invoking fetch when auth session, tokenProvider, or signal changes while waiting for token", async () => {
    for (const mode of ["logout", "provider", "signal"] as const) {
      let resolveToken!: (token: string | null) => void;
      setTokenProvider(
        () =>
          new Promise<string | null>((resolve) => {
            resolveToken = resolve;
          }),
      );
      const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: {}, txid: "1" }));
      const controller = new AbortController();
      const client = createApiClient({ baseUrl: "http://localhost:8000", fetch: fetchMock });

      const pending = client.post(
        "/api/messages/forwards/resolve",
        { ids: ["m1"] },
        { signal: controller.signal },
      );

      if (mode === "logout") {
        notifyAuthSessionEnded("logout");
      } else if (mode === "provider") {
        setTokenProvider(() => "new-token");
      } else {
        controller.abort();
      }

      resolveToken("stale-token");
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe("createConfiguredApiClient", () => {
  it("uses the API base URL and dev user from the app config", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ data: {}, txid: "1" }));
    const config = resolveConfig(
      { VITE_SHAPE_MODE: "proxy" },
      { apiBaseUrl: "http://api.test", devUserId: "dev-user" },
    );
    const client = createConfiguredApiClient(config, { fetch: fetchMock });

    await client.get("/api/channels");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://api.test/api/channels");
    expect(new Headers(init?.headers).get("X-Dev-User")).toBe("dev-user");
  });
});

it("starts an exit write synchronously using the latest resolved auth without refreshing a token", async () => {
  const getToken = vi.fn().mockResolvedValue("first-token");
  const fetcher = vi.fn().mockImplementation(async () => new Response("{}"));
  const client = createApiClient({ baseUrl: "https://api.example", getToken, fetch: fetcher });
  await client.get("/api/bubble");
  getToken.mockImplementation(() => new Promise(() => {}));
  const sent = client.keepalive!("/api/bubble", { session_id: "current", content: "", seq: 2 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(getToken).toHaveBeenCalledTimes(1);
  const [url, options] = fetcher.mock.calls[1];
  expect(url).toBe("https://api.example/api/bubble");
  expect(options.keepalive).toBe(true);
  expect(options.headers.get("Authorization")).toBe("Bearer first-token");
  expect(JSON.parse(options.body).content).toBe("");
  await sent;
});

describe("createChannelPinsApi", () => {
  it("一覧取得が成功したら待機期限を解除する", async () => {
    vi.useFakeTimers();
    try {
      const client = createApiClient({
        telemetry: false,
        getToken: async () => null,
        fetch: async () => jsonResponse({ pins: [], version: 2 }),
      });
      await expect(createChannelPinsApi(client).getChannelPins()).resolves.toEqual({
        pins: [],
        version: 2,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "認証・通信が応答しなくても取得を10秒で終える（認証待ち: %s）",
    async (authPending) => {
      vi.useFakeTimers();
      try {
        let resolveToken!: (token: string | null) => void;
        const fetchMock = vi.fn<FetchLike>(() => new Promise(() => {}));
        const client = createApiClient({
          telemetry: false,
          getToken: () =>
            authPending
              ? new Promise((resolve) => {
                  resolveToken = resolve;
                })
              : Promise.resolve(null),
          fetch: fetchMock,
        });
        const waiting = createChannelPinsApi(client).getChannelPins();
        const rejected = expect(waiting).rejects.toBeInstanceOf(TypeError);
        await vi.advanceTimersByTimeAsync(10_000);
        await rejected;
        if (authPending) {
          resolveToken(null);
          await vi.advanceTimersByTimeAsync(0);
          expect(fetchMock).not.toHaveBeenCalled();
        } else {
          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the structured conflict body so the caller can recover", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse(
        {
          error: "conflict",
          code: "CHANNEL_PINS_CONFLICT",
          version: 7,
          pins: [{ channel_id: "c1", position: 0 }],
        },
        { status: 409 },
      ),
    );
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      fetch: fetchMock,
    });
    const pins = createChannelPinsApi(client);

    await expect(pins.pinChannel("c2", 6)).rejects.toMatchObject({
      name: "ApiError",
      status: 409,
      body: {
        code: "CHANNEL_PINS_CONFLICT",
        version: 7,
        pins: [{ channel_id: "c1", position: 0 }],
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8000/api/channel-pins",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ channel_id: "c2", expected_version: 6 }),
      }),
    );
  });

  it("sends the full order on PATCH /api/channel-pins/order", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({ data: { version: 8, pins: [] }, txid: "12" }),
    );
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      fetch: fetchMock,
    });
    const pins = createChannelPinsApi(client);

    await pins.reorderChannelPins(["c2", "c1"], 7);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8000/api/channel-pins/order",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ channel_ids: ["c2", "c1"], expected_version: 7 }),
      }),
    );
  });
});

describe("createChannelNotificationSettingsApi", () => {
  it("reads and updates the level on one encoded channel path", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ level: "mentions" }));
    const client = createApiClient({
      baseUrl: "http://localhost:8000",
      fetch: fetchMock,
    });
    const api = createChannelNotificationSettingsApi(client);

    await expect(api.getChannelNotificationSettings("c 1")).resolves.toEqual({
      level: "mentions",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8000/api/channels/c%201/notification-settings",
      expect.objectContaining({ method: "GET" }),
    );

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { level: "all" }, txid: "7" }));
    await expect(api.updateChannelNotificationSettings("c 1", "all")).resolves.toEqual({
      data: { level: "all" },
      txid: "7",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://localhost:8000/api/channels/c%201/notification-settings",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ level: "all" }) }),
    );
  });
});
