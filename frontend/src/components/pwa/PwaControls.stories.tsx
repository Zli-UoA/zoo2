import { pushStoryControls, pushStoryPresets } from "../../../.storybook/preference-fixtures";
import { preferenceSurfaces } from "../../../.storybook/preference-surfaces";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent } from "storybook/test";
import { useEffect, type ReactNode } from "react";

import { PwaProvider, PwaControls, PushNotificationSelect } from "./PwaControls";

function InstallPrompt({ children }: { children: ReactNode }) {
  useEffect(() => {
    const event = new Event("beforeinstallprompt", { cancelable: true });
    Object.assign(event, {
      prompt: () => Promise.resolve(),
      userChoice: Promise.resolve({ outcome: "accepted" }),
    });
    window.dispatchEvent(event);
  }, []);
  return <>{children}</>;
}

const meta = {
  title: "Features/Preferences/PWA",
  component: PwaControls,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  decorators: [
    (Story) => (
      <div className={preferenceSurfaces["Features/Preferences/PWA"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PwaControls>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const InstallAvailable: Story = {
  decorators: [
    (Story) => (
      <InstallPrompt>
        <PwaProvider>
          <Story />
        </PwaProvider>
      </InstallPrompt>
    ),
  ],
};

const push = pushStoryControls;
export const SelectOff: Story = {
  parameters: { a11y: { test: "error" } },
  render: () => <PushNotificationSelect push={pushStoryPresets["Select Off"]} />,
  play: playForImplementation(async () => {
    const select = await screen.findByRole("combobox", { name: "プッシュ通知" });
    await expect(select).toHaveValue("off");
    await userEvent.selectOptions(select, "on");
    await expect(push.toggle).toHaveBeenCalledOnce();
  }),
};
export const SelectBlocked: Story = {
  parameters: { a11y: { test: "error" } },
  render: () => <PushNotificationSelect push={pushStoryPresets["Select Blocked"]} />,
};
