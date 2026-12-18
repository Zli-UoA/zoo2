import { createCollection, localOnlyCollectionOptions } from "@tanstack/react-db";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  buildChannelScrollKey,
  clearChannelMeasurementCache,
  getChannelMeasurementCache,
  saveChannelMeasurementCache,
} from "../chat/messages/messageScroll";
import { createStoryCollections, storyChannels } from "../../../.storybook/fixtures";
import { useActiveChannels } from "../../hooks/useRealtime";
import type { CollectionsBundle, CollectionsOptions } from "../../lib/electric/collections";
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
  canOpenCachedShell: vi.fn(async () => false),
  canStartWithoutWorker: vi.fn(async () => false),
  prepare: vi.fn(async () => {}),
  reload: vi.fn(async () => false),
  open: vi.fn(async () => ({ persistence: {} })),
  remove: vi.fn(async () => {}),
  retryDeletion: vi.fn(async () => {}),
  claimAttachmentImages: vi.fn(async (_namespace: string) => {}),
}));
vi.mock("../../lib/pwa/worker-registration", () => ({
  canOpenCachedShell: mocks.canOpenCachedShell,
  canStartWithoutWorker: mocks.canStartWithoutWorker,
  currentShellKey: () => null,
  rememberWorkingShell: () => {},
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
    canRestoreLegacyCache: () => true,
    retryVerification: () => void mocks.ensureLoaded(),
  }),
}));
vi.mock("../../lib/electric/collections", () => ({ getCollections: () => ({}) }));
vi.mock("../../lib/offline/persistence", () => ({
  openOfflinePersistence: mocks.open,
  retryPendingOfflineDeletion: mocks.retryDeletion,
  removeOfflineDatabase: mocks.remove,
  OfflinePersistenceUnavailableError: class extends Error {},
}));
vi.mock("../../lib/pwa/attachment-image-cache", () => ({
  forgetAttachmentImagesOfOtherAccount: mocks.claimAttachmentImages,
}));
vi.mock("../layout/ShellSkeleton", () => ({ ShellSkeleton: () => <p>Loading</p> }));

beforeEach(() => {
  clearChannelMeasurementCache();
  localStorage.removeItem("zoo.offline.pendingDelete");
  localStorage.removeItem("zoo.offline.lastUser");
  mocks.state = { currentUserId: null, isLoading: true, isAdmin: false, me: null, error: null };
  mocks.online = true;
  mocks.ensureLoaded.mockReset();
  mocks.ensureLoaded.mockResolvedValue(undefined);
  mocks.open.mockReset();
  mocks.open.mockResolvedValue({ persistence: {} });
  mocks.remove.mockReset();
  mocks.remove.mockResolvedValue(undefined);
  mocks.canOpenCachedShell.mockReset();
  mocks.canOpenCachedShell.mockResolvedValue(false);
  mocks.canStartWithoutWorker.mockReset();
  mocks.canStartWithoutWorker.mockResolvedValue(false);
  mocks.prepare.mockReset();
  mocks.prepare.mockResolvedValue(undefined);
  mocks.reload.mockReset();
  mocks.reload.mockResolvedValue(false);
  mocks.retryDeletion.mockReset();
  mocks.retryDeletion.mockResolvedValue(undefined);
  mocks.claimAttachmentImages.mockReset();
  mocks.claimAttachmentImages.mockResolvedValue(undefined);
});

afterEach(() => {
  clearChannelMeasurementCache();
});

it("opens SQLite without waiting for the updated document", async () => {
  // 新しい版が用意されていても、起動時に再読み込みせずそのまま開く。
  mocks.reload.mockResolvedValue(true);
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "App" })).toBeVisible();
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("dev-dev");
  expect(mocks.reload).not.toHaveBeenCalled();
});

it("retries SQLite open once after preparing the worker when the first open fails", async () => {
  mocks.open.mockRejectedValueOnce(new Error("wasm blocked"));
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "App" })).toBeVisible();
  expect(mocks.open).toHaveBeenCalledTimes(2);
  expect(mocks.prepare).toHaveBeenCalledOnce();
});

it("opens OPFS without waiting for the Service Worker on a first visit", async () => {
  mocks.canStartWithoutWorker.mockResolvedValue(true);
  // SW の準備が完了しない間も、OPFS を開いて子要素を出す。
  mocks.prepare.mockImplementation(() => new Promise(() => {}));
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "App" })).toBeTruthy();
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("dev-dev");
  // 準備はバックグラウンドで始まり、完了を待たずに reload 確認へは進まない。
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.reload).not.toHaveBeenCalled();
});

it("does not reload after showing the app when the background worker update finishes", async () => {
  mocks.canStartWithoutWorker.mockResolvedValue(true);
  // 裏で新しい版が用意されても、表示済みの画面は再読み込みしない
  // （更新は AppUpdateButton で知らせる）。
  mocks.reload.mockResolvedValue(true);
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "App" })).toBeTruthy();
  await act(async () => {});
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.reload).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "App" })).toBeTruthy();
});

it("does not reload after a background deployment when retrying or changing namespace", async () => {
  function Retry() {
    const { retryPersistence } = useOfflineStatus();
    return <button onClick={retryPersistence}>Retry storage</button>;
  }
  const firstConfig = { devUserId: "first", oidc: null } as AppConfig;
  const { rerender } = render(
    <OfflineProvider config={firstConfig}>
      <Retry />
    </OfflineProvider>,
  );
  const retry = await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.reload).not.toHaveBeenCalled();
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
  expect(screen.queryByRole("button", { name: "Retry storage" })).toBeNull();
  await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.open).toHaveBeenCalledTimes(3);
  expect(mocks.reload).not.toHaveBeenCalled();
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

it("claims the attachment image cache for the account only after the pending logout deletion", async () => {
  let finishDeletion = () => {};
  mocks.retryDeletion.mockReturnValue(
    new Promise<void>((resolve) => {
      finishDeletion = resolve;
    }),
  );
  mocks.state = {
    currentUserId: "user-a",
    isLoading: false,
    isAdmin: false,
    me: null,
    error: null,
  };
  render(
    <OfflineProvider config={{ devUserId: null, oidc: {} } as AppConfig}>
      <button>App</button>
    </OfflineProvider>,
  );
  await act(async () => {});
  // 前回のログアウトの削除を再試行している間は、今のアカウントの印を置かない（再試行が消すため）。
  expect(mocks.retryDeletion).toHaveBeenCalled();
  expect(mocks.claimAttachmentImages).not.toHaveBeenCalled();
  await act(async () => finishDeletion());
  expect(mocks.claimAttachmentImages).toHaveBeenCalledWith("user-user-a");
});

it("does not auto-reload on a manual retry after the app is shown", async () => {
  function Retry() {
    const { retryPersistence } = useOfflineStatus();
    return <button onClick={retryPersistence}>Retry storage</button>;
  }
  render(
    <OfflineProvider config={{ devUserId: "dev", oidc: null } as AppConfig}>
      <Retry />
    </OfflineProvider>,
  );
  const retry = await screen.findByRole("button", { name: "Retry storage" });
  // 表示後の再試行でオープンに失敗しても、再読み込みして入力内容を失わない。
  const preparations = mocks.prepare.mock.calls.length;
  mocks.open.mockRejectedValueOnce(new Error("OPFS unavailable"));
  await act(async () => retry.click());
  await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.prepare).toHaveBeenCalledTimes(preparations);
  expect(mocks.reload).not.toHaveBeenCalled();
});

it("only reopens storage when retrying it, without the pending deletion or the image cache owner", async () => {
  function Retry() {
    const { retryPersistence } = useOfflineStatus();
    return <button onClick={retryPersistence}>Retry storage</button>;
  }
  const config = { devUserId: "dev", oidc: null } as AppConfig;
  render(
    <OfflineProvider config={config}>
      <Retry />
    </OfflineProvider>,
  );
  const retry = await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.claimAttachmentImages).toHaveBeenCalledOnce();
  const owner = mocks.claimAttachmentImages.mock.calls[0][0];
  // 保存の再試行では、別のタブが別のアカウントで置いた所有者を奪わない。
  await act(async () => retry.click());
  await screen.findByRole("button", { name: "Retry storage" });
  expect(mocks.open).toHaveBeenCalledTimes(2);
  expect(mocks.claimAttachmentImages).toHaveBeenCalledExactlyOnceWith(owner);
  // 削除の再試行もしない（別のタブのアカウントの画像キャッシュを消さない）。
  expect(mocks.retryDeletion).toHaveBeenCalledOnce();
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
  expect(mocks.prepare).not.toHaveBeenCalled();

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
  // SW の準備は DB オープン後にバックグラウンドで始まる。
  expect(mocks.prepare).toHaveBeenCalledOnce();
});

it("does not show the offline account if its SQLite open finishes after an online account switch", async () => {
  function CurrentNamespace() {
    return <p>{useOfflineStatus().namespace}</p>;
  }

  localStorage.setItem("zoo.offline.lastUser", "user-a");
  mocks.online = false;
  let finishOldOpen!: (handle: { persistence: object }) => void;
  mocks.open.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOldOpen = resolve;
    }),
  );
  const config = { devUserId: null, oidc: {} } as AppConfig;
  const view = (
    <OfflineProvider config={config}>
      <CurrentNamespace />
    </OfflineProvider>
  );
  const { rerender } = render(view);
  await act(async () => {});
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("user-user-a");

  mocks.online = true;
  rerender(
    <OfflineProvider config={config}>
      <CurrentNamespace />
    </OfflineProvider>,
  );
  await act(async () => finishOldOpen({ persistence: {} }));
  expect(screen.queryByText("user-user-a")).toBeNull();
  expect(mocks.open).toHaveBeenCalledTimes(1);

  await act(async () => {
    mocks.state = { ...mocks.state, currentUserId: "user-b", isLoading: false };
    for (const listener of mocks.listeners) listener();
  });
  await screen.findByText("user-user-b");
  expect(mocks.open).toHaveBeenLastCalledWith("user-user-b");
});

it("allows anonymous development startup", async () => {
  render(
    <OfflineProvider config={{ devUserId: null, oidc: null } as AppConfig}>
      <button>Cached channel</button>
    </OfflineProvider>,
  );
  expect(await screen.findByRole("button", { name: "Cached channel" })).toBeTruthy();
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("anonymous");
});

it("does not open anonymous storage for offline OIDC without a known user", async () => {
  mocks.online = false;
  render(
    <OfflineProvider config={{ devUserId: null, oidc: {} } as AppConfig}>
      <button>Cached channel</button>
    </OfflineProvider>,
  );
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "Cached channel" })).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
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

it("shows static chrome during the SQLite open while the Service Worker prepares in the background", async () => {
  mocks.prepare.mockImplementation(() => new Promise(() => {}));
  let finishOpen!: (handle: { persistence: object }) => void;
  mocks.open.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOpen = resolve;
    }),
  );
  render(
    <OfflineProvider
      config={{ devUserId: "dev", oidc: null } as AppConfig}
      loadingFallback={
        <nav aria-label="Startup navigation">
          <a href="/home">Home</a>
        </nav>
      }
    >
      <button>Ready</button>
    </OfflineProvider>,
  );
  expect(screen.getByRole("navigation", { name: "Startup navigation" })).toBeVisible();
  await act(async () => {});
  // SW の準備は SQLite が開くまで始まらず、開くことも止めない。
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.reload).not.toHaveBeenCalled();
  expect(screen.getByRole("navigation")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Ready" })).toBeNull();

  await act(async () => finishOpen({ persistence: {} }));
  await screen.findByRole("button", { name: "Ready" });
  expect(mocks.prepare).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("switches channel subscriptions after storage is restored without losing the draft", async () => {
  const config = { devUserId: "dev", oidc: null } as AppConfig;
  const fixture = createStoryCollections();
  const factory = (config = fixture.config, options?: CollectionsOptions): CollectionsBundle => {
    const channels = createCollection(
      localOnlyCollectionOptions({
        id: "channels",
        getKey: (row) => row.id,
        initialData: [
          {
            ...storyChannels[0]!,
            channel_name: options?.persistence ? "Restored channel" : "Memory channel",
          },
        ],
      }),
    );
    return { ...fixture, config, channels: channels as unknown as CollectionsBundle["channels"] };
  };
  function Form() {
    const { retryPersistence } = useOfflineStatus();
    const channels = useActiveChannels();
    return (
      <>
        {(channels.data ?? []).map((channel) => (
          <p key={channel.id}>{channel.channel_name}</p>
        ))}
        <input aria-label="Draft" defaultValue="initial" />
        <button onClick={retryPersistence}>Retry storage</button>
      </>
    );
  }

  mocks.open.mockRejectedValueOnce(new Error("OPFS unavailable"));
  let finishOpen!: (handle: { persistence: object }) => void;
  mocks.open.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOpen = resolve;
    }),
  );
  render(
    <OfflineProvider config={config} collectionFactory={factory}>
      <Form />
    </OfflineProvider>,
  );
  // 最初のオープン失敗時はSW準備後に自動で開き直すため、子要素はまだ出ない。
  expect(screen.queryByRole("textbox", { name: "Draft" })).toBeNull();
  await act(async () => finishOpen({ persistence: {} }));
  await screen.findByText("Restored channel");
  expect(screen.queryByText("Memory channel")).toBeNull();
  const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "Draft" });
  input.value = "unsent";
  await act(async () => screen.getByRole("button", { name: "Retry storage" }).click());
  await screen.findByText("Restored channel");
  expect(screen.getByRole("textbox")).toBe(input);
  expect(input).toHaveValue("unsent");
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
    localStorage.setItem("zoo.channel-snapshot.v1:user-a", "own snapshot");
    localStorage.setItem("zoo.channel-snapshot.v1:user-b", "other user's snapshot");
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
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("user-user-a"));
    expect(localStorage.getItem("zoo-compose:user-a:draft:private:")).toBeNull();
    expect(localStorage.getItem("zoo-compose:user-ab:draft:private:")).toBe("other user's draft");
    // 起動シェルの控えは全ユーザー分が消える（OPFS の削除に失敗しても先に消す）。
    expect(localStorage.getItem("zoo.channel-snapshot.v1:user-a")).toBeNull();
    expect(localStorage.getItem("zoo.channel-snapshot.v1:user-b")).toBeNull();
    expect(getChannelMeasurementCache(scrollCacheKey)).toBeUndefined();
    expect(loadReadPosition(readPositionScope, "ch-logout")).toBeNull();
    expect(loadReadPosition(otherScope, "ch-logout")?.lastReadAt).toBe(2);
    // 削除に失敗したら印を残し、次回起動の再試行と利用者への通知が働く。
    expect(localStorage.getItem("zoo.offline.pendingDelete")).toBe(fails ? "user-user-a" : null);
  },
);

it("opens restored data before either startup request completes and reuses the view after confirmation", async () => {
  mocks.canOpenCachedShell.mockResolvedValue(true);
  mocks.prepare.mockImplementation(() => new Promise(() => {}));
  mocks.ensureLoaded.mockImplementation(() => new Promise(() => {}));
  mocks.state = { ...mocks.state, currentUserId: "same-user", isRestored: true };
  function CachedView() {
    const { sessionSync } = useOfflineStatus();
    return (
      <>
        <input aria-label="Draft" />
        <p>{sessionSync ?? "Verified"}</p>
      </>
    );
  }
  const config = { devUserId: null, oidc: {} } as AppConfig;
  render(
    <OfflineProvider config={config} collectionFactory={null}>
      <CachedView />
    </OfflineProvider>,
  );
  const draft = await screen.findByRole("textbox", { name: "Draft" });
  expect(screen.getByText("checking")).toBeVisible();
  expect(mocks.open).toHaveBeenCalledWith("user-same-user");

  await act(async () => {
    mocks.state = { ...mocks.state, isLoading: false, isRestored: false };
    for (const listener of mocks.listeners) listener();
  });
  expect(screen.getByText("Verified")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
  expect(mocks.open).toHaveBeenCalledOnce();
});
