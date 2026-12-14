import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request, type Server } from "node:http";
import { createServer as reservePort } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  auth, Client, extractWWWAuthenticateParams, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider,
  type OAuthDiscoveryState, type StoredOAuthClientInformation, type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { startMockIdp } from "../../../frontend/e2e/mock-idp.ts";
import { createHttpServer, PUBLIC_ORIGIN } from "../src/http.ts";

const resource = PUBLIC_ORIGIN + "/mcp";
const callback = "http://127.0.0.1:4545/oauth/callback";
const clientName = "Zoo 記録ツール <β>";

function loopbackOnly(raw: string | undefined): string {
  assert.ok(raw, "Set the URL of a disposable test service");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(raw).hostname));
  return raw;
}

async function port(): Promise<number> {
  const server = reservePort().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function login(idp: Awaited<ReturnType<typeof startMockIdp>>) {
  const verifier = randomUUID() + randomUUID();
  const redirect = "http://127.0.0.1:4545/oidc/callback";
  const state = randomUUID();
  const location = new URL(idp.authorizationEndpoint);
  location.search = new URLSearchParams({
    client_id: idp.clientId, redirect_uri: redirect, response_type: "code",
    scope: "openid profile email", state, auto: "1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const loginResponse = await fetch(location, { redirect: "manual" });
  assert.equal(loginResponse.status, 302);
  const result = new URL(loginResponse.headers.get("location")!);
  assert.equal(result.searchParams.get("state"), state);
  const token = await fetch(idp.tokenEndpoint, {
    method: "POST", body: new URLSearchParams({
      grant_type: "authorization_code", client_id: idp.clientId, redirect_uri: redirect,
      code: result.searchParams.get("code")!, code_verifier: verifier,
    }),
  });
  assert.equal(token.status, 200);
  return (await token.json()).access_token as string;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("MCP SDK discovers optional write access and steps up from read-only after Zoo consent", { timeout: 45_000 }, async (t) => {
  const database = loopbackOnly(process.env.MCP_TEST_DATABASE_URL);
  const electric = loopbackOnly(process.env.MCP_TEST_ELECTRIC_URL);
  const idp = await startMockIdp();
  t.after(() => idp.close());
  const apiPort = await port();
  const internalPort = await port();
  const backend = spawn(process.env.MCP_TEST_BACKEND ?? "backend/target/debug/zoo_backend", [], {
    env: {
      PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(apiPort), MCP_INTERNAL_PORT: String(internalPort),
      DATABASE_URL: database, ELECTRIC_URL: electric, ENVIRONMENT: "production", DEV_AUTH_ENABLED: "false",
      OIDC_ISSUER: idp.issuer, OIDC_AUDIENCE: idp.clientId,
      S3_ENDPOINT: "http://127.0.0.1:1", S3_BUCKET: "mcp-test", S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(async () => {
    if (backend.exitCode === null && backend.signalCode === null) {
      backend.kill();
      await once(backend, "exit");
    }
  });
  const api = `http://127.0.0.1:${apiPort}`;
  for (let attempt = 0; ; attempt++) {
    if (await fetch(api + "/health").then((r) => r.ok, () => false)) break;
    assert.ok(backend.exitCode === null && attempt < 100, "Local Zoo did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const gateway = createHttpServer({ baseUrl: `http://127.0.0.1:${internalPort}` });
  const gatewayPort = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections();
    return new Promise<void>((resolve) => gateway.close(() => resolve()));
  });
  const localFetch: typeof fetch = async (input, init) => {
    const original = new Request(input, init);
    const url = new URL(original.url);
    assert.equal(url.origin, PUBLIC_ORIGIN);
    const headers = Object.fromEntries(original.headers);
    const bytes = Buffer.from(await original.arrayBuffer());
    return new Promise<Response>((resolve, reject) => {
      const upstream = request({
        hostname: "127.0.0.1", port: gatewayPort, path: url.pathname + url.search,
        method: original.method, signal: original.signal,
        headers: { ...headers, host: new URL(PUBLIC_ORIGIN).host, "content-length": bytes.length },
      }, (response) => {
        const status = response.statusCode!;
        resolve(new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream, {
          status, headers: new Headers(response.headers as Record<string, string>),
        }));
      });
      upstream.on("error", reject);
      upstream.end(bytes);
    });
  };

  let registered: StoredOAuthClientInformation | undefined;
  let credentials: StoredOAuthTokens | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let authorization: URL | undefined;
  let verifier = "";
  let oauthState = "";
  const provider: OAuthClientProvider = {
    redirectUrl: callback, state: () => { oauthState = randomUUID().padEnd(1040, "a"); return oauthState; },
    clientMetadata: { client_name: clientName, redirect_uris: [callback], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] },
    clientInformation: () => registered, saveClientInformation: (value) => { registered = value; },
    tokens: () => credentials, saveTokens: (value) => { credentials = value; },
    discoveryState: () => discovery, saveDiscoveryState: (value) => { discovery = value; },
    redirectToAuthorization: (url) => { authorization = url; },
    codeVerifier: () => verifier, saveCodeVerifier: (value) => { verifier = value; },
  };
  const response = await localFetch(resource, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    } }),
  });
  assert.equal(response.status, 401);
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
  assert.ok(resourceMetadataUrl);
  const options = {
    serverUrl: resource, resourceMetadataUrl, scope, fetchFn: localFetch,
  };
  const readScopes = ["channels:read", "messages:read"];
  const allScopes = [...readScopes, "messages:write"];
  const consentEndpoint = "/api/mcp/oauth/consent";
  async function openConsent(url = authorization) {
    assert.ok(url);
    assert.equal(url.searchParams.get("resource"), resource);
    assert.deepEqual(url.searchParams.get("scope")?.split(" ").sort(), allScopes);
    const start = await localFetch(url, { redirect: "manual" });
    assert.equal(start.status, 303);
    const consent = new URL(start.headers.get("location")!);
    assert.equal(consent.origin + consent.pathname, "https://zli.chat/apps-authorize");
    return consent;
  }
  assert.equal(await auth(provider, options), "REDIRECT");
  assert.equal(Buffer.byteLength(oauthState), 1040);
  const consent = await openConsent();
  assert.equal((await fetch(api + consentEndpoint + consent.search)).ok, false);
  const bearer = await login(idp);
  const userApi = (path: string, init?: RequestInit) => fetch(api + path, {
    ...init, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...init?.headers },
  });
  const actor = await userApi("/api/users/me").then((r) => r.json());
  assert.ok(actor.id);
  const screen = await userApi(consentEndpoint + consent.search).then((r) => r.json());
  assert.equal(screen.name, "MCP");
  assert.equal(screen.self_reported_name, clientName);
  assert.deepEqual(screen.scopes, allScopes);
  const submit = (url: URL, approved: boolean, scopes: string[], confirmWrite?: boolean, confirmClientName?: string) =>
    userApi(consentEndpoint, {
      method: "POST", body: JSON.stringify({
        ...Object.fromEntries(url.searchParams), approved, scopes,
        confirm_write: confirmWrite, confirm_client_name: confirmClientName,
      }),
    });
  async function callbackParams(decision: Response, expectedState = oauthState) {
    assert.equal(decision.status, 200);
    const result = new URL((await decision.json()).redirect_uri);
    assert.equal(result.origin + result.pathname, callback);
    assert.equal(result.searchParams.get("state"), expectedState);
    assert.equal(result.searchParams.get("iss"), PUBLIC_ORIGIN);
    return result.searchParams;
  }
  const result = await callbackParams(await submit(consent, true, readScopes, false));
  const authorizationWithState = (state: string) => {
    assert.ok(authorization);
    const url = new URL(authorization);
    url.searchParams.set("state", state);
    return url;
  };
  const asciiState = "a".repeat(4096);
  const suffix = " e\u0301+%&= ";
  const utf8State = "a".repeat(4096 - Buffer.byteLength(suffix)) + suffix;
  for (const state of [asciiState, utf8State]) {
    const page = await openConsent(authorizationWithState(state));
    assert.equal(page.searchParams.get("state"), state);
    assert.equal((await userApi(consentEndpoint + page.search)).status, 200);
    const accepted = await callbackParams(await submit(page, true, readScopes), state);
    assert.ok(accepted.get("code"));
  }
  // Replacing the first ASCII character with é increases only the UTF-8 byte count.
  for (const state of [asciiState + "a", "é" + utf8State.slice(1)]) {
    assert.equal(Buffer.byteLength(state), 4097);
    const url = authorizationWithState(state);
    for (const response of [
      await localFetch(url, { redirect: "manual" }),
      await userApi(consentEndpoint + url.search),
      await submit(url, true, readScopes),
    ]) {
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_request" });
    }
  }
  assert.equal(await auth(provider, {
    ...options, authorizationCode: result.get("code")!, iss: result.get("iss")!,
  }), "AUTHORIZED");
  assert.deepEqual(credentials?.scope?.split(" ").sort(), readScopes);
  const readOnly = credentials;
  assert.ok(readOnly?.refresh_token && registered);
  const refresh = await localFetch(`${PUBLIC_ORIGIN}/mcp/oauth/token`, {
    method: "POST", body: new URLSearchParams({
      grant_type: "refresh_token", resource, client_id: registered.client_id,
      refresh_token: readOnly.refresh_token, scope: allScopes.join(" "),
    }),
  });
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, "invalid_scope");

  const channel = randomUUID();
  assert.equal((await userApi("/api/channels", {
    method: "POST", body: JSON.stringify({ id: channel, channel_name: `mcp-${channel}`, is_private: true }),
  })).status, 200);
  const client = new Client({ name: "zoo-independent-oauth-test", version: "1" });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL(resource), { fetch: localFetch, authProvider: provider });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 4);
  assert.notEqual((await client.callTool({ name: "zoo_list_channels", arguments: {} })).isError, true);
  const root = randomUUID(), reply = randomUUID();
  const post = { name: "zoo_post_message", arguments: { channel_id: channel, id: root, content: "OAuth test root" } };
  authorization = undefined;
  await assert.rejects(client.callTool(post), UnauthorizedError);
  const upgrade = await openConsent();
  const unconfirmed = await submit(upgrade, true, allScopes);
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).error, "invalid_scope");
  const refused = await callbackParams(await submit(upgrade, false, readScopes, false));
  assert.equal(refused.get("error"), "access_denied");
  assert.equal(refused.has("code"), false);
  await assert.rejects(transport.finishAuth(refused), /access_denied/);
  assert.equal(credentials, readOnly);
  assert.notEqual((await client.callTool({ name: "zoo_get_messages", arguments: { channel_id: channel } })).isError, true);
  const before = await userApi(`/api/messages?channel_id=${channel}`).then((r) => r.json());
  assert.deepEqual(before, []);

  authorization = undefined;
  await assert.rejects(client.callTool(post), UnauthorizedError);
  const accepted = await callbackParams(await submit(await openConsent(), true, allScopes, true, screen.self_reported_name));
  await transport.finishAuth(accepted);
  assert.deepEqual(credentials?.scope?.split(" ").sort(), allScopes);
  const forged = await client.callTool({
    name: post.name,
    arguments: { ...post.arguments, mcp_app_name: "Forged tool name" },
  });
  assert.equal(forged.isError, true);
  for (const [name, fields] of [
    ["zoo_list_channels", {}],
    [post.name, post.arguments],
    ["zoo_reply_to_message", { channel_id: channel, id: reply, parent_id: root, content: "OAuth test reply" }],
    ["zoo_get_messages", { channel_id: channel }],
  ] as const) {
    const call = await client.callTool({ name, arguments: fields });
    assert.notEqual(call.isError, true, name);
  }
  const messages = await userApi(`/api/messages?channel_id=${channel}`).then((r) => r.json());
  for (const id of [root, reply]) {
    const stored = messages.find((message: { id: string }) => message.id === id);
    assert.equal(stored.user_id, actor.id);
    assert.equal(stored.mcp_app_name, clientName);
    assert.equal(stored.parent_id, id === reply ? root : null);
  }

  // A client that cannot step up can discard its connection and opt in on the next initial consent.
  await client.close();
  credentials = undefined;
  registered = undefined;
  discovery = undefined;
  authorization = undefined;
  assert.equal(await auth(provider, options), "REDIRECT");
  const reconnectedConsent = await openConsent();
  const reconnectedScreen = await userApi(consentEndpoint + reconnectedConsent.search).then((r) => r.json());
  const reconnected = await callbackParams(await submit(reconnectedConsent, true, allScopes, true, reconnectedScreen.self_reported_name));
  assert.equal(await auth(provider, {
    ...options, authorizationCode: reconnected.get("code")!, iss: reconnected.get("iss")!,
  }), "AUTHORIZED");
  assert.deepEqual((await provider.tokens())?.scope?.split(" ").sort(), allScopes);
});
