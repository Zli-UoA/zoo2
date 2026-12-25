import {
  blobcat,
  activityPubNotifications,
  localEmojiNotification,
} from "../../../.storybook/activitypub-fixtures";
import {
  notificationComparisonText,
  notificationComparisonLabel,
  notificationComparisonMemberCount,
} from "../../../.storybook/notification-fixtures";
import { storySurfaces } from "../../../.storybook/story-surfaces";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { delay, http, HttpResponse } from "msw";
import { useLayoutEffect, type ReactNode } from "react";

import { StoryShell } from "../../../.storybook/shell";
import {
  storyCollections,
  storyNotifications,
  storyChannels,
  storyChannelUsers,
  storyDmChannels,
  storyDmMembers,
  storyDmNotifications,
} from "../../../.storybook/fixtures";
import { HOME_VISIBLE_STORAGE_KEY } from "../../lib/homeVisibility";
import { NotificationsScreen } from "./NotificationsScreen";
import { ChannelHeader } from "./ChannelHeader";
import { MessageBody } from "./messages/MessageRow";

// 通知カードの自動既読はフォーカス中だけ動く。Storybook では未読の見た目を
// 確認できるよう、この Story の間だけフォーカスを外す。
function UnreadPreview({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    const original = document.hasFocus.bind(document);
    document.hasFocus = () => false;
    return () => {
      document.hasFocus = original;
    };
  }, []);
  return <>{children}</>;
}

function ForegroundPreview({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    const original = document.hasFocus.bind(document);
    document.hasFocus = () => true;
    window.dispatchEvent(new Event("focus"));
    return () => {
      document.hasFocus = original;
    };
  }, []);
  return <>{children}</>;
}
const withForegroundPreview: Decorator = (Story) => (
  <ForegroundPreview>
    <Story />
  </ForegroundPreview>
);

const withUnreadPreview: Decorator = (Story) => (
  <UnreadPreview>
    <Story />
  </UnreadPreview>
);

// A missing spinner also matches the period before React commits its first render.
// Wait for the actual list and its visible state before asserting loading has ended.
async function readyNotificationsList() {
  const region = await screen.findByRole("region", { name: "通知" });
  const list = await within(region).findByRole("list", { name: "通知" });
  await waitFor(async () => {
    await expect(list).toBeVisible();
    await expect(within(region).queryByRole("status")).not.toBeInTheDocument();
  });
  return list;
}

const meta = {
  title: "Pages/Notifications",
  component: NotificationsScreen,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async () => {
    const region = await screen.findByRole("region", { name: "通知" });
    await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
  }),
  decorators: [
    (Story) => (
      <StoryShell selectedChannelId={null} initialPane="chat">
        <div className={storySurfaces["Pages/Notifications"]}>
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof NotificationsScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  decorators: [withUnreadPreview],
  play: playForImplementation(async () => {
    await readyNotificationsList();
    const region = await screen.findByRole("region", { name: "通知" });
    await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
    await expect(await screen.findByText(/今日のリリースは 18:00/)).toBeVisible();
    const list = screen.getByRole("list", { name: "通知" });
    await expect(list.getBoundingClientRect().width).toBe(region.getBoundingClientRect().width);
    for (const row of Array.from(list.children))
      await expect(row.getBoundingClientRect().width).toBe(list.getBoundingClientRect().width - 32);
    await expect(within(list).getByRole("link", { name: "example.com/docs" })).toHaveAttribute(
      "target",
      "_blank",
    );
  }),
};

export const Empty: Story = {
  parameters: {
    collections: { ...storyCollections, notifications: [] },
  },
};

export const Mobile: Story = {
  play: Default.play,
  globals: { viewport: { value: "mobile" } },
  decorators: [withUnreadPreview],
};

export const DirectMessages: Story = {
  decorators: [withUnreadPreview],
  parameters: {
    collections: {
      ...storyCollections,
      channels: [...storyChannels, ...storyDmChannels],
      channelUsers: [...storyChannelUsers, ...storyDmMembers],
      notifications: storyDmNotifications,
    },
  },
};

export const Dark: Story = { ...Default, globals: { theme: "dark" } };

export const MessageLayoutComparison: Story = {
  decorators: [withUnreadPreview],
  render: () => (
    <div className="grid h-full grid-cols-1 grid-rows-2 md:grid-cols-2 md:grid-rows-1">
      <section aria-label={notificationComparisonLabel}>
        <ChannelHeader
          channel={storyChannels[0]!}
          memberCount={notificationComparisonMemberCount}
        />
        <div className="p-3">
          <MessageBody content={notificationComparisonText} />
        </div>
      </section>
      <NotificationsScreen />
    </div>
  ),
};

export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/notifications/:id/context", async () => {
          await delay("infinite");
          return HttpResponse.json({ message: null, reactions: [] });
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    const region = await screen.findByRole("region", { name: "通知" });
    await expect(await within(region).findByRole("status")).toBeVisible();
    const list = within(region).getByRole("list", {
      hidden: true,
    });
    await expect(list).toHaveAttribute("inert");
    await expect(list).not.toBeVisible();
    await waitFor(() => expect(list.querySelectorAll(":scope > [data-unread]")).toHaveLength(3));
  }),
};
// Both implementations hold the same real context response until their play has
// observed the initial mask. A timer cannot guarantee that observation on Wasm startup.
let releaseNotificationBodies = () => {};
let notificationBodies = Promise.resolve();
export const BodiesReadyTogether: Story = {
  beforeEach: () => {
    notificationBodies = new Promise<void>((resolve) => {
      releaseNotificationBodies = resolve;
    });
    return () => releaseNotificationBodies();
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/notifications/:id/context", async ({ params }) => {
          await notificationBodies;
          return HttpResponse.json({
            message: {
              id: String(params.id),
              user_id: "user-bob",
              content: `本文 ${String(params.id)}`,
            },
            reactions: [],
          });
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    const region = await screen.findByRole("region", { name: "通知" });
    await expect(await within(region).findByRole("status")).toBeVisible();
    await expect(within(region).getByRole("list", { hidden: true })).not.toBeVisible();
    releaseNotificationBodies();
    await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
    await expect(screen.getByRole("list", { name: "通知" })).toBeVisible();
    await expect(screen.getByText("本文 notification-mention")).toBeVisible();
    await expect(screen.getAllByText(/^本文 notification-/)).toHaveLength(4);
  }),
};

export const LoadingOnScroll: Story = {
  decorators: [withUnreadPreview],
  parameters: {
    collections: {
      ...storyCollections,
      notifications: Array.from({ length: 20 }, (_, index) => ({
        ...storyNotifications[0]!,
        id: `scroll-${index}`,
        message_id: `scroll-message-${index}`,
        created_at: new Date(Date.UTC(2026, 0, 2, 9, 0, 20 - index)).toISOString(),
      })),
    },
    msw: {
      handlers: [
        http.get("*/api/notifications/:id/context", async ({ params }) => {
          if (Number(String(params.id).slice("scroll-".length)) >= 10) await delay("infinite");
          return HttpResponse.json({
            message: {
              id: String(params.id),
              user_id: "user-bob",
              content: `本文 ${String(params.id)}`,
            },
            reactions: [],
          });
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    await readyNotificationsList();
    const region = await screen.findByRole("region", { name: "通知" });
    await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
    const list = screen.getByRole("list", { name: "通知" });
    const scrollRoot = list.parentElement!;
    await expect(screen.getByText("本文 scroll-0")).toBeVisible();
    scrollRoot.scrollTop = scrollRoot.scrollHeight;
    const spinner = await within(region).findByRole("status");
    await expect(spinner).toBeVisible();
    await expect(list).toBeVisible();
    await expect(list).not.toHaveAttribute("inert");
    await expect(list).not.toHaveAttribute("aria-hidden");
    await expect(screen.getByText("本文 scroll-0")).toBeInTheDocument();
    await expect(spinner.previousElementSibling).toBe(list);
    await expect(spinner.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scrollRoot.getBoundingClientRect().bottom,
    );
    scrollRoot.scrollTop = 0;
    await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
    await expect(screen.getByText("本文 scroll-0")).toBeVisible();
  }),
};

let apubItems = structuredClone(activityPubNotifications);
const apubHandlers = [
  http.get("*/api/activitypub/notifications", () =>
    HttpResponse.json({
      items: apubItems,
      unread_count: apubItems.filter((item) => !item.is_read).length,
    }),
  ),
  http.post("*/api/activitypub/follows/respond", async ({ request }) => {
    const body = (await request.json()) as { actor: string; activity_id: string; accept: boolean };
    await expect(body.actor).toBe(activityPubNotifications[0].actor_id);
    await expect(body.activity_id).toBe(activityPubNotifications[0].activity_id);
    apubItems = apubItems.map((item) =>
      item.activity_id === body.activity_id ? { ...item, pending: false, is_read: true } : item,
    );
    return HttpResponse.json({ ok: true });
  }),
  http.post("*/api/activitypub/notifications/read", async ({ request }) => {
    const body = (await request.json()) as { id?: string; ids?: string[] };
    apubItems = apubItems.map((item) =>
      (body.ids ? body.ids.includes(item.id) : !body.id || item.id === body.id)
        ? { ...item, is_read: true }
        : item,
    );
    return HttpResponse.json({ ok: true });
  }),
];
export const FollowRequests: Story = {
  decorators: [withUnreadPreview],
  beforeEach: () => {
    apubItems = structuredClone(activityPubNotifications);
  },
  parameters: {
    collections: { ...storyCollections, notifications: [] },
    msw: { handlers: apubHandlers },
  },
};
/**
 * 設定で「ホームを表示」をオフにすると、ActivityPub の通知（フォローリクエストなど）と件数を出さない。
 */
export const HomeHidden: Story = {
  ...FollowRequests,
  tags: ["capture"],
  beforeEach: () => {
    apubItems = structuredClone(activityPubNotifications);
    localStorage.setItem(HOME_VISIBLE_STORAGE_KEY, "false");
  },
  play: playForImplementation(async () => {
    const region = await screen.findByRole("region", { name: "通知" });
    await expect(await within(region).findByText("通知はありません")).toBeVisible();
    await expect(within(region).queryByRole("button", { name: "承認" })).not.toBeInTheDocument();
    await expect(
      within(region).queryByRole("button", { name: "すべて既読にする" }),
    ).not.toBeInTheDocument();
  }),
};
export const ApproveFollow: Story = {
  ...FollowRequests,
  play: playForImplementation(async () => {
    const panel = within(await screen.findByRole("region", { name: "通知" }));
    await userEvent.click(await panel.findByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "承認" })).not.toBeInTheDocument(),
    );
    await expect(apubItems[0].is_read).toBe(true);
    await userEvent.click(panel.getByRole("button", { name: "すべて既読にする" }));
    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "すべて既読にする" })).not.toBeInTheDocument(),
    );
  }),
};
export const RejectFollow: Story = {
  ...FollowRequests,
  play: playForImplementation(async () => {
    const panel = within(await screen.findByRole("region", { name: "通知" }));
    await userEvent.click(await panel.findByRole("button", { name: "拒否" }));
    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "拒否" })).not.toBeInTheDocument(),
    );
    await expect(apubItems[0].pending).toBe(false);
  }),
};

export const ActivityPubMfmReply: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/activitypub/notifications", () =>
          HttpResponse.json({
            items: [
              {
                ...activityPubNotifications[0],
                id: "mfm-reply",
                kind: "reply",
                pending: false,
                content: "**装飾付きの返信** :blobcat:",
                content_emojis: [blobcat],
              },
            ],
            unread_count: 1,
          }),
        ),
      ],
    },
  },
};

export const LocalContentEmoji: Story = {
  decorators: [withUnreadPreview],
  parameters: {
    collections: { ...storyCollections, notifications: [] },
    msw: {
      handlers: [
        http.get("*/api/activitypub/notifications", () =>
          HttpResponse.json({ items: [localEmojiNotification], unread_count: 1 }),
        ),
      ],
    },
  },
};

const mixedLocal = [
  { ...storyNotifications[0]!, created_at: "2026-11-01T12:00:00Z" },
  { ...storyNotifications[2]!, created_at: "2026-11-01T10:00:00Z" },
];
const mixedRemote = [
  {
    ...activityPubNotifications[2]!,
    id: "remote-reaction",
    display_name: "Remote Fox",
    reaction: "🦊",
    created_at: "2026-11-01T11:30:00Z",
  },
  {
    ...activityPubNotifications[2]!,
    id: "remote-reply",
    display_name: "Remote Reply",
    kind: "reply" as const,
    content: "外部から届いた返信",
    created_at: "2026-11-01T11:00:00Z",
  },
  { ...activityPubNotifications[0]!, created_at: "2026-11-01T09:00:00Z" },
];
export const UnifiedTimeline: Story = {
  decorators: [withUnreadPreview],
  parameters: {
    collections: { ...storyCollections, notifications: mixedLocal },
    msw: {
      handlers: [
        http.get("*/api/activitypub/notifications", () =>
          HttpResponse.json({ items: mixedRemote, unread_count: 3 }),
        ),
      ],
    },
  },
};
export const UnifiedTimelineMobile: Story = {
  ...UnifiedTimeline,
  globals: { viewport: { value: "mobile" } },
};

let automaticallyRead: string[] = [];
let autoItems = structuredClone(mixedRemote);
export const UnifiedAutoRead: Story = {
  decorators: [withForegroundPreview],
  beforeEach: () => {
    automaticallyRead = [];
    autoItems = structuredClone(mixedRemote);
  },
  parameters: {
    collections: { ...storyCollections, notifications: mixedLocal },
    msw: {
      handlers: [
        http.patch("*/api/notifications/:id/read", () =>
          HttpResponse.json({ data: { is_read: true }, txid: null }),
        ),
        http.get("*/api/activitypub/notifications", () =>
          HttpResponse.json({
            items: autoItems,
            unread_count: autoItems.filter((row) => !row.is_read).length,
          }),
        ),
        http.post("*/api/activitypub/notifications/read", async ({ request }) => {
          const body = (await request.json()) as { ids?: string[] };
          if (!body.ids?.length) return new HttpResponse(null, { status: 400 });
          automaticallyRead.push(...body.ids);
          autoItems = autoItems.map((item) =>
            body.ids!.includes(item.id) ? { ...item, is_read: true } : item,
          );
          return HttpResponse.json({ ok: true });
        }),
      ],
    },
  },
};
