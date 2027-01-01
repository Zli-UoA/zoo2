import type { Meta, StoryObj } from "@storybook/react-vite";

import { DEFAULT_CURRENT_USER_ID } from "../../../.storybook/fixtures";
import { OmikujiButton, OmikujiProvider } from "./OmikujiDialog";
import { omikujiStorageKey } from "../../lib/omikuji";

const newYear = () => new Date(2027, 0, 1, 12);

function OmikujiDemo() {
  return (
    <div className="flex min-h-96 items-center justify-center gap-4 bg-background p-6 text-foreground">
      <span>元日だけ左のレールに並ぶボタン</span>
      <OmikujiButton />
    </div>
  );
}

const meta = {
  title: "Pages/NewYear",
  component: OmikujiProvider,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: {
    userId: DEFAULT_CURRENT_USER_ID,
    now: newYear,
    children: <OmikujiDemo />,
  },
  beforeEach: () => {
    localStorage.setItem(omikujiStorageKey(DEFAULT_CURRENT_USER_ID), "2027");
  },
} satisfies Meta<typeof OmikujiProvider>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 元日の最初の起動。まだ見ていないのでおみくじが開く。 */
export const FirstOpen: Story = {
  beforeEach: () => {
    localStorage.removeItem(omikujiStorageKey(DEFAULT_CURRENT_USER_ID));
  },
};

/** 一度見たあと。自動では開かず、ボタンだけが残る。 */
export const ReopenFromButton: Story = {};

/** 元日以外はボタンもダイアログも出ない。 */
export const NotNewYear: Story = {
  args: { now: () => new Date(2027, 0, 2, 12) },
  beforeEach: () => {
    localStorage.removeItem(omikujiStorageKey(DEFAULT_CURRENT_USER_ID));
  },
};
