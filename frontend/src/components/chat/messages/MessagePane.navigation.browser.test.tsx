import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { LOCALE_STORAGE_KEY } from "../../../lib/i18n/locale";
import {
  ENCRYPTED_CHANNEL_STORAGE_PREFIX,
  resetSeenEncryptedChannels,
} from "../../../lib/e2ee/encryptionGuard";
import { ApiError } from "../../../lib/api/client";
import { MessagePane } from "./MessagePane";
import { EncryptionCheckAlert } from "./EncryptionCheckAlert";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const fixture = vi.hoisted(() => {
  const root = {
    id: "old-root",
    channel_id: "general",
    user_id: "alice",
    content: "Old thread",
    parent_id: null as string | null,
    created_at: "2020-01-01 00:00:00.000",
    updated_at: null,
    deleted_at: null as string | null,
    thread_archive_at: null as string | null,
    user_name: "alice",
    display_name: "Alice",
  };
  return {
    root,
    /** `useThreadRoot` が返す行 (取得が終わるまでは、空)。 */
    rootRows: [root] as (typeof root)[],
    rootLoading: false,
    rootError: false,
    /** 通知・リンクの対象 (`?message=`) として返す行。 */
    targetRows: [] as (typeof root)[],
    /** メイン一覧の行と、古いページの有無。 */
    feed: [] as (typeof root)[],
    feedState: undefined as Map<string, typeof root> | undefined,
    feedLoading: false,
    hasOlder: false,
    isLoadingOlder: false,
    loadOlder: vi.fn(),
    replies: [] as (typeof root)[],
    insert: vi.fn(),
    empty: [],
    channels: [] as Record<string, unknown>[],
    memberships: [] as { user_id: string; channel_id: string; joined_at: string }[],
    membershipDemand: vi.fn(),
    users: [] as { id: string; display_name: string; user_name: string }[],
    // サーバー確定済みで display_data を持たない旧キャッシュ行の id。
    legacyIds: [] as string[],
    reactions: [] as {
      id: string;
      message_id: string;
      user_id: string;
      emoji: string;
      created_at: string;
    }[],
    closeThread: vi.fn(),
    openThread: vi.fn(),
    api: { request: vi.fn(), get: vi.fn(), post: vi.fn().mockResolvedValue({}) },
    historyRows: [] as (typeof root)[],
    decryptions: vi.fn(() => new Map()),
    /** useWriteRunner の失敗を差し替えてトーストの文言を検証する。 */
    writeError: null as string | null,
    writeErrorCause: null as unknown,
    setWriteError: vi.fn(),
    /** `useThreadMembership` の取り直し（`retry`）。参加が必要な 403 のあとに呼ばれる。 */
    retryMembership: vi.fn(),
    /** `useE2ee` の値。既定は暗号ストアなし（暗号化チャンネルの送信を試すテストだけ差し替える）。 */
    e2ee: {} as Record<string, unknown>,
    /** 暗号化チャンネルの送信（`sendEncryptedMessage`）。 */
    sendEncrypted: vi.fn(),
    /** メッセージのコレクションに入っている行（`get` で返す）。 */
    collectionRows: [] as { id: string; parent_id: string | null; deleted_at: string | null }[],
    /** モックの ReactionPicker が受け取った最新の選択。 */
    pickReaction: null as ((emoji: string) => void) | null,
    threadHasOlder: false,
    loadOlderReplies: vi.fn(),
    useTypingCalls: vi.fn(),
    feedCacheCheck: { hasCiphertext: false, checking: false, failed: false },
    feedCacheCheckCalls: vi.fn(),
    /** Labs の「メッセージ翻訳」。 */
    translationLab: false,
    /** 同期済みのどこかの行に暗号文があるか（`useChannelHasCiphertext`）。 */
    syncedCiphertext: false,
  };
});
const collection = {
  insert: fixture.insert,
  get: (id: string) => fixture.collectionRows.find((row) => row.id === id),
  values: () => fixture.empty.values(),
  // サーバー確定済みの状態。ここに行が無ければ、旧キャッシュ行として別 Shape を購読しない。
  base: { get: (id: string) => (fixture.legacyIds.includes(id) ? { id } : undefined) },
  utils: {},
};
const collectionsBundle = {
  hasLoadedCiphertext: vi.fn((_id: string) => false),
  messages: () => collection,
  reactions: () => collection,
  attachments: () => collection,
  channelUsers: {},
  config: {},
};
vi.mock("../../../lib/electric/collections-context", () => ({
  useCollections: () => collectionsBundle,
  useOptionalCollections: () => collectionsBundle,
}));
vi.mock("../../../lib/api/client", async (original) => ({
  ...(await original<typeof import("../../../lib/api/client")>()),
  createConfiguredApiClient: () => fixture.api,
}));
vi.mock("../../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "alice", isAdmin: false }),
}));
vi.mock("../../../hooks/useUnreadHistory", () => ({
  useUnreadHistory: (_channelId: string, anchor: unknown) => ({
    ready: Boolean(anchor && fixture.historyRows.length),
    rows: fixture.historyRows,
  }),
}));
vi.mock("../../../hooks/useMessageDecryptions", () => ({
  useMessageDecryptions: fixture.decryptions,
}));
vi.mock("../../../hooks/useThreadMembership", async (original) => ({
  ...(await original<typeof import("../../../hooks/useThreadMembership")>()),
  useThreadMembership: () => ({
    data: null,
    pending: false,
    error: false,
    change: vi.fn(),
    retry: fixture.retryMembership,
  }),
}));
vi.mock("../../../lib/e2ee/e2ee-context", async (original) => ({
  ...(await original<typeof import("../../../lib/e2ee/e2ee-context")>()),
  useE2ee: () => fixture.e2ee,
}));
vi.mock("../../../lib/e2ee/channelSend", async (original) => ({
  ...(await original<typeof import("../../../lib/e2ee/channelSend")>()),
  sendEncryptedMessage: (...args: unknown[]) => fixture.sendEncrypted(...args),
}));
vi.mock("../../../lib/labs", async (original) => ({
  ...(await original<typeof import("../../../lib/labs")>()),
  useLabFeature: () => fixture.translationLab,
}));
vi.mock("../../../hooks/useKitchenCatalog", () => ({
  useKitchenCatalog: () => ({ catalog: null }),
}));
vi.mock("../../../hooks/useRealtime", () => ({
  useUsers: () => ({ data: fixture.users, isLoading: false }),
  useActiveChannels: () => ({
    data: fixture.channels,
    isLoading: false,
    isInitialSyncLoading: false,
  }),
  useMyChannelMemberships: (enabled = true) => {
    fixture.membershipDemand(enabled);
    const memberships = enabled ? fixture.memberships : fixture.empty;
    return { memberships, allMemberships: memberships, isLoading: false };
  },
  useChannelMembers: () => ({ data: fixture.empty }),
  useMessageReactions: () => ({
    data: fixture.reactions,
    isLoading: false,
    isLoadingError: false,
    isCrashed: false,
  }),
  useMessageFeed: () => ({
    data: fixture.feed,
    state: fixture.feedState,
    isLoading: fixture.feedLoading,
    isInitialSyncLoading: false,
    isLoadingError: false,
    isCrashed: false,
    hasOlder: fixture.hasOlder,
    isLoadingOlder: fixture.isLoadingOlder,
    loadOlder: fixture.loadOlder,
  }),
  useFeedCacheCiphertextCheck: (...args: unknown[]) => {
    fixture.feedCacheCheckCalls(...args);
    return fixture.feedCacheCheck;
  },
}));
vi.mock("../../../hooks/useAttachments", async (original) => ({
  ...(await original<typeof import("../../../hooks/useAttachments")>()),
  useMessageAttachments: () => ({ data: fixture.empty }),
  useAttachmentUpload: () => vi.fn(),
  useEncryptedAttachmentUpload: () => vi.fn(),
}));
vi.mock("../../../hooks/useThread", async (original) => ({
  ...(await original<typeof import("../../../hooks/useThread")>()),
  useMessageById: () => ({ data: fixture.targetRows, isLoading: false }),
  useChannelHasCiphertext: () => fixture.syncedCiphertext,
  useThreadRoot: () => ({
    data: fixture.rootRows,
    isLoading: fixture.rootLoading,
    isLoadingError: fixture.rootError,
    isCrashed: false,
  }),
  useThreadFeed: () => ({
    data: fixture.replies,
    isLoading: false,
    isLoadingError: false,
    isCrashed: false,
    hasOlder: fixture.threadHasOlder,
    isLoadingOlder: false,
    loadOlder: fixture.loadOlderReplies,
  }),
}));
vi.mock("../../../hooks/useTyping", () => ({
  useTyping: (...args: unknown[]) => {
    fixture.useTypingCalls(...args);
    return { users: fixture.empty, onTyping: () => {} };
  },
}));
vi.mock("../../../hooks/useWriteRunner", () => ({
  useWriteRunner: () => ({
    error: fixture.writeError,
    errorCause: fixture.writeErrorCause,
    setError: fixture.setWriteError,
    run: async (action: () => unknown) => action(),
    isPending: false,
  }),
}));
vi.mock("../../../lib/offline/offline-context", () => ({
  useOfflineStatus: () => ({ isOnline: true }),
}));
vi.mock("../../layout/shell-context", () => ({
  useShell: () => ({
    threadRootId: fixture.root.id,
    openThread: fixture.openThread,
    closeThread: fixture.closeThread,
  }),
}));
vi.mock("./MessageList", () => ({
  MessageList: ({
    messages,
    reactions,
    currentUserId,
    viewerId,
    onForward,
    pauseMarkRead,
    onReturnToLatest,
  }: {
    messages: (typeof fixture.root)[];
    reactions: Map<string, { userNames?: Record<string, string> }[]>;
    currentUserId: string | null;
    viewerId?: string | null;
    onForward?: (msg: typeof fixture.root, attachments: unknown[]) => void;
    pauseMarkRead?: boolean;
    onReturnToLatest?: () => void;
  }) => (
    <div
      data-testid="message-list-mock"
      data-current-user-id={currentUserId ?? ""}
      data-viewer-id={viewerId ?? ""}
      data-pause-mark-read={String(pauseMarkRead)}
      data-message-ids={messages.map((row) => row.id).join(" ")}
    >
      {reactions.get("old-root")?.[0]?.userNames?.alice}
      {onReturnToLatest ? (
        <button type="button" onClick={onReturnToLatest}>
          Return to latest
        </button>
      ) : null}
      {onForward && messages[0] ? (
        <button type="button" onClick={() => onForward(messages[0]!, [])}>
          Forward {messages[0]!.id}
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock("./ThreadPane", () => ({
  ThreadPane: ({
    root,
    replies,
    targetMessageId,
    isActive,
    readOnly,
    isMember,
    onSendReply,
    onForward,
    onRetryEncryptionCheck,
    onPickReaction,
    onRequestDelete,
    currentUserId,
    viewerId,
    mentionUserId,
  }: {
    root: { content: string };
    replies: { id: string; content: string }[];
    targetMessageId?: string;
    isActive?: boolean;
    readOnly?: boolean;
    isMember?: boolean;
    onSendReply: (content: string) => Promise<boolean>;
    onForward?: (msg: typeof fixture.root, attachments: unknown[]) => void;
    onRetryEncryptionCheck?: () => void;
    onPickReaction?: (id: string) => void;
    onRequestDelete?: (id: string) => void;
    currentUserId: string | null;
    viewerId?: string | null;
    mentionUserId?: string | null;
  }) => (
    <div
      data-testid="thread-pane-mock"
      data-target-message-id={targetMessageId ?? ""}
      data-is-active={String(isActive ?? true)}
      data-current-user-id={currentUserId ?? ""}
      data-viewer-id={viewerId ?? ""}
      data-mention-user-id={mentionUserId ?? ""}
      data-can-forward={String(!!onForward)}
    >
      {onRetryEncryptionCheck ? <EncryptionCheckAlert onRetry={onRetryEncryptionCheck} /> : null}
      {root.content}
      {replies.map((reply) => (
        <p key={reply.id}>
          {reply.content}
          <button onClick={() => onPickReaction?.(reply.id)}>React to {reply.id}</button>
          <button onClick={() => onRequestDelete?.(reply.id)}>Delete {reply.id}</button>
        </p>
      ))}
      {!readOnly ? (
        <button disabled={!isMember} onClick={() => void onSendReply("Continued reply")}>
          Reply to thread
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock("./ReactionPicker", () => ({
  ReactionPicker: ({ open, onSelect }: { open: boolean; onSelect: (emoji: string) => void }) => {
    fixture.pickReaction = open ? onSelect : null;
    return open ? <div>Reaction picker</div> : null;
  },
}));

const pane = (targetMessageId?: string) => (
  <LocaleProvider>
    <MessagePane channelId="general" isMember={false} targetMessageId={targetMessageId} />
  </LocaleProvider>
);

beforeEach(() => {
  fixture.root.thread_archive_at = null;
  fixture.replies = [];
  fixture.insert.mockClear();
  fixture.api.post.mockClear();
  fixture.api.get.mockReset();
  fixture.historyRows = [];
  fixture.decryptions.mockClear();
  fixture.root.deleted_at = null;
  fixture.root.parent_id = null;
  fixture.rootRows = [fixture.root];
  fixture.rootLoading = false;
  fixture.rootError = false;
  fixture.targetRows = [];
  fixture.feed = [];
  fixture.feedState = undefined;
  fixture.feedLoading = false;
  fixture.hasOlder = false;
  fixture.isLoadingOlder = false;
  fixture.channels = [];
  fixture.memberships = [];
  fixture.membershipDemand.mockClear();
  fixture.users = [];
  fixture.reactions = [];
  fixture.legacyIds = [];
  fixture.closeThread.mockClear();
  fixture.openThread.mockClear();
  fixture.loadOlder.mockClear();
  fixture.writeError = null;
  fixture.writeErrorCause = null;
  fixture.setWriteError.mockClear();
  fixture.retryMembership.mockClear();
  fixture.e2ee = {};
  fixture.sendEncrypted.mockReset();
  fixture.collectionRows = [];
  fixture.pickReaction = null;
  fixture.threadHasOlder = false;
  fixture.loadOlderReplies.mockClear();
  fixture.useTypingCalls.mockClear();
  fixture.feedCacheCheck = { hasCiphertext: false, checking: false, failed: false };
  fixture.feedCacheCheckCalls.mockClear();
  fixture.translationLab = false;
  fixture.syncedCiphertext = false;
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.success).mockClear();
});

afterEach(() => {
  // 同じIDを使う別のテストに、同期済みの暗号文から記録した暗号化履歴を持ち越さない。
  resetSeenEncryptedChannels();
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(ENCRYPTED_CHANNEL_STORAGE_PREFIX)) localStorage.removeItem(key);
  }
});

describe("links and threads whose rows are older than the loaded range", () => {
  it.each([true, false])(
    "uses history if the 51st row shares the unread timestamp: %s",
    async (tied) => {
      const channelId = `unread-page-edge-${tied}`;
      const first = {
        ...fixture.root,
        id: "first-unread",
        channel_id: channelId,
        user_id: "bob",
        created_at: "2020-01-02 00:00:00.000",
      };
      const lookahead = {
        ...first,
        id: "lookahead",
        created_at: tied ? first.created_at : "2020-01-01 00:00:00.000",
        user_id: tied ? "bob" : "alice",
      };
      const rest = Array.from({ length: 49 }, (_, i) => ({
        ...first,
        id: `latest-${i}`,
        created_at: "2020-01-03 00:00:00.000",
      }));
      fixture.feed = [first, ...rest];
      fixture.feedState = new Map([...fixture.feed, lookahead].map((row) => [row.id, row]));
      fixture.hasOlder = true;
      const state = { last_read_at: "2019-12-31T00:00:00Z", has_unread: true };
      fixture.api.get.mockResolvedValueOnce(state).mockResolvedValueOnce({
        ...state,
        unread_boundary: first,
        unread_window: { older: {}, newer: {} },
      });
      const view = () => (
        <LocaleProvider>
          <MessagePane channelId={channelId} isMember={false} />
        </LocaleProvider>
      );
      const { rerender } = render(view());
      const list = await screen.findByTestId("message-list-mock");
      await waitFor(() => expect(fixture.api.get).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(list.dataset.pauseMarkRead).toBe(String(tied)));
      fixture.historyRows = [first, lookahead, ...rest];
      rerender(view());
      const ids = screen.getByTestId("message-list-mock").dataset.messageIds?.split(" ");
      expect(ids?.includes(lookahead.id)).toBe(tied);
    },
  );
  it("decrypts the visible unread history, including rows added by paging", async () => {
    const channelId = "encrypted-unread-history";
    const old = {
      ...fixture.root,
      channel_id: channelId,
      id: "unread-encrypted",
      user_id: "bob",
      ciphertext: "ciphertext",
    };
    const next = { ...old, id: "next-encrypted", created_at: "2020-01-02 00:00:00.000" };
    fixture.feed = [{ ...old, id: "latest-encrypted", created_at: "2020-01-03 00:00:00.000" }];
    fixture.hasOlder = true;
    fixture.historyRows = [old];
    fixture.api.get.mockResolvedValue({
      last_read_at: "2019-12-31T00:00:00Z",
      has_unread: true,
      unread_boundary: old,
    });
    const view = (
      <LocaleProvider>
        <MessagePane channelId={channelId} isMember={false} encrypted />
      </LocaleProvider>
    );
    const { rerender } = render(view);
    await waitFor(() =>
      expect(fixture.decryptions).toHaveBeenLastCalledWith(
        channelId,
        expect.arrayContaining([expect.objectContaining({ id: old.id })]),
      ),
    );
    fixture.historyRows = [old, next];
    rerender(
      <LocaleProvider>
        <MessagePane channelId={channelId} isMember={false} encrypted />
      </LocaleProvider>,
    );
    await waitFor(() =>
      expect(fixture.decryptions).toHaveBeenLastCalledWith(
        channelId,
        expect.arrayContaining([expect.objectContaining({ id: next.id })]),
      ),
    );
  });
  it("keeps plaintext sending blocked after leaving a history window with ciphertext", async () => {
    const channelId = "downgraded-unread-history";
    const old = {
      ...fixture.root,
      channel_id: channelId,
      id: "history",
      user_id: "bob",
      ciphertext: "opaque",
    };
    fixture.feed = [
      {
        ...fixture.root,
        channel_id: channelId,
        id: "latest",
        user_id: "bob",
        created_at: "2020-01-03 00:00:00.000",
      },
    ];
    fixture.hasOlder = true;
    fixture.historyRows = [old];
    fixture.syncedCiphertext = true;
    fixture.api.get.mockResolvedValue({
      last_read_at: "2019-12-31T00:00:00Z",
      has_unread: true,
      unread_boundary: old,
    });
    render(
      <LocaleProvider>
        <MessagePane channelId={channelId} isMember />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Return to latest" }));
    await waitFor(() =>
      expect(screen.getByTestId("message-list-mock").dataset.messageIds).toBe("latest"),
    );
    expect(screen.getByText(/平文では送信しません/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Reply to thread" }));
    expect(fixture.insert).not.toHaveBeenCalled();
  });
  it.each([
    { isMember: true, readOnly: false, actionId: "alice", mentionId: "alice" },
    { isMember: true, readOnly: true, actionId: "", mentionId: "alice" },
    { isMember: false, readOnly: false, actionId: "alice", mentionId: "" },
  ])(
    "keeps membership-based mentions separate from participant identity: $isMember / $readOnly",
    async ({ isMember, readOnly, actionId, mentionId }) => {
      render(
        <LocaleProvider>
          <MessagePane channelId="general" isMember={isMember} readOnly={readOnly} />
        </LocaleProvider>,
      );
      const list = await screen.findByTestId("message-list-mock");
      expect(list.dataset.currentUserId).toBe(actionId);
      expect(list.dataset.viewerId).toBe(mentionId);
      const thread = await screen.findByTestId("thread-pane-mock");
      expect(thread.dataset.currentUserId).toBe(actionId);
      expect(thread.dataset.viewerId).toBe("alice");
      expect(thread.dataset.mentionUserId).toBe(mentionId);
    },
  );

  it("keeps older replies visible after an archived thread is reopened", async () => {
    fixture.root.thread_archive_at = new Date().toISOString();
    fixture.replies = [40, 10].map((days) => ({
      ...fixture.root,
      id: `reply-${days}`,
      content: `Reply ${days} days ago`,
      parent_id: fixture.root.id,
      created_at: new Date(Date.now() - days * 86400000).toISOString(),
      thread_archive_at: null,
    }));
    const view = () => (
      <LocaleProvider>
        <MessagePane channelId="general" isMember />
      </LocaleProvider>
    );
    const { rerender } = render(view());
    await screen.findByText("Reply 40 days ago");
    screen.getByRole("button", { name: "Reply to thread" }).click();
    await waitFor(() =>
      expect(fixture.insert).toHaveBeenCalledWith(
        expect.objectContaining({ parent_id: fixture.root.id, content: "Continued reply" }),
        undefined,
      ),
    );
    expect(fixture.api.post).not.toHaveBeenCalled();
    // 返信の保存後に Electric から再開状態が届く。
    fixture.root.thread_archive_at = null;
    rerender(view());
    await waitFor(() => {
      expect(screen.getByText("Reply 40 days ago")).toBeTruthy();
      expect(screen.getByText("Reply 10 days ago")).toBeTruthy();
    });
  });
  it("passes the viewer id to an archived thread while keeping the action id null", async () => {
    fixture.root.thread_archive_at = new Date().toISOString();
    render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember />
      </LocaleProvider>,
    );
    const threadPane = await screen.findByTestId("thread-pane-mock");
    // 編集・削除などは止めたまま、メンバーのダイアログの「あなた」の印には閲覧者の ID を使う。
    expect(threadPane.dataset.currentUserId).toBe("");
    expect(threadPane.dataset.viewerId).toBe("alice");
  });
  it("opens the thread of a linked reply once the reply row is loaded", async () => {
    const reply = { ...fixture.root, id: "old-reply", parent_id: "old-root" };
    const { rerender } = render(pane("old-reply"));
    expect(fixture.openThread).not.toHaveBeenCalled();
    fixture.targetRows = [reply];
    rerender(pane("old-reply"));
    await waitFor(() => expect(fixture.openThread).toHaveBeenCalledWith("old-root"));
    expect(fixture.closeThread).not.toHaveBeenCalled();
  });

  it("passes targetMessageId to ThreadPane only for replies in the active thread", async () => {
    const { rerender } = render(pane("old-root"));
    const paneEl = await screen.findByTestId("thread-pane-mock");
    expect(paneEl.getAttribute("data-target-message-id")).toBe("");

    fixture.targetRows = [{ ...fixture.root, id: "unloaded-reply", parent_id: "old-root" }];
    rerender(pane("unloaded-reply"));
    await waitFor(() => {
      expect(screen.getByTestId("thread-pane-mock").getAttribute("data-target-message-id")).toBe(
        "unloaded-reply",
      );
    });
  });

  it("passes targetMessageId to ThreadPane when opening a surviving reply under a deleted root", async () => {
    const reply = {
      ...fixture.root,
      id: "surviving-reply",
      content: "Surviving reply",
      parent_id: fixture.root.id,
      deleted_at: null,
    };
    fixture.root.deleted_at = "2020-01-02 00:00:00.000";
    fixture.replies = [reply];
    fixture.targetRows = [reply];
    render(pane("surviving-reply"));
    const paneEl = await screen.findByTestId("thread-pane-mock");
    expect(paneEl.getAttribute("data-target-message-id")).toBe("surviving-reply");
    expect(fixture.closeThread).not.toHaveBeenCalled();
  });

  it("does not close a thread whose root is still being fetched", async () => {
    fixture.rootRows = [];
    fixture.rootLoading = true;
    const { rerender } = render(pane());
    expect(fixture.closeThread).not.toHaveBeenCalled();
    // 取得が終わっても、その行がなければ、(存在しないので) 閉じる
    fixture.rootLoading = false;
    fixture.rootError = false;
    rerender(pane());
    await waitFor(() => expect(fixture.closeThread).toHaveBeenCalled());
  });

  it("keeps an old root visible even though it is not in the main feed", async () => {
    render(pane());
    await screen.findByText("Old thread");
    expect(fixture.closeThread).not.toHaveBeenCalled();
  });

  it("keeps a reply visible when it becomes the root of a child thread", async () => {
    fixture.root.parent_id = "ancestor";
    render(pane());
    await screen.findByText("Old thread");
    expect(fixture.closeThread).not.toHaveBeenCalled();
  });

  it("closes the thread when its root was deleted", async () => {
    fixture.root.deleted_at = "2020-01-02 00:00:00.000";
    render(pane());
    await waitFor(() => expect(fixture.closeThread).toHaveBeenCalled());
  });

  it("closes the reaction picker of a reply and does not write once its root is deleted", async () => {
    const reply = {
      ...fixture.root,
      id: "reply-1",
      content: "Surviving reply",
      parent_id: fixture.root.id,
    };
    fixture.replies = [reply];
    fixture.targetRows = [reply];
    fixture.collectionRows = [fixture.root, reply];
    const { rerender } = render(pane("reply-1"));
    await userEvent.click(await screen.findByRole("button", { name: "React to reply-1" }));
    await screen.findByText("Reaction picker");
    const pick = fixture.pickReaction!;
    // 選んだ後に親が削除された（スレッドは返信を読むだけで残る）。
    fixture.root.deleted_at = "2020-01-02 00:00:00.000";
    rerender(pane("reply-1"));
    await waitFor(() => expect(screen.queryByText("Reaction picker")).toBeNull());
    expect(fixture.closeThread).not.toHaveBeenCalled();
    pick("👍");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.insert).not.toHaveBeenCalled();
  });

  it("closes the delete confirmation of a reply once its root is deleted", async () => {
    const reply = {
      ...fixture.root,
      id: "reply-1",
      content: "Surviving reply",
      parent_id: fixture.root.id,
    };
    fixture.replies = [reply];
    fixture.targetRows = [reply];
    fixture.collectionRows = [fixture.root, reply];
    const { rerender } = render(pane("reply-1"));
    await userEvent.click(await screen.findByRole("button", { name: "Delete reply-1" }));
    await screen.findByRole("alertdialog");
    fixture.root.deleted_at = "2020-01-02 00:00:00.000";
    rerender(pane("reply-1"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(fixture.closeThread).not.toHaveBeenCalled();
  });

  it("loads older pages until a linked top-level message is in the feed", async () => {
    const target = { ...fixture.root, id: "old-top", created_at: "2019-01-01 00:00:00.000" };
    fixture.targetRows = [target];
    fixture.hasOlder = true;
    const { rerender } = render(pane("old-top"));
    await waitFor(() => expect(fixture.loadOlder).toHaveBeenCalledTimes(1));
    // 取得中は重ねて要求しない
    fixture.isLoadingOlder = true;
    rerender(pane("old-top"));
    expect(fixture.loadOlder).toHaveBeenCalledTimes(1);
    // 1 ページ目に入っていなければ、次のページを要求する
    fixture.isLoadingOlder = false;
    fixture.feed = [{ ...fixture.root, id: "newer" }];
    rerender(pane("old-top"));
    await waitFor(() => expect(fixture.loadOlder).toHaveBeenCalledTimes(2));
    // 対象が入ったら、止まる
    fixture.feed = [target];
    rerender(pane("old-top"));
    expect(fixture.loadOlder).toHaveBeenCalledTimes(2);
  });

  it("stops loading when there are no older messages", async () => {
    fixture.targetRows = [{ ...fixture.root, id: "old-top" }];
    fixture.hasOlder = false;
    render(pane("old-top"));
    expect(fixture.loadOlder).not.toHaveBeenCalled();
  });

  it("passes resolved reaction user names to the message list", async () => {
    fixture.users = [{ id: "alice", display_name: "Alice", user_name: "alice" }];
    // display_data の無い旧キャッシュ行だけが、message_reactions の Shape にフォールバックする。
    fixture.legacyIds = ["old-root"];
    fixture.reactions = [
      {
        id: "r1",
        message_id: "old-root",
        user_id: "alice",
        emoji: "👍",
        created_at: "2020-01-01T00:00:00Z",
      },
    ];
    render(pane());
    expect(await screen.findByText("Alice (@alice)")).toBeTruthy();
  });
});

it("shows a retryable pane without closing when its root request fails", async () => {
  fixture.rootRows = [];
  fixture.rootError = true;
  render(pane());
  expect(fixture.closeThread).not.toHaveBeenCalled();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "再試行" })).toBeTruthy();
  screen.getByRole("button", { name: "スレッドを閉じる" }).click();
  expect(fixture.closeThread).toHaveBeenCalledTimes(1);
});

it("shows a localized description for an offline write failure", async () => {
  const previousLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
  localStorage.setItem(LOCALE_STORAGE_KEY, "ja");
  try {
    fixture.writeError = "Failed to fetch";
    fixture.writeErrorCause = new TypeError("Failed to fetch");
    render(pane());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("操作に失敗しました", {
        description: "サーバーに接続できませんでした。接続を確認してもう一度お試しください。",
        id: "message-write-error",
      }),
    );
    expect(fixture.setWriteError).toHaveBeenCalledWith(null);
  } finally {
    if (previousLocale === null) localStorage.removeItem(LOCALE_STORAGE_KEY);
    else localStorage.setItem(LOCALE_STORAGE_KEY, previousLocale);
  }
});

describe("a reply that the server refuses until the thread is joined", () => {
  async function failWith(cause: unknown) {
    fixture.writeError = "Forbidden";
    fixture.writeErrorCause = cause;
    render(pane());
    await waitFor(() => expect(fixture.setWriteError).toHaveBeenCalledWith(null));
  }

  it.each([
    ["the code", { error: "any text", code: "THREAD_JOIN_REQUIRED" }],
    [
      "the old message, from a server that sends no code",
      { error: "Join the thread before replying" },
    ],
  ])("refreshes the membership and asks for a join (%s)", async (_label, body) => {
    await failWith(new ApiError(403, "forbidden", body));
    expect(fixture.retryMembership).toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining("参加"),
      expect.objectContaining({ id: "thread-join-required" }),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["another code", { error: "Join the thread before replying", code: "OTHER" }],
    [
      "a posting restriction",
      { error: "Only channel managers may post here", code: "POSTING_RESTRICTED" },
    ],
  ])("keeps the generic error for a 403 that a join does not cure (%s)", async (_label, body) => {
    await failWith(new ApiError(403, "forbidden", body));
    expect(fixture.retryMembership).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it("answers the same 403 of an encrypted reply the same way", async () => {
    fixture.e2ee = {
      worker: { request: vi.fn().mockResolvedValue(undefined) },
      deviceId: "device",
      requestKeyBackup: vi.fn(),
    };
    fixture.sendEncrypted.mockRejectedValue(
      new ApiError(403, "forbidden", { error: "any text", code: "THREAD_JOIN_REQUIRED" }),
    );
    render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember encrypted />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Reply to thread" }));
    await waitFor(() => expect(fixture.retryMembership).toHaveBeenCalled());
    expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining("参加"),
      expect.objectContaining({ id: "thread-join-required" }),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps the generic error for an encrypted reply refused for another reason", async () => {
    fixture.e2ee = {
      worker: { request: vi.fn().mockResolvedValue(undefined) },
      deviceId: "device",
      requestKeyBackup: vi.fn(),
    };
    fixture.sendEncrypted.mockRejectedValue(
      new ApiError(403, "forbidden", {
        error: "Only channel managers may post here",
        code: "POSTING_RESTRICTED",
      }),
    );
    render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember encrypted />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Reply to thread" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(fixture.retryMembership).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("forwarding retry idempotency", () => {
  it.each([false, true])(
    "blocks forwarding during saved-page checks and retries in chat and thread (DM=%s)",
    async (dm) => {
      const channelId = dm ? "dm-alice-bob" : "general";
      fixture.feed = [{ ...fixture.root, channel_id: channelId }];
      fixture.rootRows = fixture.feed;
      const report = dm ? undefined : vi.fn();
      const retry = dm ? undefined : vi.fn();
      const chat = (nonce = 0) => (
        <LocaleProvider>
          <MessagePane
            channelId={channelId}
            isMember
            ciphertextCheckNonce={nonce}
            onCiphertextStateChange={report}
            onRetryNotesEncryptionCheck={fixture.feedCacheCheck.failed ? retry : undefined}
          />
        </LocaleProvider>
      );
      const expectForward = (enabled: boolean) => {
        expect(!!screen.queryByRole("button", { name: "Forward old-root" })).toBe(enabled);
        expect(screen.getByTestId("thread-pane-mock").dataset.canForward).toBe(String(enabled));
      };
      const previousLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
      localStorage.setItem(LOCALE_STORAGE_KEY, "ja");
      try {
        fixture.feedCacheCheck.checking = true;
        const { rerender } = render(chat());
        expectForward(false);
        fixture.feedCacheCheck.failed = true;
        rerender(chat());
        expectForward(false);
        await userEvent.click(screen.getByRole("button", { name: "再試行" }));
        if (retry) expect(retry).toHaveBeenCalledOnce();
        fixture.feedCacheCheck.failed = false;
        const nonce = dm ? 0 : 1;
        rerender(chat(nonce));
        expect(fixture.feedCacheCheckCalls).toHaveBeenLastCalledWith(channelId, {
          enabled: true,
          retryNonce: 1,
        });
        expectForward(false);
        fixture.feedCacheCheck.checking = false;
        rerender(chat(nonce));
        expectForward(true);
        await userEvent.click(screen.getByRole("button", { name: "Forward old-root" }));
        expect(screen.getByRole("dialog")).toBeVisible();
        fixture.feedCacheCheck.hasCiphertext = true;
        rerender(chat(nonce));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expectForward(false);
        expect(fixture.api.post).not.toHaveBeenCalled();
      } finally {
        if (previousLocale === null) localStorage.removeItem(LOCALE_STORAGE_KEY);
        else localStorage.setItem(LOCALE_STORAGE_KEY, previousLocale);
      }
    },
  );

  it.each([
    { thread: false, encrypted: false },
    { thread: true, encrypted: false },
    { thread: true, encrypted: true },
  ])(
    "rechecks the source before allowing forwarding (thread=$thread, encrypted=$encrypted)",
    async ({ thread, encrypted }) => {
      const request = vi
        .fn()
        .mockRejectedValueOnce(new Error("store unavailable"))
        .mockResolvedValue(encrypted);
      fixture.e2ee = { worker: { request } };
      fixture.feed = [fixture.root];
      if (!thread) fixture.rootRows = [];
      const retryNotes = thread ? vi.fn() : undefined;
      const previousLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
      localStorage.setItem(LOCALE_STORAGE_KEY, "ja");
      try {
        const chat = (retry?: () => void) => (
          <LocaleProvider>
            <MessagePane channelId="general" isMember onRetryNotesEncryptionCheck={retry} />
          </LocaleProvider>
        );
        const { rerender } = render(chat());
        const canForward = () => !!screen.queryByRole("button", { name: "Forward old-root" });
        await screen.findByText("暗号化の状態を読み込めませんでした。");
        if (retryNotes) rerender(chat(retryNotes));
        expect(canForward()).toBe(false);
        if (thread) expect(screen.getByTestId("thread-pane-mock").dataset.canForward).toBe("false");
        await userEvent.click(screen.getByRole("button", { name: "再試行" }));
        if (retryNotes) {
          expect(retryNotes).toHaveBeenCalledOnce();
          rerender(chat());
        }
        await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
        expect(request).toHaveBeenLastCalledWith({
          op: "megolmIsKnownEncrypted",
          channelId: "general",
        });
        await waitFor(() => expect(screen.queryByRole("button", { name: "再試行" })).toBeNull());
        await waitFor(() => expect(canForward()).toBe(!encrypted));
        if (thread)
          expect(screen.getByTestId("thread-pane-mock").dataset.canForward).toBe(
            String(!encrypted),
          );
        expect(fixture.api.post).not.toHaveBeenCalled();
      } finally {
        if (previousLocale === null) localStorage.removeItem(LOCALE_STORAGE_KEY);
        else localStorage.setItem(LOCALE_STORAGE_KEY, previousLocale);
      }
    },
  );

  it("reuses the same message id on retry after failure and rotates it when payload changes", async () => {
    const previousLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
    localStorage.setItem(LOCALE_STORAGE_KEY, "ja");
    try {
      fixture.channels = [
        {
          id: "plain-forward-ch",
          channel_name: "plain-forward",
          is_private: false,
          is_dm: false,
          encrypted: false,
          archive_at: null,
          deleted_at: null,
          posting_policy: "members",
        },
        {
          id: "target-ch",
          channel_name: "random",
          is_private: false,
          is_dm: false,
          encrypted: false,
          archive_at: null,
          deleted_at: null,
          posting_policy: "members",
        },
      ];
      fixture.memberships = [
        { user_id: "alice", channel_id: "plain-forward-ch", joined_at: "" },
        { user_id: "alice", channel_id: "target-ch", joined_at: "" },
      ];
      fixture.feed = [
        {
          id: "src-1",
          channel_id: "plain-forward-ch",
          user_id: "alice",
          content: "Forward source body",
          parent_id: null,
          created_at: "2026-01-01 00:00:00.000",
          updated_at: null,
          deleted_at: null,
          thread_archive_at: null,
          user_name: "alice",
          display_name: "Alice",
        },
      ];

      fixture.api.post
        .mockRejectedValueOnce(new Error("timeout"))
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValueOnce({ data: { id: "ok" } });

      const { rerender } = render(
        <LocaleProvider>
          <MessagePane channelId="plain-forward-ch" isMember />
        </LocaleProvider>,
      );

      expect(fixture.membershipDemand).toHaveBeenLastCalledWith(false);
      await userEvent.click(screen.getByRole("button", { name: "Forward src-1" }));
      expect(fixture.membershipDemand).toHaveBeenLastCalledWith(true);
      await userEvent.click(screen.getByRole("option", { name: "random" }));
      const commentBox = screen.getByRole("textbox", { name: "コメント" });
      await userEvent.type(commentBox, "first comment");

      fixture.feed = [{ ...fixture.feed[0]!, content: "Updated source body" }];
      rerender(
        <LocaleProvider>
          <MessagePane channelId="plain-forward-ch" isMember />
        </LocaleProvider>,
      );
      expect(screen.getByRole("dialog").textContent).toContain("Updated source body");
      expect(commentBox).toHaveValue("first comment");

      const submitBtn = screen.getByRole("button", { name: "転送する" });
      // 1 回目失敗
      await userEvent.click(submitBtn);
      await waitFor(() => expect(fixture.api.post).toHaveBeenCalledTimes(1));

      // 同じ内容での再送は同じ client UUID を使う
      await userEvent.click(submitBtn);
      await waitFor(() => expect(fixture.api.post).toHaveBeenCalledTimes(2));

      const firstBody = fixture.api.post.mock.calls[0]?.[1] as { id: string; content: string };
      const secondBody = fixture.api.post.mock.calls[1]?.[1] as { id: string; content: string };
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      expect(firstBody.id).toMatch(uuidPattern);
      expect(secondBody.id).toBe(firstBody.id);

      // コメントを変えた再送は新しい UUID を採番する
      await userEvent.type(commentBox, " edited");
      await userEvent.click(submitBtn);
      await waitFor(() => expect(fixture.api.post).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(fixture.membershipDemand).toHaveBeenLastCalledWith(false));

      const thirdBody = fixture.api.post.mock.calls[2]?.[1] as { id: string; content: string };
      expect(thirdBody.id).toMatch(uuidPattern);
      expect(thirdBody.id).not.toBe(firstBody.id);
      expect(thirdBody).toEqual({
        id: thirdBody.id,
        channel_id: "target-ch",
        content:
          window.location.origin + "/channels/plain-forward-ch?message=src-1\nfirst comment edited",
      });
      const options = fixture.api.post.mock.calls[2]?.[2] as { beforeSend: () => void };
      expect(options.beforeSend).not.toThrow();
      collectionsBundle.hasLoadedCiphertext.mockImplementation((id) => id === "target-ch");
      expect(options.beforeSend).toThrow();
    } finally {
      collectionsBundle.hasLoadedCiphertext.mockReset();
      fixture.api.post.mockReset().mockResolvedValue({});
      if (previousLocale === null) localStorage.removeItem(LOCALE_STORAGE_KEY);
      else localStorage.setItem(LOCALE_STORAGE_KEY, previousLocale);
    }
  });
});

describe("background suppression while hidden (isActive=false)", () => {
  it("disables typing polling, forwards isActive=false to ThreadPane, and defers loadOlder until active", async () => {
    const target = { ...fixture.root, id: "old-top", created_at: "2019-01-01 00:00:00.000" };
    fixture.targetRows = [target];
    fixture.hasOlder = true;

    const { rerender } = render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember isActive={false} targetMessageId="old-top" />
      </LocaleProvider>,
    );

    expect(screen.getByTestId("thread-pane-mock").getAttribute("data-is-active")).toBe("false");
    expect(fixture.loadOlder).not.toHaveBeenCalled();
    // Both channel and thread useTyping calls must pass enabled=false while hidden
    const hiddenTypingCalls = fixture.useTypingCalls.mock.calls;
    expect(hiddenTypingCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of hiddenTypingCalls) {
      expect(call[2]).toBe(false);
    }

    fixture.useTypingCalls.mockClear();
    rerender(
      <LocaleProvider>
        <MessagePane channelId="general" isMember isActive={true} targetMessageId="old-top" />
      </LocaleProvider>,
    );

    expect(screen.getByTestId("thread-pane-mock").getAttribute("data-is-active")).toBe("true");
    await waitFor(() => expect(fixture.loadOlder).toHaveBeenCalledTimes(1));
    const activeTypingCalls = fixture.useTypingCalls.mock.calls;
    expect(activeTypingCalls.some((call) => call[2] === true)).toBe(true);
  });

  it("defers openThread and loadOlderReplies for a linked reply until isActive becomes true", async () => {
    const reply = { ...fixture.root, id: "deep-reply", parent_id: fixture.root.id };
    fixture.targetRows = [reply];
    fixture.threadHasOlder = true;

    const { rerender } = render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember isActive={false} targetMessageId="deep-reply" />
      </LocaleProvider>,
    );

    expect(fixture.openThread).not.toHaveBeenCalled();
    expect(fixture.loadOlderReplies).not.toHaveBeenCalled();

    rerender(
      <LocaleProvider>
        <MessagePane channelId="general" isMember isActive={true} targetMessageId="deep-reply" />
      </LocaleProvider>,
    );

    await waitFor(() => expect(fixture.openThread).toHaveBeenCalledWith(fixture.root.id));
    await waitFor(() => expect(fixture.loadOlderReplies).toHaveBeenCalledTimes(1));
  });

  it("defers closeThread when the thread root is deleted while hidden until isActive becomes true", async () => {
    fixture.root.deleted_at = "2020-01-02 00:00:00.000";

    const { rerender } = render(
      <LocaleProvider>
        <MessagePane channelId="general" isMember={false} isActive={false} />
      </LocaleProvider>,
    );

    expect(fixture.closeThread).not.toHaveBeenCalled();

    rerender(
      <LocaleProvider>
        <MessagePane channelId="general" isMember={false} isActive={true} />
      </LocaleProvider>,
    );

    await waitFor(() => expect(fixture.closeThread).toHaveBeenCalledTimes(1));
  });

  it("reports feed cache checking, failure, retry nonce, and ciphertext via onCiphertextStateChange even while isActive is false", async () => {
    const onCiphertextStateChange = vi.fn();
    fixture.feed = [fixture.root];
    fixture.feedCacheCheck = { hasCiphertext: false, checking: true, failed: false };

    const { rerender } = render(
      <LocaleProvider>
        <MessagePane
          channelId="general"
          isMember
          isActive={false}
          ciphertextCheckNonce={0}
          onCiphertextStateChange={onCiphertextStateChange}
        />
      </LocaleProvider>,
    );

    expect(fixture.feedCacheCheckCalls).toHaveBeenLastCalledWith("general", {
      enabled: true,
      retryNonce: 0,
    });
    await waitFor(() =>
      expect(onCiphertextStateChange).toHaveBeenLastCalledWith({
        hasCiphertext: false,
        checking: true,
        failed: false,
      }),
    );

    // IndexedDB error -> failed=true and checking=true even though live plaintext rows exist.
    fixture.feedCacheCheck = { hasCiphertext: false, checking: true, failed: true };
    rerender(
      <LocaleProvider>
        <MessagePane
          channelId="general"
          isMember
          isActive={false}
          ciphertextCheckNonce={0}
          onCiphertextStateChange={onCiphertextStateChange}
        />
      </LocaleProvider>,
    );

    await waitFor(() =>
      expect(onCiphertextStateChange).toHaveBeenLastCalledWith({
        hasCiphertext: false,
        checking: true,
        failed: true,
      }),
    );

    // Retry nonce advances and cache check settles clean.
    fixture.feedCacheCheck = { hasCiphertext: false, checking: false, failed: false };
    rerender(
      <LocaleProvider>
        <MessagePane
          channelId="general"
          isMember
          isActive={false}
          ciphertextCheckNonce={1}
          onCiphertextStateChange={onCiphertextStateChange}
        />
      </LocaleProvider>,
    );

    expect(fixture.feedCacheCheckCalls).toHaveBeenLastCalledWith("general", {
      enabled: true,
      retryNonce: 1,
    });
    await waitFor(() =>
      expect(onCiphertextStateChange).toHaveBeenLastCalledWith({
        hasCiphertext: false,
        checking: false,
        failed: false,
      }),
    );

    // Cached ciphertext is reported even when live feed only contains plaintext rows.
    fixture.feedCacheCheck = { hasCiphertext: true, checking: false, failed: false };
    rerender(
      <LocaleProvider>
        <MessagePane
          channelId="general"
          isMember
          isActive={false}
          ciphertextCheckNonce={1}
          onCiphertextStateChange={onCiphertextStateChange}
        />
      </LocaleProvider>,
    );

    await waitFor(() =>
      expect(onCiphertextStateChange).toHaveBeenLastCalledWith({
        hasCiphertext: true,
        checking: false,
        failed: false,
      }),
    );

    // Live ciphertext is also reported when feedCacheCheck has no ciphertext.
    fixture.feedCacheCheck = { hasCiphertext: false, checking: false, failed: false };
    fixture.feed = [
      { ...fixture.root, ciphertext: "opaque-megolm-ciphertext" } as typeof fixture.root,
    ];
    rerender(
      <LocaleProvider>
        <MessagePane
          channelId="general"
          isMember
          isActive={false}
          ciphertextCheckNonce={1}
          onCiphertextStateChange={onCiphertextStateChange}
        />
      </LocaleProvider>,
    );

    await waitFor(() =>
      expect(onCiphertextStateChange).toHaveBeenLastCalledWith({
        hasCiphertext: true,
        checking: false,
        failed: false,
      }),
    );
  });

  describe("draft translation gate", () => {
    const DM_ID = "dm-translation";
    // 翻訳ボタンは書式ツールバーの末尾にあるので、開いた状態で描画する（閉じたままでは「出ない」が自明になる）。
    function renderDm() {
      localStorage.setItem("zoo2.composer.formatting", "1");
      return render(
        <LocaleProvider>
          <MessagePane channelId={DM_ID} isMember />
        </LocaleProvider>,
      );
    }
    const translateButton = () => screen.queryByRole("button", { name: "下書きを翻訳" });
    afterEach(() => localStorage.removeItem("zoo2.composer.formatting"));

    it("checks saved pages even without onCiphertextStateChange (DM) while the lab is on", () => {
      fixture.translationLab = true;
      fixture.feed = [fixture.root];
      renderDm();
      expect(fixture.feedCacheCheckCalls).toHaveBeenLastCalledWith(DM_ID, {
        enabled: true,
        retryNonce: 0,
      });
    });

    it("checks saved pages for DM forwarding even while the translation lab is off", () => {
      fixture.feed = [fixture.root];
      renderDm();
      expect(fixture.feedCacheCheckCalls).toHaveBeenLastCalledWith(DM_ID, {
        enabled: true,
        retryNonce: 0,
      });
    });

    it.each([
      ["checking", { hasCiphertext: false, checking: true, failed: false }],
      ["failed", { hasCiphertext: false, checking: true, failed: true }],
      ["ciphertext found", { hasCiphertext: true, checking: false, failed: false }],
    ])("hides draft translation in a DM while the saved-page check is %s", (_label, check) => {
      fixture.translationLab = true;
      fixture.feed = [fixture.root];
      fixture.feedCacheCheck = check;
      renderDm();
      expect(translateButton()).toBeNull();
    });

    it("hides draft translation when a synced reply has ciphertext", () => {
      fixture.translationLab = true;
      fixture.feed = [fixture.root];
      fixture.syncedCiphertext = true;
      renderDm();
      expect(translateButton()).toBeNull();
      expect(localStorage.getItem(ENCRYPTED_CHANNEL_STORAGE_PREFIX + DM_ID)).toBe("1");
    });

    it("offers draft translation once the DM is confirmed plaintext", async () => {
      fixture.translationLab = true;
      fixture.feed = [fixture.root];
      renderDm();
      expect(await screen.findByRole("button", { name: "下書きを翻訳" })).toBeTruthy();
    });
  });
});
