import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { translationLabStorageKey } from "../../../.storybook/translation-fixtures";
import { LabsPanel } from "./LabsPanel";

const meta = {
  title: "Features/Settings/LabsPanel",
  component: LabsPanel,
  parameters: { a11y: { test: "error" } },
  beforeEach: () => {
    localStorage.removeItem(translationLabStorageKey);
    return () => localStorage.removeItem(translationLabStorageKey);
  },
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-xl bg-background p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof LabsPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

/** 定義にあるフラグを並べる。既定は off で、スイッチでこのアカウント・端末だけオンにする。 */
export const Default: Story = {
  play: playForImplementation(async () => {
    const toggle = await screen.findByRole("switch", { name: "メッセージ翻訳" });
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveAccessibleDescription(/既定はオフ.*サーバー.*暗号化/);
    await expect(screen.getByText(/挙動が変わったり/)).toBeVisible();
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await expect(JSON.parse(localStorage.getItem(translationLabStorageKey) ?? "{}")).toEqual({
      messageTranslation: true,
    });
  }),
};
