import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { decodeNotificationKeywordsResponse, encodeAddNotificationKeyword, encodeGetNotificationKeywordsRequest, encodeRemoveNotificationKeyword, encodeSetNotificationKeywordDelivery } from "../src/rpc";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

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
  const app = await open("../App.tsx", {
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
  const app = await open("../App.tsx", {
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
    // 前面復帰で Shape を張り直すと、中断した要求の待ち手が残る。新しい要求も同じ応答を受け取る。
    const waiters = liveWaiters.splice(0);
    for (const waiter of waiters) waiter(response);
    if (waiters.length === 0) queuedLive.push(response);
  };
  const liveResponse = () =>
    queuedLive.length > 0
      ? queuedLive.shift()
      : new Promise((resolve) => liveWaiters.push(resolve));
  const app = await open("../App.tsx", {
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
