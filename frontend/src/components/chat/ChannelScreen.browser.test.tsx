import { useEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { notifyAuthSessionEnded } from "../../lib/auth";
import { resetNotesCreateBlockedForTests } from "../../lib/notesCreateGuard";
import { ChannelScreen } from "./ChannelScreen";

function channel(overrides: Record<string, unknown> = {}) {
  return {
    id: "cached",
    channel_name: "Cached channel",
    is_dm: false,
    is_private: false,
    encrypted: false,
    posting_policy: "members",
    archive_at: null,
    ...overrides,
  };
}

function access(overrides: Record<string, unknown> = {}) {
  return {
    members: [],
    canRead: true,
    isMembershipPending: false,
    isMember: true,
    isArchived: false,
    canManageChannel: false,
    isSyncing: false,
    ...overrides,
  };
}

const state = vi.hoisted(() => ({
  query: {
    data: [] as Record<string, unknown>[],
    isLoading: false,
    isInitialSyncLoading: true,
    isLoadingError: false,
    isCrashed: false,
    isError: false,
  },
  access: {} as Record<string, unknown>,
  currentUserId: "me",
  notesCreateBlockedChange: null as ((blocked: boolean) => void) | null,
  notesRenders: [] as string[],
  messagePaneMounts: 0,
  messagePaneUnmounts: 0,
  messagePaneRevealRenders: [] as { isActive: boolean; reveal: string | null }[],
  jumps: [] as string[],
  linkReveal: null as
    | ((request: { channelId: string; search?: { message?: string; thread?: string } }) => void)
    | null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({
    state: { location: { href: "https://zoo.test/channels/cached?message=target" } },
  }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../i18n/LocaleProvider", () => ({ useLocale: () => ({ locale: "ja" }) }));
vi.mock("../layout/shell-context", () => ({ useShell: () => ({ showSidebar: vi.fn() }) }));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: state.currentUserId }),
}));
vi.mock("../../hooks/useRealtime", () => ({
  useActiveChannels: () => state.query,
  useUsers: () => ({ data: [] }),
  useAllUsers: () => ({ data: [] }),
  useChannelAccess: () => state.access,
}));
vi.mock("./ChannelHeader", () => ({
  ChannelHeader: ({ channel }: { channel: { channel_name: string } }) => (
    <h1>{channel.channel_name}</h1>
  ),
}));
vi.mock("./messages/messageLink", () => ({
  channelLinkTargetFromHref: () => ({ channelId: "cached", messageId: "target" }),
  sameChannelLinkTarget: () => true,
  requestMessageJump: (messageId: string) => state.jumps.push(messageId),
  subscribeChannelLinkReveal: (
    listener: (request: {
      channelId: string;
      search?: { message?: string; thread?: string };
    }) => void,
  ) => {
    state.linkReveal = listener;
    return () => {};
  },
}));
vi.mock("./messages/MessagePane", () => ({
  MessagePane: ({
    channelId,
    isActive,
    revealJumpMessageId,
  }: {
    channelId: string;
    isActive?: boolean;
    revealJumpMessageId?: string;
  }) => {
    state.messagePaneRevealRenders.push({
      isActive: isActive ?? false,
      reveal: revealJumpMessageId ?? null,
    });
    useEffect(() => {
      state.messagePaneMounts += 1;
      return () => {
        state.messagePaneUnmounts += 1;
      };
    }, []);
    return (
      <p>
        messages:{channelId}:{String(isActive)}
      </p>
    );
  },
}));
vi.mock("./notes/ChannelNotesScreen", () => ({
  ChannelNotesScreen: (props: {
    channelId: string;
    canRead: boolean;
    canWrite: boolean;
    isMember: boolean;
    isArchived: boolean;
    initialCreateBlocked?: boolean;
    onCreateBlockedChange?: (blocked: boolean) => void;
    onDirtyChange?: (dirty: boolean) => void;
    onBusyChange?: (busy: boolean) => void;
  }) => {
    state.notesRenders.push(props.channelId);
    state.notesCreateBlockedChange = props.onCreateBlockedChange ?? null;
    return (
      <>
        <p>
          notes:{props.channelId}:{String(props.canRead)}:{String(props.canWrite)}:
          {String(props.isMember)}:{String(props.isArchived)}
        </p>
        <p>
          create-blocked:{props.channelId}:{String(props.initialCreateBlocked)}
        </p>
        <button type="button" onClick={() => props.onCreateBlockedChange?.(true)}>
          mark-notes-create-blocked
        </button>
        <button type="button" onClick={() => props.onCreateBlockedChange?.(false)}>
          mark-notes-create-unblocked
        </button>
        <button type="button" onClick={() => props.onDirtyChange?.(true)}>
          mark-notes-dirty
        </button>
        <button type="button" onClick={() => props.onBusyChange?.(true)}>
          mark-notes-busy
        </button>
        <button type="button" onClick={() => props.onBusyChange?.(false)}>
          mark-notes-idle
        </button>
      </>
    );
  },
}));

beforeEach(() => {
  resetNotesCreateBlockedForTests();
  state.query.data = [channel()];
  state.query.isInitialSyncLoading = true;
  state.query.isLoadingError = false;
  state.query.isCrashed = false;
  state.access = access();
  state.currentUserId = "me";
  state.notesCreateBlockedChange = null;
  state.notesRenders = [];
  state.messagePaneMounts = 0;
  state.messagePaneUnmounts = 0;
  state.messagePaneRevealRenders = [];
  state.jumps = [];
  state.linkReveal = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("waits for initial sync when the requested channel is absent from the cache", () => {
  const { container, rerender } = render(<ChannelScreen channelId="new" />);
  expect(screen.queryByText("channels.notFound")).toBeNull();
  expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();

  state.query.data = [...state.query.data, channel({ id: "new", channel_name: "New channel" })];
  state.query.isInitialSyncLoading = false;
  rerender(<ChannelScreen channelId="new" />);
  expect(screen.getByRole("heading", { name: "New channel" })).toBeTruthy();
  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
});

it("confirms a missing channel only after initial sync finishes", () => {
  const { rerender } = render(<ChannelScreen channelId="missing" />);
  expect(screen.queryByText("channels.notFound")).toBeNull();
  state.query.isInitialSyncLoading = false;
  rerender(<ChannelScreen channelId="missing" />);
  expect(screen.getByText("channels.notFound")).toBeTruthy();
});

it("renders a cached channel while initial sync is still pending", () => {
  const { container } = render(<ChannelScreen channelId="cached" />);
  expect(screen.getByRole("heading", { name: "Cached channel" })).toBeTruthy();
  expect(screen.getByText("messages:cached:true")).toBeTruthy();
  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
});

it("shows notes for a public member and does not apply the message posting policy", async () => {
  state.query.data = [channel({ posting_policy: "managers" })];
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("notes:cached:true:true:true:false")).toBeTruthy();
  expect(screen.getByText("messages:cached:false")).toBeTruthy();
});

it("keeps notes read-only for an archived member", async () => {
  state.query.data = [channel({ archive_at: "2026-11-28T00:00:00.000" })];
  state.query.isInitialSyncLoading = false;
  state.access = access({ isArchived: true });
  render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("notes:cached:true:false:true:true")).toBeTruthy();
});

it("shows read-only notes to a non-member of a public channel", async () => {
  state.query.isInitialSyncLoading = false;
  state.access = access({ isMember: false });
  render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("notes:cached:true:false:false:false")).toBeTruthy();
});

it("does not show notes for a DM", () => {
  state.query.data = [channel({ is_dm: true })];
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);
  expect(screen.queryByRole("tab", { name: "notes.title" })).toBeNull();
});

it("does not show notes for an encrypted channel", () => {
  state.query.data = [channel({ encrypted: true, is_private: true })];
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);
  expect(screen.queryByRole("tab", { name: "notes.title" })).toBeNull();
});

it("does not show notes when the channel is not readable", () => {
  state.query.data = [channel({ is_private: true })];
  state.query.isInitialSyncLoading = false;
  state.access = access({ canRead: false, isMember: false });
  render(<ChannelScreen channelId="cached" />);
  expect(screen.queryByRole("tab", { name: "notes.title" })).toBeNull();
  expect(screen.getByText("channels.privateMessages")).toBeTruthy();
});

it("moves tab focus manually and activates the focused tab on Enter", async () => {
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);

  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });
  const notes = screen.getByRole("tab", { name: "notes.title" });
  expect(messages.tabIndex).toBe(0);
  expect(notes.tabIndex).toBe(-1);

  messages.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(notes);
  // 矢印キーはフォーカスだけを移し、選択は変えない（手動アクティベーション）。
  expect(messages.getAttribute("aria-selected")).toBe("true");
  expect(notes.getAttribute("aria-selected")).toBe("false");
  expect(screen.getByText("messages:cached:true")).toBeTruthy();
  expect(screen.queryByText(/^notes:cached/)).toBeNull();

  await userEvent.keyboard("{Enter}");
  expect(notes.getAttribute("aria-selected")).toBe("true");
  expect(notes.tabIndex).toBe(0);
  expect(messages.tabIndex).toBe(-1);
  expect(screen.getByText("notes:cached:true:true:true:false")).toBeTruthy();

  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(messages);
  expect(notes.getAttribute("aria-selected")).toBe("true");
  await userEvent.keyboard("{End}");
  expect(document.activeElement).toBe(notes);
  await userEvent.keyboard("{Home}");
  expect(document.activeElement).toBe(messages);
});

it("keeps the notes tab when the unsaved draft confirmation is cancelled", async () => {
  state.query.isInitialSyncLoading = false;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<ChannelScreen channelId="cached" />);

  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });
  const notes = screen.getByRole("tab", { name: "notes.title" });
  await userEvent.click(notes);
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-dirty" }));

  notes.focus();
  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(messages);
  await userEvent.keyboard("{Enter}");
  expect(confirm).toHaveBeenCalledWith("notes.leaveUnsaved");
  expect(notes.getAttribute("aria-selected")).toBe("true");

  confirm.mockReturnValue(true);
  await userEvent.keyboard("{Enter}");
  expect(messages.getAttribute("aria-selected")).toBe("true");
});

it("disables the messages tab while notes are busy", async () => {
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);

  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });
  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-busy" }));
  expect(messages).toBeDisabled();

  await userEvent.click(screen.getByRole("button", { name: "mark-notes-idle" }));
  expect(messages).not.toBeDisabled();
});

it("does not mount notes for a new channel when switching while the notes tab is open", async () => {
  state.query.data = [
    channel({ id: "cached", channel_name: "Cached channel" }),
    channel({ id: "next", channel_name: "Next channel" }),
  ];
  state.query.isInitialSyncLoading = false;
  const { rerender } = render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText(/^notes:cached/)).toBeTruthy();
  state.notesRenders = [];

  rerender(<ChannelScreen channelId="next" />);
  expect(screen.getByRole("heading", { name: "Next channel" })).toBeTruthy();
  expect(screen.getByText("messages:next:true")).toBeTruthy();
  expect(screen.queryByText(/^notes:next/)).toBeNull();
  expect(state.notesRenders.filter((id) => id === "next")).toHaveLength(0);

  // 元のチャンネルへ戻っても、移動前のノート選択を引き継がない。
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.getByRole("heading", { name: "Cached channel" })).toBeTruthy();
  expect(screen.getByText("messages:cached:true")).toBeTruthy();
  expect(screen.queryByText(/^notes:cached/)).toBeNull();
  expect(screen.getByRole("tab", { name: "notes.messagesTab" }).getAttribute("aria-selected")).toBe(
    "true",
  );
});

it("resets the notes tab after read availability drops and returns", async () => {
  state.query.isInitialSyncLoading = false;
  const { rerender } = render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText(/^notes:cached/)).toBeTruthy();

  state.access = { ...state.access, canRead: false };
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("tabpanel")).toBeNull();
  expect(screen.queryByText(/^notes:cached/)).toBeNull();

  state.access = { ...state.access, canRead: true };
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.getByText("messages:cached:true")).toBeTruthy();
  expect(screen.queryByText(/^notes:cached/)).toBeNull();
  expect(screen.getByRole("tab", { name: "notes.messagesTab" }).getAttribute("aria-selected")).toBe(
    "true",
  );
});

it("keeps the notes create guard per account and channel across remounts", async () => {
  state.query.data = [
    channel({ id: "cached", channel_name: "Cached channel" }),
    channel({ id: "next", channel_name: "Next channel" }),
  ];
  state.query.isInitialSyncLoading = false;
  const { rerender } = render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("create-blocked:cached:false")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-create-blocked" }));
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();

  // 別チャンネルへは引き継がない。
  rerender(<ChannelScreen channelId="next" />);
  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("create-blocked:next:false")).toBeTruthy();

  // 同じチャンネルへ戻り、ノート画面が作り直されても確認義務は残る。
  rerender(<ChannelScreen channelId="cached" />);
  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();

  // 別アカウントへは引き継がず、元のアカウントへ戻れば同じスコープの義務が残る。
  state.currentUserId = "other";
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.getByText("create-blocked:cached:false")).toBeTruthy();

  state.currentUserId = "me";
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();
});

it("drops the notes create guard at auth session end and rejects the old session's callback", async () => {
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  expect(screen.getByText("create-blocked:cached:false")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-create-blocked" }));
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();
  const endedSessionCallback = state.notesCreateBlockedChange;

  act(() => {
    notifyAuthSessionEnded("reset");
  });
  expect(screen.getByText("create-blocked:cached:false")).toBeTruthy();

  // 新しいセッションの画面は確認義務を開始できる。
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-create-blocked" }));
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();

  // 終了したセッションのコールバックは、新しいセッションの義務を解除できない。
  act(() => endedSessionCallback?.(false));
  expect(screen.getByText("create-blocked:cached:true")).toBeTruthy();

  // 現在のセッションのコールバックだけが解除できる。
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-create-unblocked" }));
  expect(screen.getByText("create-blocked:cached:false")).toBeTruthy();
});

it("omits tablist and tabpanel roles when notes are unavailable", () => {
  state.query.data = [channel({ id: "dm", is_dm: true, channel_name: "dm" })];
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="dm" />);

  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("tabpanel")).toBeNull();
  expect(screen.getByText("messages:dm:true")).toBeTruthy();
});

it("passes channel link reveals through the unsaved draft guard", async () => {
  state.query.isInitialSyncLoading = false;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<ChannelScreen channelId="cached" />);

  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });
  const notes = screen.getByRole("tab", { name: "notes.title" });
  await userEvent.click(notes);
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-dirty" }));

  act(() => state.linkReveal?.({ channelId: "cached", search: {} }));
  expect(confirm).toHaveBeenCalledWith("notes.leaveUnsaved");
  expect(notes.getAttribute("aria-selected")).toBe("true");

  confirm.mockReturnValue(true);
  act(() => state.linkReveal?.({ channelId: "cached", search: {} }));
  expect(messages.getAttribute("aria-selected")).toBe("true");
});

it("does not request a message jump when notes are still saving", async () => {
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);

  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });
  const notes = screen.getByRole("tab", { name: "notes.title" });
  await userEvent.click(notes);
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-busy" }));
  state.messagePaneRevealRenders = [];

  act(() => state.linkReveal?.({ channelId: "cached", search: { message: "target" } }));
  expect(notes.getAttribute("aria-selected")).toBe("true");
  expect(state.jumps).toEqual([]);
  expect(state.messagePaneRevealRenders.every((render) => render.reveal === null)).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "mark-notes-idle" }));
  act(() => state.linkReveal?.({ channelId: "cached", search: { message: "target" } }));
  expect(messages.getAttribute("aria-selected")).toBe("true");
  expect(state.jumps).toEqual(["target"]);
});

it("delivers an accepted same-message reveal to the message pane in the first messages commit", async () => {
  state.query.isInitialSyncLoading = false;
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-dirty" }));
  state.messagePaneRevealRenders = [];

  act(() => state.linkReveal?.({ channelId: "cached", search: { message: "target" } }));
  expect(screen.getByRole("tab", { name: "notes.messagesTab" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(state.jumps).toEqual(["target"]);
  // 表示に戻る最初のコミットで、受理済みの飛び先を MessageList へ渡す。
  expect(state.messagePaneRevealRenders.find((render) => render.isActive)).toEqual({
    isActive: true,
    reveal: "target",
  });
  // 再スクロール要求を送った後は、次の通常の復帰に持ち越さない。
  expect(state.messagePaneRevealRenders.at(-1)).toEqual({ isActive: true, reveal: null });
});

it("does not deliver a jump intent when the draft discard is refused", async () => {
  state.query.isInitialSyncLoading = false;
  vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<ChannelScreen channelId="cached" />);

  const notes = screen.getByRole("tab", { name: "notes.title" });
  await userEvent.click(notes);
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-dirty" }));
  state.messagePaneRevealRenders = [];

  act(() => state.linkReveal?.({ channelId: "cached", search: { message: "target" } }));
  expect(notes.getAttribute("aria-selected")).toBe("true");
  expect(state.jumps).toEqual([]);
  expect(state.messagePaneRevealRenders.every((render) => render.reveal === null)).toBe(true);
});

it("reveals channel-only and thread-only links without delivering a message jump", async () => {
  state.query.isInitialSyncLoading = false;
  render(<ChannelScreen channelId="cached" />);
  const notes = screen.getByRole("tab", { name: "notes.title" });
  const messages = screen.getByRole("tab", { name: "notes.messagesTab" });

  for (const search of [{}, { thread: "thread-root" }]) {
    await userEvent.click(notes);
    state.messagePaneRevealRenders = [];
    act(() => state.linkReveal?.({ channelId: "cached", search }));
    expect(messages.getAttribute("aria-selected")).toBe("true");
    expect(state.jumps).toEqual([]);
    expect(state.messagePaneRevealRenders.every((render) => render.reveal === null)).toBe(true);
  }
});

it("moves to messages when a new target message arrives on the notes tab", async () => {
  state.query.isInitialSyncLoading = false;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { rerender } = render(<ChannelScreen channelId="cached" />);

  await userEvent.click(screen.getByRole("tab", { name: "notes.title" }));
  await userEvent.click(screen.getByRole("button", { name: "mark-notes-dirty" }));

  rerender(<ChannelScreen channelId="cached" targetMessageId="target" />);
  expect(screen.getByRole("tab", { name: "notes.messagesTab" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(screen.queryByText(/^notes:cached/)).toBeNull();
  // ルーターが受理した移動では、下書きの確認を重ねない。
  expect(confirm).not.toHaveBeenCalled();
});

it("shows the load error even while initial sync is still pending", () => {
  state.query.data = [];
  state.query.isInitialSyncLoading = true;
  state.query.isLoadingError = true;
  const { container } = render(<ChannelScreen channelId="missing" />);
  expect(screen.getByText("channels.loadError")).toBeTruthy();
  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
});

it("keeps MessagePane mounted when notes availability toggles on the same channel", () => {
  state.query.data = [channel({ id: "cached", encrypted: false })];
  state.query.isInitialSyncLoading = false;
  const { rerender } = render(<ChannelScreen channelId="cached" />);

  expect(screen.getByRole("tablist")).toBeTruthy();
  expect(screen.getByRole("tabpanel")).toBeTruthy();
  expect(state.messagePaneMounts).toBe(1);
  expect(state.messagePaneUnmounts).toBe(0);

  // 同じチャンネルで暗号化が有効になりノートが利用不可になっても MessagePane を再マウントしない。
  state.query.data = [channel({ id: "cached", encrypted: true })];
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("tabpanel")).toBeNull();
  expect(screen.getByText("messages:cached:true")).toBeTruthy();
  expect(state.messagePaneMounts).toBe(1);
  expect(state.messagePaneUnmounts).toBe(0);

  state.query.data = [channel({ id: "cached", encrypted: false })];
  rerender(<ChannelScreen channelId="cached" />);
  expect(screen.getByRole("tablist")).toBeTruthy();
  expect(screen.getByRole("tabpanel")).toBeTruthy();
  expect(state.messagePaneMounts).toBe(1);
  expect(state.messagePaneUnmounts).toBe(0);
});
