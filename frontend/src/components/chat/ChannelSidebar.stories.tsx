import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { StoryShell } from "../../../.storybook/shell";
import { ThemeTopicsProvider } from "../../hooks/useThemeTopics";
import {
  createStoryConfig,
  DEFAULT_CURRENT_USER_ID,
  storyChannelUsers,
  storyChannels,
  storyCollections,
  storyMessages,
} from "../../../.storybook/fixtures";
import { clearChannelSnapshotCaches } from "../../lib/offline/channelSnapshot";
import { ChannelSidebar } from "./ChannelSidebar";
import { themeTopicFolderStorageKey } from "./themeTopicFolders";

const meta = {
  title: "Features/Channels/Sidebar",
  // 前の Story が残した起動シェルの控えを、読み込み中の表示に混ぜない。
  beforeEach: () => {
    clearChannelSnapshotCaches();
  },
  component: ChannelSidebar,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  argTypes: {
    loading: { control: "boolean" },
    error: { control: "boolean" },
  },
  args: {
    channels: storyChannels,
    loading: false,
    error: false,
  },
  decorators: [
    (Story, { parameters }) => (
      <StoryShell selectedChannelId={parameters.selectedChannelId}>
        <div className="flex h-[640px] bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof ChannelSidebar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const themedChannels = [
  { ...storyChannels[1], channel_name: "design-research", is_private: true },
  { ...storyChannels[2], channel_name: "design-system", is_private: false },
  { ...storyChannels[0], id: "private-unjoined", channel_name: "design-private", is_private: true },
  { ...storyChannels[1], id: "unread-normal", channel_name: "platform" },
];
const unreadProjectChannel = {
  ...storyChannels[0],
  id: "design-project",
  channel_name: "design-project",
};
const readArchiveChannel = {
  ...storyChannels[0],
  id: "design-archive",
  channel_name: "design-archive",
};
const themeFolderName = "デザイン・リサーチとデザインシステムの作業共有";
const themeFolderUnreadName = `${themeFolderName} · 未読`;
const threadRoot = storyMessages.find((message) => message.id === "message-thread-root")!;
const threadEntry = {
  id: threadRoot.id,
  channel_id: threadRoot.channel_id,
  content: threadRoot.content,
  thread_archive_at: null as string | null,
  reply_count: storyMessages.filter((message) => message.parent_id === threadRoot.id).length,
};

export const ThemeFolders: Story = {
  beforeEach: () => {
    const key = themeTopicFolderStorageKey(
      createStoryConfig().apiBaseUrl,
      DEFAULT_CURRENT_USER_ID,
      "design-",
    );
    const previous = localStorage.getItem(key);
    localStorage.removeItem(key);
    return () => {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    };
  },
  args: { channels: [storyChannels[0], ...themedChannels] },
  decorators: [
    (Story) => (
      <ThemeTopicsProvider>
        <Story />
      </ThemeTopicsProvider>
    ),
  ],
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      channelUsers: [
        ...storyChannelUsers,
        { channel_id: "unread-normal", user_id: DEFAULT_CURRENT_USER_ID, joined_at: "2026-01-01" },
      ],
    },
    msw: {
      handlers: [
        http.get("*/api/workspace/theme-topics", () =>
          HttpResponse.json({
            topics: [{ prefix: "design-", name: themeFolderName }],
          }),
        ),
        http.get("*/api/threads", () =>
          HttpResponse.json({
            items: [{ ...threadEntry, channel_id: themedChannels[0].id }],
            next_cursor: null,
          }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const folder = await canvas.findByRole("button", { name: themeFolderName });
    const channel = canvas.getByRole("link", { name: "design-research" });
    const lastChannel = canvas.getByRole("link", { name: "design-system" });
    const thread = await canvas.findByRole("link", { name: /リリースノートの下書き/ });
    const general = canvas.getByRole("link", { name: "general" });
    const regular = canvas.getByRole("link", { name: "platform" });
    const folderIcon = folder.querySelector(".lucide-folder")!;
    const connector = canvasElement.querySelector('[data-slot="theme-topic-connector"]')!;
    const normalSection = canvas.getByRole("button", { name: /^チャンネル$/ });
    const expectChannelRowSize = async () => {
      await expect(folder.getBoundingClientRect().height).toBe(
        general.getBoundingClientRect().height,
      );
      await expect(getComputedStyle(folder).fontSize).toBe(getComputedStyle(general).fontSize);
    };
    await expect(channel).toHaveAttribute("href", "/channels/channel-design");
    await expect(folder.querySelector(".lucide-chevron-right")).not.toBeInTheDocument();
    await expect(normalSection.querySelector(".lucide-chevron-right")).toBeVisible();
    const iconBounds = folderIcon.getBoundingClientRect();
    const connectorBounds = connector.getBoundingClientRect();
    await expect(iconBounds.left).toBe(general.querySelector("svg")!.getBoundingClientRect().left);
    await expect(canvas.getByText(themeFolderName).getBoundingClientRect().left).toBe(
      canvas.getByText("platform").getBoundingClientRect().left,
    );
    await expect(getComputedStyle(folder).fontWeight).toBe(getComputedStyle(regular).fontWeight);
    await expect(getComputedStyle(folder).color).toBe(getComputedStyle(regular).color);
    await expect(connectorBounds.left).toBe(iconBounds.left + iconBounds.width / 2);
    const childIcon = channel.querySelector("svg")!.getBoundingClientRect();
    await expect(childIcon.left - iconBounds.left).toBeCloseTo(iconBounds.width * 1.5);
    await expect(childIcon.left - connectorBounds.right).toBeCloseTo(iconBounds.width / 4);
    await expect(
      connectorBounds.top + parseFloat(getComputedStyle(connector, "::before").top),
    ).toBe(iconBounds.bottom);
    await expect(lastChannel).toBeVisible();
    await expect(thread.getBoundingClientRect().top).toBeLessThan(
      lastChannel.getBoundingClientRect().top,
    );
    await expectChannelRowSize();
    await userEvent.click(folder);
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await expect(folder.querySelector(".lucide-chevron-right")).not.toBeInTheDocument();
    await expect(connector).not.toBeInTheDocument();
    await expect(channel).not.toBeInTheDocument();
    await expect(lastChannel).not.toBeInTheDocument();
    await expect(thread).not.toBeInTheDocument();
    await expect(general).toBeVisible();
    await expectChannelRowSize();
    await expect(canvas.queryByRole("link", { name: "design-private" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("link", { name: "design-research" })).toBeVisible();
  }),
};

export const UnreadThemeFolders: Story = {
  beforeEach: ThemeFolders.beforeEach,
  args: { channels: [...ThemeFolders.args!.channels!, unreadProjectChannel, readArchiveChannel] },
  decorators: ThemeFolders.decorators,
  parameters: {
    ...ThemeFolders.parameters,
    collections: {
      ...ThemeFolders.parameters!.collections,
      channelUsers: [
        ...ThemeFolders.parameters!.collections.channelUsers,
        ...[unreadProjectChannel, readArchiveChannel].map(({ id }) => ({
          channel_id: id,
          user_id: DEFAULT_CURRENT_USER_ID,
          joined_at: "2026-01-01",
        })),
      ],
    },
    msw: {
      handlers: [
        ...ThemeFolders.parameters!.msw.handlers,
        http.get("*/api/channel-read-states", () =>
          HttpResponse.json(
            [themedChannels[0].id, unreadProjectChannel.id, "unread-normal"].map((channel_id) => ({
              channel_id,
              last_read_at: null,
              has_unread: true,
            })),
          ),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const folder = await canvas.findByRole("button", { name: themeFolderUnreadName });
    const unread = canvas.getByRole("link", { name: /platform.*未読/ });
    const child = canvas.getByRole("link", { name: /design-research.*未読/ });
    const lastChild = canvas.getByRole("link", { name: /design-project.*未読/ });
    const read = canvas.getByRole("link", { name: "design-system" });
    const archive = canvas.getByRole("link", { name: "design-archive" });
    const thread = await canvas.findByRole("link", { name: /リリースノートの下書き/ });
    const childBounds = child.getBoundingClientRect();
    const expectUnreadStyle = async () => {
      await expect(getComputedStyle(folder).fontWeight).toBe(getComputedStyle(unread).fontWeight);
      await waitFor(() =>
        expect(getComputedStyle(folder).color).toBe(getComputedStyle(unread).color),
      );
      await expect(getComputedStyle(folder).fontWeight).not.toBe(getComputedStyle(read).fontWeight);
    };
    await expectUnreadStyle();
    folder.focus();
    await userEvent.keyboard(" ");
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await expect(read).not.toBeInTheDocument();
    await expect(archive).not.toBeInTheDocument();
    await expect(child).toBeVisible();
    await expect(lastChild).toBeVisible();
    await expect(thread).toBeVisible();
    await expect(child.querySelector(".lucide-lock")).toBeVisible();
    await expect(child.getBoundingClientRect().left).toBe(childBounds.left);
    await expect(child.getBoundingClientRect().height).toBe(childBounds.height);
    const connectors = canvasElement.querySelectorAll('[data-slot="theme-topic-connector"]');
    await expect(connectors).toHaveLength(2);
    const lastConnector = connectors[1];
    const lastBounds = lastConnector.getBoundingClientRect();
    const lastChildBounds = lastChild.getBoundingClientRect();
    await expect(lastBounds.top).toBe(lastChildBounds.top);
    await expect(lastBounds.height).toBe(lastChildBounds.height);
    await expect(parseFloat(getComputedStyle(lastConnector, "::before").bottom)).toBe(
      lastChildBounds.height / 2,
    );
    await expect(
      child.compareDocumentPosition(lastChild) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await expectUnreadStyle();
    await userEvent.tab();
    await expect(child).toHaveFocus();
    await userEvent.tab();
    await expect(thread).toHaveFocus();
    await userEvent.tab();
    await expect(lastChild).toHaveFocus();
    await expect(
      canvas.queryByRole("button", { name: /のチャンネル操作/ }),
    ).not.toBeInTheDocument();
    folder.focus();
    await userEvent.keyboard("{Enter}");
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByRole("link", { name: "design-system" })).toBeVisible();
    await expect(canvas.getByRole("link", { name: "design-archive" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    folder.blur();
  }),
};

export const MobileThemeFolders: Story = {
  ...UnreadThemeFolders,
  globals: { viewport: { value: "mobile" } },
};

export const SelectedThemeFolder: Story = {
  ...UnreadThemeFolders,
  parameters: { ...UnreadThemeFolders.parameters, selectedChannelId: themedChannels[1].id },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const folder = await canvas.findByRole("button", { name: themeFolderUnreadName });
    const region = canvas.getByRole("region", { name: themeFolderUnreadName });
    const selected = within(region).getByRole("link", { name: "design-system" });
    const selectedBounds = selected.getBoundingClientRect();
    await userEvent.click(folder);
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await expect(selected).toBeVisible();
    await expect(selected).toHaveAttribute("aria-current", "page");
    await expect(selected.getBoundingClientRect().left).toBe(selectedBounds.left);
    await expect(
      within(region)
        .getAllByRole("link", { name: /^design-/ })
        .map((link) => link.textContent),
    ).toEqual(["design-research", "design-system", "design-project"]);
    await expect(region.querySelectorAll('[data-slot="theme-topic-connector"]')).toHaveLength(3);
    folder.blur();
  }),
};

export const Empty: Story = {
  args: {
    channels: [],
  },
};

export const Loading: Story = {
  args: {
    loading: true,
  },
};

export const LoadError: Story = {
  args: {
    error: true,
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    channels: storyChannels,
  },
};

export const UnreadAndArchived: Story = {
  args: {
    channels: storyChannels,
  },
  parameters: {
    collections: {
      ...storyCollections,
      channelUsers: [
        ...storyChannelUsers,
        {
          user_id: "user-alice",
          channel_id: "channel-archive",
          joined_at: "2026-01-01 00:00:00.000",
        },
      ],
    },
    msw: {
      handlers: [
        http.get("*/api/channel-read-states", () =>
          HttpResponse.json([
            {
              channel_id: "00000000-0000-4000-8000-000000000001",
              last_read_at: null,
              has_unread: true,
            },
            { channel_id: "channel-design", last_read_at: null, has_unread: true },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findAllByRole("img", { name: "未読メッセージあり" })).toHaveLength(2);
    // アーカイブ済みは参加済みでもサイドバーに出さない（「チャンネルを探す」から開く）。
    await expect(screen.queryByRole("img", { name: "アーカイブ済み" })).not.toBeInTheDocument();
    await expect(screen.queryByRole("link", { name: /old-announcements/ })).not.toBeInTheDocument();
  }),
};

export const Threads: Story = {
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        http.get("*/api/threads", () =>
          HttpResponse.json({ items: [threadEntry], next_cursor: null }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("link", { name: /リリースノートの下書き/ })).toBeVisible();
  }),
};

export const EmptyThreadTitle: Story = {
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      messages: storyMessages.map((message) =>
        message.id === threadRoot.id ? { ...message, content: "" } : message,
      ),
    },
    msw: {
      handlers: [
        http.get("*/api/threads", () =>
          HttpResponse.json({ items: [{ ...threadEntry, content: "" }], next_cursor: null }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("link", { name: /無題のスレッド/ })).toBeVisible();
  }),
};

export const MobileThreads: Story = { ...Threads, globals: { viewport: { value: "mobile" } } };

const dm = {
  ...storyChannels[0],
  id: "dm-sidebar",
  channel_name: "dm:user-alice:user-bob",
  is_dm: true,
};
export const Sections: Story = {
  args: { channels: [...storyChannels, dm] },
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      channels: [...storyChannels, dm],
      channelUsers: [
        ...storyChannelUsers,
        { channel_id: dm.id, user_id: "user-alice", joined_at: dm.created_at },
        { channel_id: dm.id, user_id: "user-bob", joined_at: dm.created_at },
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const regular = await canvas.findByRole("button", { name: "チャンネル" });
    const direct = await canvas.findByRole("button", { name: "ダイレクトメッセージ" });
    const regularLink = await canvas.findByRole("link", { name: "general" });
    const directLink = await canvas.findByRole("link", { name: "Bob" });
    await expect(regularLink.getBoundingClientRect().height).toBe(
      directLink.getBoundingClientRect().height,
    );
    await userEvent.click(regular);
    await expect(regular).toHaveAttribute("aria-expanded", "false");
    await expect(regularLink).not.toBeVisible();
    await expect(directLink).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect(regularLink).toBeVisible();
    await userEvent.click(direct);
    await expect(directLink).not.toBeVisible();
    await expect(regularLink).toBeVisible();
    await userEvent.click(direct);
    await expect(directLink).toBeVisible();
  }),
};
export const MobileSections: Story = { ...Sections, globals: { viewport: { value: "mobile" } } };

const nsfw = {
  ...storyChannels[1],
  id: "channel-nsfw",
  channel_name: "nsfw",
  is_nsfw: true,
};

const pinnedAt = "2026-01-03 09:00:00.000";
const pinnedRows = [
  {
    user_id: "user-alice",
    channel_id: "channel-design",
    position: 0,
    created_at: pinnedAt,
    updated_at: pinnedAt,
  },
  {
    user_id: "user-alice",
    channel_id: dm.id,
    position: 1,
    created_at: pinnedAt,
    updated_at: pinnedAt,
  },
  {
    user_id: "user-alice",
    channel_id: nsfw.id,
    position: 2,
    created_at: pinnedAt,
    updated_at: pinnedAt,
  },
  // アーカイブ中のピンはサーバーに残るが、サイドバーには出さない。
  {
    user_id: "user-alice",
    channel_id: "channel-archive",
    position: 3,
    created_at: pinnedAt,
    updated_at: pinnedAt,
  },
];

const pinnedCollections = {
  ...storyCollections,
  channels: [...storyChannels, dm, nsfw],
  channelUsers: [
    ...storyChannelUsers,
    { channel_id: dm.id, user_id: "user-alice", joined_at: dm.created_at },
    { channel_id: dm.id, user_id: "user-bob", joined_at: dm.created_at },
    { channel_id: nsfw.id, user_id: "user-alice", joined_at: nsfw.created_at },
  ],
  userPinnedChannels: pinnedRows,
};

const pinnedApi = http.get("*/api/channel-pins", () =>
  HttpResponse.json({ pins: pinnedRows, version: 3 }),
);

const pinnedReorderRequests: unknown[] = [];
const pinnedReorderApi = http.patch("*/api/channel-pins/order", async ({ request }) => {
  pinnedReorderRequests.push(await request.json());
  return HttpResponse.json({
    data: {
      version: 4,
      pins: [
        { ...pinnedRows[1], position: 0 },
        { ...pinnedRows[0], position: 1 },
        { ...pinnedRows[2], position: 2 },
        { ...pinnedRows[3], position: 3 },
      ],
    },
    txid: "12",
  });
});

export const Pinned: Story = {
  args: { channels: [...storyChannels, dm, nsfw] },
  parameters: {
    // メニューを開くと Base UI のフォーカスガードが aria-hidden で focusable になる。
    // メニュー操作自体は play で確認し、静的な a11y は対象外にする。
    a11y: { test: "todo" },
    collections: pinnedCollections,
    msw: { handlers: [pinnedApi, pinnedReorderApi] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    pinnedReorderRequests.length = 0;
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "ピン留め" })).toBeVisible();
    const section = await canvas.findByRole("region", { name: "ピン留め" });
    const pinned = within(section);
    // ピン留めの節では、通常チャンネルと DM が保存した順に並ぶ。
    await expect(pinned.getByRole("link", { name: "design" })).toBeVisible();
    await expect(pinned.getByRole("link", { name: "Bob" })).toBeVisible();
    await expect(pinned.getByRole("link", { name: /nsfw/ })).toBeVisible();
    await expect(pinned.getAllByText("NSFW")).toHaveLength(1);
    const initialLinks = pinned.getAllByRole("link");
    await expect(initialLinks).toHaveLength(3);
    // 保存した順（design → Bob）で、通常の一覧や並び順の既定値に引きずられない。
    await expect(initialLinks[0]).toHaveTextContent("design");
    await expect(initialLinks[1]).toHaveTextContent("Bob");
    // アーカイブ中のピンは表示しない。
    await expect(canvas.queryAllByRole("link", { name: "old-announcements" })).toHaveLength(0);

    // 行メニューの「下へ移動」で PATCH が呼ばれ、返った並びを表示する。
    const link = pinned.getByRole("link", { name: "design" });
    link.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await screen.findByRole("menuitem", { name: "下へ移動" }));
    await waitFor(() => expect(pinnedReorderRequests).toHaveLength(1));
    await expect(pinnedReorderRequests[0]).toMatchObject({
      channel_ids: [dm.id, "channel-design", nsfw.id],
    });
    await waitFor(async () => {
      const links = pinned.getAllByRole("link");
      await expect(links[0]).toHaveTextContent("Bob");
      await expect(links[1]).toHaveTextContent("design");
    });
  }),
};

export const MobilePinned: Story = {
  ...Pinned,
  globals: { viewport: { value: "mobile" } },
};

export const PinnedLoading: Story = {
  args: { channels: [...storyChannels, dm, nsfw], loading: true },
  parameters: {
    a11y: { test: "error" },
    collections: pinnedCollections,
    msw: { handlers: [pinnedApi] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("region", { name: "ピン留め" })).not.toBeInTheDocument();
    await expect(canvas.queryAllByRole("link")).toHaveLength(0);
    await expect(canvasElement.querySelector('[data-slot="skeleton"]')).toBeInTheDocument();
  }),
};

// スレッドのあるチャンネルをピン留めすると、ピン留めの行の下にも同じスレッドのツリーを出す
// （通常のチャンネル一覧の行のツリーはそのまま残る）。DM にはツリーを出さない。
export const PinnedThreads: Story = {
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      userPinnedChannels: [
        {
          user_id: "user-alice",
          channel_id: threadRoot.channel_id,
          position: 0,
          created_at: pinnedAt,
          updated_at: pinnedAt,
        },
      ],
    },
    msw: {
      handlers: [
        http.get("*/api/channel-pins", () =>
          HttpResponse.json({
            pins: [
              {
                user_id: "user-alice",
                channel_id: threadRoot.channel_id,
                position: 0,
                created_at: pinnedAt,
                updated_at: pinnedAt,
              },
            ],
            version: 1,
          }),
        ),
        http.get("*/api/threads", () =>
          HttpResponse.json({ items: [threadEntry], next_cursor: null }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const section = await canvas.findByRole("region", { name: "ピン留め" });
    await expect(
      await within(section).findByRole("link", { name: /リリースノートの下書き/ }),
    ).toBeVisible();
    // 通常のチャンネル一覧にも、同じスレッドが残る。
    await expect(
      await canvas.findAllByRole("link", { name: /リリースノートの下書き/ }),
    ).toHaveLength(2);
  }),
};

export const PinnedReorderError: Story = {
  args: { channels: [...storyChannels, dm] },
  parameters: {
    a11y: { test: "error" },
    collections: pinnedCollections,
    msw: {
      handlers: [
        http.get("*/api/channel-pins", () =>
          HttpResponse.json({ error: "server error" }, { status: 500 }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("alert")).toBeVisible();
    // 取得に失敗しても、Electric の行があればピンは表示する。
    await expect((await canvas.findAllByRole("link", { name: "design" })).length).toBeGreaterThan(
      0,
    );
  }),
};

export const SelectedArchivedThread: Story = {
  decorators: [
    (Story) => (
      <StoryShell selectedChannelId={threadRoot.channel_id} initialThreadRootId={threadRoot.id}>
        <Story />
      </StoryShell>
    ),
  ],
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      messages: storyMessages.map((message) =>
        message.id === threadRoot.id
          ? { ...message, thread_archive_at: "2020-01-01T00:00:00Z" }
          : message,
      ),
    },
    msw: {
      handlers: [
        http.get("*/api/threads", () => HttpResponse.json({ items: [], next_cursor: null })),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("link", { name: "general" })).toBeVisible();
    await expect(
      screen.queryByRole("link", { name: /リリースノートの下書き/ }),
    ).not.toBeInTheDocument();
    await expect(
      screen.queryByRole("button", { name: /アーカイブ済みスレッド/ }),
    ).not.toBeInTheDocument();
    await expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  }),
};

export const SelectedPostWithoutReplies: Story = {
  decorators: SelectedArchivedThread.decorators,
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      messages: storyMessages
        .filter((message) => message.parent_id !== threadRoot.id)
        .map((message) =>
          message.id === threadRoot.id
            ? {
                ...message,
                thread_archive_at: null,
                display_data: { ...message.display_data, reply_count: 0 },
              }
            : message,
        ),
    },
    msw: {
      handlers: [
        http.get("*/api/threads", () => HttpResponse.json({ items: [], next_cursor: null })),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("link", { name: "general" })).toBeVisible();
    await expect(
      screen.queryByRole("link", { name: /リリースノートの下書き/ }),
    ).not.toBeInTheDocument();
  }),
};
