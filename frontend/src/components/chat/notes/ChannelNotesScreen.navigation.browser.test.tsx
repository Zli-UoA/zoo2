import "../../../styles.css";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef } from "react";
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { http, HttpResponse } from "msw";
import { page } from "vite-plus/test/browser/context";

import { DEFAULT_CONFIG } from "../../../lib/config";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { ChannelScreen } from "../ChannelScreen";
import { ChannelThreadItems } from "../ChannelThreadItems";
import { ChannelLink } from "../messages/ContentLink";
import { subscribeMessageJump, type ChannelLinkTarget } from "../messages/messageLink";
import type { ThreadSummary } from "../../../hooks/useThreadIndex";
import type { ChannelRow } from "../../../lib/electric/types";
import { ChannelNotesScreen } from "./ChannelNotesScreen";

const channelScreenState = vi.hoisted(() => ({
  jumps: [] as string[],
  channel: {
    id: "11111111-1111-4111-8111-111111111111",
    channel_name: "notes",
    is_dm: false,
    is_private: false,
    encrypted: false,
    posting_policy: "members",
    archive_at: null,
  },
  access: {
    members: [],
    canRead: true,
    isMembershipPending: false,
    isMember: true,
    isArchived: false,
    canManageChannel: false,
    isLoading: false,
    isSyncing: false,
  },
}));

vi.mock("../../../hooks/useRealtime", () => ({
  useActiveChannels: () => ({
    data: [channelScreenState.channel],
    isInitialSyncLoading: false,
    isLoading: false,
    isError: false,
  }),
  useUsers: () => ({ data: [] }),
  useAllUsers: () => ({ data: [] }),
  useChannelAccess: () => channelScreenState.access,
}));
vi.mock("../../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "alice", isLoading: false, isAdmin: false }),
}));
const shellState = vi.hoisted(() => ({ threadRootId: null as string | null }));
vi.mock("../../layout/shell-context", () => ({
  useShell: () => ({
    showSidebar: vi.fn(),
    showChat: vi.fn(),
    selectedChannelId: "11111111-1111-4111-8111-111111111111",
    threadRootId: shellState.threadRootId,
  }),
}));
// スレッド一覧のリンクだけを確かめる。親投稿の取得はルーターの状態に影響しない。
vi.mock("../../../hooks/useThread", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../hooks/useThread")>()),
  useThreadRoot: () => ({ data: [] }),
}));
vi.mock("../ChannelHeader", () => ({
  ChannelHeader: ({ channel }: { channel: { channel_name: string } }) => (
    <h1>{channel.channel_name}</h1>
  ),
}));
vi.mock("../messages/MessagePane", () => ({
  MessagePane: ({
    targetMessageId,
    isActive,
  }: {
    targetMessageId?: string;
    isActive?: boolean;
  }) => {
    const activeRef = useRef(isActive);
    activeRef.current = isActive;
    useEffect(
      () =>
        subscribeMessageJump((messageId) => {
          if (activeRef.current) channelScreenState.jumps.push(messageId);
        }),
      [],
    );
    return (
      <p>
        messages:{targetMessageId ?? "none"}:{String(isActive)}
      </p>
    );
  },
}));

vi.mock("../../../lib/electric/collections-context", async (importOriginal) => {
  const config = { ...DEFAULT_CONFIG, telemetryEnabled: false };
  return {
    ...(await importOriginal<typeof import("../../../lib/electric/collections-context")>()),
    useCollections: () => ({ config }),
  };
});

const CHANNEL = "11111111-1111-4111-8111-111111111111";

/** 実際の `ChannelLink` を、チャンネル画面のルートと同じ検索パラメーターで描く。 */
function renderChannelLinkRoute(
  initialEntry: string,
  links: Array<{ label: string; target: ChannelLinkTarget }>,
  threadParent?: string,
  threads: ThreadSummary[] = [],
) {
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  if (threadParent) history.replace(initialEntry, { zooThreadParent: threadParent });
  const root = createRootRoute({ component: () => <Outlet /> });
  function ChannelPage() {
    const search = useRouterState({
      select: (state) => state.location.search as { message?: string; thread?: string },
    });
    shellState.threadRootId = search.thread ?? null;
    return (
      <LocaleProvider>
        <ChannelScreen
          channelId={CHANNEL}
          targetMessageId={search.message}
          targetThreadId={search.thread}
        />
        {threads.length > 0 ? (
          <aside aria-label="Thread tree">
            <ChannelThreadItems
              channel={{ id: CHANNEL, channel_name: "notes" } as ChannelRow}
              threads={threads}
            />
          </aside>
        ) : null}
        {links.map((link) => (
          <ChannelLink key={link.label} target={link.target}>
            {link.label}
          </ChannelLink>
        ))}
      </LocaleProvider>
    );
  }
  const channelRoute = createRoute({
    getParentRoute: () => root,
    path: "/channels/$channelId",
    validateSearch: (search: Record<string, unknown>) => ({
      message: typeof search.message === "string" ? search.message : undefined,
      thread: typeof search.thread === "string" ? search.thread : undefined,
    }),
    component: ChannelPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([channelRoute]),
    history,
  });
  const view = render(<RouterProvider router={router} />);
  return { router, view };
}

beforeEach(async () => {
  await startMockServer();
  await page.viewport(1024, 800);
  channelScreenState.jumps = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["back", "push"] as const)(
  "preserves or discards a note draft on browser %s navigation",
  async (action) => {
    let releaseSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const saveStarted = vi.fn();
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () =>
        HttpResponse.json({ data: [], txid: null }),
      ),
      http.post("*/api/channels/:channelId/notes", async () => {
        saveStarted();
        await pendingSave;
        return new HttpResponse(null, { status: 429 });
      }),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const originalUrl = window.location.href;
    const originalState = window.history.state;
    const history =
      action === "back"
        ? createBrowserHistory()
        : createMemoryHistory({ initialEntries: ["/previous", "/notes"] });
    if (action === "back") {
      history.replace("/previous");
      history.flush();
      history.push("/notes");
      history.flush();
    }
    const unloadBlocked = () =>
      !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

    const root = createRootRoute({
      component: () => (
        <LocaleProvider>
          <Outlet />
        </LocaleProvider>
      ),
    });
    const previous = createRoute({
      getParentRoute: () => root,
      path: "/previous",
      component: () => <h1>Previous channel</h1>,
    });
    const next = createRoute({
      getParentRoute: () => root,
      path: "/next",
      component: () => <h1>Next channel</h1>,
    });
    const runNavigation = () => {
      if (action === "back") history.back();
      else void router.navigate({ to: "/next" as never });
    };
    const notes = createRoute({
      getParentRoute: () => root,
      path: "/notes",
      component: () => (
        <div style={{ display: "flex", height: 600, width: 1024 }}>
          <ChannelNotesScreen
            channelId={CHANNEL}
            currentUserId="alice"
            canRead
            canWrite
            isMember
            isArchived={false}
          />
          <button type="button" onClick={runNavigation}>
            Change channel
          </button>
        </div>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([previous, notes, next]),
      history,
    });
    const view = render(<RouterProvider router={router} />);
    try {
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).toBeEnabled());
      if (action === "back") expect(unloadBlocked()).toBe(false);

      await userEvent.click(create);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Unsaved title");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");
      if (action === "back") expect(unloadBlocked()).toBe(true);

      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));
      confirm.mockReturnValue(true);
      const popstate =
        action === "back"
          ? new Promise<void>((resolve) =>
              window.addEventListener("popstate", () => resolve(), { once: true }),
            )
          : undefined;
      await userEvent.click(screen.getByRole("button", { name: "Change channel" }));
      await popstate;
      expect(confirm).not.toHaveBeenCalled();
      if (action === "back") {
        await waitFor(() => expect(window.location.pathname).toBe("/notes"));
      } else {
        expect(router.state.location.pathname).toBe("/notes");
      }
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");

      releaseSave();
      await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeEnabled());
      confirm.mockReturnValue(false);
      await userEvent.click(screen.getByRole("button", { name: "Change channel" }));
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      if (action === "back") {
        await waitFor(() => expect(window.location.pathname).toBe("/notes"));
      } else {
        expect(router.state.location.pathname).toBe("/notes");
      }
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");

      confirm.mockReturnValue(true);
      await userEvent.click(screen.getByRole("button", { name: "Change channel" }));
      expect(
        await screen.findByRole("heading", {
          name: action === "back" ? "Previous channel" : "Next channel",
        }),
      ).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
      if (action === "back") expect(unloadBlocked()).toBe(false);
    } finally {
      releaseSave();
      view.unmount();
      history.destroy();
      if (action === "back") {
        // 戻った位置から元の URL を追加し、テスト用の進む履歴を切り捨てる。
        window.history.pushState(originalState, "", originalUrl);
      }
    }
  },
);

it("switches to messages only after a same-channel message navigation is accepted", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const history = createMemoryHistory({ initialEntries: ["/channel"] });
  const root = createRootRoute({ component: () => <Outlet /> });
  function ChannelPage() {
    const search = useRouterState({
      select: (state) => state.location.search as { message?: string },
    });
    const navigate = useNavigate();
    return (
      <LocaleProvider>
        <ChannelScreen channelId={CHANNEL} targetMessageId={search.message} />
        <button
          type="button"
          onClick={() => void navigate({ to: "/channel", search: { message: "m2" } } as never)}
        >
          Open message
        </button>
      </LocaleProvider>
    );
  }
  const channelRoute = createRoute({
    getParentRoute: () => root,
    path: "/channel",
    validateSearch: (search: Record<string, unknown>) => ({
      message: typeof search.message === "string" ? search.message : undefined,
    }),
    component: ChannelPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([channelRoute]),
    history,
  });
  const view = render(<RouterProvider router={router} />);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    await userEvent.click(screen.getByRole("button", { name: "Open message" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(router.state.location.pathname).toBe("/channel");
    expect((router.state.location.search as { message?: string }).message).toBeUndefined();

    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Open message" }));
    expect(await screen.findByText("messages:m2:true")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    expect((router.state.location.search as { message?: string }).message).toBe("m2");
  } finally {
    view.unmount();
  }
});

it.each([{ kind: "message" }, { kind: "thread" }] as const)(
  "leaves notes and discards the draft when an accepted route removes the $kind target",
  async ({ kind }) => {
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () =>
        HttpResponse.json({ data: [], txid: null }),
      ),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const targetEntry = kind === "message" ? "/channel?message=m1" : "/channel?thread=t1";
    const history = createMemoryHistory({ initialEntries: [targetEntry] });
    const root = createRootRoute({ component: () => <Outlet /> });
    function ChannelPage() {
      const search = useRouterState({
        select: (state) => state.location.search as { message?: string; thread?: string },
      });
      const navigate = useNavigate();
      return (
        <LocaleProvider>
          <ChannelScreen
            channelId={CHANNEL}
            targetMessageId={search.message}
            targetThreadId={search.thread}
          />
          <button
            type="button"
            onClick={() => void navigate({ to: "/channel", search: {} } as never)}
          >
            Remove target
          </button>
        </LocaleProvider>
      );
    }
    const channelRoute = createRoute({
      getParentRoute: () => root,
      path: "/channel",
      validateSearch: (search: Record<string, unknown>) => ({
        message: typeof search.message === "string" ? search.message : undefined,
        thread: typeof search.thread === "string" ? search.thread : undefined,
      }),
      component: ChannelPage,
    });
    const router = createRouter({
      routeTree: root.addChildren([channelRoute]),
      history,
    });
    const view = render(<RouterProvider router={router} />);
    try {
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).not.toBeDisabled());
      await userEvent.click(create);
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

      await userEvent.click(screen.getByRole("button", { name: "Remove target" }));
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
      expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
      expect((router.state.location.search as { message?: string; thread?: string })[kind]).toBe(
        kind === "message" ? "m1" : "t1",
      );

      confirm.mockReturnValue(true);
      await userEvent.click(screen.getByRole("button", { name: "Remove target" }));
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
      expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        (router.state.location.search as { message?: string; thread?: string })[kind],
      ).toBeUndefined();

      // 下書きは移動で破棄済みなので、ノートを開き直しても確認も下書きも出ない。
      await userEvent.click(screen.getByRole("tab", { name: "ノート" }));
      expect(await screen.findByRole("button", { name: "新規ノート" })).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  },
);

it.each([{ kind: "message" }, { kind: "thread" }] as const)(
  "leaves notes and discards the draft when browser back removes the $kind target",
  async ({ kind }) => {
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () =>
        HttpResponse.json({ data: [], txid: null }),
      ),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const targetEntry = kind === "message" ? "/channel?message=m1" : "/channel?thread=t1";
    const originalUrl = window.location.href;
    const originalState = window.history.state;
    const history = createBrowserHistory();
    history.replace("/channel");
    history.flush();
    history.push(targetEntry);
    history.flush();
    const root = createRootRoute({ component: () => <Outlet /> });
    function ChannelPage() {
      const search = useRouterState({
        select: (state) => state.location.search as { message?: string; thread?: string },
      });
      return (
        <LocaleProvider>
          <ChannelScreen
            channelId={CHANNEL}
            targetMessageId={search.message}
            targetThreadId={search.thread}
          />
        </LocaleProvider>
      );
    }
    const channelRoute = createRoute({
      getParentRoute: () => root,
      path: "/channel",
      validateSearch: (search: Record<string, unknown>) => ({
        message: typeof search.message === "string" ? search.message : undefined,
        thread: typeof search.thread === "string" ? search.thread : undefined,
      }),
      component: ChannelPage,
    });
    const router = createRouter({
      routeTree: root.addChildren([channelRoute]),
      history,
    });
    const view = render(<RouterProvider router={router} />);
    try {
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).not.toBeDisabled());
      await userEvent.click(create);
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

      let popped = new Promise<void>((resolve) =>
        window.addEventListener("popstate", () => resolve(), { once: true }),
      );
      history.back();
      await popped;
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
      expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
      expect(window.location.pathname).toBe("/channel");
      await waitFor(() =>
        expect(window.location.search).toBe(kind === "message" ? "?message=m1" : "?thread=t1"),
      );

      confirm.mockReturnValue(true);
      popped = new Promise<void>((resolve) =>
        window.addEventListener("popstate", () => resolve(), { once: true }),
      );
      history.back();
      await popped;
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
      expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(window.location.search).toBe("");

      await userEvent.click(screen.getByRole("tab", { name: "ノート" }));
      expect(await screen.findByRole("button", { name: "新規ノート" })).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      history.destroy();
      window.history.pushState(originalState, "", originalUrl);
    }
  },
);

it("does not request a message jump when leaving notes is cancelled", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { view } = renderChannelLinkRoute(`/channels/${CHANNEL}?message=m1`, [
    {
      label: "同じメッセージを開く",
      target: { channelId: CHANNEL, search: { message: "m1" } },
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "同じメッセージを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(channelScreenState.jumps).toEqual([]);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(channelScreenState.jumps).toEqual(["m1"]);
  } finally {
    view.unmount();
  }
});

it("returns from notes on a normal click of the already-open message link", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?message=m1`, [
    {
      label: "同じメッセージを開く",
      target: { channelId: CHANNEL, search: { message: "m1" } },
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "同じメッセージを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect((router.state.location.search as { message?: string }).message).toBe("m1");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});

it("does not return from notes before a different message link is accepted", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?message=m1`, [
    {
      label: "別のメッセージを開く",
      target: { channelId: CHANNEL, search: { message: "m2" } },
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "別のメッセージを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect((router.state.location.search as { message?: string }).message).toBe("m1");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect((router.state.location.search as { message?: string }).message).toBe("m2");
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});

it("reveals a channel-only link after discard approval without changing history", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(
    `/channels/${CHANNEL}`,
    [{ label: "このチャンネルを開く", target: { channelId: CHANNEL, search: {} } }],
    CHANNEL,
  );
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");
    const beforeHref = router.state.location.href;
    const beforeIndex = router.state.location.state.__TSR_index;
    const link = screen.getByRole("link", { name: "このチャンネルを開く" });
    await userEvent.click(link);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(router.state.location.href).toBe(beforeHref);
    expect(router.state.location.state.__TSR_index).toBe(beforeIndex);

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    expect(router.state.location.href).toBe(beforeHref);
    expect(router.state.location.state.__TSR_index).toBe(beforeIndex);
  } finally {
    view.unmount();
  }
});

it.each(["m1", "m2"])(
  "keeps keyboard focus after revealing a link inside a discarded note preview (%s)",
  async (messageId) => {
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () =>
        HttpResponse.json({ data: [], txid: null }),
      ),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?message=m1`, []);
    try {
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).not.toBeDisabled());
      await userEvent.click(create);
      await userEvent.type(
        screen.getByRole("textbox", { name: "本文" }),
        `${window.location.origin}/channels/${CHANNEL}?message=${messageId}`,
      );
      const link = await screen.findByRole("link");
      link.focus();
      await userEvent.keyboard("{Enter}");
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(link).toHaveFocus();
      confirm.mockReturnValue(true);
      const beforeIndex = router.state.location.state.__TSR_index;
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveFocus());
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(router.state.location.state.__TSR_index).toBe(
        beforeIndex + (messageId === "m1" ? 0 : 1),
      );
      expect(router.state.location.search.message).toBe(messageId);
    } finally {
      view.unmount();
    }
  },
);

it("reveals the already-open thread once while preserving its parent history state", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(
    `/channels/${CHANNEL}?thread=t1`,
    [
      {
        label: "同じスレッドを開く",
        target: { channelId: CHANNEL, search: { thread: "t1" } },
      },
    ],
    CHANNEL,
  );
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "同じスレッドを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect((router.state.location.search as { thread?: string }).thread).toBe("t1");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(router.state.location.state.zooThreadParent).toBe(CHANNEL);
  } finally {
    view.unmount();
  }
});

it("does not navigate when a sidebar thread link is the current destination", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?thread=t1`, [], CHANNEL, [
    {
      id: "t1",
      channel_id: CHANNEL,
      content: "Thread one",
      thread_archive_at: null,
      reply_count: 1,
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");
    const beforeHref = router.state.location.href;
    const beforeIndex = router.state.location.state.__TSR_index;

    const link = await screen.findByRole("link", { name: /Thread one/ });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    // 拒否した同じ宛先のリンクで移動せず、下書きと履歴位置を保つ。
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect(router.state.location.href).toBe(beforeHref);
    expect(router.state.location.state.zooThreadParent).toBe(CHANNEL);
    expect(router.state.location.state.__TSR_index).toBe(beforeIndex);

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(router.state.location.href).toBe(beforeHref);
    expect(router.state.location.state.zooThreadParent).toBe(CHANNEL);
    expect(router.state.location.state.__TSR_index).toBe(beforeIndex);
  } finally {
    view.unmount();
  }
});

it("does not return from notes before a different thread-only link is accepted", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?thread=t1`, [
    {
      label: "別のスレッドを開く",
      target: { channelId: CHANNEL, search: { thread: "t2" } },
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "別のスレッドを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect((router.state.location.search as { thread?: string }).thread).toBe("t1");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect((router.state.location.search as { thread?: string }).thread).toBe("t2");
    expect((router.state.location.search as { message?: string }).message).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});

it("returns from notes when only the thread changes after acceptance", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => HttpResponse.json({ data: [], txid: null })),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}?message=m1&thread=t1`, [
    {
      label: "同じメッセージの別スレッドを開く",
      target: { channelId: CHANNEL, search: { message: "m1", thread: "t2" } },
    },
  ]);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    const link = screen.getByRole("link", { name: "同じメッセージの別スレッドを開く" });
    await userEvent.click(link);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("tab", { name: "ノート" })).toHaveAttribute("aria-selected", "true");
    expect((router.state.location.search as { message?: string }).message).toBe("m1");
    expect((router.state.location.search as { thread?: string }).thread).toBe("t1");

    confirm.mockReturnValue(true);
    await userEvent.click(link);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(screen.getByRole("tab", { name: "メッセージ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect((router.state.location.search as { message?: string }).message).toBe("m1");
    expect((router.state.location.search as { thread?: string }).thread).toBe("t2");
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});
