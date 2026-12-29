import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createChannelNotesApi } from "./api/channelNotes";
import { createApiClient, type FetchLike } from "./api/client";
import {
  notifyAuthSessionEnded,
  resetTokenProvider,
  setTokenProvider,
  setUnauthorizedHandler,
} from "./auth";
import { resolveConfig } from "./config";
import { createCurrentUserStore, resolveCurrentUser, type CurrentUserState } from "./currentUser";
import {
  beginOfflineViewerLogin,
  forgetOfflineViewer,
  offlineViewerKey,
  readOfflineViewer,
  rememberOfflineViewer,
} from "./offline/identity";
import { OidcClient } from "./oidc/client";
import { writeStoredSession } from "./oidc/stored-session";

const DEV_CONFIG = resolveConfig({
  DEV: true,
  VITE_SHAPE_MODE: "proxy",
  VITE_DEV_USER_ID: "dev-user-1",
});

const OIDC_CONFIG = resolveConfig({
  DEV: true,
  VITE_SHAPE_MODE: "proxy",
  VITE_OIDC_ISSUER: "https://id.example",
  VITE_OIDC_CLIENT_ID: "zoo",
  VITE_TELEMETRY_ENABLED: "false",
});

const DIRECT_DEV_CONFIG = resolveConfig({
  DEV: true,
  VITE_SHAPE_MODE: "direct",
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function userResponse(id: string, isAdmin = false): Record<string, unknown> {
  return {
    id,
    user_name: "smoke",
    display_name: "Smoke User",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: null,
    is_admin: isAdmin,
  };
}

afterEach(() => {
  resetTokenProvider();
  setUnauthorizedHandler(null);
  vi.unstubAllGlobals();
});

describe("resolveCurrentUser", () => {
  it("resolves the id and is_admin from GET /api/users/me with X-Dev-User in dev", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("dev-user-1", true)));
    const resolved = await resolveCurrentUser(DEV_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({
      currentUserId: "dev-user-1",
      isAdmin: true,
      me: {
        id: "dev-user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/api/users/me");
    expect(new Headers(init?.headers).get("X-Dev-User")).toBe("dev-user-1");
  });

  it("falls back to VITE_DEV_USER_ID when the dev /me request fails", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: "boom" }, 500));
    const resolved = await resolveCurrentUser(DEV_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({
      currentUserId: "dev-user-1",
      isAdmin: false,
      me: null,
      error: null,
    });
  });

  it("keeps the current user unresolved in dev direct mode without VITE_DEV_USER_ID", async () => {
    const fetchMock = vi.fn();
    const resolved = await resolveCurrentUser(DIRECT_DEV_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({ currentUserId: null, isAdmin: false, me: null, error: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves the id and is_admin from GET /api/users/me with a Bearer token when OIDC is configured", async () => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("user-1", true)));
    const resolved = await resolveCurrentUser(OIDC_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({
      currentUserId: "user-1",
      isAdmin: true,
      me: {
        id: "user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/api/users/me");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token-123");
  });

  it("treats a missing is_admin field as false for backward compatibility", async () => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        id: "user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      }),
    );
    const resolved = await resolveCurrentUser(OIDC_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({
      currentUserId: "user-1",
      isAdmin: false,
      me: {
        id: "user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
  });

  it("returns null and leaves re-login to the unauthorized handler on 401", async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const fetchMock = vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401));
    const resolved = await resolveCurrentUser(OIDC_CONFIG, { fetch: fetchMock });
    expect(resolved).toEqual({ currentUserId: null, isAdmin: false, me: null, error: null });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("reports other failures without a current user", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: "boom" }, 500));
    const resolved = await resolveCurrentUser(OIDC_CONFIG, { fetch: fetchMock });
    expect(resolved.currentUserId).toBeNull();
    expect(resolved.isAdmin).toBe(false);
    expect(resolved.error).toMatch(/500/);
  });
});

describe("createCurrentUserStore", () => {
  it("is already resolved from VITE_DEV_USER_ID in dev mode", () => {
    const store = createCurrentUserStore(DEV_CONFIG);
    expect(store.getState()).toEqual({
      currentUserId: "dev-user-1",
      isLoading: false,
      isAdmin: false,
      me: null,
      error: null,
    });
  });

  it("updates is_admin in dev without clearing the current user", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("dev-user-1", true)));
    const store = createCurrentUserStore(DEV_CONFIG, { fetch: fetchMock });

    await store.ensureLoaded();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({
      currentUserId: "dev-user-1",
      isLoading: false,
      isAdmin: true,
      me: {
        id: "dev-user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
  });

  it("resolves once and notifies subscribers", async () => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("user-1", true)));
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
    const states: CurrentUserState[] = [];
    store.subscribe(() => states.push(store.getState()));
    expect(store.getState()).toEqual({
      currentUserId: null,
      isLoading: true,
      isAdmin: false,
      me: null,
      error: null,
    });

    await store.ensureLoaded();
    await store.ensureLoaded();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({
      currentUserId: "user-1",
      isLoading: false,
      isAdmin: true,
      me: {
        id: "user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
    expect(states.at(-1)?.currentUserId).toBe("user-1");
  });

  it("ignores a late current-user response after logout and resolves the next session", async () => {
    let finishOldRequest!: (response: Response) => void;
    let oldRequestStarted!: () => void;
    const oldStarted = new Promise<void>((resolve) => {
      oldRequestStarted = resolve;
    });
    const fetchMock = vi.fn<FetchLike>(() => {
      if (fetchMock.mock.calls.length === 1) {
        oldRequestStarted();
        return new Promise((resolve) => {
          finishOldRequest = resolve;
        });
      }
      return Promise.resolve(jsonResponse(userResponse("new-session-user", true)));
    });
    setTokenProvider(() => "old-session-token");
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
    const oldLoad = store.ensureLoaded();
    await oldStarted;

    const logoutStorage = new Map<string, string>();
    const logoutClient = new OidcClient({
      issuer: "https://id.example",
      clientId: "zoo",
      environment: {
        origin: "https://app.example",
        href: "https://app.example/",
        assign: () => {},
        replaceUrl: () => {},
        storage: {
          getItem: (key) => logoutStorage.get(key) ?? null,
          setItem: (key, value) => void logoutStorage.set(key, value),
          removeItem: (key) => void logoutStorage.delete(key),
        },
        fetch: async () =>
          jsonResponse({
            issuer: "https://id.example",
            authorization_endpoint: "https://id.example/authorize",
            token_endpoint: "https://id.example/token",
          }),
        now: () => Date.now(),
      },
    });
    await logoutClient.logout();
    setTokenProvider(() => "new-session-token");
    await store.ensureLoaded();
    expect(store.getState()).toEqual({
      currentUserId: "new-session-user",
      isLoading: false,
      isAdmin: true,
      me: {
        id: "new-session-user",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });

    finishOldRequest(jsonResponse(userResponse("old-session-user")));
    await oldLoad;
    expect(store.getState().currentUserId).toBe("new-session-user");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries on the next ensureLoaded after a transient failure", async () => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500))
      .mockResolvedValueOnce(jsonResponse(userResponse("user-1")));
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });

    await store.ensureLoaded();
    expect(store.getState().currentUserId).toBeNull();
    expect(store.getState().error).toMatch(/500/);

    await store.ensureLoaded();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.getState()).toEqual({
      currentUserId: "user-1",
      isLoading: false,
      isAdmin: false,
      me: {
        id: "user-1",
        user_name: "smoke",
        display_name: "Smoke User",
        avatar_url: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      },
      error: null,
    });
  });

  it("retries a 403 when there is no restored viewer", async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({}, 403))
      .mockResolvedValueOnce(jsonResponse(userResponse("user-1")));
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
    await store.ensureLoaded();
    expect(store.getState().currentUserId).toBeNull();
    await store.ensureLoaded();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.getState().currentUserId).toBe("user-1");
  });

  it("does not retry after a 401 (AuthGate re-login owns that path)", async () => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse({ error: "unauthorized" }, 401));
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });

    await store.ensureLoaded();
    await store.ensureLoaded();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({
      currentUserId: null,
      isLoading: false,
      isAdmin: false,
      me: null,
      error: null,
    });
  });
});

it("ends loading and permits retry after a stalled current-user request times out", async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
  let started!: () => void;
  const fetching = new Promise<void>((resolve) => {
    started = resolve;
  });
  const fetchMock = vi.fn<FetchLike>(
    (_, init) =>
      new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        started();
      }),
  );
  try {
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
    const loading = store.ensureLoaded();
    await fetching;
    expect(timeout).toHaveBeenCalledWith(8_000);
    controller.abort(new DOMException("Request timed out", "TimeoutError"));
    await loading;
    expect(store.getState().isLoading).toBe(false);
    expect(store.getState().error).toContain("timed out");
    fetchMock.mockResolvedValueOnce(jsonResponse(userResponse("user-1")));
    await store.ensureLoaded();
    expect(store.getState().currentUserId).toBe("user-1");
  } finally {
    timeout.mockRestore();
  }
});

it("refreshes administrator status without dropping the current identity and deduplicates refreshes", async () => {
  setTokenProvider(() => "token-123");
  const fetchMock = vi
    .fn<FetchLike>()
    .mockResolvedValueOnce(jsonResponse(userResponse("user-1", true)))
    .mockResolvedValueOnce(jsonResponse(userResponse("user-1", false)));
  const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
  await store.ensureLoaded();
  const first = store.refresh();
  const second = store.refresh();
  expect(store.getState().currentUserId).toBe("user-1");
  await Promise.all([first, second]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(store.getState().isAdmin).toBe(false);
});

it("restores unconfirmed Zeee revocation only for the same account until confirmation", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const load = async (id: string, connected = false) => {
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse(id), zeee_connected: connected }),
    });
    await store.ensureLoaded();
    return store;
  };
  (await load("alice")).markZeeeDisconnected(false);
  expect((await load("bob")).getState().me?.zeeeRevocationUnknown).toBeFalsy();
  const restored = await load("alice");
  expect(restored.getState().me?.zeeeRevocationUnknown).toBe(true);
  await load("alice", true);
  expect((await load("alice")).getState().me?.zeeeRevocationUnknown).toBeFalsy();
  restored.markZeeeDisconnected(false);
  restored.markZeeeDisconnected(undefined);
  expect(restored.getState().me?.zeeeRevocationUnknown).toBe(true);
  restored.dismissZeeeWarning();
  restored.markZeeeDisconnected(undefined);
  expect((await load("alice")).getState().me?.zeeeRevocationUnknown).toBeFalsy();
  restored.markZeeeDisconnected(true);
  await restored.beginZeeeDisconnect()!.complete(undefined);
  expect((await load("alice")).getState().me?.zeeeRevocationUnknown).toBeFalsy();
});

it.each([false, true])(
  "warns after reload if the Zeee disconnect response was lost (OAuth abandoned: %s)",
  async (abandoned) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    const load = async (connected: boolean) => {
      const store = createCurrentUserStore(OIDC_CONFIG, {
        fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: connected }),
      });
      await store.ensureLoaded();
      return store;
    };
    const store = await load(true);
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (_, init) => {
        if (init?.method === "GET") return jsonResponse(userResponse("alice"));
        if (init?.method === "POST") return jsonResponse({ authorize_url: "https://auth.example" });
        // Two profile reads can finish in another tab before DELETE commits.
        const other = await load(true);
        await other.refresh();
        throw new TypeError("connection lost");
      },
    });
    const api = createChannelNotesApi(client, store);
    await expect(api.disconnectZeee()).rejects.toThrow();
    if (abandoned) await api.startZeeeOAuth("ch", new AbortController().signal);
    expect(store.getState().me?.zeee_connected).toBe(true);
    expect((await load(false)).getState().me?.zeeeRevocationUnknown).toBe(true);
    expect((await load(true)).getState().me?.zeeeRevocationUnknown).toBeFalsy();
  },
);

it.each(["current", "new", undefined])(
  "checks the grant after pagehide during DELETE (next grant: %s)",
  async (next) => {
    const { browser } = offlineBrowser();
    setTokenProvider(() => "token");
    const profile = (revision?: string) =>
      jsonResponse({
        ...userResponse("alice"),
        zeee_connected: !!revision,
        zeee_revision: revision,
      });
    const load = async (revision?: string) => {
      const store = createCurrentUserStore(OIDC_CONFIG, { fetch: async () => profile(revision) });
      await store.ensureLoaded();
      return store;
    };
    const store = await load("stale");
    let deleted = "";
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (url, init) => {
        if (init?.method === "GET") return profile("current");
        deleted = String(url);
        await load("current"); // Another tab reads before the DELETE commits.
        browser.dispatchEvent(new Event("pagehide"));
        await load(next);
        throw new TypeError("lost response");
      },
    });
    await expect(createChannelNotesApi(client, store).disconnectZeee()).rejects.toThrow();
    expect(Boolean((await load()).getState().me?.zeeeRevocationUnknown)).toBe(next !== "new");
    expect(deleted).toContain("expected_revision=current");
  },
);

it.each(["original", "new"])(
  "checks the %s grant after a tab closes without pagehide",
  async (grant) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    const load = async (revision?: string) => {
      const store = createCurrentUserStore(OIDC_CONFIG, {
        fetch: async () =>
          jsonResponse({
            ...userResponse("alice"),
            zeee_connected: !!revision,
            zeee_revision: revision,
          }),
      });
      await store.ensureLoaded();
      return store;
    };
    (await load("original")).beginZeeeDisconnect();
    await load(grant);
    expect(Boolean((await load()).getState().me?.zeeeRevocationUnknown)).toBe(grant === "original");
  },
);

it("records a disconnect even when the local profile still says disconnected", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const load = async () => {
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: false }),
    });
    await store.ensureLoaded();
    return store;
  };
  const store = await load();
  const attempt = store.beginZeeeDisconnect();
  attempt?.failed(false);
  expect((await load()).getState().me?.zeeeRevocationUnknown).toBe(true);
});

it.each(["rejected", "connected", "oauth"] as const)(
  "does not attribute a later loss of Zeee access to a failed disconnect (%s)",
  async (outcome) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    let connected = true;
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: connected }),
    });
    await store.ensureLoaded();
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (_, init) => {
        if (init?.method === "GET") return jsonResponse(userResponse("alice"));
        if (init?.method === "POST") return jsonResponse({ authorize_url: "https://auth.example" });
        if (outcome === "rejected") return jsonResponse({}, 429);
        throw new TypeError("connection lost");
      },
    });
    const api = createChannelNotesApi(client, store);
    await expect(api.disconnectZeee()).rejects.toThrow();
    if (outcome === "oauth") await api.startZeeeOAuth("ch", new AbortController().signal);
    if (outcome !== "rejected") await store.refresh();
    connected = false;
    await store.refresh();
    expect(store.getState().me?.zeeeRevocationUnknown).toBeFalsy();
  },
);

it("does not delete a grant created after an unlinked profile was read", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: true }),
  });
  await store.ensureLoaded();
  const methods: string[] = [];
  const client = createApiClient({
    baseUrl: "https://zoo.example",
    telemetry: false,
    fetch: async (_, init) => {
      methods.push(init?.method ?? "");
      return jsonResponse({ ...userResponse("alice"), zeee_connected: false });
    },
  });
  const result = await createChannelNotesApi(client, store).disconnectZeee();
  expect(methods).toEqual(["GET"]);
  expect(result.already_disconnected).toBe(true);
  expect(store.getState().me?.zeee_connected).toBe(false);
});

it("keeps a new grant observed while the disconnect preflight was in flight", async () => {
  const { browser } = offlineBrowser();
  const writes = vi.spyOn(browser.localStorage, "setItem");
  setTokenProvider(() => "token");
  let revision = "a";
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () =>
      jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: revision }),
  });
  await store.ensureLoaded();
  const client = createApiClient({
    baseUrl: "https://zoo.example",
    telemetry: false,
    fetch: async (_, init) => {
      expect(init?.method).toBe("GET");
      revision = "b";
      await store.refresh();
      return jsonResponse({ ...userResponse("alice"), zeee_connected: false });
    },
  });
  const result = await createChannelNotesApi(client, store).disconnectZeee();
  expect(result.reconnected).toBe(true);
  expect(store.getState().me?.zeee_revision).toBe("b");
  expect(store.getState().me?.zeee_connected).toBe(true);
  expect(writes.mock.calls.some(([key]) => key.startsWith("zoo.zeee.revocation:"))).toBe(false);
});

it("does not treat a skipped offline preflight recheck as reconnection", async () => {
  const { network } = offlineBrowser();
  setTokenProvider(() => "token");
  let revision = "a";
  const profile = vi.fn(async () =>
    jsonResponse({ ...userResponse("cached-user"), zeee_connected: true, zeee_revision: revision }),
  );
  const store = createCurrentUserStore(OIDC_CONFIG, { session: restoredSession(), fetch: profile });
  await store.ensureLoaded();
  const client = createApiClient({
    baseUrl: "https://zoo.example",
    telemetry: false,
    fetch: async (_, init) => {
      expect(init?.method).toBe("GET");
      revision = "b";
      await store.refresh();
      network.onLine = false;
      return jsonResponse({ ...userResponse("cached-user"), zeee_connected: false });
    },
  });
  const result = await createChannelNotesApi(client, store).disconnectZeee();
  expect(profile).toHaveBeenCalledTimes(2);
  expect(result.reconnected).toBeFalsy();
  expect(result.statusUnknown).toBe(true);
  expect(store.getState().me?.zeeeStatusUnknown).toBe(true);
  network.onLine = true;
  await store.refresh();
  expect(store.getState().me?.zeee_revision).toBe("b");
  expect(store.getState().me?.zeeeStatusUnknown).toBeFalsy();
});

it.each(["offline", "server"] as const)(
  "treats %s recheck failure as unknown even after a prior refresh returned disconnected",
  async (failure) => {
    const { network } = offlineBrowser();
    setTokenProvider(() => "token");
    let releaseStale!: () => void;
    const staleDelay = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let call = 0;
    const profile = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse({
          ...userResponse("cached-user"),
          zeee_connected: true,
          zeee_revision: "a",
        });
      }
      if (call === 2) {
        return jsonResponse({
          ...userResponse("cached-user"),
          zeee_connected: true,
          zeee_revision: "b",
        });
      }
      if (call === 3) {
        await staleDelay;
        if (failure === "offline") network.onLine = false;
        return jsonResponse({ ...userResponse("cached-user"), zeee_connected: false });
      }
      return jsonResponse({ error: "Temporary outage" }, 503);
    });
    const store = createCurrentUserStore(OIDC_CONFIG, {
      session: restoredSession(),
      fetch: profile,
    });
    await store.ensureLoaded();
    let staleRefresh!: Promise<void>;
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (_, init) => {
        expect(init?.method).toBe("GET");
        await store.refresh();
        staleRefresh = store.refresh();
        await vi.waitFor(() => expect(profile).toHaveBeenCalledTimes(3));
        setTimeout(() => releaseStale(), 0);
        return jsonResponse({ ...userResponse("cached-user"), zeee_connected: false });
      },
    });
    const result = await createChannelNotesApi(client, store).disconnectZeee();
    await staleRefresh;
    expect(result.reconnected).toBeFalsy();
    expect(result.statusUnknown).toBe(true);
    expect(store.getState().me?.zeee_connected).toBeUndefined();
    expect(store.getState().me?.zeeeStatusUnknown).toBe(true);
    expect(profile).toHaveBeenCalledTimes(failure === "offline" ? 3 : 4);
  },
);

it("keeps a newer grant's pending record when the first DELETE succeeds late", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const profile = (revision?: string) =>
    jsonResponse({ ...userResponse("alice"), zeee_connected: !!revision, zeee_revision: revision });
  const load = async (revision?: string) => {
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: async () => profile(revision) });
    await store.ensureLoaded();
    return store;
  };
  const first = await load("a");
  const client = createApiClient({
    baseUrl: "https://zoo.example",
    telemetry: false,
    fetch: async (_, init) => {
      if (init?.method === "GET") return profile("a");
      (await load("b")).beginZeeeDisconnect("b");
      return jsonResponse({ revocation_confirmed: true });
    },
  });
  await expect(createChannelNotesApi(client, first).disconnectZeee()).rejects.toThrow("superseded");
  expect(first.getState().me?.zeee_connected).toBe(true);
  expect((await load()).getState().me?.zeeeRevocationUnknown).toBe(true);
});

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
] as const)(
  "accepts DELETE after an older grant arrives late (confirmed: %s, refresh failed: %s)",
  async (confirmed, failed) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    let connected = true;
    let delay: Promise<void> | undefined;
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => {
        if (delay) await delay;
        if (!connected && failed) return jsonResponse({}, 503);
        return jsonResponse({
          ...userResponse("alice"),
          zeee_connected: connected,
          zeee_revision: connected ? "old" : undefined,
        });
      },
    });
    await store.ensureLoaded();
    let release!: () => void;
    delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = store.refresh();
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (_, init) => {
        if (init?.method === "GET")
          return jsonResponse({
            ...userResponse("alice"),
            zeee_connected: true,
            zeee_revision: "current",
          });
        release();
        await refresh;
        connected = false;
        return jsonResponse({ revocation_confirmed: confirmed });
      },
    });
    const api = createChannelNotesApi(client, store);
    const result = await api.disconnectZeee();
    expect(result.reconnected).toBeFalsy();
    expect(Boolean(result.statusUnknown)).toBe(failed);
    expect(Boolean(store.getState().me?.zeeeStatusUnknown)).toBe(failed);
    expect(result.showRevocationWarning).toBe(!confirmed);
    expect(store.getState().me?.zeee_connected).toBe(failed ? undefined : false);
    expect(Boolean(store.getState().me?.zeeeRevocationUnknown)).toBe(!confirmed);
  },
);

it.each([true, false])(
  "keeps another tab's new grant when an old warning arrives (storage first: %s)",
  async (storageFirst) => {
    const { browser } = offlineBrowser();
    const writes = vi.spyOn(browser.localStorage, "setItem");
    setTokenProvider(() => "token");
    let revision = "a";
    const profile = async () =>
      jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: revision });
    const first = createCurrentUserStore(OIDC_CONFIG, { fetch: profile });
    const other = createCurrentUserStore(OIDC_CONFIG, { fetch: profile });
    const stop = other.subscribe(() => {});
    await Promise.all([first.ensureLoaded(), other.ensureLoaded()]);
    revision = "b";
    const refresh = other.refresh();
    const attempt = first.beginZeeeDisconnect("a")!;
    if (storageFirst) await refresh;
    await attempt.complete(false);
    const key = writes.mock.calls.at(-1)![0];
    browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
    await refresh;
    expect(other.getState().me?.zeee_connected).toBe(true);
    expect(other.getState().me?.zeee_revision).toBe("b");
    expect(other.getState().me?.zeeeRevocationUnknown).toBeFalsy();
    stop();
  },
);

it("rejects the disconnected grant after another tab clears its warning", async () => {
  const { browser } = offlineBrowser();
  const writes = vi.spyOn(browser.localStorage, "setItem");
  setTokenProvider(() => "token");
  let revision = "a";
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const profile = async () =>
    jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: revision });
  const first = createCurrentUserStore(OIDC_CONFIG, { fetch: profile });
  const fetch = vi.fn(profile);
  const other = createCurrentUserStore(OIDC_CONFIG, { fetch });
  const stop = other.subscribe(() => {});
  await Promise.all([first.ensureLoaded(), other.ensureLoaded()]);
  const oldProfile = await profile();
  fetch.mockImplementationOnce(async () => {
    await delay;
    return oldProfile;
  });
  const stale = other.refresh();
  await first.beginZeeeDisconnect("a")!.complete(false);
  const key = writes.mock.calls.at(-1)![0];
  browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
  expect(other.getState().me?.zeee_connected).toBe(false);
  revision = "b";
  await first.refresh();
  expect(browser.localStorage.getItem(key)).toBeNull();
  browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
  release();
  await stale;
  expect(other.getState().me?.zeee_connected).toBe(false);
  expect(other.getState().me?.zeeeRevocationUnknown).toBeFalsy();
  await other.refresh();
  expect(other.getState().me?.zeee_connected).toBe(true);
  expect(other.getState().me?.zeee_revision).toBe("b");
  stop();
});

it("does not restore an older profile arriving after local disconnect completion", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () =>
      jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: "old" }),
  });
  await store.ensureLoaded();
  const stale = store.refresh();
  await store.beginZeeeDisconnect("current")!.complete(false);
  await stale;
  expect(store.getState().me?.zeee_connected).toBe(false);
  expect(store.getState().me?.zeeeRevocationUnknown).toBe(true);
});

it("keeps a different grant displayed by a refresh that began before DELETE", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  let revision = "a";
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () =>
      jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: revision }),
  });
  await store.ensureLoaded();
  revision = "b";
  const refresh = store.refresh();
  const attempt = store.beginZeeeDisconnect("a")!;
  await refresh;
  expect(store.getState().me?.zeee_revision).toBe("b");
  expect(await attempt.complete(true)).toBe("connected");
  expect(store.getState().me?.zeee_revision).toBe("b");
  expect(store.getState().me?.zeee_connected).toBe(true);
});

it("rechecks instead of throwing when a post-begin refresh clears pending for a new grant", async () => {
  const { browser } = offlineBrowser();
  const writes = vi.spyOn(browser.localStorage, "setItem");
  setTokenProvider(() => "token");
  let revision = "a";
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () =>
      jsonResponse({ ...userResponse("alice"), zeee_connected: true, zeee_revision: revision }),
  });
  await store.ensureLoaded();
  const attempt = store.beginZeeeDisconnect("a")!;
  const key = writes.mock.calls.at(-1)![0];
  revision = "b";
  await store.refresh();
  expect(browser.localStorage.getItem(key)).toBeNull();
  expect(await attempt.complete(true)).toBe("connected");
  expect(store.getState().me?.zeee_revision).toBe("b");
  expect(store.getState().me?.zeee_connected).toBe(true);
  expect(browser.localStorage.getItem(key)).toBeNull();
});

it.each([
  ["a", true, false],
  [undefined, true, false],
  [undefined, false, true],
] as const)(
  "accepts a late success for grant %s (dismissed: %s, confirmed: %s)",
  async (grant, dismiss, confirmed) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    const load = async (connected: boolean) => {
      const store = createCurrentUserStore(OIDC_CONFIG, {
        fetch: async () =>
          jsonResponse({
            ...userResponse("alice"),
            zeee_connected: connected,
            zeee_revision: connected ? grant : undefined,
          }),
      });
      await store.ensureLoaded();
      return store;
    };
    const first = await load(true);
    const attempt = first.beginZeeeDisconnect(grant)!;
    const other = await load(false);
    expect(other.getState().me?.zeeeRevocationUnknown).toBe(true);
    if (dismiss) {
      const third = await load(false);
      other.dismissZeeeWarning();
      third.dismissZeeeWarning();
    }
    expect(await attempt.complete(confirmed)).toBe(false);
    expect(first.getState().me?.zeee_connected).toBe(false);
    expect((await load(false)).getState().me?.zeeeRevocationUnknown).toBeFalsy();
  },
);

it("accepts the matching confirmation after another tab observes the committed DELETE", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const load = async (connected: boolean) => {
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: connected }),
    });
    await store.ensureLoaded();
    return store;
  };
  const attempt = (await load(true)).beginZeeeDisconnect("a")!;
  expect((await load(false)).getState().me?.zeeeRevocationUnknown).toBe(true);
  expect(await attempt.complete(true)).toBe(false);
  expect((await load(false)).getState().me?.zeeeRevocationUnknown).toBeFalsy();
});

it("keeps a newer Zeee disconnect pending when an earlier tab receives a rejection", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  let connected = true;
  const load = async () => {
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: connected }),
    });
    await store.ensureLoaded();
    return store;
  };
  const first = await load();
  const second = await load();
  const rejectFirst = first.beginZeeeDisconnect()!;
  second.beginZeeeDisconnect();
  rejectFirst.failed(true);
  await first.refresh();
  connected = false;
  expect((await load()).getState().me?.zeeeRevocationUnknown).toBe(true);
});

it("warns on a retried disconnect with no response record for this grant", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  let connected = true;
  const load = async () => {
    const store = createCurrentUserStore(OIDC_CONFIG, {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: connected }),
    });
    await store.ensureLoaded();
    return store;
  };
  const store = await load();
  store.markZeeeDisconnected(true);
  await store.refresh(); // A new grant must discard the earlier confirmation.
  connected = false;
  store.markZeeeDisconnected(undefined);
  expect(store.getState().me?.zeeeRevocationUnknown).toBe(true);
  expect((await load()).getState().me?.zeeeRevocationUnknown).toBe(true);
});

it("clears a Zeee warning on another tab's confirmation without waiting for /me", async () => {
  const { browser } = offlineBrowser();
  const writes = vi.spyOn(browser.localStorage, "setItem");
  setTokenProvider(() => "token");
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: false }),
  });
  const unsubscribe = store.subscribe(() => {});
  await store.ensureLoaded();
  store.markZeeeDisconnected(false);
  const key = writes.mock.calls.at(-1)![0];
  browser.localStorage.setItem(key, "0");
  browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
  expect(store.getState().me?.zeeeRevocationUnknown).toBeFalsy();
  unsubscribe();
  store.markZeeeDisconnected(false);
  browser.localStorage.setItem(key, "0");
  browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
  expect(store.getState().me?.zeeeRevocationUnknown).toBe(true);
  const stop = store.subscribe(() => {});
  expect(store.getState().me?.zeeeRevocationUnknown).toBeFalsy();
  stop();
});

it("keeps the latest local Zeee warning when storage still contains a stale value", async () => {
  const { browser } = offlineBrowser();
  setTokenProvider(() => "token");
  const store = createCurrentUserStore(OIDC_CONFIG, {
    fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: false }),
  });
  await store.ensureLoaded();
  store.markZeeeDisconnected(true);
  vi.spyOn(browser.localStorage, "setItem").mockImplementation(() => {
    throw new Error("storage blocked");
  });
  store.markZeeeDisconnected(false);
  await store.refresh();
  expect(store.getState().me?.zeeeRevocationUnknown).toBe(true);
});

it.each([true, false])(
  "preserves a newer warning until a fresh profile read (storage event delivered: %s)",
  async (delivered) => {
    const { browser } = offlineBrowser();
    const writes = vi.spyOn(browser.localStorage, "setItem");
    setTokenProvider(() => "token");
    const options = {
      fetch: async () => jsonResponse({ ...userResponse("alice"), zeee_connected: true }),
    };
    const store = createCurrentUserStore(OIDC_CONFIG, options);
    const other = createCurrentUserStore(OIDC_CONFIG, options);
    const unsubscribe = store.subscribe(() => {});
    await Promise.all([store.ensureLoaded(), other.ensureLoaded()]);
    const stale = store.refresh();
    other.markZeeeDisconnected(false);
    const key = writes.mock.calls.at(-1)![0];
    if (delivered) browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
    await stale;
    expect(browser.localStorage.getItem(key)).toBe("1");
    expect(store.getState().me?.zeeeRevocationUnknown).toBe(true);
    await store.refresh();
    expect(browser.localStorage.getItem(key)).toBeNull();
    expect(store.getState().me?.zeee_connected).toBe(true);
    unsubscribe();
  },
);

it("keeps a Zeee disconnect when an earlier profile refresh completes", async () => {
  setTokenProvider(() => "token-123");
  const linked = { ...userResponse("user-1"), zeee_connected: true };
  const store = createCurrentUserStore(OIDC_CONFIG, { fetch: async () => jsonResponse(linked) });
  await store.ensureLoaded();
  const stale = store.refresh();
  store.markZeeeDisconnected(true);
  await stale;
  expect(store.getState().me?.zeee_connected).toBe(false);
  await store.refresh();
  expect(store.getState().me?.zeee_connected).toBe(true);
});

it.each(["network", "server"])(
  "keeps the resolved identity after a background %s failure",
  async (failure) => {
    setTokenProvider(() => "token-123");
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse(userResponse("user-1", true)))
      .mockImplementationOnce(async () => {
        if (failure === "network") throw new TypeError("Network unavailable");
        return jsonResponse({ error: "Temporary outage" }, 503);
      });
    const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
    await store.ensureLoaded();
    await store.refresh();
    expect(store.getState()).toMatchObject({
      currentUserId: "user-1",
      isAdmin: false,
      isLoading: false,
      me: { id: "user-1" },
    });
    expect(store.getState().error).toContain(failure === "network" ? "Network unavailable" : "503");
  },
);

it("clears the resolved identity when a background refresh is unauthorized", async () => {
  setTokenProvider(() => "token-123");
  const fetchMock = vi
    .fn<FetchLike>()
    .mockResolvedValueOnce(jsonResponse(userResponse("user-1", true)))
    .mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));
  const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
  await store.ensureLoaded();
  await store.refresh();
  expect(store.getState()).toMatchObject({ currentUserId: null, isAdmin: false, me: null });
});

it("isolates overlapping user refreshes across authentication sessions", async () => {
  setTokenProvider(() => "token");
  const pending: Array<(response: Response) => void> = [];
  const fetchMock = vi.fn<FetchLike>(() => new Promise((resolve) => pending.push(resolve)));
  const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
  const oldRefresh = store.refresh();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  notifyAuthSessionEnded("logout");
  expect(store.getState().currentUserId).toBeNull();
  const newRefresh = store.refresh();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[0]!(jsonResponse(userResponse("old-user", true)));
  await oldRefresh;
  expect(store.getState().currentUserId).toBeNull();
  const concurrentNewRefresh = store.refresh();
  expect(concurrentNewRefresh).toBe(newRefresh);
  pending[1]!(jsonResponse(userResponse("new-user", false)));
  await Promise.all([newRefresh, concurrentNewRefresh]);
  expect(store.getState()).toMatchObject({ currentUserId: "new-user", isAdmin: false });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not overwrite a new session when the old user refresh finishes last", async () => {
  setTokenProvider(() => "token");
  const pending: Array<(response: Response) => void> = [];
  const fetchMock = vi.fn<FetchLike>(() => new Promise((resolve) => pending.push(resolve)));
  const store = createCurrentUserStore(OIDC_CONFIG, { fetch: fetchMock });
  const oldRefresh = store.refresh();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  notifyAuthSessionEnded("logout");
  const newRefresh = store.refresh();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[1]!(jsonResponse(userResponse("new-user", false)));
  await newRefresh;
  pending[0]!(jsonResponse(userResponse("old-user", true)));
  await oldRefresh;
  expect(store.getState()).toMatchObject({ currentUserId: "new-user", isAdmin: false });
});

function restoredSession(
  hasSession = true,
  options: { now?: () => number; offlineViewerRecord?: string; unverified?: boolean } = {},
) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const environment = {
    origin: "https://app.example",
    href: "https://app.example/channels",
    assign: vi.fn(),
    replaceUrl: vi.fn(),
    now: options.now ?? Date.now,
    storage,
    fetch: vi.fn(),
  };
  const binding = {
    issuer: OIDC_CONFIG.oidc!.issuer,
    clientId: OIDC_CONFIG.oidc!.clientId,
    redirectUri: "https://app.example/auth/callback",
    scope: OIDC_CONFIG.oidc!.scope,
    resource: null,
  };
  if (hasSession) {
    writeStoredSession(storage, JSON.stringify(binding), {
      accessToken: "saved-access",
      refreshToken: null,
      idToken: null,
      expiresAt: Date.now() + 60_000,
      viewer: options.unverified
        ? undefined
        : { apiBaseUrl: OIDC_CONFIG.apiBaseUrl, id: "cached-user" },
      offlineViewerRecord: options.offlineViewerRecord,
    });
  }
  return new OidcClient({ ...binding, resource: undefined, environment });
}

function offlineBrowser() {
  const network = {
    onLine: true,
    locks: { request: async <T>(_key: string, update: () => T) => update() },
  };
  const entries = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  const browser = Object.assign(new EventTarget(), { localStorage });
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("window", browser);
  return { browser, network };
}

it("reopens the verified account's cache offline without a session or any API requests", async () => {
  const { browser, network } = offlineBrowser();
  const retryOfflineLogin = vi.fn();
  setTokenProvider(() => "token");
  const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("cached-user", true)));
  const verified = createCurrentUserStore(OIDC_CONFIG, {
    session: restoredSession(),
    fetch: fetchMock,
  });
  await verified.ensureLoaded();
  expect(readOfflineViewer(OIDC_CONFIG)).toBe("cached-user");

  const online = createCurrentUserStore(OIDC_CONFIG, {
    session: restoredSession(false),
    allowOfflineViewer: true,
  });
  expect(online.getState().currentUserId).toBeNull();

  network.onLine = false;
  const reopened = createCurrentUserStore(OIDC_CONFIG, {
    session: restoredSession(false),
    allowOfflineViewer: true,
    retryOfflineLogin,
    fetch: fetchMock,
  });
  await reopened.ensureLoaded();
  await reopened.refresh();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(reopened.getState()).toMatchObject({
    currentUserId: "cached-user",
    isRestored: true,
    isAdmin: false,
  });
  await expect(reopened.waitForStartupVerification({ write: true })).rejects.toHaveProperty(
    "name",
    "SessionVerificationError",
  );
  const waitingRead = reopened.waitForStartupVerification();
  network.onLine = true;
  await reopened.ensureLoaded();
  expect(fetchMock).toHaveBeenCalledOnce();

  const loginRecord = await beginOfflineViewerLogin(OIDC_CONFIG);
  await rememberOfflineViewer(OIDC_CONFIG, "another-user", loginRecord!, () => true);
  browser.dispatchEvent(
    Object.assign(new Event("storage"), { key: offlineViewerKey(OIDC_CONFIG) }),
  );
  expect(reopened.getState().currentUserId).toBeNull();
  reopened.retryVerification();
  expect(retryOfflineLogin).toHaveBeenCalledOnce();
  await expect(waitingRead).rejects.toHaveProperty("name", "AbortError");
});

it("keeps a restored viewer read-only after the tab's access token expires", async () => {
  const { network } = offlineBrowser();
  const loginRecord = await beginOfflineViewerLogin(OIDC_CONFIG);
  await rememberOfflineViewer(OIDC_CONFIG, "cached-user", loginRecord!, () => true);
  network.onLine = false;
  let now = Date.now();
  const session = restoredSession(true, { now: () => now, offlineViewerRecord: loginRecord });
  const store = createCurrentUserStore(OIDC_CONFIG, { session, allowOfflineViewer: true });
  now += 120_000;
  network.onLine = true;
  expect(await session.getAccessToken()).toBeNull();
  expect(session.hasSession).toBe(false);
  expect(store.getState()).toMatchObject({ currentUserId: "cached-user", isRestored: true });
  expect(readOfflineViewer(OIDC_CONFIG)).toBe("cached-user");
  await expect(store.waitForStartupVerification({ write: true })).rejects.toHaveProperty(
    "name",
    "SessionVerificationError",
  );
});

it("closes a legacy tab's cached view at expiry when the durable viewer belongs to another account", async () => {
  const { network } = offlineBrowser();
  const loginRecord = await beginOfflineViewerLogin(OIDC_CONFIG);
  await rememberOfflineViewer(OIDC_CONFIG, "another-user", loginRecord!, () => true);
  network.onLine = false;
  let now = Date.now();
  const session = restoredSession(true, { now: () => now });
  const store = createCurrentUserStore(OIDC_CONFIG, { session, allowOfflineViewer: true });
  expect(store.getState().currentUserId).toBe("cached-user");

  now += 120_000;
  network.onLine = true;
  expect(await session.getAccessToken()).toBeNull();
  expect(store.getState().currentUserId).toBeNull();
  expect(readOfflineViewer(OIDC_CONFIG)).toBe("another-user");
});

it("keeps the durable viewer after expiry once startup verification has finished", async () => {
  const { network } = offlineBrowser();
  setTokenProvider(() => "token");
  let now = Date.now();
  const session = restoredSession(true, { now: () => now });
  const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("cached-user")));
  const store = createCurrentUserStore(OIDC_CONFIG, { session, fetch: fetchMock });
  await store.ensureLoaded();
  expect(store.getState().isRestored).toBeUndefined();
  expect(store.waitForStartupVerification()).toBeUndefined();

  now += 120_000;
  expect(await session.getAccessToken()).toBeNull();
  expect(store.getState().currentUserId).toBeNull();
  network.onLine = false;
  const reopened = createCurrentUserStore(OIDC_CONFIG, {
    session: restoredSession(false),
    allowOfflineViewer: true,
  });
  expect(reopened.getState().currentUserId).toBe("cached-user");
});

it("publishes the viewer after reloading an unverified callback session", async () => {
  offlineBrowser();
  setTokenProvider(() => "token");
  const loginRecord = await beginOfflineViewerLogin(OIDC_CONFIG);
  const session = restoredSession(true, { offlineViewerRecord: loginRecord, unverified: true });
  const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("cached-user")));
  const store = createCurrentUserStore(OIDC_CONFIG, { session, fetch: fetchMock });
  await store.ensureLoaded();
  expect(readOfflineViewer(OIDC_CONFIG)).toBe("cached-user");
});

it("clears the offline account on logout and does not reuse it for another API", async () => {
  const { network } = offlineBrowser();
  setTokenProvider(() => "token");
  const session = restoredSession();
  const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(userResponse("cached-user")));
  const verified = createCurrentUserStore(OIDC_CONFIG, { session, fetch: fetchMock });
  await verified.ensureLoaded();
  expect(readOfflineViewer(OIDC_CONFIG)).toBe("cached-user");
  network.onLine = false;
  const otherConfig = { ...OIDC_CONFIG, apiBaseUrl: "https://another-api.example" };
  const other = createCurrentUserStore(otherConfig, {
    session: restoredSession(false),
    allowOfflineViewer: true,
  });
  expect(other.getState().currentUserId).toBeNull();
  notifyAuthSessionEnded("logout");
  expect(verified.getState().currentUserId).toBeNull();
  await vi.waitFor(() => expect(readOfflineViewer(OIDC_CONFIG)).toBeNull());
});

it.each(["logout", "switch"] as const)(
  "does not restore the previous account after a cross-tab %s",
  async (action) => {
    offlineBrowser();
    setTokenProvider(() => "token");
    let complete!: (response: Response) => void;
    const fetchMock = vi.fn<FetchLike>(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const previousTab = createCurrentUserStore(OIDC_CONFIG, {
      session: restoredSession(),
      fetch: fetchMock,
    });
    const pending = previousTab.ensureLoaded();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    if (action === "logout") {
      await forgetOfflineViewer(OIDC_CONFIG, "cached-user");
    } else {
      const loginRecord = await beginOfflineViewerLogin(OIDC_CONFIG);
      await rememberOfflineViewer(OIDC_CONFIG, "another-user", loginRecord!, () => true);
    }
    complete(jsonResponse(userResponse("cached-user")));
    await pending;
    expect(readOfflineViewer(OIDC_CONFIG)).toBe(action === "logout" ? null : "another-user");
  },
);

it("migrates an existing configuration-bound viewer while offline", async () => {
  const { network } = offlineBrowser();
  network.onLine = false;
  createCurrentUserStore(OIDC_CONFIG, { session: restoredSession() });
  await vi.waitFor(() => expect(readOfflineViewer(OIDC_CONFIG)).toBe("cached-user"));
});

it("serves the same session's cache through a failure and releases reads only after verification", async () => {
  const session = restoredSession();
  const fetchMock = vi
    .fn<FetchLike>()
    .mockResolvedValueOnce(jsonResponse({}, 503))
    .mockResolvedValueOnce(jsonResponse(userResponse("cached-user", true)));
  const store = createCurrentUserStore(OIDC_CONFIG, { session, fetch: fetchMock });
  expect(store.getState()).toMatchObject({
    currentUserId: "cached-user",
    isRestored: true,
    isLoading: true,
    isAdmin: false,
  });
  const available = vi.fn();
  const waitingRead = store.waitForStartupVerification()!.then(available);
  await expect(store.waitForStartupVerification({ write: true })).rejects.toMatchObject({
    name: "SessionVerificationError",
    verificationFailed: false,
  });
  await store.ensureLoaded();
  await expect(store.waitForStartupVerification({ write: true })).rejects.toMatchObject({
    name: "SessionVerificationError",
    verificationFailed: true,
  });
  expect(available).not.toHaveBeenCalled();
  expect(store.getState()).toMatchObject({
    currentUserId: "cached-user",
    isRestored: true,
    isLoading: false,
    isAdmin: false,
  });
  await store.ensureLoaded();
  await waitingRead;
  expect(available).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(store.getState()).toMatchObject({ currentUserId: "cached-user", isAdmin: true });
  expect(store.waitForStartupVerification()).toBeUndefined();
  expect(session.getSavedViewer("https://another-api.example")).toBeNull();
});

it.each([200, 401, 403])(
  "invalidates the restored cache when verification returns %i for a different or denied session",
  async (status) => {
    const session = restoredSession();
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse(userResponse("another-user"), status),
    );
    const store = createCurrentUserStore(OIDC_CONFIG, { session, fetch: fetchMock });
    expect(store.getState().currentUserId).toBe("cached-user");
    await expect(store.waitForStartupVerification()).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getState().currentUserId).toBeNull();
    expect(session.hasSession).toBe(false);
  },
);
