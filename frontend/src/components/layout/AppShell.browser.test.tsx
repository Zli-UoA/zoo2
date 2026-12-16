import "../../styles.css";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
  Outlet,
  Link,
} from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";
import { AppShell } from "./AppShell";
import {
  clearStoredPaneLayout,
  isMacPlatform,
  readStoredPaneLayout,
  updateStoredPaneLayout,
} from "./paneResize";
import { useShell } from "./shell-context";
import { LocaleProvider } from "../i18n/LocaleProvider";

vi.mock("../preferences/SearchPreferences", () => ({
  SearchPreferencesProvider: ({ children }: { children: import("react").ReactNode }) => children,
}));
// 未読数はこのテストの対象外で、NotificationsProvider が要るので外す。
vi.mock("../pwa/AppBadgeBridge", () => ({ AppBadgeBridge: () => null }));
vi.mock("../pwa/PwaControls", () => ({
  PwaProvider: ({ children }: { children: import("react").ReactNode }) => children,
}));
const auth = vi.hoisted(() => ({
  state: {
    currentUserId: "user-1" as string | null,
    isLoading: false,
    isAdmin: false,
    error: null,
  },
  listeners: new Set<() => void>(),
}));
vi.mock("../../hooks/useCurrentUser", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    auth.listeners.add(listener);
    return () => {
      auth.listeners.delete(listener);
    };
  };
  return { useCurrentUser: () => useSyncExternalStore(subscribe, () => auth.state) };
});

vi.mock("../../hooks/usePresence", () => ({
  usePresence: () => {},
  useConversationView: () => {},
}));
vi.mock("../../hooks/useRealtime", () => ({
  useAllUsers: () => ({ data: [] }),
  useActiveChannels: () => ({
    data: [{ id: "123e4567-e89b-12d3-a456-426614174000", channel_name: "general", is_dm: false }],
    isLoading: false,
    isError: false,
  }),
}));
vi.mock("../chat/AppSurfaceHost", () => ({ AppSurfaceHost: () => null }));
vi.mock("../chat/ChannelSidebar", () => ({
  ChannelSidebar: ({
    id,
    className,
    widthPx,
  }: {
    id?: string;
    className?: string;
    widthPx?: number;
  }) => (
    <aside
      id={id}
      aria-label="Channels"
      className={className}
      data-width-px={widthPx !== undefined ? String(widthPx) : ""}
      data-channel-id={useShell().selectedChannelId ?? ""}
    >
      Channel navigation
    </aside>
  ),
}));
vi.mock("../chat/ChannelMembersDialog", () => ({
  ChannelMembersDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <section aria-label="Members dialog">
        <button onClick={() => onOpenChange(false)}>Close members</button>
      </section>
    ) : null,
}));
vi.mock("../offline/OfflineBanner", () => ({ OfflineBanner: () => null }));
const desktop = vi.hoisted(() => ({
  channelIds: [] as (string | null)[],
  callScreen: {} as { open?: boolean; chatOpen?: boolean },
}));
vi.mock("../desktop/DesktopBridge", () => ({
  DesktopBridge: ({ channelId }: { channelId: string | null }) => {
    desktop.channelIds.push(channelId);
    return null;
  },
}));
vi.mock("../call/call-screen-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../call/call-screen-context")>();
  return {
    ...actual,
    useCallScreen: () => ({ ...actual.useCallScreen(), ...desktop.callScreen }),
  };
});
vi.mock("./LeftRail", () => ({
  LeftRail: () => <button>Rail action</button>,
}));

function Channel() {
  const shell = useShell();
  return (
    <div>
      <p>channel:{shell.selectedChannelId}</p>
      <input aria-label="Draft" defaultValue="" />
      <Link to="/settings">Settings</Link>
      <button onClick={shell.showSidebar}>Back</button>
      <button onClick={() => shell.openThread("root")}>Open thread</button>
      <button onClick={() => shell.setMembersOpen(true)}>Open members</button>
      <p>members:{shell.membersOpen ? "open" : "closed"}</p>
      {shell.threadRootId ? (
        <div>
          <p>thread:{shell.threadRootId}</p>
          <button onClick={shell.closeThread}>Close thread</button>
        </div>
      ) : null}
    </div>
  );
}
function setup(entries: string[]) {
  const root = createRootRoute({
    component: () => (
      <AppShell>
        <Outlet />
      </AppShell>
    ),
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <Link
        to="/channels/$channelId"
        params={{ channelId: "123e4567-e89b-12d3-a456-426614174000" }}
      >
        General
      </Link>
    ),
  });
  const channel = createRoute({
    getParentRoute: () => root,
    path: "/channels/$channelId",
    validateSearch: (search: Record<string, unknown>) => ({
      thread: typeof search.thread === "string" ? search.thread : undefined,
      notes:
        search.notes === "active" || search.notes === "deleted"
          ? (search.notes as "active" | "deleted")
          : undefined,
    }),
    component: Channel,
  });
  const settings = createRoute({
    getParentRoute: () => root,
    path: "/settings",
    component: () => <p>Settings page</p>,
  });
  const bubble = createRoute({
    getParentRoute: () => root,
    path: "/bubble",
    component: () => <h1>Bubble room</h1>,
  });
  const router = createRouter({
    routeTree: root.addChildren([home, channel, settings, bubble]),
    history: createMemoryHistory({ initialEntries: entries }),
  });
  render(
    <LocaleProvider>
      <RouterProvider router={router} />
    </LocaleProvider>,
  );
  return router;
}

beforeEach(() => {
  desktop.channelIds = [];
  desktop.callScreen = {};
  auth.state = { currentUserId: "user-1", isLoading: false, isAdmin: false, error: null };
  localStorage.setItem("zoo:onboarding:v1:user-1", "done");
  clearStoredPaneLayout();
});

describe("shell navigation", () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  it("provides a skip link that moves focus to the main landmark without navigating", async () => {
    const router = setup(["/"]);
    const skip = await screen.findByRole("link", { name: "本文へスキップ" });
    expect(skip).toHaveAttribute("href", "#main-content");
    const main = document.getElementById("main-content");
    expect(main?.tagName).toBe("MAIN");
    expect(main).toHaveAttribute("tabindex", "-1");
    skip.focus();
    expect(document.activeElement).toBe(skip);
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(main);
    // フラグメント移動を起こさないので、thread の閉じる処理が使う履歴が壊れない。
    expect(router.state.location.hash).toBe("");
  });

  it("sends the skip link to the visible sidebar on narrow home screens", async () => {
    await page.viewport(390, 844);
    setup(["/"]);
    const skip = await screen.findByRole("link", { name: "本文へスキップ" });
    skip.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement?.id).toBe("sidebar-content");
    // スキップ後は共通ナビゲーション（LeftRail）ではなく本文側へ進む。
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Rail action" })).not.toHaveFocus();
  });

  it("restores channel and thread views with Back and Forward", async () => {
    const router = setup(["/"]);
    const sidebar = await screen.findByRole("complementary", { name: "Channels" });
    expect(sidebar).toHaveAttribute("data-channel-id", "");
    await userEvent.click(await screen.findByRole("link", { name: "General" }));
    await userEvent.click(await screen.findByRole("button", { name: "Open thread" }));
    await screen.findByText("thread:root");
    expect(router.state.location.search).toMatchObject({ thread: "root" });
    expect(sidebar).toHaveAttribute("data-channel-id", "123e4567-e89b-12d3-a456-426614174000");
    await userEvent.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByText("Settings page");
    expect(sidebar).toHaveAttribute("data-channel-id", "");
    router.history.back();
    await screen.findByText("thread:root");
    router.history.back();
    await waitFor(() => expect(screen.queryByText("thread:root")).toBeNull());
    expect(screen.getByText("channel:123e4567-e89b-12d3-a456-426614174000")).toBeVisible();
    router.history.forward();
    await screen.findByText("thread:root");
    await userEvent.click(screen.getByRole("button", { name: "Close thread" }));
    await waitFor(() => expect(screen.queryByText("thread:root")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("link", { name: "General" });
    expect(router.state.location.pathname).toBe("/");
    expect(sidebar).toHaveAttribute("data-channel-id", "");
  });

  it("closes a deep-linked thread without leaving its channel", async () => {
    const router = setup(["/", "/channels/123e4567-e89b-12d3-a456-426614174000?thread=root"]);
    await userEvent.click(await screen.findByRole("button", { name: "Open thread" }));
    await userEvent.click(await screen.findByRole("button", { name: "Close thread" }));
    await waitFor(() => expect(screen.queryByText("thread:root")).toBeNull());
    expect(router.state.location.pathname).toBe("/channels/123e4567-e89b-12d3-a456-426614174000");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("link", { name: "General" });
  });
  it("opens the members dialog without closing the thread or adding history", async () => {
    const router = setup(["/", "/channels/123e4567-e89b-12d3-a456-426614174000"]);
    await userEvent.click(await screen.findByRole("button", { name: "Open thread" }));
    await screen.findByText("thread:root");
    const historyIndex = router.state.location.state.__TSR_index;
    await userEvent.click(screen.getByRole("button", { name: "Open members" }));
    expect(await screen.findByRole("region", { name: "Members dialog" })).toBeVisible();
    expect(screen.getByText("members:open")).toBeVisible();
    // 右ペインと排他だったころと違い、ダイアログはスレッドを閉じない。
    expect(screen.getByText("thread:root")).toBeVisible();
    expect(router.state.location.search).toEqual({ thread: "root" });
    expect(router.state.location.state.__TSR_index).toBe(historyIndex);
    await userEvent.click(screen.getByRole("button", { name: "Close members" }));
    await waitFor(() => expect(screen.getByText("members:closed")).toBeVisible());
    expect(screen.getByText("thread:root")).toBeVisible();
  });

  it("closes the members dialog when leaving the channel", async () => {
    const router = setup(["/", "/channels/123e4567-e89b-12d3-a456-426614174000"]);
    await userEvent.click(await screen.findByRole("button", { name: "Open members" }));
    await screen.findByRole("region", { name: "Members dialog" });
    router.history.back();
    await screen.findByRole("link", { name: "General" });
    router.history.forward();
    await screen.findByText("members:closed");
    expect(screen.queryByRole("region", { name: "Members dialog" })).toBeNull();
  });
});

it.each([390, 1440])(
  "keeps Bubble Chat standalone across history navigation at %ipx",
  async (width) => {
    await page.viewport(width, 900);
    const router = setup(["/channels/123e4567-e89b-12d3-a456-426614174000", "/bubble"]);
    await expect.element(page.getByRole("heading", { name: "Bubble room" })).toBeVisible();
    expect(screen.getByText("Channel navigation")).not.toBeVisible();
    router.history.back();
    await screen.findByText("channel:123e4567-e89b-12d3-a456-426614174000");
    if (width >= 768) expect(screen.getByText("Channel navigation")).toBeVisible();
    else expect(screen.getByText("Channel navigation")).not.toBeVisible();
    router.history.forward();
    await screen.findByRole("heading", { name: "Bubble room" });
    expect(screen.getByText("Channel navigation")).not.toBeVisible();
  },
);

it.each([390, 900])(
  "keeps the thread and draft behind the members dialog at %ipx",
  async (width) => {
    await page.viewport(width, 900);
    const router = setup(["/channels/123e4567-e89b-12d3-a456-426614174000"]);
    await userEvent.type(await screen.findByLabelText("Draft"), "Keep this draft");
    await userEvent.click(screen.getByRole("button", { name: "Open thread" }));
    await screen.findByText("thread:root");
    await userEvent.click(screen.getByRole("button", { name: "Open members" }));
    expect(await screen.findByRole("region", { name: "Members dialog" })).toBeVisible();
    // 狭幅でも全画面に切り替えず、チャンネルの画面の上にダイアログを重ねる。
    expect(screen.getByText("thread:root")).toBeVisible();
    expect(router.state.location.search).toEqual({ thread: "root" });
    await userEvent.click(screen.getByRole("button", { name: "Close members" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Members dialog" })).toBeNull(),
    );
    expect(screen.getByText("thread:root")).toBeVisible();
    expect(screen.getByLabelText("Draft")).toHaveValue("Keep this draft");
  },
);

it("waits for the initial account before mounting inputs and preserves them during refresh", async () => {
  auth.state = { ...auth.state, currentUserId: null, isLoading: true };
  setup(["/channels/123e4567-e89b-12d3-a456-426614174000"]);
  await waitFor(() => expect(document.querySelector("[data-app-shell]")).not.toBeNull());
  expect(screen.queryByRole("textbox", { name: "Draft" })).toBeNull();
  await act(async () => {
    auth.state = { ...auth.state, currentUserId: "user-1", isLoading: false };
    auth.listeners.forEach((listener) => listener());
  });
  const draft = await screen.findByRole("textbox", { name: "Draft" });
  await userEvent.type(draft, "Keep this draft");
  await act(async () => {
    auth.state = { ...auth.state, isLoading: true };
    auth.listeners.forEach((listener) => listener());
  });
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
  expect(draft).toHaveValue("Keep this draft");
  await act(async () => {
    auth.state = { ...auth.state, isLoading: false };
    auth.listeners.forEach((listener) => listener());
  });
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
  expect(draft).toHaveValue("Keep this draft");
});

describe("desktop notifications", () => {
  const channelId = "123e4567-e89b-12d3-a456-426614174000";

  it("reports the open channel as viewed", async () => {
    setup([`/channels/${channelId}`]);
    await screen.findByText(`channel:${channelId}`);
    expect(desktop.channelIds.at(-1)).toBe(channelId);
  });

  it("does not treat the channel as viewed while the call screen hides its chat", async () => {
    desktop.callScreen = { open: true, chatOpen: false };
    setup([`/channels/${channelId}`]);
    await screen.findByText(`channel:${channelId}`);
    expect(desktop.channelIds.at(-1)).toBeNull();
  });

  it("treats the channel as viewed again once the chat is shown beside the call", async () => {
    desktop.callScreen = { open: true, chatOpen: true };
    setup([`/channels/${channelId}`]);
    await screen.findByText(`channel:${channelId}`);
    expect(desktop.channelIds.at(-1)).toBe(channelId);
  });
});

describe("sidebar resize and collapse", () => {
  const channelId = "123e4567-e89b-12d3-a456-426614174000";

  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  it("resizes sidebar via keyboard, toggles collapse with shortcut, and hides handle off channel routes or on mobile", async () => {
    const router = setup([`/channels/${channelId}`]);
    const handle = await screen.findByRole("separator", { name: "チャンネル一覧の幅を調整" });
    expect(handle).toHaveAttribute("aria-valuenow", "288");

    handle.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(handle).toHaveAttribute("aria-valuenow", "304");
    expect(screen.getByLabelText("Channels")).toHaveAttribute("data-width-px", "304");

    // Shortcut collapses and expands while preserving stored width.
    const shortcut = isMacPlatform() ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}";
    await userEvent.keyboard(shortcut);
    await waitFor(() => expect(handle).toHaveAttribute("aria-valuenow", "0"));
    await userEvent.keyboard(shortcut);
    await waitFor(() => expect(handle).toHaveAttribute("aria-valuenow", "304"));

    // Non-channel routes hide the resize handle.
    await act(async () => {
      await router.navigate({ to: "/bubble" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("separator", { name: "チャンネル一覧の幅を調整" })).toBeNull(),
    );

    // Mobile width disables the resize handle even on channel routes.
    await act(async () => {
      await router.navigate({ to: "/channels/$channelId", params: { channelId } });
    });
    await screen.findByRole("separator", { name: "チャンネル一覧の幅を調整" });
    await page.viewport(390, 844);
    await waitFor(() =>
      expect(screen.queryByRole("separator", { name: "チャンネル一覧の幅を調整" })).toBeNull(),
    );
  });

  it("does not reserve hidden thread width while the Notes tab is active", async () => {
    await page.viewport(864, 900);
    setup([`/channels/${channelId}?thread=root&notes=active`]);
    const handle = await screen.findByRole("separator", { name: "チャンネル一覧の幅を調整" });
    // 864 - 64 - 360 = 440 (not reduced by 280 for the hidden thread pane).
    await waitFor(() => expect(handle).toHaveAttribute("aria-valuemax", "440"));
  });

  it("preserves desktop sidebarCollapsed when navigating back on mobile", async () => {
    updateStoredPaneLayout(() => ({ sidebarCollapsed: true }));
    await page.viewport(390, 844);
    const router = setup([`/channels/${channelId}`]);
    await userEvent.click(await screen.findByRole("button", { name: "Back" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.getByLabelText("Channels")).toBeVisible();
    expect(readStoredPaneLayout().sidebarCollapsed).toBe(true);
  });

  it("expands from the rendered rem default width when the browser root font size is 20px", async () => {
    const previousFontSize = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = "20px";
    try {
      await page.viewport(1440, 900);
      setup([`/channels/${channelId}`]);
      const handle = await screen.findByRole("separator", { name: "チャンネル一覧の幅を調整" });
      // md:w-72 (18rem) at 20px root font size is 360px.
      await waitFor(() => expect(handle).toHaveAttribute("aria-valuenow", "360"));
      handle.focus();
      await userEvent.keyboard("{ArrowRight}");
      expect(handle).toHaveAttribute("aria-valuenow", "376");
    } finally {
      document.documentElement.style.fontSize = previousFontSize;
    }
  });

  it("applies the clamped minimum width when a small browser root font size makes rem default narrower than min", async () => {
    const previousFontSize = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = "10px";
    try {
      await page.viewport(1440, 900);
      setup([`/channels/${channelId}`]);
      const handle = await screen.findByRole("separator", { name: "チャンネル一覧の幅を調整" });
      // md:w-72 (18rem) at 10px root font size is 180px, which clamps up to min 200px and is reflected in rendering.
      await waitFor(() => expect(handle).toHaveAttribute("aria-valuenow", "200"));
      expect(screen.getByLabelText("Channels")).toHaveAttribute("data-width-px", "200");
    } finally {
      document.documentElement.style.fontSize = previousFontSize;
    }
  });
});
