import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const origin = "https://zoo.example";
const scriptURL = `${origin}/sw.js?v=${"00".repeat(32)}`;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal("window", { isSecureContext: true, location: { origin } });
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("shell")),
  );
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new Uint8Array(32).buffer);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(controlled: boolean, updating: boolean) {
  const active = Object.assign(new EventTarget(), { state: "activated", scriptURL });
  const installing = updating
    ? Object.assign(new EventTarget(), { state: "installing", scriptURL })
    : null;
  const registration = { active, installing, waiting: null, update: vi.fn(async () => {}) };
  const container = Object.assign(new EventTarget(), {
    controller: controlled ? active : null,
    getRegistration: vi.fn(async () => registration),
  });
  vi.stubGlobal("navigator", { serviceWorker: container });
  return { container, installing, registration };
}

it.each([false, true])(
  "does not wait for a settled active SW (controlled=%s)",
  async (controlled) => {
    setup(controlled, false);
    const { prepareOfflineWorker } = await import("./worker-registration");
    let settled = false;
    const preparing = prepareOfflineWorker().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await preparing;
  },
);

it.each([false, true])(
  "waits for an updating SW to take control (controlled=%s)",
  async (controlled) => {
    const { container, installing } = setup(controlled, true);
    const { prepareOfflineWorker } = await import("./worker-registration");
    let settled = false;
    const preparing = prepareOfflineWorker().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    installing!.state = "activated";
    container.controller = installing;
    container.dispatchEvent(new Event("controllerchange"));
    await preparing;
    expect(settled).toBe(true);
  },
);

it.each([true, false])(
  "only skips the explicit update when the controlling worker belongs to the deployed entry (matching=%s)",
  async (matching) => {
    const { registration } = setup(true, false);
    vi.stubGlobal("document", {
      querySelector: () => ({ src: `${origin}/assets/index-current.js` }),
    });
    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString() {
          const deployed = matching ? "current" : "new";
          return { querySelector: () => ({ getAttribute: () => `/assets/index-${deployed}.js` }) };
        }
      },
    );
    registration.update.mockImplementation(() => new Promise(() => {}));
    const { prepareOfflineWorker } = await import("./worker-registration");
    const prepared = vi.fn();
    const preparing = prepareOfflineWorker().then(prepared);
    await vi.advanceTimersByTimeAsync(0);
    expect(prepared).toHaveBeenCalledTimes(matching ? 1 : 0);
    expect(registration.update).toHaveBeenCalledTimes(matching ? 0 : 1);
    if (matching) {
      await preparing;
    } else {
      const rejected = expect(preparing).rejects.toThrow("Service Worker update timed out");
      await vi.advanceTimersByTimeAsync(8_000);
      await rejected;
    }
  },
);

it("falls back to an explicit update when the deployed shell body stalls", async () => {
  const { registration } = setup(true, false);
  vi.stubGlobal("document", {
    querySelector: () => ({ src: `${origin}/assets/index-current.js` }),
  });
  const bodyAborted = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            bodyAborted();
            controller.error(init.signal?.reason);
          });
        },
      });
      return new Response(body);
    }),
  );
  const { registerWorker, prepareOfflineWorker } = await import("./worker-registration");
  const preparing = prepareOfflineWorker();
  const registered = vi.fn();
  // Push controls wait on the same promise as startup.
  const registering = registerWorker().then(registered);

  await vi.advanceTimersByTimeAsync(0);
  expect(registration.update).not.toHaveBeenCalled();
  expect(registered).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_000);
  expect(bodyAborted).toHaveBeenCalledOnce();
  expect(registration.update).toHaveBeenCalledOnce();
  expect(registered).toHaveBeenCalledWith(registration);
  await Promise.all([preparing, registering]);
});

it("uses a proven cached shell without fetching deployed HTML and rejects a different entry", async () => {
  const { registration } = setup(true, false);
  let cachedEntry = "/assets/index-current.js";
  let complete = false;
  Object.assign(registration.active, {
    postMessage: (_message: unknown, [port]: MessagePort[]) => {
      port!.postMessage({ entry: cachedEntry, complete });
    },
  });
  vi.stubGlobal("document", {
    querySelector: () => ({ src: `${origin}/assets/index-current.js` }),
  });
  const entries = new Map<string, string>();
  const durable = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => durable.get(key) ?? null,
    setItem: (key: string, value: string) => durable.set(key, value),
    removeItem: (key: string) => durable.delete(key),
  });
  const { canOpenCachedShell, currentShellKey, rememberWorkingShell } =
    await import("./worker-registration");
  expect(await canOpenCachedShell()).toBe(false);
  rememberWorkingShell(currentShellKey());
  expect(await canOpenCachedShell()).toBe(false);
  complete = true;
  expect(await canOpenCachedShell()).toBe(true);
  // A process/tab restart loses sessionStorage but keeps the durable identity.
  entries.clear();
  expect(await canOpenCachedShell()).toBe(true);
  durable.clear();
  expect(await canOpenCachedShell()).toBe(false);
  rememberWorkingShell(currentShellKey());
  cachedEntry = "/assets/index-new.js";
  expect(await canOpenCachedShell()).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

function stubWorkingShellKey(value: string | null) {
  vi.stubGlobal("sessionStorage", {
    getItem: () => value,
    setItem: () => {},
    removeItem: () => {},
  });
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
}

it("can start without a worker when there is no registration or working shell", async () => {
  stubWorkingShellKey(null);
  vi.stubGlobal("navigator", {
    serviceWorker: { controller: null, getRegistration: vi.fn(async () => undefined) },
  });
  const { canStartWithoutWorker } = await import("./worker-registration");
  expect(await canStartWithoutWorker()).toBe(true);
});

it("can start without a worker when the registration has no worker in any state", async () => {
  stubWorkingShellKey(null);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: null,
      getRegistration: vi.fn(async () => ({ active: null, installing: null, waiting: null })),
    },
  });
  const { canStartWithoutWorker } = await import("./worker-registration");
  expect(await canStartWithoutWorker()).toBe(true);
});

it("cannot start without a worker when a registration exists without a controller", async () => {
  stubWorkingShellKey(null);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      // A hard reload can leave a registration without a controller.
      controller: null,
      getRegistration: vi.fn(async () => ({ active: {}, installing: null, waiting: null })),
    },
  });
  const { canStartWithoutWorker } = await import("./worker-registration");
  expect(await canStartWithoutWorker()).toBe(false);
});

it("cannot start without a worker when a working shell key is saved", async () => {
  stubWorkingShellKey("saved-shell");
  vi.stubGlobal("navigator", {
    serviceWorker: { controller: null, getRegistration: vi.fn(async () => undefined) },
  });
  const { canStartWithoutWorker } = await import("./worker-registration");
  expect(await canStartWithoutWorker()).toBe(false);
});

it("cannot start without a worker when getRegistration fails", async () => {
  stubWorkingShellKey(null);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: null,
      getRegistration: vi.fn(async () => {
        throw new Error("denied");
      }),
    },
  });
  const { canStartWithoutWorker } = await import("./worker-registration");
  expect(await canStartWithoutWorker()).toBe(false);
});

it("can start without a worker when service workers are unavailable", async () => {
  stubWorkingShellKey("saved-shell");
  const { canStartWithoutWorker } = await import("./worker-registration");
  vi.stubGlobal("window", { isSecureContext: false, location: { origin } });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: null,
      getRegistration: vi.fn(async () => {
        throw new Error("must not be called");
      }),
    },
  });
  expect(await canStartWithoutWorker()).toBe(true);

  vi.stubGlobal("window", { isSecureContext: true, location: { origin } });
  vi.stubGlobal("navigator", {});
  expect(await canStartWithoutWorker()).toBe(true);
});
