import { expect, test } from "nsh/test";
import {
  ShapeStream,
  type ElectricFetch,
  type ElectricFetchResponse,
} from "./electric";
import {
  ShapeState,
  parseElectricMessages,
  type ShapeBatch,
} from "./electricProtocol";

function responseHeaders(values: Record<string, string>) {
  return {
    get(name: string) {
      return values[name] ?? null;
    },
    has(name: string) {
      return name in values;
    },
  };
}

function fakeResponse(
  status: number,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): ElectricFetchResponse {
  const body =
    options.body === undefined
      ? ""
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: responseHeaders(options.headers ?? {}),
    async text() {
      return body;
    },
  };
}

function insertMessage(key: string, value: Record<string, unknown>, extraHeaders: Record<string, unknown> = {}) {
  return {
    headers: { operation: "insert", ...extraHeaders },
    key,
    value,
  };
}

test("parses Electric messages and merges partial updates into held rows", () => {
  expect(parseElectricMessages(null)).toEqual([]);
  expect(parseElectricMessages([null, "bad", 42])).toEqual([]);

  const state = new ShapeState(false);
  expect(state.initialOffset).toBe("-1");
  expect(
    state.buildUrl("https://zoo.test/api/shapes/messages", {
      channel_id: "c1",
    }),
  ).toBe("https://zoo.test/api/shapes/messages?channel_id=c1&offset=-1");

  const first = state.receive(
    200,
    responseHeaders({
      "electric-handle": "h1",
      "electric-offset": "0_0",
      "electric-up-to-date": "",
    }),
    parseElectricMessages([
      insertMessage("m1", { id: "m1", content: "old", author: "bob" }),
    ]),
  );
  expect(first.batch.upToDate).toBe(true);
  expect(first.batch.changes[0]?.row).toEqual({
    id: "m1",
    content: "old",
    author: "bob",
  });
  expect(state.currentHandle()).toBe("h1");
  expect(state.live).toBe(true);

  const partial = state.receive(
    200,
    responseHeaders({ "electric-offset": "0_1" }),
    parseElectricMessages([
      {
        headers: { operation: "update" },
        key: "m1",
        value: { content: "new" },
      },
    ]),
  );
  expect(partial.batch.changes[0]?.row).toEqual({
    id: "m1",
    content: "new",
    author: "bob",
  });
  expect(state.currentRows().get("m1")?.content).toBe("new");
  expect(state.buildUrl("https://zoo.test/api/shapes/messages")).toContain(
    "offset=0_1",
  );
});

test("applies move-out visibility and removes rows that leave a shape", () => {
  const state = new ShapeState(false);
  state.receive(
    200,
    responseHeaders({ "electric-handle": "h1", "electric-offset": "0_0" }),
    parseElectricMessages([
      insertMessage("m1", { id: "m1" }, { tags: ["a/b"], active_conditions: [true, true] }),
    ]),
  );
  expect(state.currentRows().has("m1")).toBe(true);

  const moved = state.receive(
    200,
    responseHeaders({ "electric-offset": "0_1" }),
    parseElectricMessages([
      {
        headers: {
          event: "move-out",
          patterns: [{ pos: 0, value: "a" }],
          active_conditions: [true, true],
        },
      },
    ]),
  );
  expect(moved.batch.changes).toEqual([{ op: "delete", key: "m1" }]);
  expect(state.currentRows().has("m1")).toBe(false);
});

test("handles changes_only, subset seeds, retainRows and must-refetch", () => {
  const state = new ShapeState(true);
  expect(state.buildUrl("https://zoo.test/api/shapes/messages")).toContain(
    "log=changes_only",
  );
  expect(state.buildUrl("https://zoo.test/api/shapes/messages")).toContain(
    "offset=now",
  );

  state.seedRow("m1", { id: "m1", content: "from snapshot" });
  state.seedRow("m2", { id: "m2", content: "other" });
  state.retainRows((key) => key === "m1");
  expect([...state.currentRows().keys()]).toEqual(["m1"]);

  const updated = state.receive(
    200,
    responseHeaders({ "electric-offset": "0_1" }),
    parseElectricMessages([
      {
        headers: { operation: "update" },
        key: "m1",
        value: { content: "updated" },
      },
    ]),
  );
  expect(updated.batch.changes[0]?.row).toEqual({
    id: "m1",
    content: "updated",
  });

  const refetched = state.receive(
    200,
    responseHeaders({}),
    parseElectricMessages([{ headers: { control: "must-refetch" } }]),
  );
  expect(refetched.batch).toEqual({
    reset: true,
    changes: [],
    upToDate: false,
  });
  expect(refetched.restart).toBe(true);
  expect(state.currentRows().size).toBe(0);
  expect(state.currentOffset()).toBe("now");
  expect(state.buildUrl("https://zoo.test/api/shapes/messages")).toContain(
    "cache-buster=",
  );
});

test("live cursor and 204 up-to-date handling", () => {
  const state = new ShapeState(false);
  state.receive(
    200,
    responseHeaders({
      "electric-handle": "h1",
      "electric-offset": "0_0",
      "electric-cursor": "cur-1",
    }),
    parseElectricMessages([{ headers: { control: "up-to-date" } }]),
  );
  const url = state.buildUrl("https://zoo.test/api/shapes/channels");
  expect(url).toContain("offset=0_0");
  expect(url).toContain("handle=h1");
  expect(url).toContain("live=true");
  expect(url).toContain("cursor=cur-1");

  const empty = state.receive(204, responseHeaders({}), []);
  expect(empty.batch).toEqual({ reset: false, changes: [], upToDate: true });
});

test("ShapeStream retries a 401 after refreshing credentials", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const batches: ShapeBatch[] = [];
  let refreshes = 0;
  const fetchImpl: ElectricFetch = async (url) => {
    calls.push(url);
    if (calls.length === 1) return fakeResponse(401);
    return fakeResponse(200, {
      headers: {
        "electric-handle": "h1",
        "electric-offset": "0_0",
        "electric-up-to-date": "",
      },
      body: [insertMessage("c1", { id: "c1" })],
    });
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({ Authorization: "Bearer token" }),
    fetch: fetchImpl,
    onBatch: (batch) => {
      batches.push(batch);
      controller.abort();
    },
    onUnauthorized: async () => {
      refreshes += 1;
      return true;
    },
    signal: controller.signal,
  });
  await stream.run();
  expect(refreshes).toBe(1);
  expect(calls.length).toBe(2);
  expect(batches.length).toBe(1);
  expect(batches[0]?.changes[0]?.row).toEqual({ id: "c1" });
});

test("ShapeStream restarts from offset -1 with the new handle after a 409", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const batches: ShapeBatch[] = [];
  const fetchImpl: ElectricFetch = async (url) => {
    calls.push(url);
    if (calls.length === 1) {
      return fakeResponse(409, { headers: { "electric-handle": "new-handle" } });
    }
    return fakeResponse(200, {
      headers: {
        "electric-handle": "new-handle",
        "electric-offset": "0_0",
        "electric-up-to-date": "",
      },
      body: [insertMessage("c1", { id: "c1" })],
    });
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: fetchImpl,
    onBatch: (batch) => {
      batches.push(batch);
      if (batches.length === 2) controller.abort();
    },
    onUnauthorized: async () => false,
    signal: controller.signal,
  });
  await stream.run();
  expect(calls[1]).toContain("offset=-1");
  expect(calls[1]).toContain("handle=new-handle");
  expect(batches[0]?.reset).toBe(true);
  expect(batches[1]?.changes[0]?.row).toEqual({ id: "c1" });
});

test("ShapeStream reports fatal HTTP errors and failed authentication", async () => {
  const forbidden = new AbortController();
  const fatal: { failure: string; message: string }[] = [];
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: async () =>
      fakeResponse(403, { body: { error: "forbidden shape" } }),
    onBatch: () => {},
    onFatalError: (failure, message) => fatal.push({ failure, message }),
    onUnauthorized: async () => false,
    signal: forbidden.signal,
  });
  await stream.run();
  expect(fatal).toEqual([
    { failure: "fatal", message: "HTTP 403: forbidden shape" },
  ]);

  const unauthorized = new AbortController();
  const authFatal: { failure: string; message: string }[] = [];
  const authStream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: async () => fakeResponse(401),
    onBatch: () => {},
    onFatalError: (failure, message) => authFatal.push({ failure, message }),
    onUnauthorized: async () => false,
    signal: unauthorized.signal,
  });
  await authStream.run();
  expect(authFatal).toEqual([
    { failure: "unauthorized", message: "Authentication expired" },
  ]);
});

test("ShapeStream reports recoverable errors and aborts cleanly", async () => {
  const controller = new AbortController();
  const errors: string[] = [];
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: async () => fakeResponse(500, { body: "temporary outage" }),
    onBatch: () => {},
    onRecoverableError: (message) => {
      errors.push(message);
      controller.abort();
    },
    onUnauthorized: async () => false,
    signal: controller.signal,
  });
  await stream.run();
  expect(errors).toEqual(["HTTP 500: temporary outage"]);
  await expect(stream.waitReady()).rejects.toThrow("aborted");
});

test("ShapeStream loads a bounded subset snapshot before following changes", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const batches: ShapeBatch[] = [];
  const fetchImpl: ElectricFetch = async (url) => {
    calls.push(url);
    if (calls.length === 1) {
      return fakeResponse(200, {
        headers: {
          "electric-handle": "snap-handle",
          "electric-offset": "123_0",
          "electric-up-to-date": "",
        },
        body: {
          metadata: { xmin: "1", xmax: "1", xip_list: [] },
          data: [
            {
              key: "public.messages:m1",
              value: { id: "m1", channel_id: "c1", content: "latest" },
              headers: { operation: "insert" },
            },
          ],
        },
      });
    }
    return fakeResponse(204, {
      headers: { "electric-handle": "snap-handle", "electric-offset": "124_0" },
    });
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/messages",
    params: { channel_id: "c1" },
    headers: async () => ({}),
    fetch: fetchImpl,
    changesOnly: true,
    snapshot: {
      where: "deleted_at IS NULL",
      orderBy: "created_at DESC, id DESC",
      limit: 50,
    },
    onBatch: (batch) => {
      batches.push(batch);
      if (batches.length === 2) controller.abort();
    },
    onUnauthorized: async () => false,
    signal: controller.signal,
  });
  await stream.run();
  const snapshotUrl = new URL(calls[0]!);
  expect(snapshotUrl.searchParams.get("channel_id")).toBe("c1");
  expect(snapshotUrl.searchParams.get("log")).toBe("changes_only");
  expect(snapshotUrl.searchParams.get("offset")).toBe("-1");
  expect(snapshotUrl.searchParams.get("subset__where")).toBe("deleted_at IS NULL");
  expect(snapshotUrl.searchParams.get("subset__order_by")).toBe("created_at DESC, id DESC");
  expect(snapshotUrl.searchParams.get("subset__limit")).toBe("50");
  expect(batches[0]?.changes[0]?.row).toEqual({
    id: "m1",
    channel_id: "c1",
    content: "latest",
  });
  const liveUrl = new URL(calls[1]!);
  expect(liveUrl.searchParams.get("handle")).toBe("snap-handle");
  expect(liveUrl.searchParams.get("offset")).toBe("123_0");
  expect(liveUrl.searchParams.get("log")).toBe("changes_only");
  expect(liveUrl.searchParams.get("subset__where")).toBeNull();
});
