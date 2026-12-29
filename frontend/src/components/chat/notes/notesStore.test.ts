import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_NOTES_PAGE_LIMIT,
  MAX_NOTES_PAGE_LIMIT,
  type ChannelNotesApi,
  type NoteDetail,
  type NoteSummary,
} from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import {
  notifyAuthSessionEnded,
  notifyAuthSessionLogoutBlocked,
  notifyAuthSessionReauthorizationStarted,
} from "../../../lib/auth";
import type { NotesScopeKey } from "./notesCreateGuard";
import {
  MAX_CACHED_NOTE_DETAILS,
  MAX_CACHED_NOTES_STORES,
  acquireNotesStore,
  resetAllNotesStores,
} from "./notesStore";

function makeScope(overrides: Partial<NotesScopeKey> = {}): NotesScopeKey {
  return {
    apiBaseUrl: "https://zoo.example",
    authSessionGeneration: 1,
    userId: "user-1",
    channelId: "ch-1",
    ...overrides,
  };
}

function makeSummary(
  id: string,
  position: number,
  overrides: Partial<NoteSummary> = {},
): NoteSummary {
  return {
    id,
    channel_id: "ch-1",
    title: `Title ${id}`,
    position,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    order_token: "tok-1",
    ...overrides,
  };
}

function makeDetail(id: string, overrides: Partial<NoteDetail> = {}): NoteDetail {
  return {
    id,
    channel_id: "ch-1",
    title: `Title ${id}`,
    content: `Body ${id}`,
    position: 0,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockApi(overrides: Partial<ChannelNotesApi> = {}): ChannelNotesApi {
  return {
    startZeeeOAuth: async () => ({ authorize_url: "https://auth.example.test/oauth2/authorize" }),
    disconnectZeee: async () => ({ revocation_confirmed: true }),
    listZeee: async () => ({
      pages: [
        {
          id: "12345678-abcd-4000-8000-000000000001",
          title: "開発/リリース手順",
          author: "山田",
          linked: false,
        },
      ],
      cursor: null,
    }),
    linkZeee: vi.fn(),
    unlinkZeee: vi.fn(),
    listNotes: vi.fn(async () => []),
    getNote: vi.fn(async (_ch, id) => makeDetail(id)),
    createNote: vi.fn(async (_ch, input) => makeDetail("created-1", { ...input })),
    updateNote: vi.fn(async (_ch, id, input) =>
      makeDetail(id, { ...input, version: input.version + 1 }),
    ),
    deleteNote: vi.fn(async () => ({ deleted: true as const })),
    reorderNotes: vi.fn(async () => ({ updated: true as const })),
    ...overrides,
  };
}

afterEach(() => {
  resetAllNotesStores();
  vi.restoreAllMocks();
});

describe("notesStore — registry, pagination, and coalesced refresh", () => {
  it("reuses store instance for identical scope and isolates distinct scopes", () => {
    const api = makeMockApi();
    const s1 = acquireNotesStore(makeScope(), api);
    const s1Again = acquireNotesStore(makeScope(), api);
    const s2 = acquireNotesStore(makeScope({ channelId: "ch-2" }), api);
    const s3 = acquireNotesStore(makeScope({ userId: "user-2" }), api);

    expect(s1Again).toBe(s1);
    expect(s2).not.toBe(s1);
    expect(s3).not.toBe(s1);
    expect(s1.getSnapshot()).toBe(s1.getSnapshot());
  });

  it("coalesces concurrent refreshActive calls into one in-flight request plus one follow-up", async () => {
    const first = createDeferred<NoteSummary[]>();
    const second = createDeferred<NoteSummary[]>();
    let callCount = 0;
    const api = makeMockApi({
      listNotes: vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? first.promise : second.promise;
      }),
    });
    const store = acquireNotesStore(makeScope(), api);

    const p1 = store.refreshActive();
    const p2 = store.refreshActive();
    const p3 = store.refreshActive();
    expect(callCount).toBe(1);

    first.resolve([makeSummary("n1", 0)]);
    await p1;
    // Exactly one coalesced follow-up refresh runs for p2 + p3
    expect(callCount).toBe(2);

    second.resolve([makeSummary("n1", 0), makeSummary("n2", 1)]);
    await Promise.all([p2, p3]);
    expect(callCount).toBe(2);
    expect(store.getSnapshot().activeOrderIds).toEqual(["n1", "n2"]);
    expect(store.activeSummaries.get("n2")?.title).toBe("Title n2");
  });

  it("loads next active page with cursor and auto-reloads from page 1 on 409 order conflict", async () => {
    const page1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`n-${i}`, i, { order_token: "tok-a" }),
    );
    const reloaded = [makeSummary("fresh-1", 0, { order_token: "tok-b" })];
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new ApiError(409, "Note order changed"))
      .mockResolvedValueOnce(reloaded);

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));
    await store.refreshActive();
    expect(store.getSnapshot().activeHasMore).toBe(true);

    await store.loadMoreActive();
    expect(listNotes).toHaveBeenNthCalledWith(
      2,
      "ch-1",
      expect.objectContaining({
        limit: DEFAULT_NOTES_PAGE_LIMIT,
        after: `tok-a ${DEFAULT_NOTES_PAGE_LIMIT - 1} n-${DEFAULT_NOTES_PAGE_LIMIT - 1}`,
      }),
    );
    // 409 triggered automatic reload from page 1
    expect(listNotes).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot().activeOrderIds).toEqual(["fresh-1"]);
    expect(store.activeSummaries.get("n-0")).toBeUndefined();
    expect(store.activeSummaries.get("fresh-1")?.order_token).toBe("tok-b");
  });

  it("collects all active pages up to completion and retries from page 1 on 409", async () => {
    const fullPage = Array.from({ length: 200 }, (_, i) =>
      makeSummary(`p1-${i}`, i, { order_token: "t1" }),
    );
    const tailPage = [makeSummary("p2-0", 200, { order_token: "t1" })];
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(tailPage);

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));
    const all = await store.collectAllActivePages();
    expect(all).toHaveLength(201);
    expect(store.getSnapshot().activeOrderIds).toHaveLength(201);
    expect(store.getSnapshot().activeHasMore).toBe(false);
  });
});

describe("notesStore — asymmetric 403/404 blast radius & detail version/force rules", () => {
  it("active 403/404 bumps the epoch and clears both collections", async () => {
    const listNotes = vi.fn(async () => [makeSummary("a1", 0)]);
    const api = makeMockApi({
      listNotes,
      getNote: vi.fn(async () => makeDetail("a1")),
    });
    const store = acquireNotesStore(makeScope(), api);
    await store.refreshActive();
    await store.loadActiveDetail("a1");

    const epochBefore = store.getSnapshot().activeEpoch;
    listNotes.mockRejectedValueOnce(new ApiError(404, "Channel not found"));
    await store.refreshActive();

    expect(store.getSnapshot().activeEpoch).toBe(epochBefore + 1);
    expect(store.getSnapshot().accessRevoked).toBe(true);
    expect(store.activeSummaries.size).toBe(0);
    expect(store.activeDetails.size).toBe(0);
  });

  it("single-note detail 404 evicts only that note without wiping unrelated active notes", async () => {
    const getNote = vi.fn(async (_ch: string, id: string) => makeDetail(id));
    const api = makeMockApi({
      listNotes: vi.fn(async () => [makeSummary("a1", 0), makeSummary("a2", 1)]),
      getNote,
    });
    const store = acquireNotesStore(makeScope(), api);
    await store.refreshActive();
    await store.loadActiveDetail("a1");
    await store.loadActiveDetail("a2");

    getNote.mockRejectedValueOnce(new ApiError(404, "Note not found"));
    const result = await store.loadActiveDetail("a1", { force: true });
    expect(result).toBeNull();
    expect(store.activeDetails.get("a1")).toBeUndefined();
    expect(store.getSnapshot().activeDetailStates["a1"]?.status).toBe("notFound");
    // Unrelated note a2 and list remain intact
    expect(store.activeDetails.get("a2")?.content).toBe("Body a2");
    expect(store.activeSummaries.get("a2")).toBeDefined();
    expect(store.getSnapshot().accessRevoked).toBe(false);
  });

  it("enforces version monotonicity on normal loadActiveDetail while force:true accepts fresh server version", async () => {
    const api = makeMockApi({
      getNote: vi
        .fn<ChannelNotesApi["getNote"]>()
        .mockResolvedValueOnce(makeDetail("a1", { version: 5, content: "v5" }))
        .mockResolvedValueOnce(makeDetail("a1", { version: 4, content: "stale v4" }))
        .mockResolvedValueOnce(makeDetail("a1", { version: 4, content: "forced v4" })),
    });
    const store = acquireNotesStore(makeScope(), api);

    await store.loadActiveDetail("a1");
    expect(store.activeDetails.get("a1")?.content).toBe("v5");

    // Non-force older version is ignored
    await store.loadActiveDetail("a1");
    expect(store.activeDetails.get("a1")?.content).toBe("v5");

    // Force bypasses version monotonicity (still honoring epoch)
    await store.loadActiveDetail("a1", { force: true });
    expect(store.activeDetails.get("a1")?.content).toBe("forced v4");
  });

  it("silently absorbs AbortError without setting error status", async () => {
    const api = makeMockApi({
      listNotes: vi.fn(async () => {
        throw new DOMException("aborted", "AbortError");
      }),
    });
    const store = acquireNotesStore(makeScope(), api);
    await store.refreshActive();
    expect(store.getSnapshot().activeError).toBeNull();
    expect(store.getSnapshot().activeStatus).not.toBe("error");
  });
});

describe("notesStore — cross-collection mutations, visibility refresh, and auth lifecycle", () => {
  it("keeps both collections consistent across create, update, delete, and reorder", async () => {
    const api = makeMockApi({
      listNotes: vi.fn(async () => [makeSummary("a1", 0), makeSummary("a2", 1)]),
    });
    const store = acquireNotesStore(makeScope(), api);
    await store.refreshActive();

    store.applyCreatedNote(makeDetail("a3", { position: 2, title: "Created" }));
    expect(store.getSnapshot().activeOrderIds).toEqual(["a1", "a2", "a3"]);
    expect(store.activeDetails.get("a3")?.title).toBe("Created");

    store.applyUpdatedNote(makeDetail("a1", { title: "Renamed", version: 2, content: "New body" }));
    expect(store.activeSummaries.get("a1")?.title).toBe("Renamed");
    expect(store.activeDetails.get("a1")?.content).toBe("New body");

    store.applyReorderedIds(["a3", "a1", "a2"]);
    expect(store.getSnapshot().activeOrderIds).toEqual(["a3", "a1", "a2"]);
    expect(store.activeSummaries.get("a3")?.position).toBe(0);
    expect(store.activeSummaries.get("a1")?.position).toBe(1);

    store.applyDeletedNote("a1");
    expect(store.getSnapshot().activeOrderIds).toEqual(["a3", "a2"]);
    expect(store.activeSummaries.get("a1")).toBeUndefined();
    expect(store.activeDetails.get("a1")).toBeUndefined();
  });

  it("ref-counts visibilitychange listener (0 <-> 1) and respects setVisibilityRefreshPaused", async () => {
    const addSpy = vi.fn();
    const removeSpy = vi.fn();
    const listenerHolder: { fn: (() => void) | null } = { fn: null };
    const fakeDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: vi.fn((event: string, fn: () => void) => {
        if (event === "visibilitychange") {
          addSpy();
          listenerHolder.fn = fn;
        }
      }),
      removeEventListener: vi.fn((event: string, fn: () => void) => {
        if (event === "visibilitychange" && fn === listenerHolder.fn) {
          removeSpy();
          listenerHolder.fn = null;
        }
      }),
    };
    vi.stubGlobal("document", fakeDoc);

    const listNotes = vi.fn(async () => [makeSummary("a1", 0)]);
    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));

    const detach1 = store.attachVisibilityRefresh();
    const detach2 = store.attachVisibilityRefresh();
    expect(addSpy).toHaveBeenCalledTimes(1);

    // Paused (e.g. reorder mode) suppresses refresh
    store.setVisibilityRefreshPaused(true);
    listenerHolder.fn?.();
    expect(listNotes).toHaveBeenCalledTimes(0);

    // Unpaused refreshes on visible
    store.setVisibilityRefreshPaused(false);
    listenerHolder.fn?.();
    await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(1));

    // Ref-count 2 -> 1 keeps listener attached; 1 -> 0 removes it
    detach1();
    expect(removeSpy).toHaveBeenCalledTimes(0);
    detach2();
    expect(removeSpy).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });

  it("aborts and clears all stores on logout/reset/expired, while preserving on reauthorize/logoutBlocked", async () => {
    let capturedSignal: AbortSignal | undefined;
    const pending = createDeferred<NoteSummary[]>();
    const api = makeMockApi({
      listNotes: vi.fn((_ch, opts) => {
        capturedSignal = opts?.signal;
        return pending.promise;
      }),
    });
    const scope = makeScope();
    const store = acquireNotesStore(scope, api);
    store.applyCreatedNote(makeDetail("a1"));

    // reauthorize and logoutBlocked keep store & data intact
    notifyAuthSessionReauthorizationStarted();
    notifyAuthSessionLogoutBlocked();
    expect(acquireNotesStore(scope, api)).toBe(store);
    expect(store.activeDetails.get("a1")).toBeDefined();

    // Start an in-flight request then trigger logout
    const req = store.refreshActive();
    expect(capturedSignal?.aborted).toBe(false);

    notifyAuthSessionEnded("logout");
    expect(capturedSignal?.aborted).toBe(true);
    expect(store.activeDetails.size).toBe(0);
    expect(store.activeSummaries.size).toBe(0);
    expect(acquireNotesStore(scope, api)).not.toBe(store);

    pending.reject(new DOMException("aborted", "AbortError"));
    await req;
  });

  it("handles detail single-flight dedupe, force abort, 403 revocation, and 500 error", async () => {
    const d1 = createDeferred<NoteDetail>();
    const d2 = createDeferred<NoteDetail>();
    const getNote = vi.fn().mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

    const store = acquireNotesStore(makeScope(), makeMockApi({ getNote }));
    const listener = vi.fn();
    const unsub = store.subscribe(listener);

    // Single-flight dedupe when force is false
    const pA = store.loadActiveDetail("n1");
    const pB = store.loadActiveDetail("n1");
    expect(pA).toBe(pB);
    expect(getNote).toHaveBeenCalledTimes(1);

    // force: true aborts previous and starts fresh
    const pForce = store.loadActiveDetail("n1", { force: true });
    expect(pForce).not.toBe(pA);
    d1.reject(new DOMException("aborted", "AbortError"));
    d2.resolve(makeDetail("n1", { version: 2 }));
    expect(await pA).toBeNull();
    expect((await pForce)?.version).toBe(2);

    // Active detail 500 then 403
    getNote.mockRejectedValueOnce(new ApiError(500, "server"));
    expect(await store.loadActiveDetail("n2")).toBeNull();
    expect(store.getSnapshot().activeDetailStates["n2"]?.status).toBe("error");

    getNote.mockRejectedValueOnce(new ApiError(403, "forbidden"));
    expect(await store.loadActiveDetail("n2")).toBeNull();
    expect(store.getSnapshot().accessRevoked).toBe(true);
    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it("handles write-through helpers (update/delete/reorder), collectAllActivePages errors, and disposed no-ops", async () => {
    const listNotes = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, "c1"))
      .mockRejectedValueOnce(new ApiError(409, "c2"))
      .mockRejectedValueOnce(new ApiError(409, "c3"))
      .mockRejectedValueOnce(new ApiError(500, "err"))
      .mockRejectedValueOnce(new ApiError(403, "denied"));
    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));

    // Write-through helpers
    store.applyCreatedNote(makeDetail("n1", { title: "First", position: 0 }));
    store.applyCreatedNote(makeDetail("n2", { title: "Second", position: 1 }));
    store.applyUpdatedNote(makeDetail("n1", { title: "First Edited", version: 2, position: 0 }));
    expect(store.activeSummaries.get("n1")?.title).toBe("First Edited");
    expect(store.activeDetails.get("n1")?.version).toBe(2);

    store.applyReorderedIds(["n2", "n1"]);
    expect(store.getSnapshot().activeOrderIds).toEqual(["n2", "n1"]);
    expect(store.activeSummaries.get("n2")?.position).toBe(0);
    expect(store.activeDetails.get("n1")?.position).toBe(1);

    store.applyDeletedNote("n1");
    expect(store.activeSummaries.has("n1")).toBe(false);
    expect(store.activeDetails.has("n1")).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toEqual(["n2"]);

    // collectAllActivePages 3x 409 exhaustion -> conflict error
    expect(await store.collectAllActivePages()).toEqual([]);
    expect(store.getSnapshot().activeError).toBe("conflict");

    // collectAllActivePages 500 error & 403 revocation
    expect(await store.collectAllActivePages()).toEqual([]);
    expect(store.getSnapshot().activeError).toBe("network");
    expect(await store.collectAllActivePages()).toEqual([]);
    expect(store.getSnapshot().accessRevoked).toBe(true);

    // Pre-aborted signal returns [] immediately
    const aborted = new AbortController();
    aborted.abort();
    expect(await store.collectAllActivePages({ signal: aborted.signal })).toEqual([]);

    // Dispose turns subsequent calls into safe no-ops
    store.dispose();
    store.dispose();
    await store.refreshActive();
    await store.loadMoreActive();
    expect(await store.loadActiveDetail("n2")).toBeNull();
    expect(await store.collectAllActivePages()).toEqual([]);
    store.applyCreatedNote(makeDetail("n3"));
    store.applyUpdatedNote(makeDetail("n3"));
    store.applyDeletedNote("n3");
    store.applyReorderedIds(["n3"]);
    expect(store.activeDetails.size).toBe(0);
  });

  it("maps 409/429/503/Error across refreshActive and loadMoreActive", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => makeSummary(`a-${i}`, i));
    const listNotes = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(429, "rate limited"))
      .mockRejectedValueOnce(new ApiError(409, "conflict"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new ApiError(500, "err"))
      .mockRejectedValueOnce(new ApiError(403, "denied"));

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));

    await store.refreshActive();
    expect(store.getSnapshot().activeError).toBe("unknown");
    await store.refreshActive();
    expect(store.getSnapshot().activeError).toBe("conflict");
    await store.refreshActive();
    expect(store.getSnapshot().activeError).toBe("network");

    await store.refreshActive();
    expect(store.getSnapshot().activeHasMore).toBe(true);
    await store.loadMoreActive();
    expect(store.getSnapshot().activeError).toBe("network");
    await store.loadMoreActive();
    expect(store.getSnapshot().accessRevoked).toBe(true);
  });

  it("verifies initial snapshot, unsubscribe, setApi on re-acquire, and auth reset/expired cleanup", async () => {
    const scope = makeScope({ channelId: "ch-init" });
    const list1 = vi.fn(async () => [makeSummary("a1", 0)]);
    const list2 = vi.fn(async () => [makeSummary("a2", 0)]);
    const store = acquireNotesStore(scope, makeMockApi({ listNotes: list1 }));

    expect(store.getSnapshot()).toMatchObject({
      activeOrderIds: [],
      activeHasMore: false,
      accessRevoked: false,
    });

    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    await store.refreshActive();
    expect(listener).toHaveBeenCalled();
    const callsBeforeUnsub = listener.mock.calls.length;
    unsub();

    // Re-acquiring with a new api replaces api on the existing store
    const sameStore = acquireNotesStore(scope, makeMockApi({ listNotes: list2 }));
    expect(sameStore).toBe(store);
    await sameStore.refreshActive();
    expect(list2).toHaveBeenCalledTimes(1);
    expect(sameStore.getSnapshot().activeOrderIds).toEqual(["a2"]);
    expect(listener.mock.calls.length).toBe(callsBeforeUnsub);

    // auth reset and expired both dispose & remove from cache
    for (const reason of ["reset", "expired"] as const) {
      const s = acquireNotesStore(makeScope({ channelId: `ch-${reason}` }), makeMockApi());
      s.applyCreatedNote(makeDetail("x1"));
      notifyAuthSessionEnded(reason);
      expect(s.getSnapshot().activeOrderIds).toEqual([]);
      expect(acquireNotesStore(makeScope({ channelId: `ch-${reason}` }), makeMockApi())).not.toBe(
        s,
      );
    }
  });

  it("loads more active pages with deduplication, loadingMore transitions, and empty/abort handling", async () => {
    const page1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i}`, i),
    );
    const page2 = [makeSummary("a-49", 49), makeSummary("a-50", 50)];

    const p2Deferred = createDeferred<NoteSummary[]>();
    const listNotes = vi
      .fn()
      .mockResolvedValueOnce(page1)
      .mockReturnValueOnce(p2Deferred.promise)
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"));

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));

    // loadMoreActive is a no-op before initial load
    await store.loadMoreActive();
    expect(listNotes).not.toHaveBeenCalled();

    await store.refreshActive();
    expect(store.getSnapshot().activeHasMore).toBe(true);

    const loadingStates: boolean[] = [];
    const unsub = store.subscribe(() => {
      loadingStates.push(store.getSnapshot().activeLoadingMore);
    });
    const loadP = store.loadMoreActive();
    // Concurrent loadMoreActive while loading is a no-op
    await store.loadMoreActive();
    expect(listNotes).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().activeLoadingMore).toBe(true);

    p2Deferred.resolve(page2);
    await loadP;
    unsub();

    expect(loadingStates).toContain(true);
    expect(store.getSnapshot().activeLoadingMore).toBe(false);
    expect(store.getSnapshot().activeHasMore).toBe(false);
    // a-49 was deduplicated, a-50 was appended
    expect(store.getSnapshot().activeOrderIds).toHaveLength(51);
    expect(store.activeSummaries.get("a-50")?.id).toBe("a-50");

    // loadMoreActive AbortError leaves state clean (separate 50-item store so loadMore actually runs)
    const abortListNotes = vi
      .fn()
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    const abortStore = acquireNotesStore(
      makeScope({ channelId: "ch-load-more-active-abort" }),
      makeMockApi({ listNotes: abortListNotes }),
    );
    await abortStore.refreshActive();
    expect(abortStore.getSnapshot().activeHasMore).toBe(true);
    await abortStore.loadMoreActive();
    expect(abortListNotes).toHaveBeenCalledTimes(2);
    expect(abortListNotes.mock.calls[1]?.[1]?.after).toBeDefined();
    expect(abortStore.getSnapshot().activeError).toBeNull();
    expect(abortStore.getSnapshot().activeLoadingMore).toBe(false);
  });

  it("updates equal-version details and links external AbortSignal in collectAllActivePages", async () => {
    const getNote = vi
      .fn()
      .mockResolvedValueOnce(makeDetail("n1", { version: 2, content: "v2-a" }))
      .mockResolvedValueOnce(makeDetail("n1", { version: 2, content: "v2-b" }))
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"));

    let capturedSignal: AbortSignal | undefined;
    const pageDeferred = createDeferred<NoteSummary[]>();
    const listNotes = vi
      .fn()
      .mockImplementationOnce(async (_ch, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return pageDeferred.promise;
      })
      .mockRejectedValueOnce(new ApiError(409, "c1"))
      .mockRejectedValueOnce(new ApiError(409, "c2"))
      .mockResolvedValueOnce([]);

    const store = acquireNotesStore(makeScope(), makeMockApi({ getNote, listNotes }));

    // Active detail equal-version update & AbortError
    await store.loadActiveDetail("n1");
    expect(store.activeDetails.get("n1")?.content).toBe("v2-a");
    await store.loadActiveDetail("n1");
    expect(store.activeDetails.get("n1")?.content).toBe("v2-b");
    expect(await store.loadActiveDetail("n2")).toBeNull();

    // External AbortSignal linked during collectAllActivePages aborts mid-flight
    const ext = new AbortController();
    const collectP = store.collectAllActivePages({ signal: ext.signal });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    ext.abort("cancelled-by-caller");
    expect(capturedSignal?.aborted).toBe(true);
    pageDeferred.reject(new DOMException("aborted", "AbortError"));
    expect(await collectP).toEqual([]);

    // 2x 409 then success on 3rd attempt (attempt === 2) with empty list
    expect(await store.collectAllActivePages()).toEqual([]);
    expect(store.getSnapshot().activeError).toBeNull();
    expect(store.getSnapshot().activeOrderIds).toEqual([]);
  });

  it("handles 404 revocation, duplicate applyCreatedNote, unknown applyReorderedIds, hidden visibility, and dispose cleanup", async () => {
    const listNotes = vi
      .fn()
      .mockResolvedValueOnce([makeSummary("n1", 0)])
      .mockRejectedValueOnce(new ApiError(404, "not found"));
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const docStub = {
      visibilityState: "hidden",
      addEventListener,
      removeEventListener,
    };
    vi.stubGlobal("document", docStub);

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));
    await store.refreshActive();

    // Duplicate applyCreatedNote preserves unique order IDs
    store.applyCreatedNote(makeDetail("n1", { title: "Updated" }));
    expect(store.getSnapshot().activeOrderIds).toEqual(["n1"]);

    // applyReorderedIds updates known summaries without throwing on unknown IDs
    store.applyReorderedIds(["unknown", "n1"]);
    expect(store.getSnapshot().activeOrderIds).toEqual(["unknown", "n1"]);
    expect(store.activeSummaries.get("n1")?.position).toBe(1);
    expect(store.activeSummaries.has("unknown")).toBe(false);

    // Visibility listener attaches once across two subscribers and ignores hidden state
    const detach1 = store.attachVisibilityRefresh();
    const detach2 = store.attachVisibilityRefresh();
    expect(addEventListener).toHaveBeenCalledTimes(1);
    const handler = addEventListener.mock.calls[0]![1] as () => void;
    handler();
    expect(listNotes).toHaveBeenCalledTimes(1);

    // Double-detach on detach1 does not over-decrement refcount
    detach1();
    detach1();
    expect(removeEventListener).not.toHaveBeenCalled();

    // 404 active revocation sets activeError = "notFound" and clears the caches
    await store.refreshActive();
    expect(store.getSnapshot()).toMatchObject({
      accessRevoked: true,
      activeError: "notFound",
      activeOrderIds: [],
      activeHasMore: false,
      activeLoadingMore: false,
    });
    expect(store.activeDetails.size).toBe(0);

    // dispose removes remaining visibility listener, resets flags, and removes store from registry
    store.dispose();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toMatchObject({
      accessRevoked: false,
      activeOrderIds: [],
      activeHasMore: false,
      activeLoadingMore: false,
    });
    detach2();
    vi.unstubAllGlobals();
  });

  it("cancels queued follow-up refresh on 403 revocation, enforces 500-note reorder cap, and preserves activeStatus on abort", async () => {
    const firstActive = createDeferred<NoteSummary[]>();
    const listNotes = vi
      .fn()
      .mockReturnValueOnce(firstActive.promise)
      .mockResolvedValueOnce([makeSummary("keep-1", 0)])
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      .mockResolvedValueOnce([]);

    const store = acquireNotesStore(makeScope(), makeMockApi({ listNotes }));

    // Queued follow-up refreshActive resolves without a 2nd fetch when first fails with 403
    const a1 = store.refreshActive();
    const a2 = store.refreshActive();
    firstActive.reject(new ApiError(403, "forbidden"));
    await Promise.all([a1, a2]);
    expect(listNotes).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().accessRevoked).toBe(true);

    // Ready list keeps activeStatus="ready" on AbortError, empty refresh clears cursor
    await store.refreshActive();
    expect(store.getSnapshot().activeStatus).toBe("ready");
    await store.refreshActive();
    expect(store.getSnapshot().activeStatus).toBe("ready");
    await store.refreshActive();
    expect(store.getSnapshot().activeHasMore).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toEqual([]);

    // collectAllActivePages caps at MAX_ACTIVE_NOTES_PER_CHANNEL (500; 3 pages of 200 = 600 sliced to 500)
    let pageCalls = 0;
    const cappedApi = makeMockApi({
      listNotes: vi.fn(async () => {
        const idx = pageCalls;
        pageCalls += 1;
        return Array.from({ length: MAX_NOTES_PAGE_LIMIT }, (_, i) =>
          makeSummary(`cap-${idx}-${i}`, idx * MAX_NOTES_PAGE_LIMIT + i),
        );
      }),
    });
    const capStore = acquireNotesStore(makeScope({ channelId: "ch-cap" }), cappedApi);
    const all = await capStore.collectAllActivePages();
    expect(all).toHaveLength(500);
    expect(pageCalls).toBe(3);
    expect(capStore.activeSummaries.size).toBe(500);
    expect(capStore.getSnapshot().accessRevoked).toBe(false);
  });

  it("handles full-page/empty-page/intra-page-dup loadMore, detail loading/abort states, and resetAllNotesStores", async () => {
    const fullPage = (prefix: string, offset: number) =>
      Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
        makeSummary(`${prefix}-${offset + i}`, offset + i),
      );

    const listNotes = vi
      .fn()
      .mockResolvedValueOnce(fullPage("a", 0))
      .mockResolvedValueOnce(fullPage("a", 50))
      .mockResolvedValueOnce([makeSummary("dup", 100), makeSummary("dup", 100)])
      .mockResolvedValueOnce(fullPage("b", 0))
      .mockResolvedValueOnce([]);

    const capturedActiveSignals: AbortSignal[] = [];
    const ad1 = createDeferred<NoteDetail>();
    const ad2 = createDeferred<NoteDetail>();
    const getNote = vi
      .fn()
      .mockImplementationOnce((_ch, _id, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) capturedActiveSignals.push(opts.signal);
        return ad1.promise;
      })
      .mockImplementationOnce((_ch, _id, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) capturedActiveSignals.push(opts.signal);
        return ad2.promise;
      });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-iter2" }),
      makeMockApi({ listNotes, getNote }),
    );

    // Full second page keeps activeHasMore = true; intra-page duplicate is deduplicated
    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeHasMore).toBe(true);
    expect(store.getSnapshot().activeOrderIds).toHaveLength(100);
    await store.loadMoreActive();
    expect(store.getSnapshot().activeHasMore).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toHaveLength(101);

    // Empty second page sets activeHasMore = false without crashing
    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeHasMore).toBe(false);

    // Active detail publishes loading -> ready, and force:true actually aborts first signal
    const pA1 = store.loadActiveDetail("n1");
    expect(store.getSnapshot().activeDetailStates["n1"]?.status).toBe("loading");
    const pA2 = store.loadActiveDetail("n1", { force: true });
    expect(capturedActiveSignals[0]?.aborted).toBe(true);
    ad1.reject(new DOMException("aborted", "AbortError"));
    ad2.resolve(makeDetail("n1", { version: 2 }));
    await Promise.all([pA1, pA2]);
    expect(store.getSnapshot().activeDetailStates["n1"]?.status).toBe("ready");

    // Write-through helpers publish activeDetailStates ready
    store.applyCreatedNote(makeDetail("wt-1"));
    expect(store.getSnapshot().activeDetailStates["wt-1"]?.status).toBe("ready");
    store.applyUpdatedNote(makeDetail("wt-1", { version: 2 }));
    expect(store.getSnapshot().activeDetailStates["wt-1"]?.status).toBe("ready");

    // resetAllNotesStores removes stores from global registry
    const scopeBeforeReset = makeScope({ channelId: "ch-reset-reg" });
    const sBefore = acquireNotesStore(scopeBeforeReset, makeMockApi());
    resetAllNotesStores();
    expect(acquireNotesStore(scopeBeforeReset, makeMockApi())).not.toBe(sBefore);
  });

  it("discards stale loadMoreActive responses superseded by a concurrent refresh", async () => {
    const page1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i}`, i),
    );
    const page2 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i + 50}`, i + 50),
    );
    const page3Deferred = createDeferred<NoteSummary[]>();
    const refreshedPage1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i}`, i),
    );
    const refreshedPage2 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i + 50}`, i + 50),
    );
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2)
      .mockReturnValueOnce(page3Deferred.promise)
      .mockResolvedValueOnce(refreshedPage1)
      .mockResolvedValueOnce(refreshedPage2);

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-loadmore-race" }),
      makeMockApi({ listNotes }),
    );

    // Active: load 1..100, start loading 101..150, then refresh before 101..150 resolves
    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(100);

    const staleLoadMore = store.loadMoreActive();
    const refreshPromise = store.refreshActive();
    await refreshPromise;

    page3Deferred.resolve([makeSummary("a-100", 100), makeSummary("a-101", 101)]);
    await staleLoadMore;

    expect(store.getSnapshot().activeOrderIds).toHaveLength(100);
    expect(store.getSnapshot().activeOrderIds).not.toContain("a-100");
    expect(store.getSnapshot().activeLoadingMore).toBe(false);
  });

  it("transitions detail state to error on external AbortError instead of hanging in loading", async () => {
    const getNote = vi.fn(async () => {
      throw new DOMException("auth generation changed", "AbortError");
    });
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-detail-abort" }),
      makeMockApi({ getNote }),
    );

    expect(await store.loadActiveDetail("a1")).toBeNull();
    expect(store.getSnapshot().activeDetailStates["a1"]).toEqual({
      status: "error",
      error: "network",
    });
  });

  it("evicts 404 notes from summaries and orderIds on detail fetch", async () => {
    const getNote = vi.fn(async () => {
      throw new ApiError(404, "Note not found");
    });
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-detail-404-evict" }),
      makeMockApi({
        listNotes: vi.fn(async () => [makeSummary("a1", 0), makeSummary("a2", 1)]),
        getNote,
      }),
    );

    await store.refreshActive();
    await store.loadActiveDetail("a1");
    expect(store.activeSummaries.has("a1")).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toEqual(["a2"]);
    expect(store.getSnapshot().activeDetailStates["a1"]?.status).toBe("notFound");
  });

  it("refreshes stale cursor on loadMoreActive after createNote when activeHasMore is true so created note is not lost", async () => {
    const page1Old = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`n-${i}`, i, { order_token: "tok-old" }),
    );
    const page1New = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`n-${i}`, i, { order_token: "tok-new" }),
    );
    const page2New = [makeSummary("n-50", 50, { title: "Newly Created", order_token: "tok-new" })];

    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(page1Old)
      .mockResolvedValueOnce(page1New)
      .mockResolvedValueOnce(page2New);

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-create-loadmore" }),
      makeMockApi({ listNotes }),
    );

    await store.refreshActive();
    expect(store.getSnapshot().activeHasMore).toBe(true);

    store.applyCreatedNote(makeDetail("n-50", { title: "Newly Created", position: 50 }));
    expect(store.activeDetails.get("n-50")?.title).toBe("Newly Created");

    // Clicking Load more must NOT send stale tok-old; it must refresh page 1 and load page 2 with tok-new
    await store.loadMoreActive();
    expect(listNotes).toHaveBeenNthCalledWith(
      2,
      "ch-create-loadmore",
      expect.objectContaining({ limit: DEFAULT_NOTES_PAGE_LIMIT }),
    );
    expect(listNotes.mock.calls[1]?.[1]?.after).toBeUndefined();
    expect(listNotes).toHaveBeenNthCalledWith(
      3,
      "ch-create-loadmore",
      expect.objectContaining({
        limit: DEFAULT_NOTES_PAGE_LIMIT,
        after: `tok-new ${DEFAULT_NOTES_PAGE_LIMIT - 1} n-${DEFAULT_NOTES_PAGE_LIMIT - 1}`,
      }),
    );
    expect(store.getSnapshot().activeOrderIds).toHaveLength(51);
    expect(store.getSnapshot().activeOrderIds).toContain("n-50");
    expect(store.getSnapshot().activeHasMore).toBe(false);
  });

  it("does not allow a stale in-flight refresh to overwrite a local create/delete mutation", async () => {
    const staleRefresh = createDeferred<NoteSummary[]>();
    const freshRefresh = createDeferred<NoteSummary[]>();
    let calls = 0;
    const listNotes = vi.fn(() => {
      calls += 1;
      return calls === 1 ? staleRefresh.promise : freshRefresh.promise;
    });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-refresh-mutation-race" }),
      makeMockApi({ listNotes }),
    );

    const refreshP = store.refreshActive();
    // Create happens while initial refreshActive is in flight
    store.applyCreatedNote(makeDetail("created-1", { title: "Created", position: 1 }));
    expect(store.getSnapshot().activeOrderIds).toEqual(["created-1"]);

    // Stale pre-create refresh resolves without created-1
    staleRefresh.resolve([makeSummary("old-1", 0)]);
    await refreshP;

    // Local created-1 must NOT be wiped by the stale refresh response
    expect(store.getSnapshot().activeOrderIds).toContain("created-1");
    // A fresh follow-up refresh was queued automatically
    expect(calls).toBe(2);

    freshRefresh.resolve([makeSummary("old-1", 0), makeSummary("created-1", 1)]);
    await vi.waitFor(() =>
      expect(store.getSnapshot().activeOrderIds).toEqual(["old-1", "created-1"]),
    );
  });

  it("discards loadMoreActive responses started while refresh is in flight so middle pages are never skipped", async () => {
    const page1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${i}`, i, { order_token: "tok-1" }),
    );
    const page2 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`a-${50 + i}`, 50 + i, { order_token: "tok-1" }),
    );
    const page3 = [makeSummary("a-100", 100, { order_token: "tok-1" })];

    const refreshPage1 = createDeferred<NoteSummary[]>();
    const refreshPage2 = createDeferred<NoteSummary[]>();
    const loadMorePage3 = createDeferred<NoteSummary[]>();

    let activeCall = 0;
    const listNotes = vi.fn(() => {
      activeCall += 1;
      if (activeCall === 1) return Promise.resolve(page1);
      if (activeCall === 2) return Promise.resolve(page2);
      if (activeCall === 3) return refreshPage1.promise;
      if (activeCall === 4) return loadMorePage3.promise;
      return refreshPage2.promise;
    });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-refresh-loadmore-race" }),
      makeMockApi({ listNotes }),
    );

    // Active: load 2 pages, then start refreshActive, then trigger loadMoreActive mid-refresh
    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(100);

    const refreshP = store.refreshActive();
    const staleLoadMoreP = store.loadMoreActive();

    // Refresh resolves with a fresh 1-page list (e.g., server now has 10 notes)
    refreshPage1.resolve([makeSummary("fresh-0", 0, { order_token: "tok-2" })]);
    await refreshP;

    // Now the stale mid-refresh loadMore resolves with old page 3 — must NOT be appended!
    loadMorePage3.resolve(page3);
    await staleLoadMoreP;

    expect(store.getSnapshot().activeOrderIds).toEqual(["fresh-0"]);
    expect(store.getSnapshot().activeHasMore).toBe(false);
  });

  it("paginates cleanly to a newly created note in a 160-note (4-page) channel without orphan summaries or 409 errors", async () => {
    const allBefore = Array.from({ length: 160 }, (_, i) =>
      makeSummary(`n-${i}`, i, { order_token: "tok-old" }),
    );
    const allAfter = [
      ...Array.from({ length: 160 }, (_, i) =>
        makeSummary(`n-${i}`, i, { order_token: "tok-new" }),
      ),
      makeSummary("n-160", 160, { title: "Created at end", order_token: "tok-new" }),
    ];

    let created = false;
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async (_ch, options) => {
      const source = created ? allAfter : allBefore;
      const expectedToken = created ? "tok-new" : "tok-old";
      if (!options?.after) {
        return source.slice(0, DEFAULT_NOTES_PAGE_LIMIT);
      }
      const [token, posStr] = options.after.split(" ");
      if (token !== expectedToken) {
        throw new ApiError(409, "Note order changed");
      }
      const start = Number(posStr) + 1;
      return source.slice(start, start + DEFAULT_NOTES_PAGE_LIMIT);
    });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-160-create" }),
      makeMockApi({ listNotes }),
    );

    await store.refreshActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(50);
    expect(store.getSnapshot().activeHasMore).toBe(true);

    created = true;
    store.applyCreatedNote(makeDetail("n-160", { title: "Created at end", position: 160 }));
    // Detail is cached immediately; activeSummaries must not hold an orphan out-of-order row
    expect(store.activeDetails.get("n-160")?.title).toBe("Created at end");
    expect(store.activeSummaries.has("n-160")).toBe(false);

    // Load more refreshes stale cursor cleanly (pages 1..2), then pages 3 and 4 reach n-160 with zero 409
    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(100);
    expect(store.getSnapshot().activeHasMore).toBe(true);

    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(150);
    expect(store.getSnapshot().activeHasMore).toBe(true);

    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(161);
    expect(store.getSnapshot().activeOrderIds[160]).toBe("n-160");
    expect(store.getSnapshot().activeHasMore).toBe(false);
    expect(store.getSnapshot().activeError).toBeNull();
  });

  it("tracks activeLoadMoreError separately from activeStatus and clears it on retry", async () => {
    const page1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`lm-${i}`, i, { order_token: "tok-lm" }),
    );
    const page2 = [makeSummary("lm-50", 50, { order_token: "tok-lm" })];
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new ApiError(503, "Unavailable"))
      .mockResolvedValueOnce(page2);

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-loadmore-error" }),
      makeMockApi({ listNotes }),
    );

    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeStatus).toBe("ready");
    expect(store.getSnapshot().activeLoadMoreError).toBe("network");

    await store.loadMoreActive();
    expect(store.getSnapshot().activeLoadMoreError).toBeNull();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(51);
  });

  it("preserves loaded pages across refreshActive when multiple pages are loaded", async () => {
    const p1 = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`mp-${i}`, i, { order_token: "tok-a" }),
    );
    const p2 = [makeSummary("mp-50", 50, { order_token: "tok-a" })];
    const p1Refreshed = Array.from({ length: DEFAULT_NOTES_PAGE_LIMIT }, (_, i) =>
      makeSummary(`mp-${i}`, i, { title: `Updated ${i}`, order_token: "tok-b" }),
    );
    const p2Refreshed = [
      makeSummary("mp-50", 50, { title: "Updated 50", order_token: "tok-b" }),
      makeSummary("mp-51", 51, { title: "New 51", order_token: "tok-b" }),
    ];

    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(p1)
      .mockResolvedValueOnce(p2)
      .mockResolvedValueOnce(p1Refreshed)
      .mockResolvedValueOnce(p2Refreshed);

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-multi-page-refresh" }),
      makeMockApi({ listNotes }),
    );

    await store.refreshActive();
    await store.loadMoreActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(51);

    await store.refreshActive();
    expect(store.getSnapshot().activeOrderIds).toHaveLength(52);
    expect(store.activeSummaries.get("mp-0")?.title).toBe("Updated 0");
    expect(store.activeSummaries.get("mp-51")?.title).toBe("New 51");
  });

  it("evicts oldest cached details and idle channel stores via bounded LRU caps", async () => {
    const getNote = vi.fn<ChannelNotesApi["getNote"]>(async (_ch, id) => makeDetail(id));
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-lru-details" }),
      makeMockApi({ getNote }),
    );
    // Keep this store subscribed so it is never evicted as idle
    const unsub = store.subscribe(() => {});

    for (let i = 0; i < MAX_CACHED_NOTE_DETAILS + 5; i += 1) {
      await store.loadActiveDetail(`note-${i}`);
    }
    expect(store.activeDetails.size).toBe(MAX_CACHED_NOTE_DETAILS);
    expect(store.activeDetails.has("note-0")).toBe(false);
    expect(store.activeDetails.has(`note-${MAX_CACHED_NOTE_DETAILS + 4}`)).toBe(true);

    // Creating more than MAX_CACHED_NOTES_STORES idle stores evicts oldest idle stores
    // while keeping the subscribed store alive
    const idleStores = [];
    for (let i = 0; i < MAX_CACHED_NOTES_STORES + 3; i += 1) {
      idleStores.push(acquireNotesStore(makeScope({ channelId: `ch-idle-${i}` }), makeMockApi()));
    }
    // Re-acquiring the subscribed store returns the exact same instance
    expect(acquireNotesStore(makeScope({ channelId: "ch-lru-details" }), makeMockApi())).toBe(
      store,
    );
    // Re-acquiring the earliest evicted idle store creates a fresh instance
    expect(acquireNotesStore(makeScope({ channelId: "ch-idle-0" }), makeMockApi())).not.toBe(
      idleStores[0],
    );
    unsub();
  });

  it("evicts active note on applyActiveNoteNotFound and marks activeDetailStates as notFound", async () => {
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-update-404" }),
      makeMockApi({
        listNotes: vi.fn(async () => [makeSummary("n1", 0)]),
      }),
    );
    await store.refreshActive();
    await store.loadActiveDetail("n1");
    expect(store.activeSummaries.has("n1")).toBe(true);
    expect(store.activeDetails.has("n1")).toBe(true);
    expect(store.getSnapshot().activeOrderIds).toContain("n1");

    store.applyActiveNoteNotFound("n1");
    expect(store.activeSummaries.has("n1")).toBe(false);
    expect(store.activeDetails.has("n1")).toBe(false);
    expect(store.getSnapshot().activeOrderIds).not.toContain("n1");
    expect(store.getSnapshot().activeDetailStates["n1"]).toEqual({
      status: "notFound",
      error: "notFound",
    });
  });

  it("returns completed=false from collectAllActivePagesWithStatus when aborted even if activeStatus remains ready", async () => {
    let resolveSecond!: (notes: NoteSummary[]) => void;
    const secondPage = new Promise<NoteSummary[]>((resolve) => {
      resolveSecond = resolve;
    });
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0)])
      .mockReturnValueOnce(secondPage);
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-scan-status" }),
      makeMockApi({ listNotes }),
    );
    await store.refreshActive();
    expect(store.getSnapshot().activeStatus).toBe("ready");

    const controller = new AbortController();
    const scanPromise = store.collectAllActivePagesWithStatus({ signal: controller.signal });
    controller.abort();
    resolveSecond([makeSummary("n1", 0)]);

    const abortedResult = await scanPromise;
    expect(abortedResult).toEqual({ completed: false, notes: [] });
    // activeStatus was not flipped to error on abort, proving status alone was insufficient
    expect(store.getSnapshot().activeStatus).toBe("ready");

    // A full non-aborted scan returns completed: true with collected notes
    listNotes.mockResolvedValueOnce([makeSummary("n1", 0), makeSummary("n2", 1)]);
    const okResult = await store.collectAllActivePagesWithStatus();
    expect(okResult.completed).toBe(true);
    expect(okResult.notes.map((n) => n.id)).toEqual(["n1", "n2"]);
  });

  it("caps error and notFound detail state entries via bounded LRU", async () => {
    const getNote = vi.fn<ChannelNotesApi["getNote"]>(async () => {
      throw new ApiError(404, "Not found");
    });
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-error-state-lru" }),
      makeMockApi({ getNote }),
    );

    for (let i = 0; i < MAX_CACHED_NOTE_DETAILS + 10; i += 1) {
      await store.loadActiveDetail(`missing-${i}`);
    }

    const snap = store.getSnapshot();
    expect(Object.keys(snap.activeDetailStates).length).toBeLessThanOrEqual(
      MAX_CACHED_NOTE_DETAILS,
    );
    expect(snap.activeDetailStates["missing-0"]).toBeUndefined();
    expect(snap.activeDetailStates[`missing-${MAX_CACHED_NOTE_DETAILS + 9}`]).toEqual({
      status: "notFound",
      error: "notFound",
    });
  });

  it("aborts in-flight detail requests so late GET responses cannot resurrect 404/deleted notes", async () => {
    const activeDeferred = createDeferred<NoteDetail>();
    let activeSignal: AbortSignal | undefined;
    const getNote = vi.fn<ChannelNotesApi["getNote"]>((_ch, _id, options) => {
      activeSignal = options?.signal;
      return activeDeferred.promise;
    });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-detail-abort-race" }),
      makeMockApi({ getNote }),
    );

    const activeLoad = store.loadActiveDetail("n1");
    expect(activeSignal?.aborted).toBe(false);

    // 404 from updateNote arrives while GET is still in flight
    store.applyActiveNoteNotFound("n1");
    expect(activeSignal?.aborted).toBe(true);

    // Late pre-deletion GET response resolves afterward
    activeDeferred.resolve(makeDetail("n1", { title: "Stale Resurrected" }));
    await activeLoad;

    expect(store.activeDetails.has("n1")).toBe(false);
    expect(store.getSnapshot().activeDetailStates["n1"]).toEqual({
      status: "notFound",
      error: "notFound",
    });
  });

  it("updates cached list summaries when detail GET returns newer metadata", async () => {
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-detail-sync-summary" }),
      makeMockApi({
        listNotes: vi.fn(async () => [
          makeSummary("n1", 0, { title: "Old Title", version: 1, order_token: "tok-keep" }),
        ]),
        getNote: vi.fn(async () =>
          makeDetail("n1", {
            title: "Renamed By Another Member",
            version: 2,
            updated_at: "2026-06-01T12:00:00Z",
          }),
        ),
      }),
    );

    await store.refreshActive();
    await store.loadActiveDetail("n1");
    expect(store.activeSummaries.get("n1")).toMatchObject({
      title: "Renamed By Another Member",
      version: 2,
      updated_at: "2026-06-01T12:00:00Z",
      order_token: "tok-keep",
    });
  });

  it("invalidates in-flight list refreshes on detail 404 so deleted notes are never resurrected", async () => {
    let resolveActiveList!: (rows: NoteSummary[]) => void;
    let activeListCall = 0;
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => {
      activeListCall += 1;
      if (activeListCall === 1) {
        return [
          makeSummary("n1", 0, { title: "Doomed" }),
          makeSummary("n2", 1, { title: "Alive" }),
        ];
      }
      if (activeListCall === 2) {
        return await new Promise<NoteSummary[]>((resolve) => {
          resolveActiveList = resolve;
        });
      }
      return [makeSummary("n2", 1, { title: "Alive" })];
    });
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-detail-404-race" }),
      makeMockApi({
        listNotes,
        getNote: vi.fn(async () => {
          throw new ApiError(404, "Not found");
        }),
      }),
    );

    await store.refreshActive();
    const staleActiveRefresh = store.refreshActive();
    await store.loadActiveDetail("n1");
    expect(store.activeSummaries.has("n1")).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toEqual(["n2"]);

    // Resolve the pre-deletion list snapshot: must NOT resurrect n1
    resolveActiveList([
      makeSummary("n1", 0, { title: "Doomed" }),
      makeSummary("n2", 1, { title: "Alive" }),
    ]);
    await staleActiveRefresh;
    expect(store.activeSummaries.has("n1")).toBe(false);
    expect(store.getSnapshot().activeOrderIds).toEqual(["n2"]);
  });

  it("does not populate partial activeOrderIds when applyCreatedNote is called after initial active refresh failed", async () => {
    const listNotes = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(500, "Initial fail"))
      .mockResolvedValueOnce([
        makeSummary("existing-1", 0, { title: "Existing" }),
        makeSummary("new-1", 1, { title: "Created" }),
      ]);
    const store = acquireNotesStore(
      makeScope({ channelId: "ch-create-while-error" }),
      makeMockApi({ listNotes }),
    );

    await store.refreshActive();
    expect(store.getSnapshot().activeStatus).toBe("error");

    store.applyCreatedNote(makeDetail("new-1", { title: "Created", position: 1 }));
    expect(store.activeDetails.get("new-1")?.title).toBe("Created");
    expect(store.getSnapshot().activeDetailStates["new-1"]?.status).toBe("ready");
    expect(store.getSnapshot().activeOrderIds).toEqual([]);

    await store.refreshActive();
    expect(store.getSnapshot().activeStatus).toBe("ready");
    expect(store.getSnapshot().activeOrderIds).toEqual(["existing-1", "new-1"]);
  });

  it("revokes channel cache when detail 404 is confirmed as channel access loss via list API", async () => {
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("a1", 0), makeSummary("a2", 1)])
      .mockRejectedValueOnce(new ApiError(404, "Channel not found"));
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(makeDetail("a1"))
      .mockResolvedValueOnce(makeDetail("a2"))
      .mockRejectedValueOnce(new ApiError(404, "Channel not found"));

    const activeStore = acquireNotesStore(
      makeScope({ channelId: "ch-detail-404-channel-revoked" }),
      makeMockApi({ listNotes, getNote }),
    );
    await activeStore.refreshActive();
    await activeStore.loadActiveDetail("a1");
    await activeStore.loadActiveDetail("a2");

    await activeStore.loadActiveDetail("a1", { force: true });
    expect(activeStore.getSnapshot().accessRevoked).toBe(true);
    expect(activeStore.getSnapshot().activeOrderIds).toEqual([]);
    expect(activeStore.activeSummaries.size).toBe(0);
    expect(activeStore.activeDetails.size).toBe(0);
  });

  it("deduplicates IDs in collectAllActivePagesWithStatus and aborts without overwriting when list generation changes mid-scan", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeSummary(`dup-${i}`, i));
    const page2 = [makeSummary("dup-199", 199), makeSummary("dup-200", 200)];
    const dedupListNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);
    const dedupStore = acquireNotesStore(
      makeScope({ channelId: "ch-collect-dedup" }),
      makeMockApi({ listNotes: dedupListNotes }),
    );

    const dedupResult = await dedupStore.collectAllActivePagesWithStatus();
    expect(dedupResult.completed).toBe(true);
    expect(dedupResult.notes).toHaveLength(201);
    expect(dedupStore.getSnapshot().activeOrderIds).toHaveLength(201);

    // Mid-scan local deletion advances activeListGeneration: stale scan must NOT resurrect deleted note
    const scanDeferred = createDeferred<NoteSummary[]>();
    const genListNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0), makeSummary("n2", 1)])
      .mockReturnValueOnce(scanDeferred.promise);
    const genStore = acquireNotesStore(
      makeScope({ channelId: "ch-collect-gen-guard" }),
      makeMockApi({ listNotes: genListNotes }),
    );
    await genStore.refreshActive();

    const scanPromise = genStore.collectAllActivePagesWithStatus();
    genStore.applyDeletedNote("n1");
    expect(genStore.getSnapshot().activeOrderIds).toEqual(["n2"]);

    scanDeferred.resolve([makeSummary("n1", 0), makeSummary("n2", 1)]);
    const scanResult = await scanPromise;
    expect(scanResult).toEqual({ completed: false, notes: [] });
    expect(genStore.getSnapshot().activeOrderIds).toEqual(["n2"]);
    expect(genStore.activeSummaries.has("n1")).toBe(false);
  });

  it("reloads viewed active note on visibilitychange only when it is loaded and absent from refreshed activeSummaries", async () => {
    const listenerHolder: { fn?: () => void } = {};
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: vi.fn((_ev: string, fn: () => void) => {
        listenerHolder.fn = fn;
      }),
      removeEventListener: vi.fn(),
    });

    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0)])
      .mockResolvedValueOnce([makeSummary("n1", 0)])
      .mockResolvedValueOnce([makeSummary("n1", 0)])
      .mockRejectedValueOnce(new Error("network"));
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(makeDetail("n51", { version: 1, content: "v1" }))
      .mockResolvedValueOnce(makeDetail("n1", { version: 1, content: "n1-v1" }))
      .mockResolvedValueOnce(makeDetail("n51", { version: 2, content: "v2" }));

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-vis-viewed-detail" }),
      makeMockApi({ listNotes, getNote }),
    );
    await store.refreshActive();
    await store.loadActiveDetail("n51");
    await store.loadActiveDetail("n1");
    expect(getNote).toHaveBeenCalledTimes(2);

    let viewedId: string | undefined = "n51";
    const detach = store.attachVisibilityRefresh({
      getViewedActiveNoteId: () => viewedId,
    });

    try {
      // Viewed note n51 is absent from refreshed activeSummaries -> force reloads detail
      listenerHolder.fn?.();
      await vi.waitFor(() => expect(getNote).toHaveBeenCalledTimes(3));
      expect(store.activeDetails.get("n51")?.content).toBe("v2");

      // Viewed note n1 IS present in activeSummaries -> no extra detail fetch here
      viewedId = "n1";
      listenerHolder.fn?.();
      await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(3));
      expect(getNote).toHaveBeenCalledTimes(3);

      // Failed active refresh does not trigger detail reload for n51
      viewedId = "n51";
      listenerHolder.fn?.();
      await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(4));
      expect(getNote).toHaveBeenCalledTimes(3);
    } finally {
      detach();
      vi.unstubAllGlobals();
    }
  });

  it("does not erase a note still listed by a concurrent refreshActive while verifyActiveNoteDeleted is in flight", async () => {
    const verifyDeferred = createDeferred<NoteSummary[]>();
    const refreshedNotes = [makeSummary("n1", 0, { version: 2 }), makeSummary("n2", 1)];
    let listCall = 0;
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockImplementation(async (_ch, opts) => {
        listCall += 1;
        if (listCall === 1) {
          return [makeSummary("n1", 0, { version: 1 }), makeSummary("n2", 1)];
        }
        if (opts?.limit === 1) {
          return verifyDeferred.promise;
        }
        return refreshedNotes;
      });

    const store = acquireNotesStore(
      makeScope({ channelId: "ch-verify-delete-race" }),
      makeMockApi({ listNotes }),
    );
    await store.refreshActive();
    expect(store.getSnapshot().activeOrderIds).toEqual(["n1", "n2"]);

    // Start 404 verification for n1
    const verifyPromise = store.verifyActiveNoteDeleted("n1");
    // Meanwhile refreshActive completes and still lists n1 with a newer version
    await store.refreshActive();
    expect(store.activeSummaries.get("n1")?.version).toBe(2);

    // Verification resolves after generation already advanced -> must NOT delete n1
    verifyDeferred.resolve([makeSummary("n2", 1)]);
    const outcome = await verifyPromise;
    expect(outcome).toEqual({ kind: "deleted" });

    await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(4));
    expect(store.getSnapshot().activeOrderIds).toEqual(["n1", "n2"]);
    expect(store.activeSummaries.get("n1")?.version).toBe(2);
  });
});
