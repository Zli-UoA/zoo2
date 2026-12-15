// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { MessageReactionRow } from "../../lib/electric/types";
import { ShellContext, type ShellContextValue } from "../layout/shell-context";
import { CatchUpMessagePage } from "./CatchUpMessagePage";

const mocks = vi.hoisted(() => ({
  messages: [] as Array<{ id: string; user_id: string; created_at: string }>,
  feedLoading: false,
  feedError: false,
  feedSyncError: false,
  feedInitialSyncLoading: false,
  isOnline: true,
  sessionSync: undefined as "checking" | "error" | undefined,
  reactions: [] as MessageReactionRow[],
  displayReactions: [] as MessageReactionRow[],
  legacy: false,
  reactionsLoading: false,
  reactionsError: false,
  insertReaction: vi.fn(),
  deleteReaction: vi.fn(),
  loadOlder: vi.fn(),
  hasOlder: false,
  providerProps: [] as Array<{ encrypted?: boolean }>,
  rangeReady: [] as boolean[],
  exhausted: [] as boolean[],
  boundaryTooOld: [] as boolean[],
  messageList: vi.fn(),
  pickReaction: null as ((emoji: string) => void) | null,
}));

const message = (id: string, created_at: string) => ({
  id,
  user_id: "other",
  created_at,
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));
vi.mock("../../hooks/useRealtime", () => ({
  useMessageFeed: () => ({
    data: mocks.messages,
    isLoading: mocks.feedLoading,
    isLoadingError: mocks.feedError,
    isSyncError: mocks.feedSyncError,
    isCrashed: false,
    isInitialSyncLoading: mocks.feedInitialSyncLoading,
    hasOlder: mocks.hasOlder,
    isLoadingOlder: false,
    loadOlder: mocks.loadOlder,
  }),
  useUsers: () => ({ data: [], isLoading: false }),
  useMessageReactions: (_channelId: string, enabled: boolean) => ({
    data: enabled ? mocks.reactions : undefined,
    isLoading: mocks.reactionsLoading,
    isLoadingError: mocks.reactionsError,
    isCrashed: false,
  }),
}));
vi.mock("../../lib/electric/collections-context", () => {
  const collection = {
    get: (id: string) => {
      const row = mocks.messages.find((item) => item.id === id);
      return row
        ? {
            ...row,
            parent_id: null,
            deleted_at: null,
            thread_archive_at: null,
            display_data: {
              emojis: {},
              attachments: [],
              reactions: mocks.displayReactions,
              reply_count: 0,
            },
          }
        : undefined;
    },
    // 旧キャッシュ行 (display_data なし) の検出に使う、サーバー確定済みの状態。
    base: {
      get: (id: string) =>
        mocks.legacy ? mocks.messages.find((item) => item.id === id) : undefined,
    },
    utils: {},
  };
  return {
    useCollections: () => ({
      messages: () => collection,
      reactionActions: { add: mocks.insertReaction, remove: mocks.deleteReaction },
    }),
  };
});
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "me" }),
}));
vi.mock("../../hooks/useMessageDecryptions", () => ({ useMessageDecryptions: () => new Map() }));
vi.mock("../../hooks/useKitchenCatalog", () => ({ useKitchenCatalog: () => ({ catalog: null }) }));
vi.mock("../../hooks/useAttachments", () => ({ useMessageAttachments: () => ({ data: [] }) }));
vi.mock("../../lib/attachments", () => ({ groupAttachmentsByMessage: () => new Map() }));
vi.mock("../../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: mocks.isOnline, sessionSync: mocks.sessionSync }),
}));
vi.mock("../../hooks/useEncryptedDisplay", () => ({
  useEncryptedDisplay: ({
    encrypted,
    channelName,
  }: {
    encrypted?: boolean;
    channelName?: string;
  }) => ({
    treatAsEncrypted: !!encrypted || !!channelName?.startsWith("edm:"),
    downgraded: false,
    checkingEncryption: false,
  }),
}));
vi.mock("../../lib/e2ee/messageDecryption", () => ({
  firstEncryptedAt: () => null,
  useEncryptedChannel: () => false,
  withUnencryptedRows: (_rows: unknown, decryptions: unknown) => decryptions,
  MessageDecryptionsProvider: ({
    children,
    encrypted,
  }: {
    children: ReactNode;
    encrypted?: boolean;
  }) => {
    mocks.providerProps.push({ encrypted });
    return children;
  },
}));
vi.mock("./messages/MessageList", () => ({
  MessageList: (props: Record<string, unknown>) => {
    mocks.messageList(props);
    return createElement("div", null, "messages");
  },
}));
vi.mock("./messages/ReactionPicker", () => ({
  ReactionPicker: ({ open, onSelect }: { open: boolean; onSelect: (emoji: string) => void }) => {
    mocks.pickReaction = open ? onSelect : null;
    return open ? createElement("div", null, "reaction-picker") : null;
  },
}));

afterEach(() => {
  cleanup();
  mocks.messages = [];
  mocks.feedLoading = false;
  mocks.feedError = false;
  mocks.feedSyncError = false;
  mocks.feedInitialSyncLoading = false;
  mocks.isOnline = true;
  mocks.sessionSync = undefined;
  mocks.reactions = [];
  mocks.displayReactions = [];
  mocks.legacy = false;
  mocks.reactionsLoading = false;
  mocks.reactionsError = false;
  mocks.insertReaction.mockReset();
  mocks.deleteReaction.mockReset();
  mocks.hasOlder = false;
  mocks.providerProps = [];
  mocks.rangeReady = [];
  mocks.exhausted = [];
  mocks.boundaryTooOld = [];
  mocks.loadOlder.mockReset();
  mocks.messageList.mockClear();
  mocks.pickReaction = null;
});

it("passes the viewer and reaction handlers without enabling edit, delete or thread actions", () => {
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage: vi.fn(),
    }),
  );
  expect(mocks.messageList).toHaveBeenCalledWith(
    expect.objectContaining({
      currentUserId: null,
      viewerId: "me",
      canReact: true,
      onReaction: expect.any(Function),
      onPickReaction: expect.any(Function),
    }),
  );
  expect(mocks.messageList.mock.calls.at(-1)?.[0].onOpenThread).toBeUndefined();
});

it.each([
  { label: "readOnly", props: { readOnly: true }, setup: () => {} },
  {
    label: "offline",
    props: {},
    setup: () => {
      mocks.isOnline = false;
    },
  },
  {
    label: "messages loading",
    props: {},
    setup: () => {
      mocks.feedLoading = true;
    },
  },
  {
    label: "messages error",
    props: {},
    setup: () => {
      mocks.feedError = true;
    },
  },
  {
    label: "reactions loading",
    props: {},
    setup: () => {
      mocks.legacy = true;
      mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
      mocks.reactionsLoading = true;
    },
  },
  {
    label: "reactions error",
    props: {},
    setup: () => {
      mocks.legacy = true;
      mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
      mocks.reactionsError = true;
    },
  },
])("disables reacting when $label", ({ props, setup }) => {
  setup();
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage: vi.fn(),
      ...props,
    }),
  );
  expect(mocks.messageList).toHaveBeenCalledWith(expect.objectContaining({ canReact: false }));
  if (mocks.reactionsError) {
    expect(screen.getByText("reactions.fetchError")).toBeTruthy();
  }
});

it("re-enables reacting once the message feed finishes loading", () => {
  mocks.feedLoading = true;
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  const onBoundaryMessage = vi.fn();

  const view = render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(mocks.messageList.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ canReact: false }),
  );

  mocks.feedLoading = false;
  view.rerender(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(mocks.messageList.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ canReact: true }),
  );
});

it("adds and toggles reactions via ReactionPicker without moving the read boundary", async () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  mocks.insertReaction.mockResolvedValue(undefined);
  mocks.deleteReaction.mockResolvedValue(undefined);
  const onBoundaryMessage = vi.fn();

  render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(onBoundaryMessage).toHaveBeenCalledTimes(1);

  const listProps = mocks.messageList.mock.calls.at(-1)?.[0] as {
    onPickReaction: (messageId: string) => void;
    onReaction: (messageId: string, emoji: string) => void;
  };
  await act(async () => {
    listProps.onPickReaction("m1");
  });
  expect(screen.getByText("reaction-picker")).toBeTruthy();

  await act(async () => {
    mocks.pickReaction?.("🎉");
  });
  expect(mocks.insertReaction).toHaveBeenCalledWith(
    expect.objectContaining({ message_id: "m1", user_id: "me", emoji: "🎉" }),
    expect.anything(),
  );
  expect(onBoundaryMessage).toHaveBeenCalledTimes(1);

  mocks.displayReactions = [
    {
      id: "r-own",
      message_id: "m1",
      user_id: "me",
      emoji: "👍",
      created_at: "2026-01-01T10:01:00Z",
    },
  ];
  await act(async () => {
    listProps.onReaction("m1", "👍");
  });
  expect(mocks.deleteReaction).toHaveBeenCalledWith(
    expect.objectContaining({ id: "r-own" }),
    expect.anything(),
  );
  expect(onBoundaryMessage).toHaveBeenCalledTimes(1);
});

it("保存済み行を同期中と表示し、完了後の最新行を既読境界にする", () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  mocks.feedInitialSyncLoading = true;
  const onBoundaryMessage = vi.fn();
  const view = render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(mocks.messageList).toHaveBeenLastCalledWith(
    expect.objectContaining({ messages: mocks.messages, isSyncing: true }),
  );
  expect(onBoundaryMessage).not.toHaveBeenCalled();

  mocks.messages = [...mocks.messages, message("m2", "2026-01-01T10:05:00Z")];
  mocks.feedInitialSyncLoading = false;
  view.rerender(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(mocks.messageList).toHaveBeenLastCalledWith(
    expect.objectContaining({ messages: mocks.messages, isSyncing: false }),
  );
  expect(onBoundaryMessage).toHaveBeenCalledWith("m2", expect.any(Number));
});

it("チャンネル一覧の同期バナーが消えてから本文の同期中表示を出す", () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  mocks.feedInitialSyncLoading = true;
  const onBoundaryMessage = vi.fn();
  const shell: ShellContextValue = {
    pane: "chat",
    showSidebar: vi.fn(),
    showChat: vi.fn(),
    membersOpen: false,
    setMembersOpen: vi.fn(),
    toggleMembers: vi.fn(),
    threadRootId: null,
    openThread: vi.fn(),
    closeThread: vi.fn(),
    selectedChannelId: null,
  };
  const page = createElement(CatchUpMessagePage, {
    channelId: "c1",
    firstUnreadAt: null,
    onBoundaryMessage,
  });
  const view = render(
    createElement(ShellContext.Provider, { value: { ...shell, isChannelListSyncing: true } }, page),
  );
  expect(mocks.messageList).toHaveBeenLastCalledWith(
    expect.objectContaining({ messages: mocks.messages, isSyncing: false }),
  );

  view.rerender(
    createElement(
      ShellContext.Provider,
      { value: { ...shell, isChannelListSyncing: false } },
      page,
    ),
  );
  expect(mocks.messageList).toHaveBeenLastCalledWith(
    expect.objectContaining({ messages: mocks.messages, isSyncing: true }),
  );
  expect(onBoundaryMessage).not.toHaveBeenCalled();
});

it.each([
  { isOnline: false },
  { feedSyncError: true },
  { feedError: true },
  { sessionSync: "checking" as const },
  { sessionSync: "error" as const },
])("同期を待っていても %o では本文の同期中表示を消す", (state) => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  mocks.feedInitialSyncLoading = true;
  const onBoundaryMessage = vi.fn();
  const page = createElement(CatchUpMessagePage, {
    channelId: "c1",
    firstUnreadAt: null,
    onBoundaryMessage,
  });
  const view = render(page);
  expect(mocks.messageList).toHaveBeenLastCalledWith(expect.objectContaining({ isSyncing: true }));

  Object.assign(mocks, state);
  view.rerender(createElement(CatchUpMessagePage, page.props));
  expect(mocks.messageList).toHaveBeenLastCalledWith(
    expect.objectContaining({ messages: mocks.messages, isSyncing: false }),
  );
  expect(onBoundaryMessage).not.toHaveBeenCalled();
});

it("keeps the boundary at the newest message shown when the page opened", async () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z"), message("m2", "2026-01-01T10:05:00Z")];
  const onBoundaryMessage = vi.fn();
  const view = render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  expect(onBoundaryMessage).toHaveBeenCalledTimes(1);
  expect(onBoundaryMessage).toHaveBeenCalledWith("m2", expect.any(Number));

  // A message arriving while reading must not move the read boundary.
  await act(async () => {
    mocks.messages = [...mocks.messages, message("m3", "2026-01-01T10:10:00Z")];
    view.rerender(
      createElement(CatchUpMessagePage, {
        channelId: "c1",
        firstUnreadAt: null,
        onBoundaryMessage,
      }),
    );
  });
  expect(onBoundaryMessage).toHaveBeenCalledTimes(1);
  expect(onBoundaryMessage).toHaveBeenCalledWith("m2", expect.any(Number));
});

it("moves the boundary to the newest surviving message if it is deleted", async () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z"), message("m2", "2026-01-01T10:05:00Z")];
  const onBoundaryMessage = vi.fn();
  const view = render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: null,
      onBoundaryMessage,
    }),
  );
  const firstAt = onBoundaryMessage.mock.calls[0][1] as number;
  await act(async () => {
    mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
    view.rerender(
      createElement(CatchUpMessagePage, {
        channelId: "c1",
        firstUnreadAt: null,
        onBoundaryMessage,
      }),
    );
  });
  expect(onBoundaryMessage).toHaveBeenLastCalledWith("m1", firstAt);
});

it("keeps encrypted rendering when the channel is flagged encrypted or is an edm", () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  const view = render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      encrypted: true,
      firstUnreadAt: null,
      onBoundaryMessage: vi.fn(),
    }),
  );
  expect(mocks.providerProps[0].encrypted).toBe(true);
  view.unmount();

  render(
    createElement(CatchUpMessagePage, {
      channelId: "c2",
      channelName: "edm:alice:bob",
      firstUnreadAt: null,
      onBoundaryMessage: vi.fn(),
    }),
  );
  expect(mocks.providerProps.at(-1)?.encrypted).toBe(true);
});

it("does not allow marking read before the oldest unread is inside the range", () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: "2026-01-01T09:00:00Z",
      onBoundaryMessage: vi.fn(),
      onRangeReady: (ready, exhausted, boundaryTooOld) => {
        mocks.rangeReady.push(ready);
        mocks.exhausted.push(exhausted);
        mocks.boundaryTooOld.push(boundaryTooOld);
      },
    }),
  );
  expect(mocks.rangeReady.at(-1)).toBe(false);
  expect(mocks.exhausted.at(-1)).toBe(true);

  // The first unread is newer than every loaded message: not ready either.
  mocks.rangeReady = [];
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c2",
      firstUnreadAt: "2026-01-01T11:00:00Z",
      onBoundaryMessage: vi.fn(),
      onRangeReady: (ready, exhausted, boundaryTooOld) => {
        mocks.rangeReady.push(ready);
        mocks.exhausted.push(exhausted);
        mocks.boundaryTooOld.push(boundaryTooOld);
      },
    }),
  );
  expect(mocks.rangeReady.at(-1)).toBe(false);
  expect(mocks.exhausted.at(-1)).toBe(false);
  expect(mocks.boundaryTooOld.at(-1)).toBe(true);

  // Both boundaries contain the first unread.
  mocks.rangeReady = [];
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z"), message("m2", "2026-01-01T12:00:00Z")];
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c3",
      firstUnreadAt: "2026-01-01T11:00:00Z",
      onBoundaryMessage: vi.fn(),
      onRangeReady: (ready, exhausted, boundaryTooOld) => {
        mocks.rangeReady.push(ready);
        mocks.exhausted.push(exhausted);
        mocks.boundaryTooOld.push(boundaryTooOld);
      },
    }),
  );
  expect(mocks.rangeReady.at(-1)).toBe(true);
  expect(mocks.boundaryTooOld.at(-1)).toBe(false);
});

it("loads older pages until the oldest unread timestamp is inside the range", async () => {
  mocks.messages = [message("m1", "2026-01-01T10:00:00Z")];
  mocks.hasOlder = true;
  render(
    createElement(CatchUpMessagePage, {
      channelId: "c1",
      firstUnreadAt: "2026-01-01T09:00:00Z",
      onBoundaryMessage: vi.fn(),
    }),
  );
  expect(mocks.loadOlder).toHaveBeenCalledTimes(1);
});
