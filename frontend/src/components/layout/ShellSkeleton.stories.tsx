import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, within } from "storybook/test";

import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { createI18n } from "../../lib/i18n";
import { DEFAULT_LOCALE, isLocale } from "../../lib/i18n/locale";
import { InitialShell, ShellSkeleton } from "./ShellSkeleton";

const meta = {
  title: "Pages/Skeleton",
  component: ShellSkeleton,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
} satisfies Meta<typeof ShellSkeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: playForImplementation(async ({ globals }) => {
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    const rail = within(screen.getByRole("navigation", { name: i18n.t("nav.main") }));
    const labels = [
      i18n.t("home.title"),
      i18n.t("channels.title"),
      i18n.t("globalSearch.openNav"),
      i18n.t("notifications.title"),
      i18n.t("catchUp.title"),
      i18n.t("bubbleChat.title"),
      i18n.t("settings.zooTitle"),
    ];
    for (const name of labels) {
      const link = rail.getByRole("link", { name });
      await expect(link).toHaveAttribute("aria-disabled", "true");
      await expect(link).not.toHaveAttribute("href");
      await expect(link.querySelector("svg")).toBeVisible();
    }
    await expect(rail.getByRole("button", { name: i18n.t("onboarding.replay") })).toBeDisabled();
  }),
};

export const Mobile: Story = {
  ...Default,
  globals: { viewport: { value: "mobile" } },
};

export const Settings: Story = {
  parameters: { router: { initialEntries: ["/settings"] } },
  play: playForImplementation(async () => {
    await expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  }),
};

export const PrerenderedInEnglish: Story = {
  render: () => <InitialShell />,
  globals: { locale: "en" },
  play: playForImplementation(async () => {
    const i18n = createI18n(DEFAULT_LOCALE);
    const link = screen.getByRole("link", { name: i18n.t("notifications.title") });
    await expect(document.documentElement).toHaveAttribute("lang", "en");
    await expect(link.closest("[lang]")).toHaveAttribute("lang", DEFAULT_LOCALE);
  }),
};
