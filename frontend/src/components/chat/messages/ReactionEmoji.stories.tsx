import { reactionKitchenCatalog } from "../../../../.storybook/message-fixtures";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import type { KitchenCatalog } from "../../../lib/emoji/kitchen";
import { ReactionEmoji } from "./ReactionEmoji";
const catalog: KitchenCatalog = reactionKitchenCatalog;
const meta = {
  title: "Features/Chat/ReactionEmoji",
  component: ReactionEmoji,
  parameters: { layout: "centered", a11y: { test: "error" } },
  args: { emoji: "🎉", catalog: null },
} satisfies Meta<typeof ReactionEmoji>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Unicode: Story = {};
export const Kitchen: Story = { args: { emoji: "kitchen:1f600_1f431", catalog } };
export const CustomMissing: Story = {
  args: { emoji: ":missing:" },
  parameters: {
    msw: {
      handlers: [http.get("*/api/emojis/missing", () => new HttpResponse(null, { status: 404 }))],
    },
  },
};
