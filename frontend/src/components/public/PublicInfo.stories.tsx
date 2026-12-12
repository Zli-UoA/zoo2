import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { PrivacyPage, SupportPage } from "./PublicInfo";

const meta = {
  title: "Pages/PublicInfo",
  parameters: { a11y: { test: "error" } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Support: Story = {
  parameters: { router: { initialEntries: ["/support.html"] } },
  render: () => <SupportPage />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const contact = await canvas.findByRole("complementary", { name: "お問い合わせ窓口" });
    await expect(contact).toHaveTextContent("準備中");
    await userEvent.click(canvas.getByText("アカウントや個人データを削除するには？"));
    await expect(canvas.getByRole("link", { name: "データの保存と削除について" })).toHaveAttribute(
      "href",
      "/privacy.html#retention",
    );
  },
};

export const Privacy: Story = {
  parameters: { router: { initialEntries: ["/privacy.html"] } },
  render: () => <PrivacyPage />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const contents = await canvas.findByRole("navigation", { name: "目次" });
    await expect(
      within(contents).getByRole("link", { name: "運営者とお問い合わせ" }),
    ).toHaveAttribute("href", "#contact");
    await expect(canvas.getByRole("link", { name: "お問い合わせ窓口" })).toHaveAttribute(
      "href",
      "/support.html#contact",
    );
  },
};

export const MobileSupport: Story = {
  ...Support,
  globals: { viewport: { value: "mobile", isRotated: false } },
};

export const MobilePrivacy: Story = {
  ...Privacy,
  globals: { viewport: { value: "mobile", isRotated: false } },
};
