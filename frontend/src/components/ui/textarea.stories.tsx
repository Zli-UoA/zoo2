import { storySurfaces } from "../../../.storybook/story-surfaces";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { Textarea } from "./textarea";

const meta = {
  title: "Components/Textarea",
  component: Textarea,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  argTypes: {
    disabled: { control: "boolean" },
    placeholder: { control: "text" },
  },
  args: {
    placeholder: "メッセージを入力",
    "aria-label": "メッセージ",
  },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Components/Textarea"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Textarea>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Disabled: Story = {
  args: {
    disabled: true,
    defaultValue: "編集できません",
  },
};

export const Invalid: Story = {
  args: {
    "aria-invalid": true,
    defaultValue: "入力内容を確認してください",
  },
};
