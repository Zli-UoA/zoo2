import { storySurfaces } from "../../../.storybook/story-surfaces";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { SettingsSection, SettingRow } from "./control-panel";
import { Button } from "./button";
const meta = {
  title: "Components/ControlPanel",
  component: SettingsSection,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Components/ControlPanel"]}>
        <Story />
      </div>
    ),
  ],
  args: {
    title: "メンバー",
    description: "メンバーと権限を管理します。",
    children: (
      <SettingRow label="Alice" description="管理者">
        <Button variant="outline">権限を変更</Button>
      </SettingRow>
    ),
  },
} satisfies Meta<typeof SettingsSection>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
