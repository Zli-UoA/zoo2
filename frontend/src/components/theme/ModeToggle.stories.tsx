import { preferenceSurfaces } from "../../../.storybook/preference-surfaces";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent } from "storybook/test";
import { THEME_STORAGE_KEY } from "./theme";
import { ModeToggle } from "./ModeToggle";

const meta = {
  title: "Features/Preferences/Theme",
  component: ModeToggle,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <div className={preferenceSurfaces["Features/Preferences/Theme"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ModeToggle>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const KeyboardSelection: Story = {
  globals: { theme: "light" },
  play: playForImplementation(async () => {
    await screen.findByRole("button", { name: "ライト" });
    await userEvent.tab();
    await expect(screen.getByRole("button", { name: "ライト" })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{Enter}");
    await expect(screen.getByRole("button", { name: "システム" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    await userEvent.keyboard("{ArrowLeft} ");
    await expect(screen.getByRole("button", { name: "ダーク" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(document.documentElement).toHaveClass("dark");
  }),
};
