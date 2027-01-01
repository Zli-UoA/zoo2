import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
