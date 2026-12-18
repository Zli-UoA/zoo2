import type { Meta, StoryObj } from "@storybook/react-vite";

import { NotFoundScreen } from "./NotFoundScreen";

const meta = {
  title: "Pages/Shell/NotFound",
  component: NotFoundScreen,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <div className="h-dvh">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NotFoundScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
