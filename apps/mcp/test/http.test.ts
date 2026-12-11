import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as makeRequest, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { Client, extractWWWAuthenticateParams, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHttpServer, PUBLIC_ORIGIN, ZOO_BACKEND } from "../src/http.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reader = `zoo_mcp_at_${"a".repeat(64)}`;
const writer = `zoo_mcp_at_${"b".repeat(64)}`;
const delegated = `zoo_at_${"c".repeat(64)}`;
const unknown = `zoo_mcp_at_${"d".repeat(64)}`;
const channelA = uuid(1);
const mixedCaseId = "00000000-0000-4000-8000-00000000000B";
const channelB = `URN:UUID:${mixedCaseId}`;
const parent = uuid(3);
const threadRoot = uuid(5);
const installA = uuid(51);
const installB = uuid(52);
const base = "/api/apps/v1";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}

async function setup(t: TestContext) {
  const requests: { path: string; token: string; origin?: string; forwarded?: string }[] = [];
  const posts: unknown[] = [];
  const blockedTokens = new Set<string>();
  let authError = 0;
  const mockBackend = (privateWriter: boolean) => createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    requests.push({
      path: url.pathname,
      token,
      origin: request.headers.origin,
      forwarded: request.headers["x-forwarded-host"] as string | undefined,
    });
    const send = (status: number, value: unknown, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(value));
    };
    const details = { error: `private upstream details ${token}` };
    if (privateWriter !== (url.pathname === `${base}/messages` && request.method === "POST")) {
      return send(404, details);
    }
    if (blockedTokens.has(token) || ![reader, writer, delegated].includes(token)) return send(401, details);
    const readOnly = token === reader;
    const channel = readOnly ? channelA : channelB;
    if (url.pathname === `${base}/auth`) {
      if (authError === -1) return; // Simulate a backend that never answers.
      if (authError) return send(authError, details);
      return send(200, {
        client_id: readOnly ? installA : installB,
        scopes: readOnly ? ["channels:read", "messages:read"] : ["channels:read", "messages:read", "messages:write"],
      });
    }
    if (url.pathname === `${base}/messages` && request.method === "POST") {
      if (readOnly) return send(403, details);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const post = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (post.channel_id !== channel) return send(404, details);
      posts.push(post);
      return send(200, { data: { ...post, parent_id: post.parent_id ? threadRoot : null }, txid: null });
    }
    if (url.pathname === `${base}/shapes/messages` && url.searchParams.get("channel_id") !== channel) {
      return send(404, details);
    }
    const position = { "electric-handle": channel, "electric-offset": "1_0" };
    switch (url.pathname) {
      case `${base}/shapes/channels`:
      case `${base}/shapes/messages`: {
        if (url.searchParams.get("offset") === "now") return send(200, [], position);
        assert.equal(url.searchParams.get("handle"), channel);
        const value = url.pathname.endsWith("/channels")
          ? { id: channel, is_private: "f", is_dm: readOnly ? "f" : "t", archive_at: null, encrypted: "f", deleted_at: null, channel_name: channel }
          : { id: parent, channel_id: channel, user_id: uuid(4), parent_id: null, created_at: "2026-12-10 12:00:00", deleted_at: null, content: token };
        return send(200, { data: [{ value, headers: { operation: "insert" } }] }, position);
      }
      default: return send(500, details);
    }
  });
  const backend = await listen(t, mockBackend(false));
  const postUrl = await listen(t, mockBackend(true));
  const local = await listen(t, createHttpServer({ baseUrl: backend, postUrl, origin: PUBLIC_ORIGIN }));
  // Native fetch supplies its own Host. A loopback proxy sends the public Host
  // downstream just as Traefik does, and streams the MCP response back.
  const edge = await listen(t, createServer((request, response) => {
    const upstream = makeRequest(`${local}${request.url}`, {
      method: request.method,
      headers: { ...request.headers, host: "api.zli.chat" },
    }, (body) => {
      response.writeHead(body.statusCode!, body.headers);
      body.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  }));
  const localFetch: typeof fetch = (input, init) => fetch(String(input).replace(local, edge), init);
  const makeClient = async (token: string, mode: "legacy" | "auto") => {
    const client = new Client({ name: "zoo-http-test", version: "0.1.0" }, { versionNegotiation: { mode } });
    t.after(() => client.close());
    const transport = new StreamableHTTPClientTransport(new URL(`${local}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${token}`,
          "x-forwarded-host": "untrusted.invalid",
        },
      },
      fetch: localFetch,
    });
    await client.connect(transport);
    return client;
  };
  return {
    local, localFetch, requests, posts, blockedTokens, makeClient,
    setAuthError: (status: number) => { authError = status; },
  };
}

const body = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
});
const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };

test("HTTP streams legacy POST replies and supports modern clients with isolated credentials", async (t) => {
  const { local, localFetch, requests, posts, blockedTokens, makeClient } = await setup(t);
  const stream = await localFetch(`${local}/mcp`, {
    method: "POST", body, headers: { ...headers, authorization: `Bearer ${reader}`, origin: PUBLIC_ORIGIN },
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type")!, /^text\/event-stream/);
  assert.equal(stream.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(stream.headers.get("mcp-session-id"), null);
  assert.equal(stream.headers.get("access-control-allow-origin"), null);
  assert.match(await stream.text(), /"name":"zoo2"/);

  const [a, b] = await Promise.all([makeClient(reader, "legacy"), makeClient(writer, "auto")]);
  assert.equal(a.getProtocolEra(), "legacy");
  assert.equal(b.getProtocolEra(), "modern");
  const { tools } = await b.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "zoo_get_messages", "zoo_list_channels", "zoo_post_message", "zoo_reply_to_message",
  ]);
  for (const tool of tools) {
    const field = tool.name === "zoo_list_channels" ? "after" : "channel_id";
    const property = tool.inputSchema.properties?.[field] as { pattern?: string } | undefined;
    assert.ok(property?.pattern, `${tool.name}.${field} should publish a UUID pattern`);
    const pattern = new RegExp(property.pattern);
    for (const existingId of [mixedCaseId, mixedCaseId.replaceAll("-", ""), `{${mixedCaseId}}`, channelB]) {
      assert.match(existingId, pattern, `${tool.name}.${field}`);
    }
  }

  const [channelsA, channelsB] = await Promise.all([
    a.callTool({ name: "zoo_list_channels", arguments: {} }),
    b.callTool({ name: "zoo_list_channels", arguments: {} }),
  ]);
  assert.match(JSON.stringify(channelsA), new RegExp(channelA));
  assert.doesNotMatch(JSON.stringify(channelsA), new RegExp(channelB));
  assert.match(JSON.stringify(channelsB), new RegExp(channelB));
  assert.doesNotMatch(JSON.stringify(channelsB), new RegExp(channelA));
  const denied = await a.callTool({ name: "zoo_get_messages", arguments: { channel_id: channelB } });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /404/);
  const read = await b.callTool({ name: "zoo_get_messages", arguments: { channel_id: channelB } });
  assert.match(JSON.stringify(read), /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(read), /zoo_mcp_at_/);

  const post = { id: uuid(10), channel_id: channelB, content: "local mock" };
  const reply = { ...post, id: uuid(11), parent_id: parent };
  await assert.rejects(a.callTool({ name: "zoo_post_message", arguments: post }), /scope|403/i);
  for (const args of [{ ...post, user_id: parent }, { ...post, content: " " }, { ...post, content: writer }]) {
    const result = await b.callTool({ name: "zoo_post_message", arguments: args });
    assert.equal(result.isError, true);
  }
  for (const [name, args] of [["zoo_post_message", post], ["zoo_reply_to_message", reply]] as const) {
    const result = await b.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result), new RegExp(args.id));
    if (name === "zoo_reply_to_message") {
      assert.match(JSON.stringify(result), new RegExp(threadRoot));
      assert.doesNotMatch(JSON.stringify(result), new RegExp(parent));
    }
  }
  assert.deepEqual(posts, [post, reply]);
  assert.ok(requests.every(({ path, origin, forwarded }) => path.startsWith(base) && !origin && !forwarded));
  assert.ok(requests.filter(({ path, token }) => path === `${base}/auth` && token === writer).length >= 5);
  blockedTokens.add(writer);
  await assert.rejects(b.listTools(), /Invalid or expired MCP token|invalid_token/);
  assert.equal((await a.listTools()).tools.length, 4);
});

test("HTTP gates hosts, paths, Origin, method, session headers, and body size before Zoo", async (t) => {
  const { local, localFetch, requests } = await setup(t);
  const auth = { ...headers, authorization: `Bearer ${reader}` };
  const send = (path: string, extra = {}, requestBody = body) =>
    localFetch(`${local}${path}`, { method: "POST", body: requestBody, headers: { ...auth, ...extra } });
  assert.equal((await fetch(`${local}/healthz`)).status, 200);
  assert.equal((await fetch(`${local}/mcp`, { method: "POST", body, headers: auth })).status, 404);
  for (const path of ["/api/apps/v1/auth", "/api", "/mcp/", "/mcp/sessions", "/.well-known/other"]) {
    assert.equal((await send(path)).status, 404, path);
  }
  for (const origin of ["https://untrusted.invalid", "http://api.zli.chat", "https://api.zli.chat:444", "null"]) {
    assert.equal((await send("/mcp", { origin })).status, 403);
  }
  for (const method of ["GET", "DELETE", "OPTIONS"]) {
    const response = await localFetch(`${local}/mcp`, { method, headers: auth });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
  assert.equal((await send("/mcp", { "mcp-session-id": "fake" })).status, 400);
  assert.equal((await send("/mcp", {}, " ".repeat(129 * 1024))).status, 413);
  assert.deepEqual(requests, []);
  assert.equal(ZOO_BACKEND, "http://backend-mcp.zoo2.svc.cluster.local:9465");
});

test("HTTP challenges request credentials and suppresses upstream auth error bodies", async (t) => {
  const { local, localFetch, requests, setAuthError } = await setup(t);
  const send = (token?: string) => localFetch(`${local}/mcp`, {
    method: "POST", body,
    headers: token === undefined ? headers : { ...headers, authorization: token },
  });
  for (const token of [undefined, "Basic abc", `Bearer ${reader}, Bearer ${writer}`]) {
    const response = await send(token);
    assert.equal(response.status, 401);
    const challenge = extractWWWAuthenticateParams(response);
    assert.equal(challenge.resourceMetadataUrl?.href, `${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(challenge.scope, undefined);
  }
  assert.equal(requests.length, 0);
  const invalid = await send(`Bearer ${unknown}`);
  assert.equal(invalid.status, 401);
  assert.match(invalid.headers.get("www-authenticate") ?? "", /invalid_token/);
  assert.doesNotMatch(await invalid.text(), /zoo_at_|private upstream details/);
  assert.equal((await send(`Bearer ${delegated}`)).status, 401);
  setAuthError(429);
  const limited = await send(`Bearer ${reader}`);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  setAuthError(500);
  assert.equal((await send(`Bearer ${writer}`)).status, 502);
  assert.deepEqual(requests.map(({ path }) => path), Array(3).fill(`${base}/auth`));
});

test("HTTP authentication stops at the request deadline", { timeout: 20_000 }, async (t) => {
  const { local, localFetch, requests, setAuthError } = await setup(t);
  setAuthError(-1);
  const response = await localFetch(`${local}/mcp`, {
    method: "POST", body,
    headers: { ...headers, authorization: `Bearer ${reader}` },
  });
  assert.equal(response.status, 504);
  assert.deepEqual(requests.map(({ path }) => path), [`${base}/auth`]);
});
