import "../../../styles.css";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef, useState } from "react";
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

import type { ChannelNote, ChannelNoteSummary } from "../../../lib/api/channelNotes";

import { DEFAULT_CONFIG } from "../../../lib/config";
import {
  isNotesCreateBlocked,
  isNotesCreatePending,
  resetNotesCreateBlockedForTests,
} from "../../../lib/notesCreateGuard";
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
const TIMESTAMP = "2026-11-28T01:02:03.000";

function noteSummary(
  index: number,
  overrides: Partial<ChannelNoteSummary> = {},
): ChannelNoteSummary {
  return {
    id: `note-${index}`,
    channel_id: CHANNEL,
    title: `Note ${index}`,
    position: index,
    version: 1,
    created_user_id: "alice",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    order_token: "token-a",
    ...overrides,
  };
}

function noteBody(id: string, content: string, overrides: Partial<ChannelNote> = {}): ChannelNote {
  return {
    id,
    channel_id: CHANNEL,
    title: `Note ${id}`,
    content,
    position: 0,
    version: 1,
    created_user_id: "alice",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    ...overrides,
  };
}

interface FetchCall {
  method: string;
  url: string;
  signal: AbortSignal | null;
  /** fetch の失敗、またはクライアント側の応答読み取り完了まで解決しない。 */
  done: Promise<void>;
}

/** クライアント側の fetch 完了・中断を、MSW の応答開始とは別に観測する。 */
function spyFetch(): FetchCall[] {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    calls.push({
      method: request.method.toUpperCase(),
      url: request.url,
      signal: signal ?? null,
      done,
    });
    let response: Response;
    try {
      response = await original(input, init);
    } catch (error) {
      settle();
      throw error;
    }
    return new Proxy(response, {
      get(target, property) {
        if (property === "text" || property === "json") {
          return async () => {
            try {
              return property === "text" ? await target.text() : await target.json();
            } finally {
              settle();
            }
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Response;
  });
  return calls;
}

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
  let rerenderChannelPage: (() => void) | null = null;
  function ChannelPage() {
    const [, setRenderGeneration] = useState(0);
    rerenderChannelPage = () => setRenderGeneration((generation) => generation + 1);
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
  const homeRoute = createRoute({
    getParentRoute: () => root,
    path: "/home",
    component: () => <h1>Home</h1>,
  });
  const router = createRouter({
    routeTree: root.addChildren([channelRoute, homeRoute]),
    history,
  });
  const view = render(<RouterProvider router={router} />);
  return {
    router,
    view,
    /** ルーターのルートを維持したまま、テスト用の権限 state を描画へ反映する。 */
    rerenderChannelPage: () => rerenderChannelPage?.(),
  };
}

beforeEach(async () => {
  resetNotesCreateBlockedForTests();
  await startMockServer();
  await page.viewport(1024, 800);
  channelScreenState.access = {
    members: [],
    canRead: true,
    isMembershipPending: false,
    isMember: true,
    isArchived: false,
    canManageChannel: false,
    isLoading: false,
    isSyncing: false,
  };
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

it.each(["tab", "route"])(
  "keeps the create confirmation duty after leaving and reopening (%s)",
  async (destination) => {
    const firstPage = Array.from({ length: 50 }, (_, index) => noteSummary(index));
    const listRequests: string[] = [];
    let failSecondPage = true;
    let saved = false;
    let posts = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");
        listRequests.push(after ?? "");
        if (!after) return HttpResponse.json({ data: firstPage, txid: null });
        if (failSecondPage) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          data: saved
            ? [noteSummary(50, { title: "Saved after lost response", order_token: "token-b" })]
            : [],
          txid: null,
        });
      }),
      http.post("*/api/channels/:channelId/notes", () => {
        posts += 1;
        // 応答を失うが、サーバー側では末尾に保存されている。
        saved = true;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}`, []);
    try {
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).not.toBeDisabled());
      expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();

      await userEvent.click(create);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));

      // 保存済みの 51 件目は先頭ページの外にあり、2 ページ目の確認も失敗する。
      expect(
        (
          await screen.findAllByText(
            "作成結果を確認できませんでした。一覧を再取得できなかったため、確認が終わるまで再送できません。",
          )
        ).length,
      ).toBeGreaterThanOrEqual(1);
      expect(posts).toBe(1);
      expect(create).toBeDisabled();

      // 下書きの破棄を承認してメッセージへ移り、ノートへ戻る。子のローカル状態は消える。
      if (destination === "route") {
        await router.navigate({ to: "/home" });
        expect(await screen.findByRole("heading", { name: "Home" })).toBeVisible();
      } else {
        await userEvent.click(screen.getByRole("tab", { name: "メッセージ" }));
      }
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
      const requestsBeforeReturn = listRequests.length;
      if (destination === "route") {
        await router.navigate({ to: "/channels/$channelId", params: { channelId: CHANNEL } });
      }
      await userEvent.click(screen.getByRole("tab", { name: "ノート" }));

      // 戻り先でも全ページ確認をやり直し、失敗している間は新規作成を止める。
      await waitFor(() => expect(listRequests.length).toBeGreaterThan(requestsBeforeReturn));
      const alert = await screen.findByRole("alert");
      expect(within(alert).getByText("ノートを読み込めませんでした。")).toBeVisible();
      const returnedCreate = screen.getByRole("button", { name: "新規ノート" });
      expect(returnedCreate).toBeDisabled();
      expect(posts).toBe(1);

      // 全ページを確認できたときだけ新規作成を明示的に再開できる。自動再送はしない。
      failSecondPage = false;
      await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
      await waitFor(() => expect(returnedCreate).not.toBeDisabled());
      expect(
        await screen.findByRole("button", { name: "Saved after lost response" }),
      ).toBeVisible();
      expect(posts).toBe(1);
    } finally {
      confirm.mockRestore();
      view.unmount();
    }
  },
);

it.each(["success", "unknown", "forbidden"] as const)(
  "keeps a removed screen's pending create guarded until a post-settle all-pages check (%s)",
  async (postResult) => {
    let releaseCreate!: () => void;
    const pendingCreate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let releaseMountPage!: () => void;
    const mountPage = new Promise<void>((resolve) => {
      releaseMountPage = resolve;
    });
    let releasePostSettlePage!: () => void;
    const postSettlePage = new Promise<void>((resolve) => {
      releasePostSettlePage = resolve;
    });

    const firstPage = Array.from({ length: 50 }, (_, index) => noteSummary(index));
    let saved = false;
    let posts = 0;
    let secondPageRequests = 0;
    let mountPageResponses = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", async ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");
        if (!after) return HttpResponse.json({ data: firstPage, txid: null });
        secondPageRequests += 1;
        if (secondPageRequests === 1) {
          // 取り外す前の子が、POST 完了前に始めた全ページ確認。
          await mountPage;
          mountPageResponses += 1;
          return HttpResponse.json({ data: [], txid: null });
        }
        // POST が確定した後にだけ始まる全ページ確認。
        await postSettlePage;
        return HttpResponse.json({
          data: saved ? [noteSummary(50, { title: "Runbook", order_token: "token-b" })] : [],
          txid: null,
        });
      }),
      http.post("*/api/channels/:channelId/notes", async ({ request }) => {
        posts += 1;
        const body = (await request.json()) as { title: string; content: string };
        await pendingCreate;
        if (postResult === "forbidden") return new HttpResponse(null, { status: 403 });
        // 応答が失われても、サーバー側では 51 件目として保存されている。
        saved = true;
        if (postResult === "unknown") return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          data: noteBody("saved-51", body.content, { title: body.title, position: 50 }),
          txid: null,
        });
      }),
    );

    const { rerenderChannelPage } = renderChannelLinkRoute(`/channels/${CHANNEL}`, []);
    try {
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      const create = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(create).not.toBeDisabled());
      expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
      await userEvent.click(create);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(posts).toBe(1));

      // 実 router のルートを維持したまま閲覧権限を落とし、ノート画面だけを取り外す。
      // ChannelScreen 自体は残るため、画面外の POST 所有権だけが確認対象になる。
      const channelHeading = screen.getByRole("heading", { name: "notes" });
      channelScreenState.access = {
        ...channelScreenState.access,
        canRead: false,
        isMember: false,
      };
      await act(async () => {
        rerenderChannelPage();
      });
      await waitFor(() => expect(screen.queryByRole("button", { name: "新規ノート" })).toBeNull());
      expect(screen.getByRole("heading", { name: "notes" })).toBe(channelHeading);

      // 権限が戻って同じ scope の子が作り直されても、応答待ちの POST 中は作成できない。
      channelScreenState.access = {
        ...channelScreenState.access,
        canRead: true,
        isMember: true,
      };
      await act(async () => {
        rerenderChannelPage();
      });
      await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
      await waitFor(() => expect(secondPageRequests).toBe(1));
      const returnedCreate = screen.getByRole("button", { name: "新規ノート" });
      expect(returnedCreate).toBeDisabled();

      // POST の完了前に始まった全ページ確認が成功しても、まだ解除しない。
      releaseMountPage();
      await waitFor(() => expect(mountPageResponses).toBe(1));
      expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();

      // 応答後は、成功・不明・確定失敗のどれでも新しく始めた全ページ確認を待つ。
      releaseCreate();
      await waitFor(() => expect(secondPageRequests).toBe(2));
      expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();

      releasePostSettlePage();
      if (postResult === "forbidden") {
        // 保存されていない確定失敗では、一覧の確認後にだけガードを解放する。
        await waitFor(() => expect(returnedCreate).not.toBeDisabled());
        expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();
      } else {
        expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
        await waitFor(() => expect(returnedCreate).not.toBeDisabled());
      }
      // 確認は一覧の再取得だけで、作成 POST を自動で送らない。
      expect(posts).toBe(1);
    } finally {
      releaseMountPage();
      releaseCreate();
      releasePostSettlePage();
    }
  },
);

it("lets an accepted route discard a draft while a 409 latest fetch is pending", async () => {
  let releaseLatest!: () => void;
  const pendingLatest = new Promise<void>((resolve) => {
    releaseLatest = resolve;
  });
  let patchStarted = false;
  let latestStarted = false;
  let noteGets = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () =>
      HttpResponse.json({ data: [noteSummary(0)], txid: null }),
    ),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) {
        return HttpResponse.json({
          data: noteBody("note-0", "Base body", { title: "Note 0" }),
          txid: null,
        });
      }
      latestStarted = true;
      await pendingLatest;
      return HttpResponse.json({
        data: noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }),
        txid: null,
      });
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patchStarted = true;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, view } = renderChannelLinkRoute(`/channels/${CHANNEL}`, []);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchStarted).toBe(true));
    await waitFor(() => expect(latestStarted).toBe(true));
    const latestCall = calls
      .filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"))
      .at(-1)!;

    // PATCH が 409 で確定した後、最新版 GET の待機中でも破棄確認を通せば移動できる。
    void router.navigate({ to: "/home" });
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe(`/channels/${CHANNEL}`);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");

    confirm.mockReturnValue(true);
    void router.navigate({ to: "/home" });
    expect(await screen.findByRole("heading", { name: "Home" })).toBeVisible();
    expect(router.state.location.pathname).toBe("/home");
    // 画面を離れたら、応答待ちの最新版 GET は中断される。
    await waitFor(() => expect(latestCall.signal?.aborted).toBe(true));
    releaseLatest();
    await act(async () => {
      await latestCall.done;
    });
    expect(router.state.location.pathname).toBe("/home");
  } finally {
    releaseLatest();
    confirm.mockRestore();
    view.unmount();
  }
});

it("ignores a removed screen's all-pages result that crosses the create settle", async () => {
  let releaseCreate!: () => void;
  const pendingCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let releaseOldPage!: () => void;
  const oldPage = new Promise<void>((resolve) => {
    releaseOldPage = resolve;
  });
  let releaseNewPage!: () => void;
  const newPage = new Promise<void>((resolve) => {
    releaseNewPage = resolve;
  });

  const firstPage = Array.from({ length: 50 }, (_, index) => noteSummary(index));
  let saved = false;
  let posts = 0;
  let secondPageRequests = 0;
  let oldPageResponses = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      if (!after) return HttpResponse.json({ data: firstPage, txid: null });
      secondPageRequests += 1;
      if (secondPageRequests === 1) {
        // 取り外す前の子が POST 完了前に始めた確認。POST の確定をまたいで返す。
        await oldPage;
        oldPageResponses += 1;
        return HttpResponse.json({ data: [], txid: null });
      }
      await newPage;
      return HttpResponse.json({
        data: saved ? [noteSummary(50, { title: "Runbook", order_token: "token-b" })] : [],
        txid: null,
      });
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      await request.json();
      await pendingCreate;
      saved = true;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  const { rerenderChannelPage } = renderChannelLinkRoute(`/channels/${CHANNEL}`, []);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    channelScreenState.access = {
      ...channelScreenState.access,
      canRead: false,
      isMember: false,
    };
    await act(async () => {
      rerenderChannelPage();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "新規ノート" })).toBeNull());
    channelScreenState.access = {
      ...channelScreenState.access,
      canRead: true,
      isMember: true,
    };
    await act(async () => {
      rerenderChannelPage();
    });
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    await waitFor(() => expect(secondPageRequests).toBe(1));

    // 古い全ページ確認の応答より先に POST が確定し、新しい確認が始まる。
    releaseCreate();
    await waitFor(() => expect(secondPageRequests).toBe(2));
    releaseNewPage();
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled(),
    );

    // 後から届いた古い確認結果は、新しい確認の一覧と解除状態を上書きしない。
    // MSW の応答開始だけではクライアント側の適用可否を判定できないため、
    // 古い GET の中断とクライアント側の終了を実境界で待ってから確認する。
    releaseOldPage();
    await waitFor(() => expect(oldPageResponses).toBe(1));
    const oldPageCall = await waitFor(() => {
      const call = calls.find((candidate) => {
        const url = new URL(candidate.url);
        return (
          candidate.method === "GET" &&
          url.pathname.endsWith("/notes") &&
          url.searchParams.has("after") &&
          candidate.signal?.aborted
        );
      });
      expect(call).toBeDefined();
      return call!;
    });
    await act(async () => {
      await oldPageCall.done;
    });
    expect(oldPageCall.signal?.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Runbook" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled();
    expect(posts).toBe(1);
  } finally {
    releaseOldPage();
    releaseCreate();
    releaseNewPage();
  }
});

it("settles a create attempt while its screen is removed and verifies on return", async () => {
  let releaseCreate!: () => void;
  const pendingCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let releaseSecondPage!: () => void;
  const secondPage = new Promise<void>((resolve) => {
    releaseSecondPage = resolve;
  });

  const firstPage = Array.from({ length: 50 }, (_, index) => noteSummary(index));
  let saved = false;
  let posts = 0;
  let secondPageRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      if (!after) return HttpResponse.json({ data: firstPage, txid: null });
      secondPageRequests += 1;
      await secondPage;
      return HttpResponse.json({
        data: saved ? [noteSummary(50, { title: "Runbook", order_token: "token-b" })] : [],
        txid: null,
      });
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      await request.json();
      await pendingCreate;
      saved = true;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  const { rerenderChannelPage } = renderChannelLinkRoute(`/channels/${CHANNEL}`, []);
  try {
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    const create = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(create).not.toBeDisabled());
    await userEvent.click(create);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    channelScreenState.access = {
      ...channelScreenState.access,
      canRead: false,
      isMember: false,
    };
    await act(async () => {
      rerenderChannelPage();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "新規ノート" })).toBeNull());

    // ノート画面が存在しない間に POST が不明な結果で完了する。外部所有者が
    // pending を確認義務へ切り替えるため、戻り先で全ページ確認が必要になる。
    releaseCreate();
    await waitFor(() => expect(isNotesCreatePending("alice", CHANNEL)).toBe(false));
    expect(isNotesCreateBlocked("alice", CHANNEL)).toBe(true);

    channelScreenState.access = {
      ...channelScreenState.access,
      canRead: true,
      isMember: true,
    };
    await act(async () => {
      rerenderChannelPage();
    });
    await userEvent.click(await screen.findByRole("tab", { name: "ノート" }));
    await waitFor(() => expect(secondPageRequests).toBe(1));
    const returnedCreate = screen.getByRole("button", { name: "新規ノート" });
    expect(returnedCreate).toBeDisabled();

    releaseSecondPage();
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    await waitFor(() => expect(returnedCreate).not.toBeDisabled());
    expect(posts).toBe(1);
  } finally {
    releaseCreate();
    releaseSecondPage();
  }
});
