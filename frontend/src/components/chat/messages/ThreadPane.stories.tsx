import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../../.storybook/shell";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";

import { MfmChannelsProvider } from "./MfmChannels";
import { storyChannels, storyUsers } from "../../../../.storybook/fixtures";
import { reactionUserLabel } from "../../../lib/emoji/reactions";
import { storyCommands, storyDeploymentCard } from "../../../../.storybook/app-fixtures";
import { MessageDecryptionsProvider } from "../../../lib/e2ee/messageDecryption";
import { OfflineContext } from "../../../lib/offline/offline-context";
import { ThreadPane } from "./ThreadPane";
import { ThreadPaneStatus } from "./ThreadPaneStatus";
import type { FeedMessage } from "./messageFormat";

const root: FeedMessage = {
  id: "root-1",
  user_id: "user-carol",
  content: "リリースノートの下書きを共有しました。レビューをお願いします。",
  created_at: "2026-01-02 09:05:00.000",
  parent_id: null,
  user_name: "carol",
  display_name: "Carol",
};

const replies: FeedMessage[] = [
  {
    id: "reply-1",
    user_id: "user-bob",
    content: "確認しました。2 点だけコメントしました。",
    created_at: "2026-01-02 09:06:00.000",
    parent_id: "root-1",
    user_name: "bob",
    display_name: "Bob",
  },
  {
    id: "reply-2",
    user_id: "user-alice",
    content: "ありがとうございます。修正して再共有します。",
    created_at: "2026-01-02 09:07:00.000",
    parent_id: "root-1",
    user_name: "alice",
    display_name: "Alice",
  },
  {
    id: "reply-3",
    user_id: "user-carol",
    content: "助かります。デプロイ後に確認します 🎉",
    created_at: "2026-01-02 09:08:00.000",
    parent_id: "root-1",
    user_name: "carol",
    display_name: "Carol",
  },
];

const meta = {
  title: "Features/Chat/ThreadPane",
  component: ThreadPane,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  argTypes: {
    isLoading: { control: "boolean" },
    isError: { control: "boolean" },
    isMember: { control: "boolean" },
  },
  args: {
    root,
    commands: storyCommands,
    replies: [],
    isLoading: false,
    isError: false,
    currentUserId: "user-alice",
    reactions: new Map(),
    kitchenCatalog: null,
    canReact: true,
    onReaction: fn(),
    onPickReaction: fn(),
    editingId: null,
    editingText: "",
    onEditingTextChange: fn(),
    onStartEdit: fn(),
    onCancelEdit: fn(),
    onSaveEdit: fn(),
    onRequestDelete: fn(),
    onSendReply: fn(async () => true),
    onClose: fn(),
  },
  decorators: [
    (Story) => (
      <div className="flex h-[640px] justify-end bg-muted/30">
        <MfmChannelsProvider channels={storyChannels}>
          <Story />
        </MfmChannelsProvider>
      </div>
    ),
  ],
} satisfies Meta<typeof ThreadPane>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};

export const WithReplies: Story = {
  args: {
    replies,
    reactions: new Map([
      [
        "reply-1",
        [
          {
            emoji: "👍",
            count: 2,
            ownId: null,
            userIds: storyUsers.slice(0, 2).map((user) => user.id),
            userNames: Object.fromEntries(
              storyUsers.map((user) => [user.id, reactionUserLabel(user)]),
            ),
          },
        ],
      ],
    ]),
  },
};

export const ScrollWithParent: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    root: {
      ...root,
      content: [
        root.content,
        ...Array.from({ length: 12 }, (_, i) => `変更点 ${i + 1} の確認`),
      ].join("\n"),
    },
    replies: Array.from({ length: 15 }, (_, i) => ({
      ...replies[i % replies.length]!,
      id: `reply-${i + 1}`,
      created_at: `2026-01-02 09:${i + 10}:00.000`,
    })),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const list = await canvas.findByRole("list");
    const scroll = list.parentElement!;
    const rows = within(list).getAllByRole("listitem");
    await expect(rows).toHaveLength(1 + args.replies.length);
    const parent = rows[0]!;
    await expect(parent).toHaveTextContent(root.content);
    scroll.scrollTop = 0;
    await expect(parent.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      scroll.getBoundingClientRect().top,
    );
    scroll.scrollTop = scroll.scrollHeight;
    await expect(parent.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scroll.getBoundingClientRect().top,
    );
    await expect(rows.at(-1)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scroll.getBoundingClientRect().bottom,
    );
  }),
};

export const Archived: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, isArchived: true, currentUserId: null, canReact: false },
  play: playForImplementation(async ({ args }) => {
    // 狭幅ではダイアログが Portal に出るため canvasElement ではなく screen で探す。
    await expect(await screen.findByText("アーカイブ済み")).toBeVisible();
    await expect(screen.queryByRole("button", { name: "スレッドを再開" })).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "返信を送信" });
    await userEvent.type(input, "このスレッドで続きを話します");
    await userEvent.click(screen.getByRole("button", { name: "送信" }));
    await expect(args.onSendReply).toHaveBeenCalledWith("このスレッドで続きを話します");
  }),
};

export const ArchivedReadOnly: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, isArchived: true, readOnly: true, currentUserId: null, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("アーカイブ済み")).toBeVisible();
    await expect(canvas.queryByRole("textbox", { name: "返信を送信" })).not.toBeInTheDocument();
  }),
};

export const MobileArchived: Story = {
  ...Archived,
  globals: { viewport: { value: "mobile" } },
};

export const ArchivedNotJoined: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, isArchived: true, isMember: false, currentUserId: null, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("textbox", { name: "返信を送信" })).toBeDisabled();
  }),
};

export const Loading: Story = {
  args: {
    isLoading: true,
  },
};

export const Error: Story = {
  args: {
    isError: true,
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    replies: replies.slice(0, 2),
  },
  decorators: [
    (Story) => (
      <div className="h-[640px] bg-muted/30">
        <MfmChannelsProvider channels={storyChannels}>
          <Story />
        </MfmChannelsProvider>
      </div>
    ),
  ],
};

// 狭幅のオーバーレイはダイアログとして開く。Escape で閉じる要求が呼び出し元に届くことを確認する。
export const MobileDialog: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" } },
  args: { replies },
  play: playForImplementation(async ({ args }) => {
    const dialog = await screen.findByRole("dialog", { name: "スレッド" });
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await userEvent.keyboard("{Escape}");
    await expect(args.onClose).toHaveBeenCalled();
  }),
};

export const MobileEncryptionCheckFailed: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    composeDisabledReason: "暗号化の状態を読み込めませんでした。",
    onRetryEncryptionCheck: fn(),
  },
  play: playForImplementation(async ({ args }) => {
    const dialog = within(await screen.findByRole("dialog", { name: "スレッド" }));
    await expect(dialog.getByRole("textbox")).toBeDisabled();
    await userEvent.click(dialog.getByRole("button", { name: "再試行" }));
    await expect(args.onRetryEncryptionCheck).toHaveBeenCalledOnce();
  }),
};

export const Completions: Story = {
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const input = await canvas.findByRole("textbox");
    await userEvent.type(input, "#gen");
    await userEvent.click(canvas.getByRole("option", { name: "#general" }));
    await expect(input).toHaveValue("#general ");
    await userEvent.clear(input);
    await userEvent.type(input, "/git");
    await userEvent.keyboard("{Enter}");
    await expect(input).toHaveValue("/github ");
    await userEvent.click(canvas.getByRole("button", { name: "送信" }));
    await expect(args.onSendReply).toHaveBeenCalledWith("/github", "github");
  }),
};

export const AppCard: Story = {
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <StoryShell>
        <Story />
      </StoryShell>
    ),
  ],
  args: {
    root: {
      ...root,
      content: "Plain fallback for card-capable clients",
      app_origin_id: "github",
      app_blocks: JSON.stringify([{ type: "card", card: storyDeploymentCard }]),
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("link", { name: storyDeploymentCard.title }),
    ).toBeVisible();
    await expect(
      canvas.queryByText("Plain fallback for card-capable clients"),
    ).not.toBeInTheDocument();
  }),
};

export const RootLoadError: Story = {
  parameters: { a11y: { test: "error" } },
  args: { onRetry: fn(), onClose: fn() },
  render: (args) => <ThreadPaneStatus isError onRetry={args.onRetry!} onClose={args.onClose} />,
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("alert")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "再試行" }));
    await expect(args.onRetry).toHaveBeenCalledTimes(1);
    await userEvent.click(canvas.getByRole("button", { name: "スレッドを閉じる" }));
    await expect(args.onClose).toHaveBeenCalledTimes(1);
  }),
};

export const NotParticipating: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, membership: "none", participantCount: 2, onJoinThread: fn() },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    // 既定で参加ゲート枠を出さず、通常どおり返信入力欄が使える。
    await expect(canvas.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    await expect(
      canvas.queryByText("参加するとこのスレッドに返信できます。"),
    ).not.toBeInTheDocument();
    // 送信せず参加したい人向けにヘッダーに参加ボタンを出す。
    await userEvent.click(canvas.getByRole("button", { name: "参加する" }));
    await expect(args.onJoinThread).toHaveBeenCalledOnce();
    await expect(canvas.queryByRole("button", { name: "スレッドを開く" })).not.toBeInTheDocument();
  }),
};
const memberPeople = [
  { id: "user-bob", user_name: "bob", display_name: null, avatar_url: null },
  { id: "user-alice", user_name: "alice", display_name: "Alice", avatar_url: null },
  { id: "user-carol", user_name: "carol", display_name: "Carol", avatar_url: null },
];
/**
 * メンバーのダイアログを見つけ、開くアニメーション（フェードイン）が進んで、見えるようになるまで待つ。
 * ダイアログが DOM に現れた直後は、不透明度が 0 で、`toBeVisible` が失敗する（CI の描画で再現した）。
 */
async function findMembersDialog() {
  const dialog = await screen.findByRole("dialog", { name: /メンバー/ });
  await waitFor(() => expect(dialog).toBeVisible(), { timeout: 5000 });
  return dialog;
}
async function closeMembers() {
  await userEvent.keyboard("{Escape}");
  // 負荷の高い環境でも安定するよう、閉じる処理の完了を待つ時間を長めにする（既定は1秒）。
  await waitFor(() => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(), {
    timeout: 5000,
  });
}
export const Participating: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, membership: "joined", onLeaveThread: fn() },
  play: playForImplementation(async ({ canvasElement, args }) => {
    // 人数をまだ読み込めていなくても、メンバーのダイアログから退出できる。
    await userEvent.click(within(canvasElement).getByRole("button", { name: "メンバー" }));
    const dialog = await findMembersDialog();
    await expect(within(dialog).getByText("参加中")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "退出する" }));
    await expect(args.onLeaveThread).toHaveBeenCalledOnce();
    await closeMembers();
  }),
};
export const VerifyingSession: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, membership: "joined", onLeaveThread: fn() },
  decorators: [
    (Story) => (
      <OfflineContext.Provider
        value={{
          isOnline: true,
          sessionSync: "checking",
          persistenceStatus: "ready",
          persistenceError: null,
          namespace: "storybook",
          retryPersistence: fn(),
          clearUserData: async () => {},
        }}
      >
        <Story />
      </OfflineContext.Provider>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "メンバー" }));
    const dialog = await findMembersDialog();
    await expect(within(dialog).getByRole("button", { name: "退出する" })).toBeDisabled();
    await closeMembers();
  }),
};

export const WithParticipants: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    membership: "joined",
    onLeaveThread: fn(),
    participantCount: 53,
    participants: memberPeople,
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("button", { name: "参加者 53人" });
    await userEvent.click(toggle);
    // ほかのポップアウトと同じ、画面の中央に出すダイアログ。中身はチャンネルのメンバー一覧にそろえる。
    const dialog = await findMembersDialog();
    const list = within(within(dialog).getByRole("list", { name: "参加者 53人" }));
    const rows = list.getAllByRole("listitem");
    // スレ主（Carol）が先頭で、「スレ主」の印が付く。自分（Alice）には「あなた」の印が付く。
    await expect(rows).toHaveLength(3);
    await expect(rows[0]).toHaveTextContent("Carol");
    await expect(within(rows[0]!).getByText("スレ主")).toBeVisible();
    await expect(rows[1]).toHaveTextContent("Alice");
    await expect(within(rows[1]!).getByText("あなた")).toBeVisible();
    // 表示名がないときは、ユーザー名を表示名として出す。
    await expect(rows[2]).toHaveTextContent("bob");
    await expect(within(dialog).getByText("ほか 50人")).toBeVisible();
    // 名前で絞り込める。絞り込み中は「ほか」を出さない。
    const search = within(dialog).getByRole("searchbox", { name: "名前で検索" });
    await userEvent.type(search, "ALI");
    await expect(list.getAllByRole("listitem")).toHaveLength(1);
    await expect(within(dialog).queryByText("ほか 50人")).not.toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    await expect(await within(dialog).findByText("該当するユーザーがいません。")).toBeVisible();
    // 50人を超えるスレッドでは、絞り込みが読み込んだ範囲だけであることを示す。
    await expect(
      within(dialog).getByText(
        "読み込んだ先頭3人の中から絞り込んでいます（ほか 50人は検索できません）。",
      ),
    ).toBeVisible();
    await userEvent.clear(search);
    await expect(list.getAllByRole("listitem")).toHaveLength(3);
    // 参加状態と退出の操作も、ここにある。
    await expect(within(dialog).getByText("参加中")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "退出する" }));
    await expect(args.onLeaveThread).toHaveBeenCalledOnce();
    // Escape で一覧だけを閉じ、ボタンへフォーカスが戻る。
    await closeMembers();
    // フォーカスはダイアログが閉じ終わってから戻るので、待つ。
    await waitFor(() => expect(toggle).toHaveFocus(), { timeout: 5000 });
  }),
};
export const ParticipantsMembershipFailed: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    membership: "joined",
    participantCount: 3,
    participants: memberPeople,
    onLeaveThread: fn(),
    membershipError: true,
    onMembershipRetry: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "参加者 3人" }));
    const dialog = await findMembersDialog();
    // 参加・退出の失敗は、背面のペインではなく、ダイアログの中に出る。
    const alert = within(dialog).getByRole("alert");
    await expect(alert).toHaveTextContent("スレッドの参加状態を更新できませんでした。");
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    await expect(args.onMembershipRetry).toHaveBeenCalledOnce();
    await closeMembers();
  }),
};
export const ParticipantsJoinFromDialog: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    membership: "none",
    participantCount: 3,
    participants: memberPeople,
    onJoinThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "参加者 3人" }));
    const dialog = await findMembersDialog();
    await expect(within(dialog).getByText("未参加")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "参加する" }));
    await expect(args.onJoinThread).toHaveBeenCalledOnce();
    await closeMembers();
  }),
};
export const ReopenAndJoin: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    isArchived: true,
    membership: "none",
    participantCount: 2,
    onReopenThread: fn(),
    onReopenAndJoinThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    // 既定で通常入力欄を出し、送信時の自動再Open＋参加を注記で伝える。
    const input = canvas.getByRole("textbox", { name: "返信を送信" });
    await expect(input).toBeEnabled();
    await expect(input).toHaveAccessibleDescription("送信すると再Openして参加します。");
    await expect(canvas.getByText("送信すると再Openして参加します。")).toBeVisible();
    // ヘッダーは「アーカイブ済み」の代わりに「再Openして参加」の 1 ボタン（2 段目の「再Open」は廃止）。
    await expect(canvas.queryByText("アーカイブ済み")).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "再Open" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "再Openして参加" }));
    await expect(args.onReopenAndJoinThread).toHaveBeenCalledOnce();
  }),
};
export const MembershipLoadingBlocksComposer: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies, membershipLoading: true },
  play: playForImplementation(async ({ canvasElement }) => {
    // 参加状態が確定するまでは返信欄を止める（旧リンクの正規化で親が切り替わっても、下書きを失わない）。
    await expect(
      await within(canvasElement).findByRole("textbox", { name: "返信を送信" }),
    ).toBeDisabled();
  }),
};
export const LeftWithNoParticipants: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies: [], membership: "left", participantCount: 0, onJoinThread: fn() },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("button", { name: "参加する" })).toBeEnabled();
    await expect(canvas.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
  }),
};
// 返信がまだないメッセージも既定で通常入力欄を出し、ヘッダーから参加だけもできる。
export const NoRepliesYet: Story = {
  parameters: { a11y: { test: "error" } },
  args: { replies: [], membership: "none", participantCount: 0, onJoinThread: fn() },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    await userEvent.click(canvas.getByRole("button", { name: "参加する" }));
    await expect(args.onJoinThread).toHaveBeenCalledOnce();
  }),
};
export const PostingForbidden: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    membership: "joined",
    participantCount: 2,
    postingForbidden: true,
    composeDisabledReason: "このチャンネルは管理者のみ投稿できます。",
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // 閲覧はできるまま、入力欄だけが理由付きで止まる。
    await expect(await canvas.findByRole("textbox", { name: "返信を送信" })).toBeDisabled();
    // 理由は入力欄の placeholder に出る（テキストノードではない）。
    await expect(
      canvas.getByPlaceholderText("このチャンネルは管理者のみ投稿できます。"),
    ).toBeDisabled();
  }),
};
export const PostingForbiddenNotJoined: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    membership: "left",
    participantCount: 2,
    postingForbidden: true,
    composeDisabledReason: "このチャンネルは管理者のみ投稿できます。",
    onJoinThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByPlaceholderText("このチャンネルは管理者のみ投稿できます。"),
    ).toBeDisabled();
    // 参加は投稿権限と無関係にヘッダーからできる。
    await expect(canvas.getByRole("button", { name: "参加する" })).toBeEnabled();
  }),
};
export const PostingForbiddenArchived: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    isArchived: true,
    membership: "none",
    participantCount: 2,
    postingForbidden: true,
    composeDisabledReason: "このチャンネルは管理者のみ投稿できます。",
    onReopenThread: fn(),
    onReopenAndJoinThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // 再Open権限がないときは静的「アーカイブ済み」表記を残し、再Openボタンと送信注記を出さない。
    await expect(canvas.getByText("アーカイブ済み")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /再Open/ })).not.toBeInTheDocument();
    await expect(canvas.queryByText(/送信すると再Open/)).not.toBeInTheDocument();
    await expect(
      canvas.getByPlaceholderText("このチャンネルは管理者のみ投稿できます。"),
    ).toBeDisabled();
  }),
};
export const LeftThread: Story = {
  ...NotParticipating,
  args: { ...NotParticipating.args, membership: "left" },
};
export const MembershipPending: Story = {
  ...NotParticipating,
  args: { ...NotParticipating.args, membershipPending: true },
  play: undefined,
};
export const MembershipFailed: Story = {
  ...NotParticipating,
  args: { ...NotParticipating.args, membershipError: true, onMembershipRetry: fn() },
  play: undefined,
};
export const ReopenArchived: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies,
    isArchived: true,
    membership: "joined",
    participantCount: 2,
    onReopenThread: fn(),
    onLeaveThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    // ヘッダーの「アーカイブ済み」の位置が「再Open」ボタンになり、2 段目の再Openバーは無い。
    await expect(canvas.queryByText("アーカイブ済み")).not.toBeInTheDocument();
    await expect(canvas.getAllByRole("button", { name: "再Open" })).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: "再Open" }));
    await expect(args.onReopenThread).toHaveBeenCalledOnce();
    const input = canvas.getByRole("textbox", { name: "返信を送信" });
    await expect(input).toBeEnabled();
    await expect(input).toHaveAccessibleDescription("送信すると再Openします。");
    await expect(canvas.getByText("送信すると再Openします。")).toBeVisible();
  }),
};
export const DarkNotParticipating: Story = {
  ...NotParticipating,
  globals: { theme: "dark" },
};
export const DarkReopenArchived: Story = {
  ...ReopenArchived,
  globals: { theme: "dark" },
};
export const DarkReopenAndJoin: Story = {
  ...ReopenAndJoin,
  globals: { theme: "dark" },
};
export const MobileNotParticipating: Story = {
  ...NotParticipating,
  globals: { viewport: { value: "mobile" } },
  play: playForImplementation(async ({ args }) => {
    const dialog = within(await screen.findByRole("dialog", { name: "スレッド" }));
    await expect(dialog.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    await userEvent.click(dialog.getByRole("button", { name: "参加する" }));
    await expect(args.onJoinThread).toHaveBeenCalledOnce();
  }),
};
export const MobileReopenAndJoin: Story = {
  ...ReopenAndJoin,
  globals: { viewport: { value: "mobile" } },
  play: playForImplementation(async ({ args }) => {
    const dialog = within(await screen.findByRole("dialog", { name: "スレッド" }));
    await expect(dialog.getByText("送信すると再Openして参加します。")).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    await userEvent.click(dialog.getByRole("button", { name: "再Openして参加" }));
    await expect(args.onReopenAndJoinThread).toHaveBeenCalledOnce();
  }),
};
export const NarrowPaneReopenAndJoin: Story = {
  ...ReopenAndJoin,
  parameters: {
    a11y: { test: "error" },
    viewport: {
      options: {
        narrowDesktop: {
          name: "Narrow Desktop (800px)",
          styles: { width: "800px", height: "720px" },
          type: "tablet",
        },
      },
    },
  },
  globals: { viewport: { value: "narrowDesktop" } },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const pane = canvas.getByRole("complementary", { name: "スレッド" });
    const header = pane.querySelector("header")!;
    // sm:w-80（320px）の最狭ペインでもヘッダーが横はみ出ししない。
    await expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
    await expect(canvas.getByRole("button", { name: "再Openして参加" })).toBeVisible();
  }),
};

export const LegacyNestedReply: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    replies: [
      {
        ...replies[0]!,
        display_data: { emojis: {}, attachments: [], reactions: [], reply_count: 2 },
      },
      replies[1]!,
    ],
    onOpenThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /2.*返信/ }));
    await expect(args.onOpenThread).toHaveBeenCalledWith("reply-1");
  }),
};

// 暗号化チャンネルで、チャンネルのうち最初の暗号化したメッセージより後の平文の行（正しいサーバーは作れない）に、
// スレッドのペインでも警告を付ける（#367）。それより前の行（切り替える前のメッセージ）には付けない。
const encryptedSince =
  (since: string): Decorator =>
  (Story) => (
    <MessageDecryptionsProvider
      decryptions={new Map()}
      mentionUserNames={new Map()}
      encrypted
      encryptedSince={since}
    >
      <Story />
    </MessageDecryptionsProvider>
  );

export const EncryptedRepliesAfterEncryption: Story = {
  decorators: [encryptedSince("2026-01-02 09:05:30.000")],
  args: { replies },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // 親（09:05）は切り替える前なので印を付けず、後の返信 3 件だけに警告を付ける。
    await expect(await canvas.findAllByText("暗号化されていません")).toHaveLength(3);
  }),
};

export const EncryptedRootAfterEncryption: Story = {
  decorators: [encryptedSince("2026-01-02 09:00:00.000")],
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // 親も、最初の暗号化したメッセージより後なら警告を付ける。
    await expect(await canvas.findAllByText("暗号化されていません")).toHaveLength(1);
  }),
};
