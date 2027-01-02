import { expect, open, test } from "nsh/test";
import { cacheStorageKey } from "../src/session/contract";
import { type StubRequest, baseRoutes, channelShape, insert, routesWithoutPostMessages, shapeResponse } from "./harness";

function savedCache(storage: Record<string, string | undefined>): Record<string, unknown> {
  const key = Object.keys(storage).find((entry) => entry.startsWith("zoo.nsh.cache.v2:"));
  if (!key) throw new Error("cache was not saved");
  return JSON.parse(storage[key] ?? "null") as Record<string, unknown>;
}

test("caches channels, messages and drafts, and restores them offline", async () => {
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
  await app.type("id:composer", "unsent draft");
  await app.wait(600);
  const storage = app.storage();
  const saved = savedCache(storage);
  expect(saved.userId).toBe("u1");
  expect(saved.activeChannelId).toBe("c1");
  const drafts = saved.drafts as Record<string, string>;
  expect(drafts.c1).toBe("unsent draft");
  const cachedMessages = (saved.messagesByChannel as Record<string, unknown[]>).c1;
  expect(cachedMessages.length).toBeGreaterThan(0);
  app.dispose();

  const offline = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
  const saved = savedCache(app.storage());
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
  const reopened = await open("../App.tsx", {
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
    const cache = savedCache(reopened.storage());
    const list = cache.pendingSends as Record<string, unknown>[];
    return list.length === 1 && list[0].status === "failed";
  });

  await reopened.press(`id:pending-restore-${pendingId}`);
  await reopened.waitFor(`id:message-${pendingId}`, { state: "gone" });
  await reopened.waitFor("text:general");
  expect(reopened.value("id:composer")).toBe("pending hello");
  const recovered = savedCache(reopened.storage());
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
    const cache = savedCache(reopened.storage());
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
  const app = await open("../App.tsx", {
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
    const cache = savedCache(app.storage());
    return (cache.pendingSends as unknown[]).length === 0;
  });
  app.dispose();

  let sentBody: Record<string, unknown> | null = null;
  const edited = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
    const stored = savedCache(app.storage());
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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: baseRoutes(),
  });
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:stale cached message")).toBe(false);
});


test("does not restore another user's cached data", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const cache = {
    version: 1,
    userId: "u2",
    me: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: false, is_guest: false },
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
    memberships: { "c1:u2": true },
    messagesByChannel: {
      c1: [
        {
          id: "u2-secret",
          channel_id: "c1",
          user_id: "u2",
          content: "private from u2",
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
    drafts: { c1: "u2 private draft" },
    savedAt: Date.now(),
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:private from u2")).toBe(false);
  expect(app.value("id:composer")).not.toBe("u2 private draft");
});

async function keepsCachedStateAfterTransientRefresh(
  status: number,
  body: Record<string, unknown>,
) {
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: "client-1",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    userId: "u1",
    tokens: {
      access_token: "expired-access",
      refresh_token: "refresh-1",
      expires_at: 1,
      token_type: "Bearer",
    },
  };
  const auth = JSON.stringify(oidc);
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
      {
        id: "dm1",
        channel_name: "dm:u1:u2",
        description: null,
        is_private: true,
        is_dm: true,
        encrypted: false,
        membership_epoch: 1,
        archive_at: null,
        deleted_at: null,
        created_at: null,
      },
    ],
    users: [],
    memberships: { "c1:u1": true, "dm1:u1": true, "dm1:u2": true },
    messagesByChannel: {
      c1: [
        {
          id: "offline-message",
          channel_id: "c1",
          user_id: "u2",
          content: "offline cached message",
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
    drafts: { c1: "unsent offline draft", dm1: "kept dm draft" },
    pendingSends: [
      {
        id: "offline-pending",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "offline pending send",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  let refreshCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    width: 1080,
    height: 800,
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.login": JSON.stringify({
        mode: "oidc",
        oidc: {
          apiBaseUrl: "https://zoo.test",
          issuer: "https://account.zli.works/api/auth",
          clientId: "client-1",
          resource: "https://zoo.test/api",
          scope: "openid profile offline_access",
          reauthRedirectUri: "",
        },
        dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
      }),
      [cacheStorageKey(oidc as never, "u1")]: JSON.stringify(cache),
    },
    network: baseRoutes({
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: "https://account.zli.works/api/auth",
          token_endpoint: "https://account.zli.works/api/auth/token",
          device_authorization_endpoint: "https://account.zli.works/api/auth/device",
        },
      },
      "POST https://account.zli.works/api/auth/device": {
        body: {
          device_code: "relogin-device",
          user_code: "WXYZ-1234",
          verification_uri: "https://account.zli.works/device",
          expires_in: 600,
          interval: 0,
        },
      },
      "POST https://account.zli.works/api/auth/token": (request: StubRequest) => {
        const form = new URLSearchParams(request.body ?? "");
        if (form.get("grant_type") === "refresh_token") {
          refreshCalls += 1;
          return { status, body };
        }
        return {
          body: {
            access_token: "relogin-access",
            refresh_token: "relogin-refresh",
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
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
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
            insert("dm1:u2", { channel_id: "dm1", user_id: "u2" }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u2", { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: "f", is_guest: "f" }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/messages/forwards/resolve": {
        status: 200,
        body: {
          data: {
            items: {
              "offline-pending": { status: "unavailable" },
            },
          },
        },
      },
    }),
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.waitFor(
    "text:Your session expired. Please sign in again. Drafts or pending sends in direct messages or encrypted channels are kept only until the app restarts.",
  );
  const stored = app.storage();
  expect(stored["zoo.nsh.auth"]).toBeUndefined();
  const saved = savedCache(stored);
  expect((saved.drafts as Record<string, string>).c1).toBe("unsent offline draft");
  expect(
    (saved.pendingSends as Record<string, unknown>[]).some(
      (item) => item.id === "offline-pending",
    ),
  ).toBe(true);
  expect(refreshCalls).toBeGreaterThanOrEqual(1);

  await app.press("id:oidc-device-sign-in");
  await app.waitFor("text:general");
  await app.waitFor("id:pending-restore-offline-pending");
  expect(app.shows("text:offline pending send")).toBe(true);
  expect(app.value("id:composer")).toBe("unsent offline draft");
  await app.press("id:channel-dm1");
  await app.waitFor("id:channel-dm1");
  expect(app.value("id:composer")).toBe("kept dm draft");
  const relogged = app.storage();
  expect(relogged["zoo.nsh.reauth.cache"]).toBeUndefined();
  const nextAuth = JSON.parse(relogged["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  expect(nextAuth.mode).toBe("oidc");
  expect((nextAuth.tokens as Record<string, unknown>).refresh_token).toBe("relogin-refresh");
}

test("redirects to sign in and restores cached drafts and pending sends when token refresh is temporarily unavailable", async () => {
  await keepsCachedStateAfterTransientRefresh(503, {
    error: "temporarily_unavailable",
  });
});

test("redirects to sign in and restores cached drafts and pending sends when token refresh times out with HTTP 408", async () => {
  await keepsCachedStateAfterTransientRefresh(408, { error: "request_timeout" });
});

test("shows sign in after restart with an unknown refresh token and restores cached state on sign in", async () => {
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: "client-1",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    userId: "u1",
    refreshTokenUnknown: true,
    tokens: {
      access_token: "old-access",
      refresh_token: "marked-refresh",
      expires_at: 1,
      token_type: "Bearer",
    },
  };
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
    drafts: { c1: "draft after restart" },
    pendingSends: [
      {
        id: "pending-after-restart",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "pending after restart",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  let refreshCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": JSON.stringify(oidc),
      "zoo.nsh.login": JSON.stringify({
        mode: "oidc",
        oidc: {
          apiBaseUrl: "https://zoo.test",
          issuer: "https://account.zli.works/api/auth",
          clientId: "client-1",
          resource: "https://zoo.test/api",
          scope: "openid profile offline_access",
          reauthRedirectUri: "",
        },
        dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
      }),
      [cacheStorageKey(oidc as never, "u1")]: JSON.stringify(cache),
    },
    network: baseRoutes({
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: "https://account.zli.works/api/auth",
          token_endpoint: "https://account.zli.works/api/auth/token",
          device_authorization_endpoint: "https://account.zli.works/api/auth/device",
        },
      },
      "POST https://account.zli.works/api/auth/device": {
        body: {
          device_code: "restart-device",
          user_code: "WXYZ-1234",
          verification_uri: "https://account.zli.works/device",
          expires_in: 600,
          interval: 0,
        },
      },
      "POST https://account.zli.works/api/auth/token": (request: StubRequest) => {
        const form = new URLSearchParams(request.body ?? "");
        if (form.get("grant_type") === "refresh_token") {
          refreshCalls += 1;
          return { status: 400, body: { error: "invalid_grant" } };
        }
        return {
          body: {
            access_token: "restart-access",
            refresh_token: "restart-refresh",
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "POST https://zoo.test/api/messages/forwards/resolve": {
        status: 200,
        body: { data: { items: { "pending-after-restart": { status: "unavailable" } } } },
      },
    }),
  });
  await app.waitFor("text:Sign in to Zoo");
  await app.waitFor("text:Your session expired. Please sign in again.");
  expect(refreshCalls).toBe(0);
  expect(app.storage()["zoo.nsh.auth"]).toBeUndefined();
  const saved = savedCache(app.storage());
  expect((saved.drafts as Record<string, string>).c1).toBe("draft after restart");

  await app.press("id:oidc-device-sign-in");
  await app.waitFor("text:general");
  await app.waitFor("id:pending-restore-pending-after-restart");
  expect(app.shows("text:pending after restart")).toBe(true);
  expect(app.value("id:composer")).toBe("draft after restart");
});

test("keeps the reauth cache across a restart before the new login is confirmed", async () => {
  const oidc = {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: "client-1",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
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
    drafts: { c1: "draft during relogin" },
    pendingSends: [
      {
        id: "pending-during-relogin",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "pending during relogin",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": JSON.stringify(oidc),
      "zoo.nsh.login": JSON.stringify({
        mode: "oidc",
        oidc: {
          apiBaseUrl: "https://zoo.test",
          issuer: "https://account.zli.works/api/auth",
          clientId: "client-1",
          resource: "https://zoo.test/api",
          scope: "openid profile offline_access",
          reauthRedirectUri: "",
        },
        dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
      }),
      "zoo.nsh.reauth.cache": cacheKey,
      [cacheKey]: JSON.stringify(cache),
    },
    network: baseRoutes({
      "POST https://zoo.test/api/messages/forwards/resolve": {
        status: 200,
        body: {
          data: {
            items: {
              "pending-during-relogin": { status: "unavailable" },
            },
          },
        },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:pending-restore-pending-during-relogin");
  expect(app.shows("text:pending during relogin")).toBe(true);
  expect(app.value("id:composer")).toBe("draft during relogin");
  const stored = app.storage();
  expect(stored["zoo.nsh.reauth.cache"]).toBeUndefined();
  const nextAuth = JSON.parse(stored["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  expect(nextAuth.userId).toBe("u1");
});

test("restores attachment-only pending sends from cache", async () => {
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
        id: "p-att-only",
        channel_id: "c1",
        thread_root_id: null,
        key: "c1",
        text: "",
        created_at: "2026-12-30 01:02:03.000",
        status: "failed",
        attachments: [
          {
            id: "att-only",
            file_name: "only-image.png",
            file_size: 4,
            content_type: "image/png",
          },
        ],
      },
    ],
    recoveredSends: {},
    savedAt: Date.now(),
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth, "zoo.nsh.cache.v1": JSON.stringify(cache) },
    network: {},
  });
  await app.waitFor("text:only-image.png");
  await app.waitFor("id:pending-restore-p-att-only");
  await app.wait(400);
  const stored = savedCache(app.storage());
  const pending = stored.pendingSends as Record<string, unknown>[];
  const entry = pending.find((item) => item.id === "p-att-only") as
    | { text: string; attachments: unknown[] }
    | undefined;
  expect(entry).toBeDefined();
  expect(entry!.text).toBe("");
  expect(entry!.attachments.length).toBe(1);
});

test("keeps a failed send when the next draft is already being typed", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let releaseFailure: (() => void) | null = null;
  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routesWithoutPostMessages({
      "POST https://zoo.test/api/messages": async () => {
        await failureGate;
        return { status: 500, body: { error: "server exploded" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "boom");
  void app.press("text:Send");
  await app.waitUntil(() => app.value("id:composer") === "");
  await app.type("id:composer", "next draft");
  releaseFailure!();
  await app.waitFor("text:server exploded");
  await app.waitUntil(() => {
    try {
      return (savedCache(app.storage()).pendingSends as unknown[]).length === 1;
    } catch {
      return false;
    }
  });
  const saved = savedCache(app.storage());
  const pending = (saved.pendingSends as Record<string, unknown>[])[0];
  expect(pending.text).toBe("boom");
  expect(pending.status).toBe("failed");
  expect(app.value("id:composer")).toBe("next draft");
  const id = String(pending.id);
  await app.waitFor(`id:pending-restore-${id}`);
  await app.press(`id:pending-restore-${id}`);
  await app.waitFor("text:Send the draft you're editing first");
  expect(app.value("id:composer")).toBe("next draft");
});

test("updates unread state from the auto mark-read response", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channel-read-states*": {
        status: 200,
        body: [
          {
            channel_id: "c1",
            has_unread: true,
            last_read_at: null,
            unread_count: 1,
            unread_count_truncated: false,
            first_unread_at: null,
          },
        ],
      },
      "POST https://zoo.test/api/channels/c1/read-state": {
        status: 200,
        body: {
          data: {
            channel_id: "c1",
            has_unread: false,
            last_read_at: "2026-12-30 01:03:00.000",
            unread_count: 0,
            unread_count_truncated: false,
            first_unread_at: null,
          },
          txid: "50",
        },
      },
    }),
  });
  await app.waitFor("id:channel-unread-c1");
  await app.press("text:general");
  await app.waitUntil(() => !app.shows("id:channel-unread-c1"));
});
