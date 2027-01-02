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

test("overlays live edits and drops live deletes while an older page was loading", async () => {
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
  resolveHistory!({
    status: 200,
    headers: {
      "content-type": "application/json",
      "electric-handle": "handle-1",
      "electric-offset": "0_0",
      "electric-up-to-date": "",
    },
    body: {
      metadata: { xmin: "100", xmax: "200", xip_list: [], database_lsn: "1000" },
      data: older,
    },
  });
  await app.wait(100);
  for (let index = 0; index < 10 && !app.shows("text:old message 01"); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  expect(app.shows("text:old message 01")).toBe(true);
  expect(app.shows("text:old message 09")).toBe(true);
  expect(app.shows("text:old message 10")).toBe(false);
  expect(app.shows("text:edited while loading")).toBe(true);
  expect(app.shows("text:old message 08")).toBe(false);
  expect(historyRequests).toBe(1);

  // 履歴 snapshot に含まれる古い txid の live 更新が遅れて届いても巻き戻さない。
  await app.waitUntil(() => liveWaiters.length > 0);
  liveWaiters.shift()!(
    shapeResponse([
      {
        headers: { operation: "update", txids: ["120"] },
        key: "public.messages:m010",
        value: { content: "stale live edit" },
      },
    ]),
  );
  await app.wait(60);
  expect(app.shows("text:stale live edit")).toBe(false);
  expect(app.shows("text:edited while loading")).toBe(true);

  // snapshot より新しい txid の更新は反映する。
  await app.waitUntil(() => liveWaiters.length > 0);
  liveWaiters.shift()!(
    shapeResponse([
      {
        headers: { operation: "update", txids: ["250"] },
        key: "public.messages:m010",
        value: { content: "live newest" },
      },
    ]),
  );
  await app.waitFor("text:live newest");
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

test("builds the initial history cursor from the initial snapshot, not a thread fetched before up-to-date", async () => {
  let snapshotCalls = 0;
  let resolveLive: ((response: unknown) => void) | null = null;
  const routes = baseRoutes({
    "GET https://zoo.test/api/threads*": {
      status: 200,
      body: {
        items: [
          {
            id: "m010",
            channel_id: "c1",
            content: "old thread root",
            thread_archive_at: null,
            reply_count: 1,
          },
        ],
        next_cursor: null,
      },
    },
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/shapes/messages") return channelShape(request);
      if (url.searchParams.get("live") === "true") {
        return { status: 204, delay: 60000 };
      }
      const where = url.searchParams.get("subset__where") ?? "";
      if (where === "deleted_at IS NULL AND parent_id IS NULL" && url.searchParams.get("offset") === "-1") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          const rows = [...historyRows]
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
            .slice(0, 50)
            .map((row) => insert(`public.messages:${row.id}`, row));
          return {
            status: 200,
            headers: {
              "content-type": "application/json",
              "electric-handle": "handle-1",
              "electric-offset": "0_0",
            },
            body: rows,
          };
        }
        return historyShape(request);
      }
      if (where === "parent_id = $1") return shapeResponse([]);
      if (where === "id = $1") {
        const params = JSON.parse(url.searchParams.get("subset__params") ?? "{}") as Record<string, string>;
        const row = historyRows.find((item) => item.id === params["1"]);
        return shapeResponse(
          row ? [insert(`public.messages:${row.id}`, row)] : [],
        );
      }
      if (where.includes("created_at < $1")) return historyShape(request);
      if (!where) {
        return new Promise((resolve) => {
          resolveLive = resolve;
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
    height: 800,
  });
  await app.waitFor("text:general");
  await app.press("id:channel-c1");
  await app.waitFor("text:old message 60");
  await app.waitUntil(() => resolveLive !== null);

  await app.press("id:sidebar-filter-threads");
  await app.waitFor("id:sidebar-thread-m010");
  await app.press("id:sidebar-thread-m010");
  await app.waitFor("text:old message 10");
  await app.waitUntil(() =>
    app.requests().some((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("subset__where") === "id = $1" &&
        JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"] === "m010"
      );
    }),
  );

  resolveLive!(shapeResponse([]));
  await app.wait(50);
  for (let index = 0; index < 20; index += 1) {
    const history = app
      .requests()
      .map((request) => new URL(request.url))
      .find(
        (url) =>
          url.pathname === "/api/shapes/messages" &&
          (url.searchParams.get("subset__where") ?? "").includes("created_at < $1"),
      );
    if (history) break;
    await app.scroll("id:message-list", -600);
  }
  const history = app
    .requests()
    .map((request) => new URL(request.url))
    .find(
      (url) =>
        url.pathname === "/api/shapes/messages" &&
        (url.searchParams.get("subset__where") ?? "").includes("created_at < $1"),
    );
  expect(history).toBeDefined();
  expect(JSON.parse(history!.searchParams.get("subset__params") ?? "{}")).toEqual({
    "1": stamp(11),
    "2": "m011",
  });
});

test("keeps the snapshot's newer edit when an older edit arrives during the history fetch", async () => {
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

  liveWaiters.shift()!(
    shapeResponse([
      {
        headers: { operation: "update", txids: ["110"] },
        key: "public.messages:m010",
        value: { content: "first edit" },
      },
    ]),
  );
  await app.wait(30);

  const older = historyRows
    .filter((row) => row.created_at < stamp(11) || (row.created_at === stamp(11) && row.id < "m011"))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    .map((row) =>
      insert(
        `public.messages:${row.id}`,
        row.id === "m010" ? { ...row, content: "second edit" } : row,
      ),
    );
  resolveHistory!({
    status: 200,
    headers: {
      "content-type": "application/json",
      "electric-handle": "handle-1",
      "electric-offset": "0_0",
      "electric-up-to-date": "",
    },
    body: {
      metadata: { xmin: "100", xmax: "200", xip_list: [], database_lsn: "1000" },
      data: older,
    },
  });
  await app.wait(100);
  for (let index = 0; index < 10 && !app.shows("text:old message 01"); index += 1) {
    await app.scroll("id:message-list", -600);
  }
  expect(app.shows("text:second edit")).toBe(true);
  expect(app.shows("text:first edit")).toBe(false);

  await app.waitUntil(() => liveWaiters.length > 0);
  liveWaiters.shift()!(
    shapeResponse([
      {
        headers: { operation: "update", txids: ["120"] },
        key: "public.messages:m010",
        value: { content: "second edit arrival" },
      },
    ]),
  );
  await app.wait(60);
  expect(app.shows("text:second edit")).toBe(true);
  expect(app.shows("text:second edit arrival")).toBe(false);
});
