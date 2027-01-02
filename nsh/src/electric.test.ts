import { expect, test } from "nsh/test";
import {
  ShapeStream,
  reconnectShapeStreams,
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

  const unheld = state.receive(
    200,
    responseHeaders({ "electric-offset": "0_2" }),
    parseElectricMessages([
      {
        headers: { operation: "update" },
        key: "m-unheld",
        value: { content: "partial" },
      },
    ]),
  );
  expect(unheld.batch.changes).toEqual([]);
  expect(unheld.batch.ignoredUpdates).toEqual([
    { key: "m-unheld", row: { content: "partial" } },
  ]);
  expect(state.currentRows().has("m-unheld")).toBe(false);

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

test("ShapeStream reconnects a suspended request without losing the snapshot state", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const batches: ShapeBatch[] = [];
  const errors: string[] = [];
  let startedResolve: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const firstSignal: { current: AbortSignal | null } = { current: null };
  const fetchImpl: ElectricFetch = (url, init) => {
    calls.push(url);
    if (calls.length === 1) {
      firstSignal.current = init.signal;
      startedResolve?.();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    }
    return Promise.resolve(
      fakeResponse(200, {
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
      }),
    );
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/messages",
    params: { channel_id: "c1" },
    headers: async () => ({}),
    fetch: fetchImpl,
    changesOnly: true,
    snapshot: {
      where: "deleted_at IS NULL AND parent_id IS NULL",
      orderBy: "created_at DESC, id DESC",
      limit: 50,
    },
    onBatch: (batch) => {
      batches.push(batch);
      controller.abort();
    },
    onRecoverableError: (message) => errors.push(message),
    onUnauthorized: async () => false,
    signal: controller.signal,
  });
  const running = stream.run();
  await started;
  stream.reconnect();
  await stream.waitReady();
  await running;
  expect(firstSignal.current?.aborted).toBe(true);
  expect(calls).toHaveLength(2);
  expect(new URL(calls[1]!).searchParams.get("offset")).toBe("-1");
  expect(new URL(calls[1]!).searchParams.get("subset__where")).toBe(
    "deleted_at IS NULL AND parent_id IS NULL",
  );
  expect(batches[0]?.changes[0]?.row).toEqual({
    id: "m1",
    channel_id: "c1",
    content: "latest",
  });
  expect(errors).toEqual([]);
});

test("reconnectShapeStreams wakes every active stream", async () => {
  const controllers = [new AbortController(), new AbortController()];
  let started = 0;
  let startedResolve: (() => void) | null = null;
  const allStarted = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const streams = controllers.map((controller, index) => {
    let calls = 0;
    const stream = new ShapeStream({
      url: `https://zoo.test/api/shapes/test-${index}`,
      headers: async () => ({}),
      fetch: (_url, init) => {
        calls += 1;
        if (calls === 1) {
          started += 1;
          if (started === 2) startedResolve?.();
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        return Promise.resolve(
          fakeResponse(204, {
            headers: { "electric-offset": "0_1" },
          }),
        );
      },
      onBatch: () => controller.abort(),
      onUnauthorized: async () => false,
      signal: controller.signal,
    });
    return stream;
  });
  const running = Promise.all(streams.map((stream) => stream.run()));
  await allStarted;
  reconnectShapeStreams();
  await running;
});

test("ShapeStream reconnect retries immediately when a suspended fetch ignores abort", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const batches: ShapeBatch[] = [];
  let resolveFirst: ((response: ElectricFetchResponse) => void) | null = null;
  const fetchImpl: ElectricFetch = (url) => {
    calls.push(url);
    if (calls.length === 1) {
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    }
    return Promise.resolve(
      fakeResponse(204, {
        headers: { "electric-handle": "handle-1", "electric-offset": "1_0" },
      }),
    );
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: fetchImpl,
    onBatch: (batch) => {
      batches.push(batch);
      controller.abort();
    },
    onUnauthorized: async () => false,
    signal: controller.signal,
  });
  const running = stream.run();
  stream.reconnect();
  await stream.waitReady();
  await running;
  expect(calls).toHaveLength(2);
  expect(batches[0]?.upToDate).toBe(true);

  // 中断した古い要求が後から返っても、現在の handle / offset を巻き戻さない。
  resolveFirst!(
    fakeResponse(200, {
      headers: { "electric-handle": "stale-handle", "electric-offset": "9_9" },
      body: [{ headers: { operation: "insert" }, key: "stale", value: { id: "stale" } }],
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(stream.currentHandle()).toBe("handle-1");
  expect(stream.currentOffset()).toBe("1_0");
});

test("ShapeStream applies a batch that resolved just before reconnect", async () => {
  const controller = new AbortController();
  const batches: ShapeBatch[] = [];
  let stream: ShapeStream | null = null;
  let calls = 0;
  const fetchImpl: ElectricFetch = () => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(
        fakeResponse(200, {
          headers: {
            "electric-handle": "h1",
            "electric-offset": "0_1",
            "electric-up-to-date": "",
          },
          body: [insertMessage("c1", { id: "c1", content: "from first batch" })],
        }),
      );
    }
    return Promise.resolve(
      fakeResponse(200, {
        headers: {
          "electric-handle": "h1",
          "electric-offset": "0_2",
          "electric-up-to-date": "",
        },
        body: [],
      }),
    );
  };
  stream = new ShapeStream({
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
  const state = (stream as unknown as { state: ShapeState }).state;
  const receive = state.receive.bind(state);
  state.receive = (...args) => {
    const result = receive(...args);
    // The response is applied, then reconnect runs before the stream loop resumes.
    queueMicrotask(() => queueMicrotask(() => stream?.reconnect()));
    return result;
  };
  await stream.run();
  expect(batches).toHaveLength(2);
  expect(batches[0]?.changes[0]?.row).toEqual({
    id: "c1",
    content: "from first batch",
  });
});

test("ShapeState ignores live changes already included in a subset snapshot", () => {
  const state = new ShapeState(true);
  state.seedRow("m1", { id: "m1", content: "snapshot" });
  state.recordSnapshot(
    { xmin: "100", xmax: "200", xip_list: ["150"], database_lsn: "1000" },
    ["m1"],
  );
  const update = (txids: string[], content: string) =>
    state.receive(
      200,
      responseHeaders({ "electric-offset": "0_1" }),
      parseElectricMessages([
        {
          headers: { operation: "update", txids },
          key: "m1",
          value: { content },
        },
      ]),
    );

  const stale = update(["120"], "stale edit");
  expect(stale.batch.changes).toEqual([]);
  expect(state.currentRows().get("m1")?.content).toBe("snapshot");

  const inProgress = update(["150"], "in-progress edit");
  expect(inProgress.batch.changes[0]?.row?.content).toBe("in-progress edit");

  const newer = update(["250"], "newer edit");
  expect(newer.batch.changes[0]?.row?.content).toBe("newer edit");

  state.recordSnapshot(
    { xmin: "300", xmax: "400", xip_list: [], database_lsn: "2000" },
    ["m1"],
  );
  const upToDate = state.receive(
    200,
    responseHeaders({ "electric-offset": "0_2" }),
    parseElectricMessages([
      { headers: { control: "up-to-date", global_last_seen_lsn: "2000" } },
    ]),
  );
  expect(upToDate.batch.upToDate).toBe(true);
  const afterPass = update(["320"], "after pass");
  expect(afterPass.batch.changes[0]?.row?.content).toBe("after pass");
});

test("ShapeStream records subset snapshot metadata and drops stale live updates", async () => {
  const controller = new AbortController();
  const batches: ShapeBatch[] = [];
  let calls = 0;
  const fetchImpl: ElectricFetch = () => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(
        fakeResponse(200, {
          headers: {
            "electric-handle": "h1",
            "electric-offset": "0_0",
            "electric-up-to-date": "",
          },
          body: {
            metadata: { xmin: "10", xmax: "20", xip_list: [], database_lsn: "50" },
            data: [insertMessage("m1", { id: "m1", content: "snapshot" })],
          },
        }),
      );
    }
    return Promise.resolve(
      fakeResponse(200, {
        headers: { "electric-handle": "h1", "electric-offset": "0_1" },
        body: [
          {
            headers: { operation: "update", txids: ["15"] },
            key: "m1",
            value: { content: "stale live edit" },
          },
        ],
      }),
    );
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/messages",
    params: { channel_id: "c1" },
    headers: async () => ({}),
    fetch: fetchImpl,
    changesOnly: true,
    snapshot: {
      where: "deleted_at IS NULL AND parent_id IS NULL",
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
  expect(batches[0]?.snapshot).toBe(true);
  expect(batches[1]?.changes).toEqual([]);
  expect(stream.currentRows().get("m1")?.content).toBe("snapshot");
});

test("ShapeStream reconnect interrupts a pending unauthorized refresh", async () => {
  const controller = new AbortController();
  const batches: ShapeBatch[] = [];
  let calls = 0;
  let unauthorizedCalls = 0;
  let startedResolve: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const fetchImpl: ElectricFetch = () => {
    calls += 1;
    if (calls <= 2) return Promise.resolve(fakeResponse(401));
    return Promise.resolve(
      fakeResponse(200, {
        headers: {
          "electric-handle": "h1",
          "electric-offset": "0_0",
          "electric-up-to-date": "",
        },
        body: [insertMessage("c1", { id: "c1" })],
      }),
    );
  };
  const stream = new ShapeStream({
    url: "https://zoo.test/api/shapes/channels",
    headers: async () => ({}),
    fetch: fetchImpl,
    onBatch: (batch) => {
      batches.push(batch);
      controller.abort();
    },
    onUnauthorized: () => {
      unauthorizedCalls += 1;
      if (unauthorizedCalls === 1) {
        startedResolve?.();
        return new Promise(() => {});
      }
      return Promise.resolve(true);
    },
    signal: controller.signal,
  });
  const running = stream.run();
  await started;
  stream.reconnect();
  await stream.waitReady();
  await running;
  expect(unauthorizedCalls).toBe(2);
  expect(calls).toBe(3);
  expect(batches[0]?.changes[0]?.row).toEqual({ id: "c1" });
});
