import { avatarUsers, userAvatarHandler } from "../../../.storybook/avatar-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";
import { StoryShell } from "../../../.storybook/shell";
import { storyChannels, storyCollections, storyUsers } from "../../../.storybook/fixtures";
import { CreateDmDialog } from "./CreateDmDialog";
const meta = {
  title: "Features/DMs/Create",
  component: CreateDmDialog,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <StoryShell>
        <Story />
      </StoryShell>
    ),
  ],
  args: { open: true, onOpenChange: fn() },
} satisfies Meta<typeof CreateDmDialog>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Selected: Story = {
  play: playForImplementation(async () => {
    const search = await screen.findByRole("combobox");
    await userEvent.type(search, "Bob");
    await userEvent.click(await screen.findByRole("option", { name: /Bob/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Bob.*削除|Bob.*外す/ })).toBeVisible(),
    );
  }),
};
/** 自分（メモ）は単独でだけ選べる。選ぶとほかの候補は出ない。 */
export const SelfNotes: Story = {
  play: playForImplementation(async () => {
    const search = await screen.findByRole("combobox");
    await userEvent.type(search, "Alice");
    await userEvent.click(await screen.findByRole("option", { name: /Alice（自分）/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Alice.*削除|Alice.*外す/ })).toBeVisible(),
    );
    await expect(screen.queryByRole("option")).not.toBeInTheDocument();
    await expect(await screen.findByText(/ほかの人とは組み合わせられません/)).toBeVisible();
    await expect(screen.getByRole("combobox")).toBeDisabled();
  }),
};
export const SearchEmpty: Story = {
  play: playForImplementation(async () => {
    await userEvent.type(await screen.findByRole("combobox"), "no-such-user");
    await expect(screen.queryByRole("option")).not.toBeInTheDocument();
  }),
};
export const Empty: Story = { parameters: { collections: { ...storyCollections, users: [] } } };
export const Mobile: Story = { globals: { viewport: { value: "mobile" } } };

export const UserAvatar: Story = {
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: { handlers: [userAvatarHandler] },
  },
  play: playForImplementation(async () => {
    await userEvent.type(await screen.findByRole("combobox"), "Bob");
    await waitFor(async () => {
      const image = screen.getByRole("option", { name: /Bob/ }).querySelector("img");
      await expect(image?.naturalWidth).toBeGreaterThan(0);
      await expect(image).toHaveAttribute("src", avatarUsers[1].avatar_url);
    });
    await userEvent.click(await screen.findByRole("option", { name: /Bob/ }));
    const selected = await screen.findByRole("button", { name: /Bob.*削除|Bob.*外す/ });
    await expect(selected.querySelector("img")).toHaveAttribute("src", avatarUsers[1].avatar_url);
    await waitFor(
      async () => await expect(selected.querySelector("img")?.naturalWidth).toBeGreaterThan(0),
    );
  }),
};
export const Encrypted: Story = {
  play: playForImplementation(async () => {
    const checkbox = await screen.findByRole("checkbox", { name: "エンドツーエンドで暗号化する" });
    await userEvent.click(checkbox);
    await expect(checkbox).toBeChecked();
  }),
};

/** 承認済みで DM を受け付ける App の Bot は宛先にでき、暗号化すると宛先から外れる。DM を受け付けない Bot は出ない。 */
export const BotCandidate: Story = {
  parameters: {
    collections: {
      ...storyCollections,
      users: [
        ...storyUsers,
        {
          id: "user-zoobot",
          user_name: "zoobot",
          display_name: "Zoo Bot",
          is_bot: true,
          bot_dm_enabled: true,
          created_at: "2026-12-01T00:00:00",
          updated_at: null,
        },
        {
          id: "user-zoo-webhook",
          user_name: "zoo_webhook",
          display_name: "Zoo Webhook",
          is_bot: true,
          bot_dm_enabled: false,
          created_at: "2026-12-01T00:00:00",
          updated_at: null,
        },
      ],
    },
  },
  play: playForImplementation(async () => {
    const search = await screen.findByRole("combobox");
    await userEvent.type(search, "zoo");
    const option = await screen.findByRole("option", { name: /Zoo Bot/ });
    await expect(screen.queryByRole("option", { name: /Zoo Webhook/ })).not.toBeInTheDocument();
    await userEvent.click(option);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Zoo Bot.*削除|Zoo Bot.*外す/ })).toBeVisible(),
    );
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "エンドツーエンドで暗号化する" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Zoo Bot.*削除|Zoo Bot.*外す/ }),
      ).not.toBeInTheDocument(),
    );
    await userEvent.type(search, "zoo");
    await expect(screen.queryByRole("option", { name: /Zoo Bot/ })).not.toBeInTheDocument();
  }),
};

/** 既存の平文 1 対 1 DM がある相手に暗号化 DM を始めようとすると、切替の確認ダイアログを出す。 */
export const ConfirmEncryptExistingDm: Story = {
  parameters: {
    collections: {
      ...storyCollections,
      channels: [
        ...storyChannels,
        {
          ...storyChannels[0],
          id: "dm-alice-bob",
          channel_name: "dm:user-alice:user-bob",
          is_private: true,
          is_dm: true,
          encrypted: false,
        },
      ],
    },
  },
  play: playForImplementation(async () => {
    const search = await screen.findByRole("combobox");
    await userEvent.type(search, "Bob");
    await userEvent.click(await screen.findByRole("option", { name: /Bob/ }));
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "エンドツーエンドで暗号化する" }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "会話を始める" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    await expect(confirmDialog).toHaveTextContent("この DM を暗号化しますか？");
    await expect(confirmDialog).toHaveTextContent("ここから暗号化されています");
    await expect(confirmDialog).toHaveTextContent("暗号化はあとから解除できません");
  }),
};
