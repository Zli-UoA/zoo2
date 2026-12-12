import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { resources } from "../../lib/i18n";
import { DEFAULT_LOCALE, isLocale } from "../../lib/i18n/locale";
import { PrivacyPage, SupportPage } from "./PublicInfo";

const meta = {
  title: "Pages/PublicInfo",
  parameters: { a11y: { test: "error" } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function labels(locale: unknown) {
  return resources[isLocale(locale) ? locale : DEFAULT_LOCALE].translation.publicInfo;
}

export const Support: Story = {
  parameters: { router: { initialEntries: ["/support.html"] } },
  render: () => <SupportPage />,
  play: async ({ canvasElement, globals }) => {
    const info = labels(globals.locale);
    const canvas = within(canvasElement);
    const contact = await canvas.findByRole("complementary", { name: info.contactDesk });
    await expect(contact).toHaveTextContent(info.pending);
    await userEvent.click(canvas.getByText(info.deleteQuestion));
    await expect(canvas.getByRole("link", { name: info.retentionLink })).toHaveAttribute(
      "href",
      "/privacy.html#retention",
    );
  },
};

export const Privacy: Story = {
  parameters: { router: { initialEntries: ["/privacy.html"] } },
  render: () => <PrivacyPage />,
  play: async ({ canvasElement, globals }) => {
    const info = labels(globals.locale);
    const canvas = within(canvasElement);
    const contents = await canvas.findByRole("navigation", { name: info.contents });
    await expect(within(contents).getByRole("link", { name: info.contact })).toHaveAttribute(
      "href",
      "#contact",
    );
    await expect(canvas.getByRole("link", { name: info.contactDesk })).toHaveAttribute(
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

export const EnglishPrivacy: Story = {
  ...Privacy,
  globals: { locale: "en" },
};
