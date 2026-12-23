import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolvePublicConfig, resolveTelemetryEnabled } from "../config";
import { createApiClient } from "../api/client";
import { createShapeFetch } from "../electric/headers";
import { normalizeRouteGroup, sanitizeErrorMessage } from "./capture";
import { TelemetryReporter, resetTelemetryReporterForTests } from "./reporter";
import { shouldPropagateTraceHeader } from "./tracer";

describe("shouldPropagateTraceHeader", () => {
  it("allows only Backend /api/ requests on the configured API origin", () => {
    expect(
      shouldPropagateTraceHeader(
        "http://localhost:8000/api/messages",
        "http://localhost:8000",
        "http://localhost:5173",
      ),
    ).toBe(true);
    expect(shouldPropagateTraceHeader("/api/channels", "", "https://zoo.example.com")).toBe(true);

    // /api/telemetry 自身・direct Electric・R2・OIDC・Summaly は対象外
    expect(
      shouldPropagateTraceHeader(
        "http://localhost:8000/api/telemetry",
        "http://localhost:8000",
        "http://localhost:5173",
      ),
    ).toBe(false);
    expect(
      shouldPropagateTraceHeader(
        "http://localhost:3000/v1/shape?table=messages",
        "http://localhost:8000",
        "http://localhost:5173",
      ),
    ).toBe(false);
    expect(
      shouldPropagateTraceHeader(
        "https://bucket.r2.cloudflarestorage.com/obj?X-Amz-Signature=abc",
        "",
        "https://zoo.example.com",
      ),
    ).toBe(false);
    expect(
      shouldPropagateTraceHeader(
        "https://idm.example.com/oauth2/token",
        "",
        "https://zoo.example.com",
      ),
    ).toBe(false);
  });
});

describe("capture helpers", () => {
  it("normalizes routes into bounded groups without IDs or queries", () => {
    expect(normalizeRouteGroup("/")).toBe("/");
    expect(normalizeRouteGroup("/channels/0193-abc?thread=1")).toBe("/channels");
    expect(normalizeRouteGroup("/public/users/alice")).toBe("/public");
    expect(normalizeRouteGroup("/bubble")).toBe("/bubble");
    expect(normalizeRouteGroup("/realtime?room=lobby")).toBe("/realtime");
    expect(normalizeRouteGroup("/unknown/route")).toBe("other");
  });

  it("masks Bearer tokens and URL query strings in error messages", () => {
    const sanitized = sanitizeErrorMessage(
      new Error(
        "Failed\nBearer secret-token-123 at https://example.com/api/shapes/messages?secret=xyz",
      ),
    );
    expect(sanitized).not.toContain("secret-token-123");
    expect(sanitized).not.toContain("secret=xyz");
    expect(sanitized).toContain("Bearer [redacted]");
    expect(sanitized).toContain("https://example.com/api/shapes/messages?[redacted]");
  });
});

describe("TelemetryReporter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does nothing when queue is empty and batches events on interval", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    const reporter = new TelemetryReporter({
      apiBaseUrl: "http://localhost:8000",
      fetchImpl: fetchMock,
      flushIntervalMs: 1000,
      isHidden: () => false,
      isOnline: () => true,
    });

    await reporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    reporter.enqueue({ kind: "error", category: "runtime", route: "/channels" });
    reporter.enqueue({ kind: "web_vital", metric: "lcp", value_ms: 1100, route: "/channels" });
    expect(reporter.pendingCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/api/telemetry");
    expect(init?.method).toBe("POST");
    const bodyStr = typeof init?.body === "string" ? init.body : "";
    const parsed = JSON.parse(bodyStr) as { events: unknown[] };
    expect(parsed.events).toHaveLength(2);
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });

  it("deduplicates identical events within the dedup window and flushes with keepalive when hidden", async () => {
    let hidden = false;
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    const reporter = new TelemetryReporter({
      apiBaseUrl: "",
      fetchImpl: fetchMock,
      dedupWindowMs: 10_000,
      isHidden: () => hidden,
      isOnline: () => true,
    });

    reporter.enqueue({ kind: "error", category: "api", route: "/home", http_status: 500 });
    reporter.enqueue({ kind: "error", category: "api", route: "/home", http_status: 500 });
    expect(reporter.pendingCount()).toBe(1);

    hidden = true;
    reporter.handleVisibilityOrNetworkChange();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.keepalive).toBe(true);
    reporter.dispose();
  });

  it("backs off silently without throwing when telemetry endpoint fails", async () => {
    let now = 1000;
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      flushIntervalMs: 1000,
      now: () => now,
      isHidden: () => false,
      isOnline: () => true,
    });

    reporter.enqueue({ kind: "webrtc", state: "ice_failed" });
    await reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // バックオフ中は再送をスキップする
    now += 500;
    reporter.enqueue({ kind: "webrtc", state: "connection_failed" });
    await reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    reporter.dispose();
  });

  it("requeues failed batch for retry after backoff expires and separates distinct error messages", async () => {
    let now = 1000;
    let shouldFail = true;
    const deliveredBatches: Array<Array<{ kind: string; message?: string }>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (shouldFail) {
        return new Response(null, { status: 503 });
      }
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        events: Array<{ kind: string; message?: string }>;
      };
      deliveredBatches.push(parsed.events);
      return new Response(null, { status: 202 });
    });

    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      flushIntervalMs: 1000,
      dedupWindowMs: 10_000,
      now: () => now,
      isHidden: () => false,
      isOnline: () => true,
    });

    reporter.enqueue({
      kind: "error",
      category: "api",
      route: "/home",
      http_status: 500,
      message: "Request timed out",
    });
    reporter.enqueue({
      kind: "error",
      category: "api",
      route: "/home",
      http_status: 500,
      message: "Internal error",
    });
    expect(reporter.pendingCount()).toBe(2);

    await reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reporter.pendingCount()).toBe(2);

    shouldFail = false;
    now += 20_000;
    await reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reporter.pendingCount()).toBe(0);
    expect(deliveredBatches[0]).toHaveLength(2);
    reporter.dispose();
  });

  it("drops permanently rejected 4xx batches instead of requeuing them forever", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      isHidden: () => false,
      isOnline: () => true,
    });

    reporter.enqueue({ kind: "error", category: "runtime", route: "/home", message: "bad" });
    await reporter.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });

  it("drains all batches across keepalive flush when queue exceeds single batch size", async () => {
    const sentEvents: unknown[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        events: unknown[];
      };
      sentEvents.push(...parsed.events);
      return new Response(null, { status: 202 });
    });

    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      maxBatchEvents: 20,
      isHidden: () => true,
      isOnline: () => true,
    });

    for (let i = 0; i < 21; i += 1) {
      reporter.enqueue({
        kind: "error",
        category: "runtime",
        route: "/home",
        message: `err-${i}`,
      });
    }
    expect(reporter.pendingCount()).toBe(21);

    await reporter.flush({ keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentEvents).toHaveLength(21);
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });

  it("caps keepalive flush by UTF-8 byte budget rather than JS string length", async () => {
    const encoder = new TextEncoder();
    const sentByteLengths: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      sentByteLengths.push(encoder.encode(body).byteLength);
      return new Response(null, { status: 202 });
    });

    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      maxBatchEvents: 20,
      isHidden: () => true,
      isOnline: () => true,
    });

    // 1件あたり日本語250文字（UTF-8 約750B）、20件で約16KB なので 4バッチで 60,000B を超える
    const jpMsg = "あ".repeat(250);
    for (let i = 0; i < 80; i += 1) {
      reporter.enqueue({
        kind: "error",
        category: "runtime",
        route: "/home",
        message: `${i}:${jpMsg}`,
      });
    }

    await reporter.flush({ keepalive: true });
    const totalSentBytes = sentByteLengths.reduce((acc, bytes) => acc + bytes, 0);
    expect(totalSentBytes).toBeLessThanOrEqual(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reporter.pendingCount()).toBe(20);
    reporter.dispose();
  });

  it("schedules retry timer via scheduleIfActive when keepalive flush fails after returning to foreground", async () => {
    vi.useFakeTimers();
    try {
      let hidden = true;
      let attempt = 0;
      let resolveFirstFetch: ((res: Response) => void) | undefined;
      const fetchMock = vi.fn<typeof fetch>(async () => {
        attempt += 1;
        if (attempt === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return new Response(null, { status: 202 });
      });

      const reporter = new TelemetryReporter({
        fetchImpl: fetchMock,
        flushIntervalMs: 100,
        isHidden: () => hidden,
        isOnline: () => true,
      });

      reporter.enqueue({ kind: "error", category: "runtime", route: "/home", message: "retry me" });
      const keepalivePromise = reporter.flush({ keepalive: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 送信中 (queue は一旦空) にタブ復帰しても、keepalive 完了時の scheduleIfActive で再送予約される
      hidden = false;
      reporter.handleVisibilityOrNetworkChange();

      resolveFirstFetch?.(new Response(null, { status: 503 }));
      await keepalivePromise;
      expect(reporter.pendingCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(reporter.pendingCount()).toBe(0);
      reporter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends normal batches with keepalive=true and avoids duplicate POSTs when pagehide flush runs while awaiting response", async () => {
    let hidden = false;
    const calls: Array<{ keepalive: boolean | undefined; body: string }> = [];
    let resolveNormalFetch: ((res: Response) => void) | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      calls.push({
        keepalive: init?.keepalive,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return await new Promise<Response>((resolve) => {
        resolveNormalFetch = resolve;
      });
    });

    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      flushIntervalMs: 100,
      isHidden: () => hidden,
      isOnline: () => true,
    });

    reporter.enqueue({
      kind: "error",
      category: "runtime",
      route: "/home",
      message: "in-flight batch",
    });

    const normalFlush = reporter.flush();
    expect(reporter.pendingCount()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.keepalive).toBe(true);

    // すでに keepalive=true で送信済みのため、応答保留中に pagehide が来ても重複 POST しない
    hidden = true;
    await reporter.flush({ keepalive: true });
    expect(calls).toHaveLength(1);

    resolveNormalFetch?.(new Response(null, { status: 202 }));
    await normalFlush;
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });

  it("shares the 60,000-byte keepalive budget across overlapping visibilitychange and pagehide flushes", async () => {
    const encoder = new TextEncoder();
    const inFlightResolvers: Array<(res: Response) => void> = [];
    const sentByteLengths: number[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      sentByteLengths.push(encoder.encode(body).byteLength);
      return await new Promise<Response>((resolve) => {
        inFlightResolvers.push(resolve);
      });
    });

    const reporter = new TelemetryReporter({
      fetchImpl: fetchMock,
      maxBatchEvents: 20,
      isHidden: () => true,
      isOnline: () => true,
    });

    // 75件（1件あたり日本語250文字）-> 先行3バッチ(60件で約50KB)が応答待ちの間は残り15件(約12.5KB)を追加送信せず60KB上限を守る
    const jpMsg = "あ".repeat(250);
    for (let i = 0; i < 75; i += 1) {
      reporter.enqueue({
        kind: "error",
        category: "runtime",
        route: "/home",
        message: `${i}:${jpMsg}`,
      });
    }

    const firstKeepalive = reporter.flush({ keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reporter.pendingCount()).toBe(15);

    // 先行keepaliveが応答待ちのまま続けて pagehide の keepalive が走っても予算を超えない
    await reporter.flush({ keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reporter.pendingCount()).toBe(15);

    const inflightTotal = sentByteLengths.reduce((acc, bytes) => acc + bytes, 0);
    expect(inflightTotal).toBeLessThanOrEqual(60_000);

    for (const resolve of inFlightResolvers.splice(0)) {
      resolve(new Response(null, { status: 202 }));
    }
    await firstKeepalive;

    // 応答完了後は空いた枠で残り15件も送信できる
    const secondKeepalive = reporter.flush({ keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const resolve of inFlightResolvers.splice(0)) {
      resolve(new Response(null, { status: 202 }));
    }
    await secondKeepalive;
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });
});

describe("API and Electric client trace propagation", () => {
  it("injects traceparent on Backend API calls in browser environment and never on direct Electric", async () => {
    vi.stubGlobal("window", {
      location: { origin: "http://localhost:5173", pathname: "/channels/1" },
    });
    try {
      const apiCalls: RequestInit[] = [];
      const client = createApiClient({
        baseUrl: "http://localhost:8000",
        fetch: async (_url, init) => {
          apiCalls.push(init ?? {});
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });
      await client.get("/api/channels");
      const apiTraceparent = new Headers(apiCalls[0]?.headers).get("traceparent");
      expect(apiTraceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      const directCalls: RequestInit[] = [];
      const directFetch = createShapeFetch({
        auth: false,
        apiBaseUrl: "http://localhost:8000",
        fetch: async (_input, init) => {
          directCalls.push(init ?? {});
          return new Response(null, { status: 200 });
        },
      });
      await directFetch("http://localhost:3000/v1/shape?table=messages");
      expect(new Headers(directCalls[0]?.headers).get("traceparent")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports Electric ReadableStream failures from wrapped 200 SSE responses", async () => {
    const telemetryCalls: string[] = [];
    const reporter = resetTelemetryReporterForTests({
      apiBaseUrl: "http://localhost:8000",
      fetchImpl: async (_input, init) => {
        telemetryCalls.push(typeof init?.body === "string" ? init.body : "");
        return new Response(null, { status: 202 });
      },
      isHidden: () => false,
      isOnline: () => true,
    });

    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      },
      pull() {
        throw new Error("SSE stream dropped");
      },
    });

    const shapeFetch = createShapeFetch({
      getToken: () => null,
      apiBaseUrl: "http://localhost:8000",
      fetch: async () =>
        new Response(failingStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    const response = await shapeFetch("/api/shapes/messages?live=true");
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("SSE stream dropped");

    expect(reporter.pendingCount()).toBe(1);
    await reporter.flush();
    expect(telemetryCalls).toHaveLength(1);
    expect(telemetryCalls[0]).toContain('"kind":"electric_sync"');
    expect(telemetryCalls[0]).toContain('"shape":"messages"');
    expect(telemetryCalls[0]).toContain('"state":"error"');
    reporter.dispose();
  });

  it("does not misreport Electric sync error when cancel races with an in-flight read", async () => {
    const reporter = resetTelemetryReporterForTests({
      apiBaseUrl: "http://localhost:8000",
      fetchImpl: async () => new Response(null, { status: 202 }),
      isHidden: () => false,
      isOnline: () => true,
    });

    let rejectPendingRead: ((reason?: unknown) => void) | undefined;
    const mockBody = {
      getReader() {
        return {
          read() {
            return new Promise<ReadableStreamReadResult<Uint8Array>>((_resolve, reject) => {
              rejectPendingRead = reject;
            });
          },
          async cancel() {
            rejectPendingRead?.(new Error("aborted on cancel"));
          },
          releaseLock() {},
        };
      },
    } as unknown as ReadableStream<Uint8Array>;

    const shapeFetch = createShapeFetch({
      getToken: () => null,
      apiBaseUrl: "http://localhost:8000",
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "text/event-stream" }),
          body: mockBody,
        }) as unknown as Response,
    });

    const response = await shapeFetch("/api/shapes/messages?live=true");
    const reader = response.body!.getReader();
    const pendingRead = reader.read();
    await reader.cancel();
    await expect(pendingRead).resolves.toEqual({ done: true, value: undefined });
    expect(reporter.pendingCount()).toBe(0);
    reporter.dispose();
  });

  it("respects VITE_TELEMETRY_ENABLED=false", () => {
    expect(resolveTelemetryEnabled(undefined)).toBe(true);
    expect(resolveTelemetryEnabled("false")).toBe(false);
    expect(resolvePublicConfig({ VITE_TELEMETRY_ENABLED: "false" }).telemetryEnabled).toBe(false);
  });
});
