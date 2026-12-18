import { avatarUsers, userAvatarHandler } from "../../../.storybook/avatar-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { storyChannels, storyUsers, storyCollections } from "../../../.storybook/fixtures";
import { StoryShell } from "../../../.storybook/shell";
import { DmSection } from "./DmSection";
const dm = { ...storyChannels[0], id: "dm-1", channel_name: "dm:user-alice:user-bob", is_dm: true };
const bobAvatarUrl = avatarUsers[1].avatar_url;
const pinnedAt = "2026-01-03 09:00:00.000";
const pinnedDm = {
  user_id: "user-alice",
  channel_id: dm.id,
  position: 0,
  created_at: pinnedAt,
  updated_at: pinnedAt,
};
const meta = {
  title: "Features/DMs/Sidebar",
  component: DmSection,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="w-72 bg-sidebar">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
  args: {
    channels: [dm],
    memberships: [],
    users: storyUsers,
    currentUserId: "user-alice",
    loading: false,
    error: false,
    usersError: false,
    activeChannelId: null,
    unreadChannelIds: new Set<string>(),
    onCreate: fn(),
    onOpen: fn(),
    onReload: fn(),
  },
} satisfies Meta<typeof DmSection>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Empty: Story = {
  args: { channels: [] },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "ダイレクトメッセージ" });
    await expect(canvas.queryByRole("button", { name: "DMを始める" })).not.toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: "ダイレクトメッセージ" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(canvas.getAllByRole("button")).toHaveLength(2);
  }),
};
/** まだ作っていない自分自身との DM（メモ用）。常に出し、開くと作る。 */
export const SelfNotes: Story = {
  args: { onOpenSelf: fn() },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const row = await canvas.findByRole("button", { name: "Alice（自分）" });
    await userEvent.click(row);
    await expect(args.onOpenSelf).toHaveBeenCalledTimes(1);
  }),
};
/** 自分との DM が空のサイドバーでも、常設の行から始められる。 */
export const SelfNotesWithoutDms: Story = {
  args: { channels: [], onOpenSelf: fn() },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "Alice（自分）" });
    await expect(
      canvas.queryByText("ダイレクトメッセージはまだありません。"),
    ).not.toBeInTheDocument();
  }),
};
/** 作成済みなら、常設の行は消えて通常の DM の行（自分の名前に「（自分）」）になる。 */
export const SelfDmCreated: Story = {
  args: {
    channels: [{ ...dm, id: "dm-self", channel_name: "dm:user-alice:user-alice" }],
    onOpenSelf: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = await canvas.findByRole("link", { name: /Alice（自分）/ });
    await expect(link).toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "Alice（自分）" })).not.toBeInTheDocument();
  }),
};
/** 暗号化された自分自身との DM があるときも、未作成用の行は出さない。 */
export const SelfDmEncrypted: Story = {
  args: {
    channels: [
      { ...dm, id: "dm-self-enc", channel_name: "edm:user-alice:user-alice", encrypted: true },
    ],
    onOpenSelf: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = await canvas.findByRole("link", { name: /Alice（自分）/ });
    await expect(link).toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "Alice（自分）" })).not.toBeInTheDocument();
  }),
};
export const Loading: Story = { args: { channels: [], loading: true } };
export const LoadError: Story = { args: { channels: [], error: true } };
export const UsersError: Story = { args: { usersError: true } };
export const Unread: Story = { args: { unreadChannelIds: new Set([dm.id]) } };
export const Group: Story = {
  args: {
    channels: [{ ...dm, channel_name: "dm:group:story" }],
    memberships: storyUsers.map((user) => ({
      channel_id: dm.id,
      user_id: user.id,
      joined_at: dm.created_at,
    })),
  },
};

export const PinFromMenu: Story = {
  parameters: {
    // メニューを開くと Base UI のフォーカスガードが aria-hidden で focusable になる。
    a11y: { test: "todo" },
    msw: {
      handlers: [
        http.post("*/api/channel-pins", async () =>
          HttpResponse.json({
            data: {
              pin: { ...pinnedDm, channel_id: dm.id, archived: false },
              version: 1,
              pins: [{ ...pinnedDm, channel_id: dm.id, archived: false }],
            },
            txid: "20",
          }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Bob の DM 操作" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "ピン留め" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("ピン留めしました。"));
    await userEvent.click(canvas.getByRole("button", { name: "Bob の DM 操作" }));
    await expect(
      await screen.findByRole("menuitem", { name: "ピン留めを解除" }),
    ).toBeInTheDocument();
  }),
};

export const UserAvatar: Story = {
  args: { users: avatarUsers },
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: { handlers: [userAvatarHandler] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await waitFor(async () => {
      const image = canvasElement.querySelector<HTMLImageElement>(`img[src="${bobAvatarUrl}"]`);
      await expect(image?.naturalWidth).toBeGreaterThan(0);
    });
  }),
};
