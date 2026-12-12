import { storyCollections } from "../../../.storybook/fixtures";
import { avatarUsers, userAvatarHandler, userAvatarUrl } from "../../../.storybook/avatar-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, within, waitFor } from "storybook/test";
import { http, HttpResponse } from "msw";

import { StoryShell } from "../../../.storybook/shell";
import { setAppUpdateAvailable } from "../../lib/pwa/update-available";
import { LeftRail } from "./LeftRail";

const meta = {
  title: "Features/Navigation/Rail",
  component: LeftRail,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="flex h-[640px] bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof LeftRail>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const toggle = within(canvasElement).queryByRole("button", {
      name: "Compose版を使う（実験・開発中）",
    });
    await expect(toggle).not.toBeInTheDocument();
  }),
};

export const Mobile: Story = {
  ...Default,
  globals: { viewport: { value: "mobile" } },
};

export const UserAvatar: Story = {
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: { handlers: [userAvatarHandler] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await waitFor(async () => {
      const image = canvasElement.querySelector<HTMLImageElement>(`img[src="${userAvatarUrl}"]`);
      await expect(image?.naturalWidth).toBeGreaterThan(0);
    });
  }),
};

export const ProfileWithoutUserRow: Story = {
  parameters: {
    collections: { ...storyCollections, users: [], channelUsers: [] },
    msw: {
      handlers: [
        http.get("*/api/users/me", () =>
          HttpResponse.json({ ...avatarUsers.find((user) => user.id === "user-alice")! }),
        ),
        userAvatarHandler,
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await waitFor(async () => {
      const image = canvasElement.querySelector<HTMLImageElement>(`img[src="${userAvatarUrl}"]`);
      await expect(image?.naturalWidth).toBeGreaterThan(0);
      await expect(image?.closest('[title="Alice"]')).not.toBeNull();
    });
  }),
};

export const ProfileUnavailable: Story = {
  parameters: {
    collections: { ...storyCollections, users: [], channelUsers: [] },
    msw: { handlers: [http.get("*/api/users/me", () => HttpResponse.json(null, { status: 503 }))] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const avatar = canvasElement.querySelector('[data-slot="avatar"]');
    await expect(avatar).toHaveAttribute("title", "user-alice");
    await expect(avatar?.querySelector('[data-slot="avatar-fallback"] svg')).toBeVisible();
  }),
};

export const AboutZoo: Story = {
  beforeEach: () => {
    document.documentElement.dataset.zooBuildSha = "0123456789abcdef0123456789abcdef01234567";
    return () => {
      delete document.documentElement.dataset.zooBuildSha;
    };
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Zooについて" });
    await userEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Zooについて" });
    await waitFor(async () => {
      await expect(
        within(dialog).getByText("バージョン: 0123456789ab", { exact: true }),
      ).toBeVisible();
    });

    await userEvent.keyboard("{Escape}");
    await waitFor(async () => {
      await expect(screen.queryByRole("dialog", { name: "Zooについて" })).not.toBeInTheDocument();
      await expect(trigger).toHaveFocus();
    });

    await userEvent.keyboard("{Enter}");
    await waitFor(async () => {
      await expect(screen.getByRole("dialog", { name: "Zooについて" })).toBeVisible();
    });
  }),
};

export const AboutZooUnknownVersion: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Zooについて" });
    await userEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Zooについて" });
    await waitFor(async () => {
      await expect(within(dialog).getByText("バージョン: 不明", { exact: true })).toBeVisible();
    });
  }),
};

export const UpdateAvailable: Story = {
  beforeEach: () => {
    setAppUpdateAvailable(true);
    return () => setAppUpdateAvailable(false);
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const update = within(canvasElement).getByRole("button", {
      name: "新しい版の画面があります - 再読み込み",
    });
    await expect(update).toBeVisible();
    // 下側のグループで、設定リンクの上に並ぶ (ツアーのあるアプリ内ではツアーの上)。
    const settings = within(canvasElement).getByRole("link", { name: "Zoo設定" });
    await expect(update.compareDocumentPosition(settings)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  }),
};

export const UpdateAvailableMobile: Story = {
  ...UpdateAvailable,
  globals: { viewport: { value: "mobile" } },
};
