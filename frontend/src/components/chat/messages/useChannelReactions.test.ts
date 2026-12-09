// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { toast } from "sonner";

import { ApiError } from "../../../lib/api/client";
import { optimisticReactionsFor } from "../../../lib/electric/optimisticReactions";
import type {
  MessageDisplayData,
  MessageReactionRow,
  MessageRow,
} from "../../../lib/electric/types";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { useChannelReactions, type UseChannelReactionsOptions } from "./useChannelReactions";

const mocks = vi.hoisted(() => ({
  reactionsData: [] as MessageReactionRow[],
  reactionsLoading: false,
  reactionsError: false,
  reactionsSyncError: false,
  messagesMap: new Map<string, Partial<MessageRow>>(),
  add: vi.fn(),
  remove: vi.fn(),
  legacyEnabled: [] as boolean[],
  optimisticIds: new Set<string>(),
  listeners: new Set<() => void>(),
  watch: false,
  collection: {
    subscribeChanges: undefined as undefined | ((cb: () => void) => { unsubscribe: () => void }),
    get: (id: string): Partial<MessageRow> | undefined =>
      mocks.messagesMap.get(id) ?? (mocks.optimisticIds.has(id) ? { id } : undefined),
    base: { get: (id: string): Partial<MessageRow> | undefined => mocks.messagesMap.get(id) },
    utils: {},
  },
  kitchenEnabled: [] as boolean[],
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));
vi.mock("../../../hooks/useKitchenCatalog", () => ({
  useKitchenCatalog: (enabled: boolean) => {
    mocks.kitchenEnabled.push(enabled);
    return { catalog: null };
  },
}));
vi.mock("../../../hooks/useRealtime", () => ({
  useMessageReactions: (_channelId: string, enabled: boolean) => {
    mocks.legacyEnabled.push(enabled);
    return {
      data: enabled ? mocks.reactionsData : undefined,
      isLoading: mocks.reactionsLoading,
      isLoadingError: mocks.reactionsError,
      isCrashed: false,
      isSyncError: mocks.reactionsSyncError,
    };
  },
}));
vi.mock("../../../lib/electric/collections-context", () => ({
  useCollections: () => ({
    messages: () => mocks.collection,
    reactionActions: { add: mocks.add, remove: mocks.remove },
  }),
}));

const message = (id: string, overrides: Partial<MessageRow> = {}): Partial<MessageRow> => ({
  id,
  channel_id: "c1",
  user_id: "other",
  content: "hello",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: null,
  deleted_at: null,
  parent_id: null,
  thread_archive_at: null,
  ...overrides,
});

const reaction = (
  id: string,
  messageId: string,
  userId: string,
  emoji: string,
): MessageReactionRow => ({
  id,
  message_id: messageId,
  user_id: userId,
  emoji,
  created_at: "2026-01-01T00:00:00Z",
});

function setup(overrides: Partial<UseChannelReactionsOptions> = {}) {
  let latest!: ReturnType<typeof useChannelReactions>;
  function Probe(props: UseChannelReactionsOptions) {
    latest = useChannelReactions(props);
    return null;
  }
  const baseProps: UseChannelReactionsOptions = {
    channelId: "c1",
    currentUserId: "me",
    users: [{ id: "me", display_name: "Alice", user_name: "alice" }],
    usersLoading: false,
    ...overrides,
  };
  const view = render(
    createElement(LocaleProvider, {
      children: createElement(Probe, baseProps),
    }),
  );
  return {
    get current() {
      return latest;
    },
    rerender: (next: Partial<UseChannelReactionsOptions> = {}) =>
      view.rerender(
        createElement(LocaleProvider, {
          children: createElement(Probe, { ...baseProps, ...next }),
        }),
      ),
    unmount: view.unmount,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  mocks.reactionsData = [];
  mocks.reactionsLoading = false;
  mocks.reactionsError = false;
  mocks.reactionsSyncError = false;
  mocks.messagesMap = new Map();
  mocks.kitchenEnabled = [];
  mocks.add.mockReset();
  mocks.remove.mockReset();
  mocks.legacyEnabled = [];
  mocks.optimisticIds.clear();
  mocks.listeners.clear();
  mocks.collection.subscribeChanges = undefined;
  vi.mocked(toast.error).mockReset();
});

const display = (...reactions: MessageReactionRow[]): MessageDisplayData => ({
  emojis: {},
  attachments: [],
  reactions,
  reply_count: 0,
});

describe("useChannelReactions", () => {
  it("display_data があるときは message_reactions の Shape を購読しない", () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    const hook = setup({ rows: [{ id: "m1", display_data: display() }] });
    expect(mocks.legacyEnabled.every((enabled) => !enabled)).toBe(true);
    expect(hook.current.canReact).toBe(true);
    expect(hook.current.isLoading).toBe(false);
  });

  it("送信直後の楽観行 (確定前で display_data なし) では Shape を購読しない", () => {
    // コレクションにはあるが、base (サーバー確定済み) にはまだ無い。
    mocks.optimisticIds.add("optimistic");
    const hook = setup({ rows: [{ id: "optimistic" }] });
    expect(mocks.legacyEnabled.every((enabled) => !enabled)).toBe(true);
    expect(hook.current.canReact).toBe(true);
  });

  it("IndexedDB の控えから復元した行 (コレクションに無い) も旧行として Shape で補完する", () => {
    mocks.reactionsData = [reaction("r1", "m1", "other", "👍")];
    const hook = setup({ rows: [{ id: "m1" }] });
    expect(mocks.legacyEnabled.at(-1)).toBe(true);
    expect(hook.current.reactionGroups.get("m1")?.length).toBe(1);
  });

  it("確定済みで display_data のない旧キャッシュ行があるときだけ Shape にフォールバックする", () => {
    mocks.messagesMap.set("m1", message("m1"));
    mocks.reactionsData = [reaction("r1", "m1", "other", "👍")];
    const hook = setup({ rows: [{ id: "m1" }] });
    expect(mocks.legacyEnabled.at(-1)).toBe(true);
    expect(hook.current.reactionGroups.get("m1")?.length).toBe(1);
  });

  it("旧行の Shape が停止しても取得済みの行を隠さず、追加・解除だけを止める", async () => {
    mocks.messagesMap.set("m1", message("m1"));
    const hook = setup({ rows: [{ id: "m1" }] });
    expect(hook.current.canReact).toBe(true);

    mocks.reactionsData = [reaction("r1", "m1", "other", "👍")];
    mocks.reactionsSyncError = true;
    hook.rerender();
    expect(hook.current.isError).toBe(false);
    expect(hook.current.canReact).toBe(false);
    expect(hook.current.reactionGroups.get("m1")?.length).toBe(1);

    await act(async () => {
      await hook.current.handleReaction("m1", "🎉");
    });
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it("メッセージの同期が止まっている間はリアクション操作を止める", () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    const hook = setup({ syncStopped: true });
    expect(hook.current.canReact).toBe(false);
  });

  it("旧行の取得失敗ではエラー表示を出し、リアクション操作を止める", () => {
    mocks.messagesMap.set("m1", message("m1"));
    mocks.reactionsError = true;
    const hook = setup({ rows: [{ id: "m1" }] });
    expect(hook.current.isError).toBe(true);
    expect(hook.current.canReact).toBe(false);
  });

  it("adds a reaction and toggles off my reaction found in display_data (normalizing kitchen keys)", async () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    mocks.add.mockResolvedValue(undefined);
    mocks.remove.mockResolvedValue(undefined);
    const hook = setup();

    expect(hook.current.canReact).toBe(true);
    await act(async () => {
      await hook.current.handleReaction("m1", "👍");
    });
    expect(mocks.add).toHaveBeenCalledWith(
      expect.objectContaining({ message_id: "m1", user_id: "me", emoji: "👍" }),
      expect.anything(),
    );

    mocks.messagesMap.set(
      "m1",
      message("m1", {
        display_data: display(reaction("r-kitchen", "m1", "me", "kitchen:1f431_1f600")),
      }),
    );
    await act(async () => {
      await hook.current.handleReaction("m1", "kitchen:1f600_1f431");
    });
    expect(mocks.remove).toHaveBeenCalledWith(
      expect.objectContaining({ id: "r-kitchen" }),
      expect.anything(),
    );
  });

  it("確定待ちの間は楽観リアクションをストアに入れ、完了後に外す", async () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    const store = optimisticReactionsFor(mocks.collection);
    let duringWrite: unknown[] = [];
    mocks.add.mockImplementationOnce(async () => {
      duringWrite = [...store.changes()];
    });
    const hook = setup();
    await act(async () => {
      await hook.current.handleReaction("m1", "👍");
    });
    expect(duringWrite).toEqual([
      expect.objectContaining({ removed: false, row: expect.objectContaining({ emoji: "👍" }) }),
    ]);
    expect(store.hasPending()).toBe(false);
  });

  it("確定後も、新しい display_data が見えるまで楽観リアクションを残す (チップのちらつき防止)", async () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    mocks.collection.subscribeChanges = (cb) => {
      mocks.listeners.add(cb);
      return { unsubscribe: () => mocks.listeners.delete(cb) };
    };
    mocks.add.mockResolvedValue(undefined);
    const store = optimisticReactionsFor(mocks.collection);
    const hook = setup();
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.current.handleReaction("m1", "👍");
      await Promise.resolve();
      await Promise.resolve();
    });
    // REST と同期待ちは済んだが、display_data にはまだ反映されていない。
    expect(store.hasPending()).toBe(true);
    await act(async () => {
      mocks.messagesMap.set(
        "m1",
        message("m1", { display_data: display(reaction("r-new", "m1", "me", "👍")) }),
      );
      for (const listener of mocks.listeners) listener();
      await pending;
    });
    expect(store.hasPending()).toBe(false);
  });

  it("書き込みに失敗しても楽観リアクションを外す", async () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    mocks.add.mockRejectedValueOnce(new Error("boom"));
    const hook = setup({
      runWrite: async (action) => {
        try {
          await action();
        } catch {
          // 失敗は runner がまとめる。
        }
      },
    });
    await act(async () => {
      await hook.current.handleReaction("m1", "👍");
    });
    expect(optimisticReactionsFor(mocks.collection).hasPending()).toBe(false);
  });

  it("prevents duplicate concurrent writes for the same message and normalized emoji", async () => {
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    let settle!: () => void;
    mocks.add.mockResolvedValue(undefined);
    mocks.add.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const hook = setup();

    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = hook.current.handleReaction("m1", "kitchen:1f600_1f431");
      second = hook.current.handleReaction("m1", "kitchen:1f431_1f600");
      await Promise.resolve();
    });
    expect(mocks.add).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle();
      await Promise.all([first, second]);
    });

    await act(async () => {
      await hook.current.handleReaction("m1", "kitchen:1f600_1f431");
    });
    expect(mocks.add).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "readOnly", opts: { readOnly: true }, setupState: () => {} },
    { label: "currentUserId null", opts: { currentUserId: null }, setupState: () => {} },
    {
      label: "legacy reactions loading",
      opts: { rows: [{ id: "m1" }] },
      setupState: () => {
        mocks.reactionsLoading = true;
      },
    },
    {
      label: "legacy reactions error",
      opts: { rows: [{ id: "m1" }] },
      setupState: () => {
        mocks.reactionsError = true;
      },
    },
  ])("disables reacting and ignores writes when $label", async ({ opts, setupState }) => {
    mocks.messagesMap.set("m1", message("m1"));
    setupState();
    const hook = setup(opts);

    expect(hook.current.canReact).toBe(false);
    act(() => {
      hook.current.openReactionPicker("m1");
    });
    expect(hook.current.reactionMessageId).toBeNull();

    await act(async () => {
      await hook.current.handleReaction("m1", "👍");
    });
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("blocks deleted messages and archived threads, and auto-closes open pickers", async () => {
    mocks.messagesMap.set(
      "m-deleted",
      message("m-deleted", { deleted_at: "2026-01-01T01:00:00Z" }),
    );
    mocks.messagesMap.set(
      "root-archived",
      message("root-archived", { thread_archive_at: "2026-01-02T00:00:00Z" }),
    );
    mocks.messagesMap.set(
      "reply-archived",
      message("reply-archived", { parent_id: "root-archived" }),
    );
    mocks.messagesMap.set("m-active", message("m-active"));

    const hook = setup();
    act(() => {
      hook.current.openReactionPicker("m-deleted");
      hook.current.openReactionPicker("reply-archived");
    });
    expect(hook.current.reactionMessageId).toBeNull();

    await act(async () => {
      await hook.current.handleReaction("m-deleted", "👍");
      await hook.current.handleReaction("reply-archived", "👍");
    });
    expect(mocks.add).not.toHaveBeenCalled();

    act(() => {
      hook.current.openReactionPicker("m-active");
    });
    expect(hook.current.reactionMessageId).toBe("m-active");

    hook.rerender({ readOnly: true });
    await waitFor(() => expect(hook.current.reactionMessageId).toBeNull());

    hook.rerender({ readOnly: false });
    act(() => {
      hook.current.openReactionPicker("m-active");
    });
    expect(hook.current.reactionMessageId).toBe("m-active");

    mocks.messagesMap.set(
      "m-active",
      message("m-active", { thread_archive_at: "2026-01-03T00:00:00Z" }),
    );
    hook.rerender({ readOnly: false });
    await waitFor(() => expect(hook.current.reactionMessageId).toBeNull());
  });

  it("closes an open picker when channelId changes", async () => {
    mocks.messagesMap.set("m1", message("m1"));
    const hook = setup({ channelId: "c1" });
    act(() => {
      hook.current.openReactionPicker("m1");
    });
    expect(hook.current.reactionMessageId).toBe("m1");

    hook.rerender({ channelId: "c2" });
    await waitFor(() => expect(hook.current.reactionMessageId).toBeNull());
  });

  it("shows a localized error toast when write fails without runWrite (even after unmount)", async () => {
    localStorage.setItem("zoo-locale", "ja");
    mocks.messagesMap.set("m1", message("m1", { display_data: display() }));
    let rejectWrite!: (err: unknown) => void;
    mocks.add.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectWrite = reject;
        }),
    );

    const hook = setup();
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.current.handleReaction("m1", "👍");
      await Promise.resolve();
    });
    hook.unmount();

    await act(async () => {
      rejectWrite(new ApiError(500, "Internal Server Error"));
      await pending;
    });

    expect(toast.error).toHaveBeenCalledWith(
      "操作に失敗しました",
      expect.objectContaining({
        id: "message-write-error",
        description: expect.stringContaining("サーバー"),
      }),
    );
  });
});
