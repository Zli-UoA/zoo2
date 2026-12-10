import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createZoo } from "../src/zoo.ts";

const entrypoint = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const READ_TOKEN = `zoo_at_${"a".repeat(64)}`;
const WRITE_TOKEN = `zoo_at_${"b".repeat(64)}`;
const DELEGATED_TOKEN = `zoo_at_${"c".repeat(64)}`;
const EXPIRED_TOKEN = `zoo_at_${"d".repeat(64)}`;
const channel = uuid(1);
const otherChannel = uuid(2);
const encryptedChannel = uuid(3);
const archivedChannel = uuid(4);
const message = uuid(11);
const olderMessage = uuid(10);
const previousDayMessage = uuid(9);
const date = "2026-12-10 10:00:00.000";
const previousDay = "2026-12-09 10:00:00.000";
const base = "/api/apps/v1";
const shapePosition = { "electric-handle": "mock-handle", "electric-offset": "1_0" };

type Post = { id: string; channel_id: string; content: string; parent_id?: string };
type RequestLog = { method: string; path: string; query: URLSearchParams };

async function readPost(request: IncomingMessage): Promise<Post> {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Post;
}

async function mockZoo(t: TestContext) {
  const requests: RequestLog[] = [];
  const posts = new Map<string, Post>();
  const behavior = { nextSnapshot: "normal", holdAuth: false };
  const authStarted = Promise.withResolvers<void>();
  const finishAuth = Promise.withResolvers<void>();
  const slowSnapshot = Promise.withResolvers<void>();
  const slowSnapshotClosed = Promise.withResolvers<void>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const query = url.searchParams;
    const token = request.headers.authorization?.slice("Bearer ".length);
    const send = (status: number, payload: unknown, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(payload));
    };
    requests.push({ method: request.method!, path: url.pathname, query });
    const reject = (status: number) => send(status, { error: `private upstream detail ${token}` });

    if (token === EXPIRED_TOKEN) return reject(401);
    if (![READ_TOKEN, WRITE_TOKEN, DELEGATED_TOKEN].includes(token ?? "")) return reject(401);
    if (url.pathname === `${base}/auth` && request.method === "GET") {
      if (behavior.holdAuth) {
        authStarted.resolve();
        await finishAuth.promise;
      }
      return send(200, {
        delegated: token === DELEGATED_TOKEN,
        installation_id: uuid(100),
        scopes: token === WRITE_TOKEN ? ["messages:write"] : ["channels:read", "messages:read"],
        ignored: token,
      });
    }
    if (url.pathname === `${base}/messages` && request.method === "POST") {
      if (token !== WRITE_TOKEN) return reject(403);
      const post = await readPost(request);
      if (post.channel_id === encryptedChannel) return reject(403);
      if (post.channel_id !== channel || (post.parent_id && post.parent_id !== message)) return reject(404);
      const previous = posts.get(post.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(post)) return reject(409);
      posts.set(post.id, post);
      return send(200, { data: { ...post, parent_id: post.parent_id ? olderMessage : null, ignored: token }, txid: "42" });
    }

    const path = url.pathname;
    if (request.method !== "GET" || ![`${base}/shapes/channels`, `${base}/shapes/messages`].includes(path)) {
      return reject(404);
    }
    if (token !== READ_TOKEN) return reject(403);
    const channels = path.endsWith("/channels");
    if (!channels && query.get("channel_id") === encryptedChannel) return reject(403);
    if (!channels && ![channel, archivedChannel].includes(query.get("channel_id") ?? "")) return reject(404);
    if (query.get("offset") === "now") {
      return send(200, [{ headers: { control: "up-to-date" } }], shapePosition);
    }
    switch (behavior.nextSnapshot) {
      case "stale handle": return reject(409);
      case "rate limit": return reject(429);
      case "upstream error": return reject(500);
      case "redirect": return send(302, {}, { location: "/unexpected-target" });
      case "wrong handle": return send(200, { data: [] }, { "electric-handle": "different" });
      case "malformed": return send(200, { data: [{ value: token }] }, shapePosition);
      case "oversized": {
        response.writeHead(200, { ...shapePosition, "content-type": "application/json" });
        response.write('{"data":"');
        response.end("x".repeat(2 * 1024 * 1024) + '"}');
        return;
      }
      case "wait": {
        // Hold the response until the client cancels.
        response.once("close", slowSnapshotClosed.resolve);
        slowSnapshot.resolve();
        return;
      }
    }
    const events = (rows: object[]) => rows.map((value) => ({ headers: { operation: "insert" }, value }));
    const params = JSON.parse(query.get("subset__params") ?? "{}") as Record<string, string>;
    const channelRows = [channel, archivedChannel].map((id) => ({
      id, channel_name: id === channel ? "general" : "archive",
      is_private: "t", is_dm: "f", archive_at: id === channel ? null : date,
      deleted_at: null, encrypted: "f", ignored: token,
    })).filter(({ id }) => !params["1"] || id > params["1"]);
    const messageRows = [message, olderMessage, previousDayMessage].map((id) => ({
      id, channel_id: behavior.nextSnapshot === "wrong channel" ? otherChannel : channel,
      user_id: uuid(5), created_at: id === previousDayMessage ? previousDay : date,
      parent_id: id === message ? olderMessage : null, deleted_at: null,
      content: id === message ? `prefix ${token} ${"x".repeat(3_000)}` : "older", metadata: token,
    })).filter(({ id, created_at }) => {
      if (!params["1"]) return true;
      return params["2"] ? created_at === params["1"] && id < params["2"] : created_at < params["1"];
    });
    const rows = channels ? channelRows : query.get("channel_id") === archivedChannel ? [] : messageRows;
    const data = events(behavior.nextSnapshot === "too many rows"
      ? [...rows, ...rows]
      : rows.slice(0, Number(query.get("subset__limit"))));
    send(200, { data, metadata: { xmin: "1", xmax: "2", database_lsn: "1", xip_list: [] } }, shapePosition);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`, requests, posts, behavior,
    slowSnapshot: slowSnapshot.promise, slowSnapshotClosed: slowSnapshotClosed.promise,
    authStarted: authStarted.promise, finishAuth: finishAuth.resolve,
  };
}

async function connect(t: TestContext, url: string, token: string, mode: "legacy" | "auto" = "legacy") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint],
    env: { ZOO_URL: url, ZOO_ACCESS_TOKEN: token },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const client = new Client({ name: "zoo-mcp-test", version: "0.1.0" }, { versionNegotiation: { mode } });
  t.after(async () => {
    await client.close();
    assert.equal(stderr, "");
  });
  await client.connect(transport);
  return client;
}

function resultText(result: CallToolResult) {
  const content = result.content[0];
  assert.equal(content.type, "text");
  return content.text;
}

function checkedError(result: CallToolResult, expected: RegExp) {
  assert.equal(result.isError, true);
  const text = resultText(result);
  assert.match(text, expected);
  assert.doesNotMatch(text, /zoo_at_|private upstream detail/);
}

test("legacy stdio handshake and tools/list require no Zoo connection", async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, READ_TOKEN);
  assert.equal(client.getProtocolEra(), "legacy");
  assert.equal(client.getServerVersion()?.name, "zoo2");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "zoo_get_messages", "zoo_list_channels", "zoo_post_message", "zoo_reply_to_message",
  ]);
  for (const tool of tools) {
    const readOnly = ["zoo_get_messages", "zoo_list_channels"].includes(tool.name);
    assert.equal(tool.annotations?.readOnlyHint, readOnly);
    assert.equal(tool.annotations?.openWorldHint, true);
    if (!readOnly) {
      assert.equal(tool.annotations?.destructiveHint, false);
      assert.equal(tool.annotations?.idempotentHint, true);
    }
  }
  assert.deepEqual(zoo.requests, []);
});

test("read-only token pages channels and messages over current stdio", async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, READ_TOKEN, "auto");
  assert.equal(client.getProtocolEra(), "modern");
  const channels = await client.callTool({ name: "zoo_list_channels", arguments: { limit: 1 } });
  assert.deepEqual(JSON.parse(resultText(channels)), {
    entries: [{ id: channel, channel_name: "general", is_dm: false, is_private: true, archived: false }],
    next_cursor: channel,
  });
  const next = await client.callTool({ name: "zoo_list_channels", arguments: { limit: 1, after: channel } });
  assert.deepEqual(JSON.parse(resultText(next)), {
    entries: [{ id: archivedChannel, channel_name: "archive", is_dm: false, is_private: true, archived: true }],
    next_cursor: null,
  });

  const messages = await client.callTool({ name: "zoo_get_messages", arguments: { channel_id: channel, limit: 1 } });
  const body = JSON.parse(resultText(messages));
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0].content.length, 2048);
  assert.equal(body.entries[0].content_truncated, true);
  assert.equal(body.entries[0].parent_id, olderMessage);
  assert.equal(body.entries[0].channel_id, channel);
  assert.doesNotMatch(resultText(messages), /zoo_at_|metadata/);
  assert.deepEqual(body.next_cursor, { id: message, created_at: date });
  const older = await client.callTool({ name: "zoo_get_messages", arguments: {
    channel_id: channel, before: body.next_cursor, limit: 50,
  } });
  assert.deepEqual(JSON.parse(resultText(older)).entries.map(({ id }: { id: string }) => id), [
    olderMessage, previousDayMessage,
  ]);
  assert.equal(JSON.parse(resultText(older)).next_cursor, null);
  const empty = await client.callTool({ name: "zoo_get_messages", arguments: { channel_id: archivedChannel } });
  assert.deepEqual(JSON.parse(resultText(empty)), { entries: [], next_cursor: null });

  assert.equal(zoo.requests.filter(({ path }) => path === `${base}/auth`).length, 1);
  const snapshots = zoo.requests.filter(({ query }) => query.has("subset__limit"));
  assert.equal(snapshots.length, 6);
  assert.equal(zoo.requests.filter(({ query }) => query.get("offset") === "now").length, 5);
  assert.ok(zoo.requests.every(({ query }) => !query.has("live") && !query.has("live_sse")));
  assert.equal(snapshots[2].query.get("subset__limit"), "2");
  assert.equal(snapshots[3].query.get("subset__limit"), "51");
  assert.equal(snapshots[3].query.get("subset__order_by"), "created_at DESC, id DESC");
  assert.equal(snapshots[3].query.get("subset__where"), "deleted_at IS NULL AND created_at = $1 AND id < $2");
  assert.deepEqual(JSON.parse(snapshots[3].query.get("subset__params")!), { "1": date, "2": message });
  assert.equal(snapshots[4].query.get("subset__where"), "deleted_at IS NULL AND created_at < $1");
  assert.deepEqual(JSON.parse(snapshots[4].query.get("subset__params")!), { "1": date });
  assert.equal(snapshots[4].query.get("subset__limit"), "50");

  const requestCount = zoo.requests.length;
  const sameTime = await client.callTool({ name: "zoo_get_messages", arguments: {
    channel_id: channel, before: { id: uuid(30), created_at: date }, limit: 1,
  } });
  assert.equal(JSON.parse(resultText(sameTime)).entries[0].id, message);
  const sameTimeRequests = zoo.requests.slice(requestCount).filter(({ query }) => query.has("subset__limit"));
  assert.equal(sameTimeRequests.length, 1);
  assert.equal(sameTimeRequests[0].query.get("subset__limit"), "2");

  checkedError(await client.callTool({ name: "zoo_post_message", arguments: {
    channel_id: channel, id: uuid(20), content: "mock post",
  } }), /403/);
  assert.equal(zoo.posts.size, 0);
});

test("write tools keep explicit destinations and reuse the provided idempotency key", async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, WRITE_TOKEN);
  const post = { channel_id: channel, id: uuid(20), content: "mock post" };
  const call = (name: string, args: Record<string, string>) => client.callTool({ name, arguments: args });
  const first = await call("zoo_post_message", post);
  assert.deepEqual(JSON.parse(resultText(first)), { id: post.id, channel_id: channel, parent_id: null });
  const retry = await call("zoo_post_message", post);
  assert.equal(resultText(retry), resultText(first));
  checkedError(await call("zoo_post_message", { ...post, content: "different" }), /409/);
  const reply = { ...post, id: uuid(21), parent_id: message };
  assert.deepEqual(JSON.parse(resultText(await call("zoo_reply_to_message", reply))), {
    id: reply.id, channel_id: channel, parent_id: olderMessage,
  });
  checkedError(await call("zoo_reply_to_message", { ...reply, id: uuid(22), parent_id: uuid(99) }), /404/);
  checkedError(await call("zoo_post_message", { ...post, channel_id: encryptedChannel }), /403/);
  checkedError(await call("zoo_post_message", { ...post, channel_id: archivedChannel }), /404/);
  checkedError(await call("zoo_post_message", { ...post, channel_id: otherChannel }), /404/);
  assert.deepEqual([...zoo.posts.values()], [post, reply]);
  assert.ok(zoo.requests.every(({ method, path }) =>
    (method === "GET" && path === `${base}/auth`) || (method === "POST" && path === `${base}/messages`)));
  checkedError(await call("zoo_list_channels", {}), /403/);
  checkedError(await call("zoo_get_messages", { channel_id: channel }), /403/);
});

test("rejects malformed inputs before contacting Zoo", async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, WRITE_TOKEN);
  const post = { channel_id: channel, id: uuid(20), content: "mock post" };
  for (const [name, args] of [
    ["zoo_get_messages", { channel_id: "../users", limit: 10 }],
    ["zoo_get_messages", { channel_id: channel, limit: 51 }],
    ["zoo_get_messages", { channel_id: channel, before: { created_at: "NOW();", id: message } }],
    ["zoo_list_channels", { after: `${channel}\n` }],
    ["zoo_post_message", { ...post, content: "  " }],
    ["zoo_post_message", { ...post, content: "x".repeat(8_193) }],
    ["zoo_post_message", { ...post, broadcast: true }],
    ["zoo_post_message", { ...post, parent_id: message }],
    ["zoo_reply_to_message", post],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
  }
  checkedError(await client.callTool({ name: "zoo_post_message", arguments: { ...post, content: WRITE_TOKEN } }), /contains the App token/);
  assert.deepEqual(zoo.requests, []);
});

test("access boundaries and malformed upstream responses return safe tool errors", async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, READ_TOKEN);
  const get = (channel_id: string) => client.callTool({ name: "zoo_get_messages", arguments: { channel_id, limit: 1 } });
  checkedError(await get(otherChannel), /404/);
  checkedError(await get(encryptedChannel), /403/);
  for (const [behavior, error] of [
    ["upstream error", /500/],
    ["rate limit", /429/],
    ["redirect", /Could not complete/],
    ["stale handle", /reset the Shape \(409\)/],
    ["wrong handle", /changed the Shape position/],
    ["malformed", /Unexpected Zoo response/],
    ["oversized", /2 MiB/],
    ["too many rows", /Unexpected Zoo response/],
    ["wrong channel", /outside the requested channel/],
  ] as const) {
    zoo.behavior.nextSnapshot = behavior;
    checkedError(await get(channel), error);
  }
  assert.ok(zoo.requests.every(({ path }) => path !== "/unexpected-target"));
});

test("expired and delegated tokens cannot access Shapes or refresh", async (t) => {
  const zoo = await mockZoo(t);
  for (const [token, error] of [[EXPIRED_TOKEN, /401/], [DELEGATED_TOKEN, /403/]] as const) {
    const client = await connect(t, zoo.url, token);
    checkedError(await client.callTool({ name: "zoo_list_channels", arguments: {} }), error);
  }
  assert.deepEqual(zoo.requests.map(({ path }) => path), [`${base}/auth`, `${base}/auth`]);
});

test("a stdio call can stop waiting for initial authentication without aborting other calls", { timeout: 5_000 }, async (t) => {
  const zoo = await mockZoo(t);
  zoo.behavior.holdAuth = true;
  const client = createZoo({ baseUrl: zoo.url, accessToken: READ_TOKEN });
  const cancelled = new AbortController();
  const waiting = new AbortController();
  const first = client.channels(1, undefined, cancelled.signal);
  const rejected = assert.rejects(first, { name: "AbortError" });
  await zoo.authStarted;
  const second = client.channels(1, undefined, waiting.signal);
  cancelled.abort();
  await rejected;
  zoo.finishAuth();
  assert.equal((await second).entries.length, 1);
  assert.equal(zoo.requests.filter(({ path }) => path === `${base}/auth`).length, 1);
});

test("MCP cancellation closes a pending Shape request and allows a fresh read", { timeout: 5_000 }, async (t) => {
  const zoo = await mockZoo(t);
  const client = await connect(t, zoo.url, READ_TOKEN);
  const args = { name: "zoo_get_messages", arguments: { channel_id: channel } };
  const controller = new AbortController();
  zoo.behavior.nextSnapshot = "wait";
  const pending = client.callTool(args, { signal: controller.signal });
  await zoo.slowSnapshot;
  const rejected = assert.rejects(pending);
  controller.abort();
  await rejected;
  await zoo.slowSnapshotClosed;
  zoo.behavior.nextSnapshot = "normal";
  const result = await client.callTool(args);
  assert.equal(JSON.parse(resultText(result)).entries.length, 3);
  assert.equal(zoo.requests.filter(({ path }) => path === `${base}/auth`).length, 1);
});

test("startup diagnostics stay on stderr and hide invalid configuration values", () => {
  for (const env of [
    { ZOO_URL: "https://zoo.example/", ZOO_ACCESS_TOKEN: "crossed-wires-secret" },
    { ZOO_URL: "http://zoo.example/", ZOO_ACCESS_TOKEN: READ_TOKEN },
    { ZOO_URL: `https://account:${READ_TOKEN}@zoo.example/`, ZOO_ACCESS_TOKEN: READ_TOKEN },
  ]) {
    const result = spawnSync(process.execPath, [entrypoint], { env, encoding: "utf8", timeout: 5_000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /ZOO_(URL|ACCESS_TOKEN)/);
    assert.doesNotMatch(result.stderr, /zoo_at_|crossed-wires-secret/);
  }
});
