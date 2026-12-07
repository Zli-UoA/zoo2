import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { useCallback, useState } from "react";

import {
  type ChannelNotesApi,
  type DeletedNoteSummary,
  type NoteDetail,
  type NoteSummary,
  type ReorderNotesInput,
} from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import type { ChannelNotesTab } from "./channelSearch";
import { resetAllNotesCreateGuards } from "./notesCreateGuard";
import { resetAllNotesStores } from "./notesStore";
import { ChannelNotesScreen, type ChannelNotesScreenProps } from "./ChannelNotesScreen";

const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c1";
const USER_ID = "00000000-0000-4000-8000-0000000000a1";
const API_BASE_URL = "https://zoo.example";

const DEPLOY_ID = "note-deploy";
const ONCALL_ID = "note-oncall";
const RELEASE_ID = "note-release";
const DELETED_ID = "note-old-deploy";

const DEPLOY_TITLE = "デプロイ手順";
const ONCALL_TITLE = "当番チェックリスト";
const RELEASE_TITLE = "リリースノート 2026.12";
const DELETED_TITLE = "旧デプロイ手順（2025年版）";

const DEPLOY_CONTENT = [
  "本番環境への反映手順です。",
  "",
  "1. `pnpm build` を実行する",
  "2. ステージングで動作を確認する",
  "3. 監視ダッシュボードを開いてから反映する",
  "",
  "**重要:** 反映前にロールバック手順を確認してください。",
].join("\n");

const ONCALL_CONTENT = [
  "## 当番の確認事項",
  "",
  "- [x] 未読の問い合わせを確認",
  "- [ ] 監視アラートの履歴",
  "- [ ] 翌日への引き継ぎメモ",
  "",
  "困ったときは運用チャンネルへ共有してください。",
].join("\n");

const RELEASE_CONTENT = [
  "今回のリリース内容です。",
  "",
  "* チャンネルノートを追加",
  "* モバイル表示の余白を調整",
  "* ノートの並べ替えに対応",
  "",
  "既存のノートはそのまま利用できます。",
].join("\n");

const DELETED_CONTENT = [
  "2025年版のデプロイ手順です。現在は利用していません。",
  "",
  "履歴の確認用に残しています。",
].join("\n");

function summary(
  id: string,
  position: number,
  title: string,
  overrides: Partial<NoteSummary> = {},
): NoteSummary {
  return {
    id,
    channel_id: CHANNEL_ID,
    title,
    position,
    version: 1,
    created_user_id: USER_ID,
    created_at: "2026-11-20T02:15:00.000",
    updated_at: "2026-11-28T08:40:00.000",
    order_token: `order-${position}`,
    ...overrides,
  };
}

function deletedSummary(
  id: string,
  position: number,
  title: string,
  overrides: Partial<DeletedNoteSummary> = {},
): DeletedNoteSummary {
  return {
    id,
    channel_id: CHANNEL_ID,
    title,
    position,
    version: 2,
    created_user_id: USER_ID,
    created_at: "2026-11-02T04:30:00.000",
    updated_at: "2026-11-02T04:30:00.000",
    deleted_at: "2026-12-05T18:30:00.000",
    ...overrides,
  };
}

function detail(id: string, overrides: Partial<NoteDetail> = {}): NoteDetail {
  return {
    id,
    channel_id: CHANNEL_ID,
    title: id,
    content: "",
    position: 0,
    version: 1,
    created_user_id: USER_ID,
    created_at: "2026-11-20T02:15:00.000",
    updated_at: "2026-11-28T08:40:00.000",
    ...overrides,
  };
}

const ACTIVE_SUMMARIES: NoteSummary[] = [
  summary(DEPLOY_ID, 0, DEPLOY_TITLE),
  summary(ONCALL_ID, 1, ONCALL_TITLE),
  summary(RELEASE_ID, 2, RELEASE_TITLE),
];

const DELETED_SUMMARIES: DeletedNoteSummary[] = [deletedSummary(DELETED_ID, 0, DELETED_TITLE)];

const ACTIVE_NOTES: Record<string, NoteDetail> = {
  [DEPLOY_ID]: detail(DEPLOY_ID, {
    title: DEPLOY_TITLE,
    content: DEPLOY_CONTENT,
    position: 0,
  }),
  [ONCALL_ID]: detail(ONCALL_ID, {
    title: ONCALL_TITLE,
    content: ONCALL_CONTENT,
    position: 1,
  }),
  [RELEASE_ID]: detail(RELEASE_ID, {
    title: RELEASE_TITLE,
    content: RELEASE_CONTENT,
    position: 2,
  }),
};

const DELETED_NOTES: Record<string, NoteDetail> = {
  [DELETED_ID]: detail(DELETED_ID, {
    title: DELETED_TITLE,
    content: DELETED_CONTENT,
    version: 2,
    deleted_at: "2026-12-05T18:30:00.000",
  }),
};

function createMockApi(overrides: Partial<ChannelNotesApi> = {}): ChannelNotesApi {
  return {
    listNotes: async () => ACTIVE_SUMMARIES.map((note) => ({ ...note })),
    listDeletedNotes: async () => DELETED_SUMMARIES.map((note) => ({ ...note })),
    getNote: async (_channelId, noteId) => {
      const note = ACTIVE_NOTES[noteId] ?? DELETED_NOTES[noteId];
      if (!note) throw new ApiError(404, "Note not found");
      return { ...note };
    },
    getDeletedNote: async (_channelId, noteId) => {
      const note = DELETED_NOTES[noteId];
      if (!note) throw new ApiError(404, "Note not found");
      return { ...note };
    },
    createNote: async (_channelId, input) =>
      detail("note-created", {
        title: input.title.trim(),
        content: input.content,
        position: ACTIVE_SUMMARIES.length,
      }),
    updateNote: async (_channelId, noteId, input) => {
      const base = ACTIVE_NOTES[noteId] ?? detail(noteId);
      return {
        ...base,
        title: input.title.trim(),
        content: input.content,
        version: input.version + 1,
        updated_at: "2026-12-06T09:00:00.000",
      };
    },
    deleteNote: async () => ({ deleted: true }),
    restoreNote: async (_channelId, noteId) => {
      const note = DELETED_NOTES[noteId];
      if (!note) throw new ApiError(404, "Note not found");
      const { deleted_at: _deletedAt, ...restored } = note;
      return {
        ...restored,
        version: note.version + 1,
        updated_at: "2026-12-06T09:00:00.000",
      };
    },
    reorderNotes: async () => ({ updated: true }),
    ...overrides,
  };
}

const defaultApi = createMockApi();
const emptyApi = createMockApi({ listNotes: async () => [] });
const loadErrorApi = createMockApi({
  listNotes: async () => {
    throw new ApiError(500, "Server error");
  },
});

let conflictLatestAvailable = false;
const conflictApi = createMockApi({
  getNote: async (_channelId, noteId) => {
    const note = ACTIVE_NOTES[noteId] ?? DELETED_NOTES[noteId] ?? detail(noteId);
    if (noteId !== DEPLOY_ID || !conflictLatestAvailable) return { ...note };
    return {
      ...note,
      content: [
        "サーバー側で更新された手順です。",
        "",
        "* 監視の確認を追加",
        "* ロールバック手順を更新",
      ].join("\n"),
      version: note.version + 1,
      updated_at: "2026-12-06T08:55:00.000",
    };
  },
  updateNote: async () => {
    conflictLatestAvailable = true;
    throw new ApiError(409, "Conflict");
  },
});

let reorderSummaries = ACTIVE_SUMMARIES;
const reorderListNotes = fn(async () => reorderSummaries);
const reorderNotes = fn(async (_channelId: string, input: ReorderNotesInput) => {
  const byId = new Map(reorderSummaries.map((item) => [item.id, item]));
  reorderSummaries = input.note_ids
    .map((id, position) => {
      const existing = byId.get(id);
      return existing ? { ...existing, position } : null;
    })
    .filter((item): item is NoteSummary => item !== null);
  return { updated: true as const };
});
const reorderApi = createMockApi({
  listNotes: reorderListNotes,
  reorderNotes,
});

const restoreNote = fn(async (_channelId: string, noteId: string) => {
  const note = DELETED_NOTES[noteId];
  if (!note) throw new ApiError(404, "Note not found");
  const { deleted_at: _deletedAt, ...restored } = note;
  return { ...restored, version: note.version + 1 };
});
const deletedApi = createMockApi({ restoreNote });

type NotesStoryArgs = Pick<
  ChannelNotesScreenProps,
  "channelId" | "userId" | "apiBaseUrl" | "api" | "canRead" | "isMember" | "isArchived"
>;

const noopBackToChat = () => {};

/** 実画面のタブ・選択ノートをローカル状態でつなぎ、一覧から詳細までの操作を再現する。 */
function NotesStoryHarness({
  channelId,
  userId,
  apiBaseUrl,
  api,
  canRead,
  isMember,
  isArchived,
}: NotesStoryArgs) {
  const [tab, setTab] = useState<ChannelNotesTab>("active");
  const [selectedNoteId, setSelectedNoteId] = useState<string | undefined>(undefined);

  const handleNavigateTab = useCallback((nextTab: ChannelNotesTab, noteId?: string) => {
    setTab(nextTab);
    setSelectedNoteId(noteId);
  }, []);

  return (
    <div className="h-[720px] min-w-0 flex-1 bg-background">
      <ChannelNotesScreen
        channelId={channelId}
        userId={userId}
        apiBaseUrl={apiBaseUrl}
        api={api}
        tab={tab}
        selectedNoteId={selectedNoteId}
        canRead={canRead}
        isMember={isMember}
        isArchived={isArchived}
        onNavigateTab={handleNavigateTab}
        onBackToChat={noopBackToChat}
      />
    </div>
  );
}

const meta = {
  title: "Features/Chat/ChannelNotes",
  component: ChannelNotesScreen,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: {
    channelId: CHANNEL_ID,
    userId: USER_ID,
    apiBaseUrl: API_BASE_URL,
    api: defaultApi,
    tab: "active",
    canRead: true,
    isMember: true,
    isArchived: false,
    onNavigateTab: () => {},
    onBackToChat: () => {},
  },
  beforeEach: () => {
    resetAllNotesStores();
    resetAllNotesCreateGuards();
  },
  render: (args) => (
    <NotesStoryHarness
      channelId={args.channelId ?? CHANNEL_ID}
      userId={args.userId ?? USER_ID}
      apiBaseUrl={args.apiBaseUrl ?? API_BASE_URL}
      api={args.api ?? defaultApi}
      canRead={args.canRead ?? true}
      isMember={args.isMember ?? true}
      isArchived={args.isArchived ?? false}
    />
  ),
} satisfies Meta<typeof ChannelNotesScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: DEPLOY_TITLE }));
    await expect(canvas.getByRole("heading", { level: 2, name: DEPLOY_TITLE })).toBeVisible();
    await expect(canvas.getByText(/ステージングで動作を確認する/)).toBeVisible();
  }),
};

export const Empty: Story = {
  args: { api: emptyApi },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("ノートはまだありません。")).toBeVisible();
  }),
};

export const LoadError: Story = {
  args: { api: loadErrorApi },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = await canvas.findByRole("alert");
    await expect(alert).toHaveTextContent(
      "サーバーに接続できませんでした。接続を確認してもう一度お試しください。",
    );
    await expect(canvas.getByRole("button", { name: "再試行" })).toBeVisible();
  }),
};

export const CreateValidationError: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "新規ノート" }));
    await userEvent.click(await canvas.findByRole("button", { name: "保存" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "タイトルを入力してください。",
    );
  }),
};

export const EditConflict: Story = {
  args: { api: conflictApi },
  beforeEach: () => {
    conflictLatestAvailable = false;
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: DEPLOY_TITLE }));
    await userEvent.click(await canvas.findByRole("button", { name: "編集" }));
    const content = await canvas.findByLabelText("本文");
    await userEvent.clear(content);
    await userEvent.type(content, "自分で書き換えた手順です。");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(
      await canvas.findByRole("heading", { name: "編集中にノートが更新されました。" }),
    ).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "自分の変更" })).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "最新の内容" })).toBeVisible();
    await expect(canvas.getByText(/サーバー側で更新された手順です。/)).toBeVisible();
  }),
};

export const DeletedAndRestore: Story = {
  args: { api: deletedApi },
  beforeEach: () => {
    restoreNote.mockClear();
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "削除済み" }));
    await userEvent.click(await canvas.findByRole("button", { name: DELETED_TITLE }));
    await expect(canvas.getByRole("heading", { level: 2, name: DELETED_TITLE })).toBeVisible();
    await expect(canvas.getByText(/まで復元できます。/)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "復元" }));
    await expect(canvas.getByRole("tab", { name: "有効" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      await canvas.findByRole("heading", { level: 2, name: DELETED_TITLE }),
    ).toBeVisible();
    await expect(canvas.getByText(/履歴の確認用に残しています。/)).toBeVisible();
    await expect(restoreNote).toHaveBeenCalledWith(CHANNEL_ID, DELETED_ID, {});
  }),
};

export const Reorder: Story = {
  args: { api: reorderApi },
  beforeEach: () => {
    reorderSummaries = ACTIVE_SUMMARIES;
    reorderListNotes.mockClear();
    reorderNotes.mockClear();
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "並べ替え" }));
    await expect(await canvas.findByRole("heading", { name: "ノートを並べ替え" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: `${DEPLOY_TITLE} を下へ移動` }));
    const items = canvas.getAllByRole("listitem");
    await expect(within(items[0]!).getByText(ONCALL_TITLE)).toBeVisible();
    await expect(within(items[1]!).getByText(DEPLOY_TITLE)).toBeVisible();
    const listCallsBeforeSave = reorderListNotes.mock.calls.length;
    await userEvent.click(canvas.getByRole("button", { name: "順番を保存" }));
    await expect(reorderNotes).toHaveBeenCalledWith(
      CHANNEL_ID,
      {
        expected_note_ids: [DEPLOY_ID, ONCALL_ID, RELEASE_ID],
        note_ids: [ONCALL_ID, DEPLOY_ID, RELEASE_ID],
      },
      {},
    );
    await canvas.findByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderListNotes).toHaveBeenCalledTimes(listCallsBeforeSave + 1));
    const refreshResult = reorderListNotes.mock.results[listCallsBeforeSave];
    if (refreshResult?.type === "return") {
      await refreshResult.value;
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const refreshedItems = canvas.getAllByRole("listitem");
    await expect(
      within(refreshedItems[0]!).getByRole("button", { name: ONCALL_TITLE }),
    ).toBeVisible();
    await expect(
      within(refreshedItems[1]!).getByRole("button", { name: DEPLOY_TITLE }),
    ).toBeVisible();
  }),
};

export const ReadOnlyArchived: Story = {
  args: { isArchived: true, isMember: true, canRead: true },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: DEPLOY_TITLE });
    await expect(canvas.queryByRole("button", { name: "新規ノート" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "並べ替え" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: DEPLOY_TITLE }));
    await expect(
      canvas.getByText("このチャンネルはアーカイブ済みです。ノートは読み取り専用です。"),
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "編集" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "削除" })).not.toBeInTheDocument();
  }),
};

export const ReadOnlyNonMember: Story = {
  args: { isArchived: false, isMember: false, canRead: true },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: DEPLOY_TITLE });
    await expect(canvas.queryByRole("button", { name: "新規ノート" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "並べ替え" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("tab", { name: "削除済み" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: DEPLOY_TITLE }));
    await expect(
      canvas.getByText("ノートを編集できるのはチャンネルのメンバーだけです。"),
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "編集" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "削除" })).not.toBeInTheDocument();
  }),
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(window.innerWidth).toBeLessThan(500);
    await canvas.findByRole("button", { name: DEPLOY_TITLE });
    await expect(canvas.getByRole("button", { name: "チャットに戻る" })).toBeVisible();
    await expect(canvas.getByRole("tab", { name: "有効" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: DEPLOY_TITLE }));
    await expect(canvas.getByRole("heading", { level: 2, name: DEPLOY_TITLE })).toBeVisible();
    const body = canvas.getByText(/ステージングで動作を確認する/);
    await expect(body.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(canvas.getByRole("button", { name: "ノート一覧に戻る" })).toBeVisible();
  }),
};
