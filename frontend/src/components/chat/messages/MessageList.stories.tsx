import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, fn, screen, waitFor, within } from "storybook/test";

import { storyMessages, storyReactions, storyUsers } from "../../../../.storybook/fixtures";
import { groupReactions, reactionUserLabel } from "../../../lib/emoji/reactions";
import { MessageList } from "./MessageList";
import type { FeedMessage } from "./messageFormat";

const users = new Map(storyUsers.map((user) => [user.id, user]));
const storyReactionGroups = groupReactions(storyReactions, "user-alice");
for (const reactions of storyReactionGroups.values()) {
  for (const reaction of reactions) {
    reaction.userNames = Object.fromEntries(
      storyUsers.map((user) => [user.id, reactionUserLabel(user)]),
    );
  }
}

function feedMessage(id: string): FeedMessage {
  const row = storyMessages.find((message) => message.id === id)!;
  const user = users.get(row.user_id);
  return {
    id: row.id,
    user_id: row.user_id,
    content: row.content,
    card: row.card,
    created_at: row.created_at,
    parent_id: row.parent_id,
    user_name: user?.user_name ?? null,
    display_name: user?.display_name ?? null,
    // 返信数・リアクションは、サーバーの表示用 VIEW (display_data) が持つ。スレッドの親は、返信が 2 件ある。
    display_data:
      id === "message-thread-root"
        ? {
            emojis: {},
            attachments: [],
            reactions: storyReactions.filter((reaction) => reaction.message_id === id),
            reply_count: 2,
          }
        : undefined,
  };
}

const channelMessages = storyMessages
  .filter(
    (message) =>
      message.channel_id === "00000000-0000-4000-8000-000000000001" && message.parent_id === null,
  )
  .map((message) => feedMessage(message.id));

const longMessages: FeedMessage[] = [
  {
    id: "message-long-en",
    user_id: "user-bob",
    content:
      "The release checklist now includes the migration dry run, the rollback rehearsal, and a final verification of the audit log. Please review the attached notes before the deployment window opens and leave any blockers in the thread so we can address them early.",
    created_at: "2026-01-02 11:00:00.000",
    parent_id: null,
    user_name: "bob",
    display_name: "Bob",
  },
  {
    id: "message-long-zh",
    user_id: "user-carol",
    content:
      "本次发布的检查清单包括数据库迁移演练、回滚演练以及审计日志的最终确认。请在发布窗口开始前查看附带的说明，并在讨论串中留下任何阻塞项，以便我们尽早处理。",
    created_at: "2026-01-02 11:01:00.000",
    parent_id: null,
    user_name: "carol",
    display_name: "Carol",
  },
];

const meta = {
  title: "Features/Chat/MessageList",
  component: MessageList,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  argTypes: {
    isLoading: { control: "boolean" },
    isError: { control: "boolean" },
    canReact: { control: "boolean" },
    canCompose: { control: "boolean" },
  },
  args: {
    messages: channelMessages,
    isLoading: false,
    isError: false,
    currentUserId: "user-alice",
    editingId: null,
    editingText: "",
    onEditingTextChange: fn(),
    onStartEdit: fn(),
    onCancelEdit: fn(),
    onSaveEdit: fn(),
    onRequestDelete: fn(),
    reactions: storyReactionGroups,
    kitchenCatalog: null,
    canReact: true,
    onReaction: fn(),
    onPickReaction: fn(),
    onOpenThread: fn(),
  },
  decorators: [
    (Story) => (
      <div className="mx-auto flex h-[640px] max-w-3xl flex-col bg-background">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof MessageList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  args: {
    messages: [],
  },
};

export const Loading: Story = {
  args: {
    messages: [],
    isLoading: true,
  },
};

export const SyncingSavedMessages: Story = {
  args: { isInitialSyncLoading: true, isSyncing: true },
};

export const LoadingOlder: Story = {
  args: {
    isLoadingOlder: true,
  },
  play: playForImplementation(async () => {
    // 文言を固定せず、7 ロケールすべてで通るように空白以外のテキストがあることを検証する。
    const status = await screen.findByTestId("loading-older-status");
    await expect(status).toHaveTextContent(/\S/);
  }),
};

export const Error: Story = {
  args: {
    messages: [],
    isError: true,
  },
};

const unreadSeparatorChannelId = "00000000-0000-4000-8000-000000000099";

export const UnreadSeparator: Story = {
  args: {
    channelId: unreadSeparatorChannelId,
    isWritePending: true,
  },
  parameters: {
    msw: {
      handlers: [
        http.get(`*/api/channels/${unreadSeparatorChannelId}/read-state`, () =>
          HttpResponse.json({
            channel_id: unreadSeparatorChannelId,
            last_read_at: "2026-01-02 09:00:01.000",
            has_unread: true,
          }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(
      await screen.findByRole("separator", { name: "新着メッセージ" }),
    ).toBeInTheDocument();
  }),
};

export const UnreadHistory: Story = {
  args: {
    unreadBoundaryId: channelMessages[0]?.id,
    unreadBoundaryAt: 0,
    onLoadNewer: fn(async () => {}),
    onReturnToLatest: fn(),
  },
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ args, userEvent }) => {
    await userEvent.click(await screen.findByRole("button", { name: "新しい方を読み込む" }));
    await expect(args.onLoadNewer).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole("button", { name: "最新のメッセージへ" }));
    await expect(args.onReturnToLatest).toHaveBeenCalledTimes(1);
  }),
};

export const UnreadHistoryFetchError: Story = {
  args: {
    onRetryUnreadHistory: fn(async () => {}),
    onReturnToLatest: fn(),
    pauseMarkRead: true,
    unreadNavigationPending: true,
  },
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ args, userEvent }) => {
    await expect(await screen.findByRole("alert")).toHaveTextContent(
      "メッセージ取得に失敗しました",
    );
    await userEvent.click(await screen.findByRole("button", { name: "再試行" }));
    await expect(args.onRetryUnreadHistory).toHaveBeenCalledTimes(1);
  }),
};

export const LongMessages: Story = {
  args: {
    messages: longMessages,
  },
};

// 最新から 100 件以上さかのぼると「最新のメッセージへ」を出し、押すと末尾へ戻る。
export const FarFromLatest: Story = {
  args: {
    channelId: "00000000-0000-4000-8000-000000000098",
    unreadBoundaryId: null,
    messages: Array.from({ length: 300 }, (_, index) => ({
      id: `message-far-${index}`,
      user_id: index % 2 === 0 ? "user-bob" : "user-carol",
      content: `Message ${index + 1}`,
      created_at: new Date(Date.UTC(2026, 0, 2, 0, index))
        .toISOString()
        .replace("T", " ")
        .replace("Z", ""),
      parent_id: null,
      user_name: index % 2 === 0 ? "bob" : "carol",
      display_name: index % 2 === 0 ? "Bob" : "Carol",
    })),
  },
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ canvasElement, userEvent }) => {
    const scroller = await within(canvasElement).findByTestId("message-scroll");
    await expect(
      screen.queryByRole("button", { name: "最新のメッセージへ" }),
    ).not.toBeInTheDocument();
    scroller.scrollTop = 0;
    const button = await screen.findByRole("button", { name: "最新のメッセージへ" });
    await userEvent.click(button);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "最新のメッセージへ" })).not.toBeInTheDocument();
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThan(2);
    });
  }),
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    messages: channelMessages.slice(0, 3),
  },
};

export const DelayedLinkPreview: Story = {
  args: {
    messages: Array.from({ length: 20 }, (_, index) => ({
      ...longMessages[0],
      id: `preview-scroll-${index}`,
      created_at: new Date(Date.parse("2026-06-12T03:00:00Z") + index * 1000).toISOString(),
      content:
        index === 19
          ? "https://example.com/delayed-scroll-preview"
          : `Message ${index}\nLine one\nLine two\nLine three`,
    })),
  },
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        http.get("*/summaly-endpoint", () =>
          HttpResponse.text("https://scroll-story.example/summaly"),
        ),
        http.get("*/media-proxy-endpoint", () =>
          HttpResponse.text("https://scroll-story.example/media"),
        ),
        http.get("https://scroll-story.example/summaly", async () => {
          await delay(300);
          return HttpResponse.json({
            title: "Delayed URL card",
            description: "情報と画像が後から読み込まれても最下部を維持します。",
            thumbnail: "https://example.com/landscape.svg",
          });
        }),
        http.get("https://scroll-story.example/media", async () => {
          await delay(300);
          return HttpResponse.text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="100%" height="100%" fill="#2468aa"/></svg>',
            { headers: { "Content-Type": "image/svg+xml" } },
          );
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = await canvas.findByRole("link", { name: /Delayed URL card/ });
    const initial = card.getBoundingClientRect();
    await waitFor(() => expect(card.querySelector("img")?.naturalWidth).toBe(1200));
    await expect(card.getBoundingClientRect().height).toBe(initial.height);
    await expect(card.getBoundingClientRect().width).toBe(initial.width);
    const scroller = canvas.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      ).toBeLessThanOrEqual(1),
    );
  }),
};
