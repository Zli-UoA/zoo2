import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { MicTest } from "./CallSettingsDevices";

type Capture = { stream: MediaStream; fellBack: boolean };

const meta = {
  title: "Features/Calls/MicrophoneTest",
  component: MicTest,
  parameters: { a11y: { test: "error" } },
  args: {
    micId: "test",
    acquire: async (): Promise<Capture> => {
      throw new DOMException("Denied", "NotAllowedError");
    },
  },
} satisfies Meta<typeof MicTest>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Denied: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(screen.getByRole("button", { name: "マイクをテスト" }));
    await expect(await screen.findByRole("alert")).toHaveTextContent(/マイクの使用が拒否/);
    await expect(screen.getByRole("button", { name: "マイクをテスト" })).toBeEnabled();
  }),
};

let resolveCapture: (capture: Capture) => void;
export const StopDuringPermission: Story = {
  args: {
    acquire: () =>
      new Promise((resolve) => {
        resolveCapture = resolve;
      }),
  },
  play: playForImplementation(async () => {
    await userEvent.click(screen.getByRole("button", { name: "マイクをテスト" }));
    await expect(screen.getByLabelText("マイクの入力レベル")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "テストを終了" }));
    const stop = fn();
    resolveCapture({
      stream: { getTracks: () => [{ stop }] } as unknown as MediaStream,
      fellBack: false,
    });
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  }),
};
