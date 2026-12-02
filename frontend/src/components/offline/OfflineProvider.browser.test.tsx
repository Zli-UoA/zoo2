import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  buildChannelScrollKey,
  clearChannelMeasurementCache,
  getChannelMeasurementCache,
  saveChannelMeasurementCache,
} from "../chat/messages/messageScroll";
import type { AppConfig } from "../../lib/config";
import type { CurrentUserState } from "../../lib/currentUser";
import { useOfflineStatus } from "../../lib/offline/offline-context";
import {
  loadReadPosition,
  readPositionsNamespace,
  saveReadPosition,
} from "../../lib/offline/readPositions";
import { OfflineProvider } from "./OfflineProvider";

const mocks = vi.hoisted(() => ({
  state: {
    currentUserId: null,
    isLoading: true,
    isAdmin: false,
    me: null,
    error: null,
  } as CurrentUserState,
  listeners: new Set<() => void>(),
  online: true,
  ensureLoaded: vi.fn(async () => {}),
  prepare: vi.fn(async () => {}),
  reload: vi.fn(async () => false),
  open: vi.fn(async () => ({ persistence: {} })),
  remove: vi.fn(async () => {}),
}));
vi.mock("../../lib/pwa/worker-registration", () => ({
  prepareOfflineWorker: mocks.prepare,
  reloadIfShellUpdated: mocks.reload,
}));
vi.mock("../../lib/offline/online", () => ({ useOnlineStatus: () => mocks.online }));
vi.mock("../../lib/currentUser", () => ({
  getCurrentUserStore: () => ({
    getState: () => mocks.state,
    subscribe: (listener: () => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
    ensureLoaded: mocks.ensureLoaded,
  }),
}));
vi.mock("../../lib/electric/collections", () => ({ getCollections: () => ({}) }));
vi.mock("../../lib/offline/persistence", () => ({
  openOfflinePersistence: mocks.open,
  retryPendingOfflineDeletion: async () => {},
  removeOfflineDatabase: mocks.remove,
  OfflinePersistenceUnavailableError: class extends Error {},
}));
vi.mock("../layout/ShellSkeleton", () => ({ ShellSkeleton: () => <p>Loading</p> }));

beforeEach(() => {
  clearChannelMeasurementCache();
  localStorage.removeItem("zoo.offline.pendingDelete");
  mocks.state = { currentUserId: null, isLoading: true, isAdmin: false, me: null, error: null };
  mocks.online = true;
  mocks.ensureLoaded.mockReset();
  mocks.ensureLoaded.mockResolvedValue(undefined);
  mocks.open.mockClear();
  mocks.remove.mockReset();
  mocks.remove.mockResolvedValue(undefined);
  mocks.prepare.mockReset();
  mocks.prepare.mockResolvedValue(undefined);
  mocks.reload.mockReset();
  mocks.reload.mockResolvedValue(false);
});

afterEach(() => {
  clearChannelMeasurementCache();
});

it("waits for the updated document instead of opening SQLite from a stale shell", async () => {
  mocks.reload.mockResolvedValue(true);
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  await act(async () => {});
  expect(mocks.reload).toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "App" })).toBeNull();
});

it("does not reload after a background deployment when retrying or changing namespace", async () => {
  function Retry() {
    const { retryPersistence } = useOfflineStatus();
    return <button onClick={retryPersistence}>Retry storage</button>;
  }
  const { rerender } = render(
    <OfflineProvider config={{ devUserId: "first", oidc: null } as AppConfig}>
      <Retry />
    </OfflineProvider>,
  );
  const retry = await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.reload).toHaveBeenCalledOnce();
  // A newer shell is now cached, but the current page is already in use.
  mocks.reload.mockResolvedValue(true);
  await act(async () => retry.click());
  await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.open).toHaveBeenCalledTimes(2);
  rerender(
    <OfflineProvider config={{ devUserId: "second", oidc: null } as AppConfig}>
      <Retry />
    </OfflineProvider>,
  );
  await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.open).toHaveBeenCalledTimes(3);
  expect(mocks.reload).toHaveBeenCalledOnce();
});

it("resolves the current user again after reconnecting from an offline startup", async () => {
  localStorage.setItem("zoo.offline.lastUser", "user-a");
  mocks.online = false;
  mocks.state = {
    currentUserId: null,
    isLoading: false,
    isAdmin: false,
    me: null,
    error: "Offline",
  };
  const config = { devUserId: null, oidc: {} } as AppConfig;
  const view = (
    <OfflineProvider config={config}>
      <button>Cached channel</button>
    </OfflineProvider>
  );
  const { rerender } = render(view);
  await screen.findByRole("button", { name: "Cached channel" });
  mocks.ensureLoaded.mockClear();
  mocks.ensureLoaded.mockImplementation(async () => {
    mocks.state = {
      currentUserId: "user-a",
      isLoading: false,
      isAdmin: false,
      me: null,
      error: null,
    };
    for (const listener of mocks.listeners) listener();
  });
  mocks.online = true;
  rerender(
    <OfflineProvider config={config}>
      <button>Cached channel</button>
    </OfflineProvider>,
  );
  await screen.findByRole("button", { name: "Cached channel" });
  expect(mocks.ensureLoaded).toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("waits for user resolution before opening storage and mounting interactive children", async () => {
  render(
    <OfflineProvider config={{ devUserId: null, oidc: {} } as AppConfig}>
      <button>Create channel</button>
    </OfflineProvider>,
  );
  await act(async () => {});
  expect(screen.queryByRole("button")).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.prepare).toHaveBeenCalledOnce();

  await act(async () => {
    mocks.state = {
      currentUserId: "user-a",
      isLoading: false,
      isAdmin: false,
      me: null,
      error: null,
    };
    for (const listener of mocks.listeners) listener();
  });
  expect(await screen.findByRole("button", { name: "Create channel" })).toBeTruthy();
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("user-user-a");
});

it.each([
  { online: false, oidc: {} },
  { online: true, oidc: null },
])("does not block cached or dev startup: %j", async ({ online, oidc }) => {
  mocks.online = online;
  render(
    <OfflineProvider config={{ devUserId: null, oidc } as AppConfig}>
      <button>Cached channel</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "Cached channel" })).toBeTruthy();
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("anonymous");
});

it("does not open the previous user's cache after online user resolution fails", async () => {
  localStorage.setItem("zoo.offline.lastUser", "previous-user");
  mocks.state = { ...mocks.state, isLoading: false, me: null, error: "Request timed out" };
  render(
    <OfflineProvider config={{ devUserId: null, oidc: {} } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "App" })).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
});
it("keeps the last-user cache available when offline", async () => {
  localStorage.setItem("zoo.offline.lastUser", "previous-user");
  mocks.online = false;
  render(
    <OfflineProvider config={{ devUserId: null, oidc: {} } as AppConfig}>
      <button>Cache</button>
    </OfflineProvider>,
  );
  await screen.findByRole("button", { name: "Cache" });
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("user-previous-user");
});

it("waits for the controlling Service Worker update before opening SQLite", async () => {
  let complete!: () => void;
  mocks.prepare.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      complete = resolve;
    }),
  );
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>Ready</button>
    </OfflineProvider>,
  );
  await act(async () => {});
  expect(mocks.prepare).toHaveBeenCalledTimes(1);
  expect(mocks.open).not.toHaveBeenCalled();
  await act(async () => complete());
  await screen.findByRole("button", { name: "Ready" });
  expect(mocks.open).toHaveBeenCalledTimes(1);
});

function ClearUserData() {
  const { clearUserData } = useOfflineStatus();
  return <button onClick={() => void clearUserData().catch(() => {})}>Log out</button>;
}
it.each([false, true])(
  "React logout clears only this user's Compose drafts and channel scroll cache even if OPFS deletion fails: %s",
  async (fails) => {
    mocks.state = {
      currentUserId: "user-a",
      isLoading: false,
      isAdmin: false,
      me: null,
      error: null,
    };
    localStorage.setItem("zoo-compose:user-a:draft:private:", "private draft");
    localStorage.setItem("zoo-compose:user-ab:draft:private:", "other user's draft");
    const config = { apiBaseUrl: location.origin, devUserId: null, oidc: {} } as AppConfig;
    const readPositionScope = readPositionsNamespace(config, "user-a");
    const otherScope = readPositionsNamespace(config, "user-ab");
    saveReadPosition(otherScope, "ch-logout", 2);
    saveReadPosition(readPositionScope, "ch-logout", 1);
    expect(loadReadPosition(readPositionScope, "ch-logout")?.lastReadAt).toBe(1);
    const scrollCacheKey = buildChannelScrollKey("ch-logout", "user-a");
    saveChannelMeasurementCache({
      key: scrollCacheKey,
      containerWidth: 700,
      viewportHeight: 500,
      snapshotItems: [{ key: "m-0", index: 0, size: 120, start: 0, end: 120, lane: 0 }],
      fallbackRowHeight: 64,
    });
    expect(getChannelMeasurementCache(scrollCacheKey)).toBeDefined();
    if (fails) mocks.remove.mockRejectedValueOnce(new Error("OPFS unavailable"));
    render(
      <OfflineProvider config={config}>
        <ClearUserData />
      </OfflineProvider>,
    );
    const button = await screen.findByRole("button", { name: "Log out" });
    await act(async () => button.click());
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("user-user-a");
    expect(localStorage.getItem("zoo-compose:user-a:draft:private:")).toBeNull();
    expect(localStorage.getItem("zoo-compose:user-ab:draft:private:")).toBe("other user's draft");
    expect(getChannelMeasurementCache(scrollCacheKey)).toBeUndefined();
    expect(loadReadPosition(readPositionScope, "ch-logout")).toBeNull();
    expect(loadReadPosition(otherScope, "ch-logout")?.lastReadAt).toBe(2);
    // 削除に失敗したら印を残し、次回起動の再試行と利用者への通知が働く。
    expect(localStorage.getItem("zoo.offline.pendingDelete")).toBe(fails ? "user-user-a" : null);
  },
);
