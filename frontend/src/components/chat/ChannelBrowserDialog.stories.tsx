import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent } from "storybook/test";

import { StoryShell } from "../../../.storybook/shell";
import { storyChannels } from "../../../.storybook/fixtures";
import { ChannelBrowserDialog } from "./ChannelBrowserDialog";

const joined = new Set([
  "00000000-0000-4000-8000-000000000001",
  "channel-design",
  "channel-secret",
]);

const meta = {
  title: "Features/Channels/Discovery",
  component: ChannelBrowserDialog,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  argTypes: {
    open: { control: "boolean" },
  },
  args: {
    open: true,
    onOpenChange: fn(),
    channels: storyChannels,
    joinedChannelIds: joined,
    onJoinChannel: fn(async () => {}),
  },
  decorators: [
    (Story) => (
      <StoryShell>
        <Story />
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof ChannelBrowserDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const JoinStaysInDialog: Story = {
  play: playForImplementation(async ({ args }) => {
    await userEvent.click((await screen.findAllByRole("button", { name: "参加する" }))[0]);
    await expect(args.onJoinChannel).toHaveBeenCalledWith("channel-random");
    await expect(args.onOpenChange).not.toHaveBeenCalled();
  }),
};

export const JoinFailed: Story = {
  args: { onJoinChannel: fn(() => Promise.reject(new Error("network error"))) },
  play: playForImplementation(async ({ args }) => {
    await userEvent.click((await screen.findAllByRole("button", { name: "参加する" }))[0]);
    await expect(await screen.findByRole("alert")).toBeInTheDocument();
    await expect(args.onOpenChange).not.toHaveBeenCalled();
    await expect(screen.getAllByRole("button", { name: "参加する" })[0]).toBeEnabled();
  }),
};

export const IncludeArchived: Story = {
  play: playForImplementation(async () => {
    await expect(await screen.findByText("random")).toBeInTheDocument();
    await expect(screen.queryByText("old-announcements")).not.toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "アーカイブ済みのチャンネルを含める" });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    await expect(await screen.findByText("old-announcements")).toBeInTheDocument();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }),
};
