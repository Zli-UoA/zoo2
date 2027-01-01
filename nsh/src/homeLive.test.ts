import { expect, test } from "nsh/test";
import {
  HomeLiveClient,
  homeLiveWebSocketUrl,
  type HomeLiveConnection,
  type HomeLiveTimers,
} from "./homeLive";

class FakeTimers implements HomeLiveTimers {
  now = 0;
  private sequence = 1;
  private tasks = new Map<number, { at: number; callback: () => void }>();

  set(callback: () => void, delay: number): number {
    const handle = this.sequence++;
    this.tasks.set(handle, { at: this.now + delay, callback });
    return handle;
  }

  clear(handle: number): void {
    this.tasks.delete(handle);
  }

  nextDelay(): number | null {
    let next: number | null = null;
    for (const task of this.tasks.values()) {
      if (next === null || task.at < next) next = task.at;
    }
    return next === null ? null : next - this.now;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextHandle: number | null = null;
      let nextAt = Infinity;
      for (const [handle, task] of this.tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextAt = task.at;
          nextHandle = handle;
        }
      }
      if (nextHandle === null) break;
      const task = this.tasks.get(nextHandle)!;
      this.tasks.delete(nextHandle);
      this.now = task.at;
      task.callback();
    }
    this.now = target;
  }
}

class FakeConnection implements HomeLiveConnection {
  sent: string[] = [];
  closed = false;
  private pendingReads: {
    resolve: (value: string | Uint8Array | null) => void;
    reject: (error: unknown) => void;
  }[] = [];
  private queued: (string | Uint8Array | null)[] = [];

  write(data: string): Promise<void> {
    this.sent.push(data);
    return Promise.resolve();
  }

  read(): Promise<string | Uint8Array | null> {
    const queued = this.queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      this.pendingReads.push({ resolve, reject });
    });
  }

  close(): Promise<void> {
    this.closed = true;
    this.push(null);
    return Promise.resolve();
  }

  push(message: string | Uint8Array | null): void {
    const pending = this.pendingReads.shift();
    if (pending) pending.resolve(message);
    else this.queued.push(message);
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

function harness(options?: { headers?: () => Promise<Record<string, string>> }) {
  const timers = new FakeTimers();
  const connections: FakeConnection[] = [];
  const urls: string[] = [];
  const connectErrors: unknown[] = [];
  let headersCalls = 0;
  let refreshes = 0;
  const client = new HomeLiveClient({
    url: () => homeLiveWebSocketUrl("https://zoo.test"),
    headers:
      options?.headers ??
      (() => {
        headersCalls += 1;
        return Promise.resolve({ Authorization: `Bearer token-${headersCalls}` });
      }),
    onRefresh: () => {
      refreshes += 1;
    },
    timers,
    connect: (url) => {
      urls.push(url);
      const error = connectErrors.shift();
      if (error !== undefined) return Promise.reject(error);
      const connection = new FakeConnection();
      connections.push(connection);
      return Promise.resolve(connection);
    },
  });
  return {
    client,
    timers,
    connections,
    urls,
    connectErrors,
    get refreshes() {
      return refreshes;
    },
  };
}

test("home live builds a WebSocket URL from the API base", () => {
  expect(homeLiveWebSocketUrl("https://zoo.test")).toBe("wss://zoo.test/api/home/live");
  expect(homeLiveWebSocketUrl("http://localhost:8000/")).toBe(
    "ws://localhost:8000/api/home/live",
  );
  expect(homeLiveWebSocketUrl("https://zoo.test/prefix")).toBe(
    "wss://zoo.test/prefix/api/home/live",
  );
});

test("home live normalizes authenticated header names for the server frame", async () => {
  const testHarness = harness({
    headers: async () => ({ "X-Dev-User": "u1" }),
  });
  testHarness.client.start();
  await flush();
  expect(testHarness.connections[0].sent).toEqual([
    JSON.stringify({ "x-dev-user": "u1" }),
  ]);
  testHarness.client.stop();
});

test("home live authenticates in the first frame and coalesces refresh bursts", async () => {
  const testHarness = harness();
  testHarness.client.start();
  await flush();
  expect(testHarness.urls).toEqual(["wss://zoo.test/api/home/live"]);
  expect(testHarness.connections.length).toBe(1);
  const connection = testHarness.connections[0];
  expect(connection.sent).toEqual([JSON.stringify({ authorization: "Bearer token-1" })]);

  connection.push("ignored");
  await flush();
  testHarness.timers.advance(2000);
  expect(testHarness.refreshes).toBe(0);

  connection.push("refresh");
  connection.push("refresh");
  await flush();
  testHarness.timers.advance(999);
  expect(testHarness.refreshes).toBe(0);
  testHarness.timers.advance(1);
  expect(testHarness.refreshes).toBe(1);

  connection.push("refresh");
  await flush();
  testHarness.timers.advance(500);
  testHarness.client.stop();
  testHarness.timers.advance(500);
  expect(testHarness.refreshes).toBe(1);
  expect(connection.closed).toBe(true);
});

test("home live reconnects with backoff, caps the wait and renews credentials", async () => {
  const testHarness = harness();
  testHarness.client.start();
  await flush();
  const delays: number[] = [];
  for (let index = 0; index < 6; index++) {
    const current = testHarness.connections.at(-1)!;
    current.push(null);
    await flush();
    const delay = testHarness.timers.nextDelay();
    expect(delay).not.toBeNull();
    delays.push(delay!);
    testHarness.timers.advance(delay!);
    await flush();
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  expect(testHarness.connections.length).toBe(7);
  expect(testHarness.connections[6].sent).toEqual([
    JSON.stringify({ authorization: "Bearer token-7" }),
  ]);

  testHarness.connections[6].push("refresh");
  await flush();
  testHarness.timers.advance(1000);
  expect(testHarness.refreshes).toBe(1);

  testHarness.connections[6].push(null);
  await flush();
  expect(testHarness.timers.nextDelay()).toBe(1000);
});

test("home live retries a failed connect after three seconds and stops on demand", async () => {
  const testHarness = harness();
  testHarness.connectErrors.push(new Error("offline"));
  testHarness.client.start();
  await flush();
  expect(testHarness.connections.length).toBe(0);
  expect(testHarness.timers.nextDelay()).toBe(3000);
  testHarness.timers.advance(3000);
  await flush();
  expect(testHarness.connections.length).toBe(1);
  expect(testHarness.connections[0].sent).toEqual([
    JSON.stringify({ authorization: "Bearer token-2" }),
  ]);

  testHarness.client.stop();
  testHarness.client.stop();
  expect(testHarness.connections[0].closed).toBe(true);
  expect(testHarness.timers.nextDelay()).toBeNull();
  testHarness.timers.advance(60000);
  await flush();
  expect(testHarness.connections.length).toBe(1);
});
