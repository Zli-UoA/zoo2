import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn, screen } from "storybook/test";

import { storyChannels } from "../../../.storybook/fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { ChannelWebhooksDialog } from "./ChannelWebhooksDialog";

const general = storyChannels.find(
  (channel) => channel.id === "00000000-0000-4000-8000-000000000001",
)!;
const archived = storyChannels.find((channel) => channel.id === "channel-archive")!;

const meta = {
  title: "Features/Channels/Webhooks",
  component: ChannelWebhooksDialog,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: {
    channel: general,
    onOpenChange: fn(),
  },
} satisfies Meta<typeof ChannelWebhooksDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async () => {
    await screen.findByRole("button", { name: "Webhook URLを表示" });
  }),
};

export const Archived: Story = {
  args: {
    channel: archived,
  },
};
