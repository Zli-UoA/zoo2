import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { expect, fn, userEvent, within } from "storybook/test";
import { storySurfaces } from "../../../.storybook/story-surfaces";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { DownloadIcon, PlusIcon } from "lucide-react";

import { Button } from "./button";

const meta = {
  title: "Components/Button",
  component: Button,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  argTypes: {
    variant: {
      control: "select",
      options: ["default", "outline", "secondary", "ghost", "destructive", "link"],
    },
    size: {
      control: "select",
      options: [
        "default",
        "xs",
        "sm",
        "sm-wrap",
        "lg",
        "lg-touch",
        "icon",
        "icon-xs",
        "icon-sm",
        "icon-lg",
        "icon-touch",
      ],
    },
    disabled: { control: "boolean" },
  },
  args: {
    children: "ボタン",
    variant: "default",
    size: "default",
    disabled: false,
    onClick: fn(),
  },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Components/Button"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Button>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async ({ canvasElement, args }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: "ボタン" }));
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  }),
};

export const Variants: Story = {
  parameters: { a11y: { test: "todo" } },
  render: () => (
    <div className="flex flex-wrap items-center gap-2">
      {(["default", "outline", "secondary", "ghost", "destructive", "link"] as const).map(
        (variant) => (
          <Button key={variant} variant={variant}>
            {variant}
          </Button>
        ),
      )}
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="flex flex-wrap items-end gap-2">
      {(["xs", "sm", "default", "lg"] as const).map((size) => (
        <Button key={size} size={size}>
          {size}
        </Button>
      ))}
      <Button size="icon" aria-label="追加">
        <PlusIcon />
      </Button>
      <Button size="icon-sm" aria-label="ダウンロード">
        <DownloadIcon />
      </Button>
    </div>
  ),
};

export const Disabled: Story = {
  args: {
    disabled: true,
  },
};

export const WithIcon: Story = {
  args: {
    children: (
      <>
        <PlusIcon data-icon="inline-start" />
        追加
      </>
    ),
  },
};

export const DisabledDark: Story = { ...Disabled, globals: { theme: "dark" } };
