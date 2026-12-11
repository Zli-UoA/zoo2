import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";

import { setAppUpdateAvailable } from "../../lib/pwa/update-available";
import { AppUpdateButton } from "./AppUpdateNotice";

const reload = fn();

/** デプロイされた画面が新しくなったときに、レールの「ツアー」の上へ出すアイコン。 */
const meta = {
  title: "Features/Status/AppUpdate",
  component: AppUpdateButton,
  parameters: { a11y: { test: "error" } },
  globals: { locale: "ja" },
  args: { reload },
  decorators: [
    (Story) => (
      <div className="flex min-h-24 w-16 flex-col items-center bg-sidebar p-3">
        <Story />
      </div>
    ),
  ],
  beforeEach: () => {
    reload.mockClear();
    return () => setAppUpdateAvailable(false);
  },
} satisfies Meta<typeof AppUpdateButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Available: Story = {
  beforeEach: () => {
    setAppUpdateAvailable(true);
  },
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole("button", {
      name: "新しい版の画面があります - 再読み込み",
    });
    await expect(button).toBeVisible();
    await userEvent.click(button);
    await expect(reload).toHaveBeenCalledTimes(1);
  },
};

/** 新しい版がないときは何も出さない。 */
export const NotAvailable: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("button")).not.toBeInTheDocument();
  },
};
