import { activityPubNotifications } from "../../../.storybook/activitypub-fixtures";
import { http, HttpResponse } from "msw";
import { HomeScreen } from "../home/HomeScreen";
import { homeHandlers } from "../../../.storybook/home-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { createI18n } from "../../lib/i18n";
import { isLocale } from "../../lib/i18n/locale";
import { BubbleChatScreen } from "../chat/BubbleChatScreen";
import { bubbleChatHandlers } from "../../../.storybook/bubble-fixtures";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import {
  createStoryConfig,
  DEFAULT_CURRENT_USER_ID,
  storyChannels,
  storyCollections,
  storyNotifications,
} from "../../../.storybook/fixtures";
import {
  clearChannelSnapshotCaches,
  mirrorChannelSnapshot,
  writeChannelSnapshotTopics,
} from "../../lib/offline/channelSnapshot";
import { ChannelScreen } from "../chat/ChannelScreen";
import { NotificationsScreen } from "../chat/NotificationsScreen";
import { WelcomePanel } from "../chat/WelcomePanel";
import { AppShell } from "./AppShell";
import { StartupShell } from "./StartupShell";
import { clearStoredPaneLayout, updateStoredPaneLayout } from "./paneResize";

const meta = {
  title: "Pages/Shell",
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    // 前の Story が残した起動シェルの控えとペイン幅を引き継がない。
    clearChannelSnapshotCaches();
    clearStoredPaneLayout();
  },
  component: AppShell,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  args: {
    children: <WelcomePanel />,
  },
} satisfies Meta<typeof AppShell>;

export default meta;
type Story = StoryObj<typeof meta>;

async function expectAlignedHeaders() {
  const railHeader = screen.getByRole("navigation").querySelector("header")!;
  const mainHeader = screen.getByRole("main").querySelector("header")!;
  await expect(mainHeader.getBoundingClientRect().top).toBe(railHeader.getBoundingClientRect().top);
  await expect(mainHeader.getBoundingClientRect().bottom).toBe(
    railHeader.getBoundingClientRect().bottom,
  );
}

export const Startup: Story = {
  render: () => <StartupShell />,
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ globals }) => {
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    const nav = screen.getByRole("navigation");
    await expect(nav.querySelector('a[href="/home"]')).toBeVisible();
    await expect(nav.querySelector('a[href="/"][aria-current="page"]')).toBeVisible();
    await expect(nav.querySelector('a[href="/search"]')).toBeVisible();
    await expect(nav.querySelector('[data-slot="skeleton"]')).not.toBeInTheDocument();
    for (const name of [i18n.t("notifications.title"), i18n.t("catchUp.title")]) {
      const link = within(nav).getByRole("link", { name });
      await expect(link).toHaveAttribute("aria-disabled", "true");
      await expect(link).not.toHaveAttribute("href");
      await expect(link.querySelector("svg")).toBeVisible();
      await expect(link).toHaveTextContent(/^$/);
    }
    const tour = within(nav).getByRole("button", { name: i18n.t("onboarding.replay") });
    await expect(tour).toBeDisabled();
    await expect(tour.querySelector("svg")).toBeVisible();
    const avatar = nav.querySelector('[data-slot="avatar"]');
    await expect(avatar).toBeVisible();
    await expect(avatar).toHaveAttribute("aria-hidden", "true");
    await expect(avatar?.querySelector('[data-slot="avatar-fallback"] svg')).toBeVisible();
  }),
};

export const MobileStartup: Story = {
  ...Startup,
  globals: { viewport: { value: "mobile" } },
};

export const StartupSnapshot: Story = {
  ...Startup,
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: [`/channels/${storyChannels[0]!.id}`] },
  },
  beforeEach: async () => {
    clearChannelSnapshotCaches();
    await mirrorChannelSnapshot(DEFAULT_CURRENT_USER_ID, [
      { channel_id: storyChannels[0]!.id, channel_name: storyChannels[0]!.channel_name },
      { channel_id: storyChannels[1]!.id, channel_name: storyChannels[1]!.channel_name },
    ]);
    writeChannelSnapshotTopics(createStoryConfig().apiBaseUrl, DEFAULT_CURRENT_USER_ID, [
      { prefix: "des", name: "デザイン" },
    ]);
    return () => {
      clearChannelSnapshotCaches();
    };
  },
  play: playForImplementation(async () => {
    const nav = await screen.findByRole("navigation", { name: "チャンネル" });
    const general = await within(nav).findByRole("link", { name: "general" });
    await expect(general).toBeVisible();
    await expect(general).toHaveAttribute("href", `/channels/${storyChannels[0]!.id}`);
    await expect(general).toHaveAttribute("aria-current", "page");
    await expect(within(nav).getByRole("link", { name: "design" })).toBeVisible();
    await expect(within(nav).getByRole("button", { name: "デザイン" })).toBeVisible();
  }),
};

export const MobileStartupSnapshot: Story = {
  ...StartupSnapshot,
  globals: { viewport: { value: "mobile" } },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/"] },
  },
  play: playForImplementation(async () => {
    const nav = await screen.findByRole("navigation", { name: "チャンネル" });
    await expect(await within(nav).findByRole("link", { name: "general" })).toBeVisible();
  }),
};

export const EnglishStartup: Story = {
  ...Startup,
  globals: { locale: "en" },
};

export const Welcome: Story = {
  play: playForImplementation(async () => {
    await expect(await screen.findByLabelText("チャンネル", { selector: "aside" })).toBeVisible();
  }),
};

export const Channel: Story = {
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    router: { initialEntries: ["/channels/00000000-0000-4000-8000-000000000001"] },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/今日のリリースは 18:00/)).toBeInTheDocument();
    await expect(await screen.findByLabelText("チャンネル", { selector: "aside" })).toBeVisible();
    await expectAlignedHeaders();
  }),
};

export const MobileChannel: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    router: { initialEntries: ["/channels/00000000-0000-4000-8000-000000000001"] },
  },
  play: playForImplementation(async () => {
    await screen.findByRole("heading", { name: "general" });
    await expectAlignedHeaders();
  }),
};

export const ChannelWithMembers: Story = {
  ...Channel,
  play: playForImplementation(async (context) => {
    await Channel.play?.(context);
    await userEvent.click(screen.getByRole("button", { name: /^メンバー / }));
    // スレッドのメンバーと同じ、画面中央のダイアログ。右ペインは出さず、チャットの幅も変えない。
    const dialog = await screen.findByRole("dialog", { name: /メンバー/ });
    await waitFor(() => expect(dialog).toBeVisible());
    const box = dialog.getBoundingClientRect();
    const center = document.documentElement.clientWidth / 2;
    await expect(Math.abs(box.left + box.width / 2 - center)).toBeLessThan(1);
    await expect(screen.getByRole("main").getBoundingClientRect().right).toBe(
      document.documentElement.clientWidth,
    );
  }),
};

export const Notifications: Story = {
  args: {
    children: <NotificationsScreen />,
  },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/notifications"] },
  },
  play: playForImplementation(async () => {
    await screen.findByRole("region", { name: "通知" });
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
    const main = screen.getByRole("main").getBoundingClientRect();
    const nav = screen.getByRole("navigation").getBoundingClientRect();
    await expect(main.x).toBe(nav.right);
    await expect(main.right).toBe(document.documentElement.clientWidth);
    await expectAlignedHeaders();
  }),
};

export const NotificationsSingleUnread: Story = {
  args: {
    children: <NotificationsScreen />,
  },
  parameters: {
    router: { initialEntries: ["/notifications"] },
    collections: {
      ...storyCollections,
      notifications: storyNotifications.map((notification, index) => ({
        ...notification,
        is_read: index !== 0,
      })),
    },
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    children: <WelcomePanel />,
  },
};

export const MobileNotifications: Story = {
  ...Notifications,
  globals: { viewport: { value: "mobile" } },
};

export const DarkNotifications: Story = {
  ...Notifications,
  globals: { theme: "dark" },
};

export const BubbleChat: Story = {
  args: { children: <BubbleChatScreen /> },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/bubble"] },
    msw: { handlers: bubbleChatHandlers },
  },
  play: playForImplementation(async () => {
    await expect(
      await screen.findByRole("textbox", { name: "リアルタイムメッセージ入力" }),
    ).toBeVisible();
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
    await expect(screen.getByRole("link", { name: "Bubble Chat" })).toHaveAttribute(
      "data-status",
      "active",
    );
    await expectAlignedHeaders();
  }),
};

export const MobileBubbleChat: Story = {
  ...BubbleChat,
  globals: { viewport: { value: "mobile" } },
};

export const MobileMembers: Story = {
  args: { children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" /> },
  globals: { viewport: { value: "mobile" } },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/channels/00000000-0000-4000-8000-000000000001"] },
  },
  play: playForImplementation(async () => {
    await screen.findByRole("heading", { name: "general" });
    await userEvent.click(screen.getByRole("button", { name: /^メンバー/ }));
    // 狭幅でも全画面に切り替えず、広幅と同じダイアログを重ねる。閉じるとチャンネルに戻る。
    const dialog = await screen.findByRole("dialog", { name: /メンバー/ });
    await waitFor(() => expect(dialog).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await expect(screen.getByRole("heading", { name: "general" })).toBeVisible();
  }),
};

export const Home: Story = {
  args: { children: <HomeScreen /> },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/home"] },
    msw: { handlers: homeHandlers },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/Homeから最初の公開投稿です/)).toBeVisible();
    await expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute(
      "data-status",
      "active",
    );
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
    await expectAlignedHeaders();
    const main = screen.getByRole("main").getBoundingClientRect();
    const rail = screen.getByRole("navigation").getBoundingClientRect();
    await expect(main.x).toBe(rail.right);
    const button = screen.getByRole("button", { name: "投稿を書く" }).getBoundingClientRect();
    await expect(main.bottom - button.bottom).toBeGreaterThanOrEqual(19);
    await expect(main.bottom - button.bottom).toBeLessThanOrEqual(33);
    await expect(main.bottom).toBe(window.innerHeight);
  }),
};
export const MobileHome: Story = { ...Home, globals: { viewport: { value: "mobile" } } };
export const DarkHome: Story = { ...Home, globals: { theme: "dark" } };

export const EmptyHome: Story = {
  ...Home,
  parameters: {
    ...Home.parameters,
    msw: { handlers: [http.get("*/api/home", () => HttpResponse.json([]))] },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText("まだ投稿がありません")).toBeVisible();
    const main = screen.getByRole("main").getBoundingClientRect();
    const button = screen.getByRole("button", { name: "投稿を書く" }).getBoundingClientRect();
    await expect(main.bottom - button.bottom).toBeGreaterThanOrEqual(19);
    await expect(main.bottom - button.bottom).toBeLessThanOrEqual(33);
    await expect(main.bottom).toBe(window.innerHeight);
  }),
};
export const MobileEmptyHome: Story = { ...EmptyHome, globals: { viewport: { value: "mobile" } } };

export const FederatedUnread: Story = {
  ...Home,
  parameters: {
    ...Home.parameters,
    msw: {
      handlers: [
        ...homeHandlers,
        http.get("*/api/activitypub/notifications", () =>
          HttpResponse.json({ items: activityPubNotifications, unread_count: 3 }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("link", { name: "未読通知 6 件" })).toBeVisible();
  }),
};

export const ResizedPanes: Story = {
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    clearChannelSnapshotCaches();
    updateStoredPaneLayout(() => ({ sidebarWidth: 360, threadWidth: 460 }));
  },
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    a11y: { test: "error" },
    router: {
      initialEntries: ["/channels/00000000-0000-4000-8000-000000000001?thread=message-thread-root"],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/今日のリリースは 18:00/)).toBeInTheDocument();
    const sidebarHandle = await screen.findByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    const threadHandle = await screen.findByRole("separator", { name: "スレッドの幅を調整" });
    await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "360");
    await expect(threadHandle).toHaveAttribute("aria-valuenow", "460");

    // キーボード操作でサイドバーを拡大、スレッドを拡大し、ダブルクリックで元に戻せることを確認。
    sidebarHandle.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "376");
    await userEvent.keyboard("{ArrowLeft}");
    await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "360");

    threadHandle.focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect(threadHandle).toHaveAttribute("aria-valuenow", "476");
    await userEvent.keyboard("{ArrowRight}");
    await expect(threadHandle).toHaveAttribute("aria-valuenow", "460");
    await expectAlignedHeaders();
  }),
};

export const DarkResizedPanes: Story = {
  ...ResizedPanes,
  globals: { theme: "dark" },
};

export const SidebarCollapsed: Story = {
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    clearChannelSnapshotCaches();
    updateStoredPaneLayout(() => ({ sidebarWidth: 288, sidebarCollapsed: true }));
  },
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    a11y: { test: "error" },
    router: {
      initialEntries: ["/channels/00000000-0000-4000-8000-000000000001?thread=message-thread-root"],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/今日のリリースは 18:00/)).toBeInTheDocument();
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
    const expandButton = screen.getByRole("button", { name: "チャンネル一覧を表示" });
    await expect(expandButton).toBeVisible();
    await expect(expandButton).toHaveAttribute("aria-expanded", "false");
    const sidebarHandle = screen.getByRole("separator", { name: "チャンネル一覧の幅を調整" });
    await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "0");
    await expectAlignedHeaders();
  }),
};

export const SidebarCollapsedWelcome: Story = {
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    clearChannelSnapshotCaches();
    updateStoredPaneLayout(() => ({ sidebarCollapsed: true }));
  },
  args: {
    children: <WelcomePanel />,
  },
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/"] },
  },
  play: playForImplementation(async () => {
    const expandButton = await screen.findByRole("button", { name: "チャンネル一覧を表示" });
    await expect(expandButton).toBeVisible();
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
  }),
};

export const NarrowDesktopWithThread: Story = {
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    clearChannelSnapshotCaches();
    // 広い画面で大きく設定した幅でも、狭いデスクトップ幅（820px）ではメイン列を潰さず自動クランプする。
    updateStoredPaneLayout(() => ({ sidebarWidth: 420, threadWidth: 500 }));
  },
  globals: { viewport: { value: "narrow" } },
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    a11y: { test: "error" },
    router: {
      initialEntries: ["/channels/00000000-0000-4000-8000-000000000001?thread=message-thread-root"],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/今日のリリースは 18:00/)).toBeInTheDocument();
    const sidebarHandle = await screen.findByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await waitFor(async () => {
      const value = Number(sidebarHandle.getAttribute("aria-valuenow"));
      await expect(value).toBeLessThanOrEqual(240);
    });
    // コンテナ幅が 600px 未満になるため、スレッド側のリサイズハンドルは自動で無効（非表示）になる。
    await waitFor(async () => {
      await expect(
        screen.queryByRole("separator", { name: "スレッドの幅を調整" }),
      ).not.toBeInTheDocument();
    });
  }),
};

export const MobileChannelWithThread: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    children: <ChannelScreen channelId="00000000-0000-4000-8000-000000000001" />,
  },
  parameters: {
    a11y: { test: "error" },
    router: {
      initialEntries: ["/channels/00000000-0000-4000-8000-000000000001?thread=message-thread-root"],
    },
  },
  play: playForImplementation(async () => {
    await screen.findByRole("dialog", { name: "スレッド" });
    await expect(
      screen.queryByRole("separator", { name: "チャンネル一覧の幅を調整" }),
    ).not.toBeInTheDocument();
    await expect(
      screen.queryByRole("separator", { name: "スレッドの幅を調整" }),
    ).not.toBeInTheDocument();
  }),
};
