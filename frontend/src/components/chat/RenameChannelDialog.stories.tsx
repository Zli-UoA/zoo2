import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";

import { storyChannels } from "../../../.storybook/fixtures";
import { RenameChannelDialog } from "./RenameChannelDialog";

const general = storyChannels.find(
  (channel) => channel.id === "00000000-0000-4000-8000-000000000001",
)!;

const meta = {
  title: "Features/Channels/Edit",
  component: RenameChannelDialog,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: {
    channel: general,
    onOpenChange: fn(),
  },
} satisfies Meta<typeof RenameChannelDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
