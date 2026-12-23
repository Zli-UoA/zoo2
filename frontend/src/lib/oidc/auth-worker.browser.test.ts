import { expect, it, vi } from "vite-plus/test";
import { callAuthWorker, requestAuthWorker } from "./auth-worker-client";
import { authWorkerStore } from "./auth-worker-store";
import type { RefreshRequest } from "./auth-worker-protocol";

it("shares refresh state across ports and restores it in a new worker", async () => {
  const name = crypto.randomUUID();
  const first = new SharedWorker(new URL("./auth.shared-worker.ts", import.meta.url), {
    type: "module",
    name,
  });
  const second = new SharedWorker(new URL("./auth.shared-worker.ts", import.meta.url), {
    type: "module",
    name,
  });
  const restarted = new SharedWorker(new URL("./auth.shared-worker.ts", import.meta.url), {
    type: "module",
    name: `${name}-restart`,
  });
  const body = { access_token: "access", refresh_token: "rotated", expires_in: 300 };
  const request: RefreshRequest = {
    kind: "refresh",
    sessionId: crypto.randomUUID(),
    issuer: "https://id.example",
    tokenEndpoint: `data:application/json,${encodeURIComponent(JSON.stringify(body))}`,
    clientId: "zoo",
    resource: null,
    refreshToken: "initial",
  };
  try {
    const results = await Promise.all([
      callAuthWorker(first.port, request),
      callAuthWorker(second.port, request),
    ]);
    expect(results.map((value) => value?.refresh_token)).toEqual(["rotated", "rotated"]);
    expect((await callAuthWorker(restarted.port, request))?.access_token).toBe("access");
    vi.stubGlobal("SharedWorker", undefined);
    const pageFetch = vi.fn();
    vi.stubGlobal("fetch", pageFetch);
    expect((await requestAuthWorker(request))?.refresh_token).toBe("rotated");
    expect(pageFetch).not.toHaveBeenCalled();
    await callAuthWorker(first.port, { kind: "logout", sessionId: request.sessionId });
    await expect(callAuthWorker(second.port, request)).rejects.toThrow("session_ended");
  } finally {
    vi.unstubAllGlobals();
    first.port.close();
    second.port.close();
    restarted.port.close();
  }
});

it.each(["worker load error", "unsupported browser"])(
  "refreshes once through shared storage when the worker is unavailable (%s)",
  async (failure) => {
    if (failure === "worker load error") {
      vi.stubGlobal("SharedWorker", function () {
        const channel = new MessageChannel();
        const worker = Object.assign(new EventTarget(), { port: channel.port1 });
        // Trigger the asynchronous load error after the client has attached its listeners.
        queueMicrotask(() => {
          worker.dispatchEvent(new Event("error", { cancelable: true }));
          channel.port2.close();
        });
        return worker;
      });
    } else {
      vi.stubGlobal("SharedWorker", undefined);
    }
    const fetchToken = vi.fn(async () =>
      Response.json({ access_token: "access", refresh_token: "rotated", expires_in: 300 }),
    );
    vi.stubGlobal("fetch", fetchToken);
    const request: RefreshRequest = {
      kind: "refresh",
      sessionId: crypto.randomUUID(),
      issuer: "https://id.example",
      tokenEndpoint: "https://id.example/token",
      clientId: "zoo",
      resource: null,
      refreshToken: "initial",
    };
    try {
      const results = await Promise.all([requestAuthWorker(request), requestAuthWorker(request)]);
      expect(results.map((value) => value?.refresh_token)).toEqual(["rotated", "rotated"]);
      expect(fetchToken).toHaveBeenCalledTimes(1);

      // A different worker may have sent the current token and lost its response.
      await authWorkerStore.put(request.sessionId, { binding: "", state: "pending" });
      await expect(requestAuthWorker(request)).rejects.toThrow("refresh_outcome_unknown");
      expect(fetchToken).toHaveBeenCalledTimes(1);
      await requestAuthWorker({ kind: "logout", sessionId: request.sessionId });
      await expect(requestAuthWorker(request)).rejects.toThrow("session_ended");
      expect(fetchToken).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("can still log out when SharedWorker is unavailable", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "SharedWorker")!;
  const sessionId = crypto.randomUUID();
  try {
    Object.defineProperty(globalThis, "SharedWorker", { configurable: true, value: undefined });
    await requestAuthWorker({ kind: "logout", sessionId });
    expect((await authWorkerStore.get(sessionId))?.state).toBe("ended");
  } finally {
    Object.defineProperty(globalThis, "SharedWorker", descriptor);
  }
});

it("sweeps idle credentials from IndexedDB while retaining the end marker", async () => {
  const { AUTH_WORKER_IDLE_MS } = await import("./auth-worker-state");
  const staleId = crypto.randomUUID();
  await authWorkerStore.put(staleId, {
    state: "ready",
    binding: "old",
    lastUsedAt: Date.now() - AUTH_WORKER_IDLE_MS - 1,
    body: { access_token: "old-access", refresh_token: "old-refresh", expires_in: 300 },
    expiresAt: 1,
  });
  const worker = new SharedWorker(new URL("./auth.shared-worker.ts", import.meta.url), {
    type: "module",
    name: crypto.randomUUID(),
  });
  try {
    await callAuthWorker(worker.port, {
      kind: "refresh",
      sessionId: crypto.randomUUID(),
      issuer: "https://id.example",
      clientId: "zoo",
      resource: null,
      refreshToken: "initial",
      tokenEndpoint: `data:application/json,${encodeURIComponent(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 300 }))}`,
    });
    const saved = await authWorkerStore.get(staleId);
    expect(saved?.state).toBe("ended");
    expect(saved?.body).toBeUndefined();
  } finally {
    worker.port.close();
  }
});
