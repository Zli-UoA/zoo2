import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent } from "storybook/test";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { defaultVideoSettings } from "../../lib/call/video-settings";
import { VideoSettingsFields } from "./CallStatusPanel";

function Settings() {
  const [settings, set] = useState(defaultVideoSettings);
  return (
    <div className="w-72 max-w-full bg-popover p-4 text-popover-foreground">
      <VideoSettingsFields
        screen
        settings={settings}
        change={(patch) => set((prev) => ({ ...prev, ...patch }))}
      />
    </div>
  );
}

const meta = {
  title: "Features/Calls/VideoSettings",
  component: Settings,
  parameters: { a11y: { test: "error" } },
} satisfies Meta<typeof Settings>;
export default meta;
export const ScreenTargets: StoryObj<typeof meta> = {
  play: playForImplementation(async () => {
    const resolution = screen.getByLabelText("画面共有の解像度");
    const fps = screen.getByLabelText("フレームレート");
    await userEvent.selectOptions(resolution, "720");
    await userEvent.selectOptions(fps, "30");
    await expect(resolution).toHaveValue("720");
    await expect(fps).toHaveValue("30");
    await userEvent.selectOptions(fps, "0");
    await expect(resolution).toHaveValue("720");
    await expect(fps).toHaveValue("0");
  }),
};
