import { expect, it, vi } from "vite-plus/test";
import type { RefreshRequest } from "./auth-worker-protocol";
import { requestAuthWorker, supportsBrowserRefresh } from "./auth-worker-client";

it("fails immediately when neither the worker script nor shared storage is available", async () => {
  const instances: FakeWorker[] = [];
  class FakeWorker extends EventTarget {
    readonly port = new MessageChannel().port1;
    constructor() {
      super();
      instances.push(this);
    }
  }
  vi.stubGlobal("SharedWorker", FakeWorker);
  const request: RefreshRequest = {
    kind: "refresh",
    sessionId: "session",
    issuer: "https://id.example",
    tokenEndpoint: "https://id.example/token",
    clientId: "zoo",
    resource: null,
    refreshToken: "test",
  };
  try {
    const first = requestAuthWorker(request);
    const second = requestAuthWorker(request);
    const assertions = Promise.all([
      expect(first).rejects.toThrow("auth_storage_unavailable"),
      expect(second).rejects.toThrow("auth_storage_unavailable"),
    ]);
    expect(instances).toHaveLength(1);
    instances[0].dispatchEvent(new Event("error", { cancelable: true }));
    await assertions;
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["indexedDB", "locks"])("does not enable refresh without %s", (missing) => {
  vi.stubGlobal("SharedWorker", undefined);
  vi.stubGlobal("indexedDB", { open() {} });
  vi.stubGlobal("navigator", { locks: { request() {} } });
  try {
    expect(supportsBrowserRefresh()).toBe(true);
    if (missing === "locks") vi.stubGlobal("navigator", {});
    else vi.stubGlobal(missing, undefined);
    expect(supportsBrowserRefresh()).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
