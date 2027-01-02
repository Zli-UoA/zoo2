import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

const auth = JSON.stringify({
  mode: "dev",
  apiBaseUrl: "https://zoo.test",
  devUserId: "u1",
});

const stamp = (n: number) =>
  `2026-12-30 00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000`;

const historyRows = Array.from({ length: 60 }, (_, index) => {
  const n = index + 1;
  return {
    id: `m${String(n).padStart(3, "0")}`,
    user_id: "u1",
    channel_id: "c1",
    content: `old message ${String(n).padStart(2, "0")}`,
    // 10 と 11 は同じ時刻にして、id の tie-break を確認する。
    created_at: stamp(n === 10 ? 11 : n),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: null,
  };
});

function historyShape(request: StubRequest) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/shapes/messages") return channelShape(request);
  if (url.searchParams.get("live") === "true") {
    return { status: 204, delay: 60000 };
  }
  const where = url.searchParams.get("subset__where") ?? "";
  const limit = Number(url.searchParams.get("subset__limit") ?? "50");
  let rows = [...historyRows];
  if (where.includes("created_at < $1")) {
    const params = JSON.parse(url.searchParams.get("subset__params") ?? "{}") as Record<string, string>;
    const createdAt = params["1"] ?? "";
    const id = params["2"] ?? "";
    rows = rows.filter(
      (row) => row.created_at < createdAt || (row.created_at === createdAt && row.id < id),
    );
  }
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  return shapeResponse(
    rows.slice(0, limit).map((row) => insert(`public.messages:${row.id}`, row)),
  );
}

test("loads older messages with the active shape connection's subset snapshot", async () => {
  const routes = baseRoutes({
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => historyShape(request),
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routes,
    width: 1080,
    height: 800,
  });
  await app.waitFor("text:general");
  await app.press("id:channel-c1");
  await app.waitFor("text:old message 60");

  const mainSnapshot = app
    .requests()
    .map((request) => new URL(request.url))
    .find(
      (url) =>
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("subset__limit") === "50",
    );
  expect(mainSnapshot?.searchParams.get("subset__where")).toBe(
    "deleted_at IS NULL AND parent_id IS NULL",
  );
  expect(
    app.requests().some((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        (url.searchParams.get("subset__where") ?? "").includes("created_at < $1")
      );
    }),
  ).toBe(false);

  const hasHistoryRequest = () =>
    app.requests().some((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        (url.searchParams.get("subset__where") ?? "").includes("created_at < $1")
      );
    });
  for (let index = 0; index < 20 && !hasHistoryRequest(); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  await app.waitFor("text:old message 10");
  for (let index = 0; index < 20 && !app.shows("text:old message 01"); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  expect(app.shows("text:old message 01")).toBe(true);

  const historyRequests = app
    .requests()
    .map((request) => new URL(request.url))
    .filter(
      (url) =>
        url.pathname === "/api/shapes/messages" &&
        (url.searchParams.get("subset__where") ?? "").includes("created_at < $1"),
    );
  expect(historyRequests).toHaveLength(1);
  const history = historyRequests[0]!;
  expect(history.searchParams.get("subset__where")).toBe(
    "deleted_at IS NULL AND parent_id IS NULL AND created_at <= $1 AND (created_at < $1 OR (created_at = $1 AND id < $2))",
  );
  expect(history.searchParams.get("subset__order_by")).toBe("created_at DESC, id DESC");
  expect(history.searchParams.get("subset__limit")).toBe("51");
  expect(JSON.parse(history.searchParams.get("subset__params") ?? "{}")).toEqual({
    "1": stamp(11),
    "2": "m011",
  });
  // 新しいページのために接続を張り直していない。
  expect(
    app.requests().filter((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("subset__where") === "deleted_at IS NULL AND parent_id IS NULL"
      );
    }),
  ).toHaveLength(1);

  // これ以上古い行が無いので、端まで戻しても追加の取得をしない。
  await app.wait(100);
  expect(
    app.requests().filter((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        (url.searchParams.get("subset__where") ?? "").includes("created_at < $1")
      );
    }),
  ).toHaveLength(1);
});

test("reconnects an active channel's message stream when the app returns from the background", async () => {
  let messageRequests = 0;
  const routes = baseRoutes({
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("live") !== "true"
      ) {
        messageRequests += 1;
        if (messageRequests === 1) {
          return { ...channelShape(request), delay: 60000 };
        }
      }
      return channelShape(request);
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routes,
    width: 1080,
    height: 800,
  });
  await app.waitFor("text:general");
  await app.press("id:channel-c1");
  await app.waitUntil(() => messageRequests >= 1);
  expect(app.shows("text:hello from shape")).toBe(false);

  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitFor("text:hello from shape");
  expect(messageRequests).toBeGreaterThanOrEqual(2);
});

test("drops older rows that live edits or deletes changed while the page was loading", async () => {
  const liveWaiters: ((response: unknown) => void)[] = [];
  let resolveHistory: ((response: unknown) => void) | null = null;
  let historyRequests = 0;
  const routes = baseRoutes({
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/shapes/messages") return channelShape(request);
      if (url.searchParams.get("live") === "true") {
        return new Promise((resolve) => liveWaiters.push(resolve));
      }
      if ((url.searchParams.get("subset__where") ?? "").includes("created_at < $1")) {
        historyRequests += 1;
        return new Promise((resolve) => {
          resolveHistory = resolve;
        });
      }
      return historyShape(request);
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routes,
    width: 1080,
    height: 3000,
  });
  await app.waitFor("text:general");
  await app.press("id:channel-c1");
  await app.waitFor("text:old message 60");
  await app.waitUntil(() => liveWaiters.length > 0);
  await app.waitUntil(() => historyRequests === 1);

  // 取得中に、まだ読み込んでいない古い行を編集・削除する。
  liveWaiters.shift()!(
    shapeResponse([
      {
        headers: { operation: "update" },
        key: "public.messages:m010",
        value: { content: "edited while loading" },
      },
      { headers: { operation: "delete" }, key: "public.messages:m008" },
    ]),
  );
  await app.wait(30);

  const older = historyRows
    .filter((row) => row.created_at < stamp(11) || (row.created_at === stamp(11) && row.id < "m011"))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    .map((row) => insert(`public.messages:${row.id}`, row));
  resolveHistory!(shapeResponse(older));
  await app.wait(100);
  for (let index = 0; index < 10 && !app.shows("text:old message 01"); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  expect(app.shows("text:old message 01")).toBe(true);
  expect(app.shows("text:old message 09")).toBe(true);
  expect(app.shows("text:old message 10")).toBe(false);
  expect(app.shows("text:old message 08")).toBe(false);
  expect(app.shows("text:edited while loading")).toBe(false);
  expect(historyRequests).toBe(1);
});

test("retries an in-flight older page fetch when the app returns from the background", async () => {
  let historyRequests = 0;
  const routes = baseRoutes({
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/shapes/messages") return channelShape(request);
      if ((url.searchParams.get("subset__where") ?? "").includes("created_at < $1")) {
        historyRequests += 1;
        if (historyRequests === 1) {
          return { ...shapeResponse([]), delay: 60000 };
        }
      }
      return historyShape(request);
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: routes,
    width: 1080,
    height: 3000,
  });
  await app.waitFor("text:general");
  await app.press("id:channel-c1");
  await app.waitFor("text:old message 60");
  await app.waitUntil(() => historyRequests === 1);

  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(() => historyRequests >= 2);
  await app.wait(100);
  for (let index = 0; index < 10 && !app.shows("text:old message 01"); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  expect(app.shows("text:old message 01")).toBe(true);
});
