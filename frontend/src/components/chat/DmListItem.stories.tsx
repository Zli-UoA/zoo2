import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn, expect } from "storybook/test";
import { storyChannels } from "../../../.storybook/fixtures";
import { DmListItem } from "./DmListItem";
const meta = {
  title: "Features/DMs/ListItem",
  component: DmListItem,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <div className="w-72 bg-sidebar p-2">
        <Story />
      </div>
    ),
  ],
  args: {
    channel: { ...storyChannels[0], id: "dm-story", channel_name: "dm:alice:bob", is_dm: true },
    label: "Bob",
    active: false,
    onOpen: fn(),
  },
} satisfies Meta<typeof DmListItem>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Active: Story = { args: { active: true } };
export const Unread: Story = { args: { unread: true } };
/** ドラッグ中の挿入位置。行の下端に移動先の線を出す。 */
export const DropIndicator: Story = {
  args: { dropIndicator: "after", draggable: true },
};
export const Encrypted: Story = {
  args: {
    channel: {
      ...storyChannels[0],
      id: "edm-story",
      channel_name: "edm:alice:bob",
      is_dm: true,
      is_private: true,
      encrypted: true,
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('[aria-label="暗号化"]')).not.toBeNull();
  }),
};
