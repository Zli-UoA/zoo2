import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent } from "storybook/test";

import { StoryShell } from "../../../.storybook/shell";
import { DEFAULT_CALL_AUDIO_PROCESSING } from "../../lib/call/call-audio-processing";
import { CallAudioProcessingView } from "./CallAudioProcessingSwitches";

const meta = {
  title: "Features/Calls/AudioProcessing",
  component: CallAudioProcessingView,
  parameters: { a11y: { test: "error" } },
  args: {
    processing: DEFAULT_CALL_AUDIO_PROCESSING,
    notice: null,
    variant: "settings",
    onChange: fn(),
  },
  decorators: [
    (Story, { args }) => (
      <StoryShell>
        <div
          className={
            args.variant === "panel"
              ? "w-80 rounded-xl border bg-popover p-4 text-popover-foreground"
              : "max-w-xl rounded-lg border p-4"
          }
        >
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof CallAudioProcessingView>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 設定の通話タブ。説明付きで、切り替えると保存先へ変更を渡す。 */
export const Settings: Story = {
  play: playForImplementation(async ({ args }) => {
    await userEvent.selectOptions(screen.getByLabelText("AI ノイズ除去"), "off");
    await expect(args.onChange).toHaveBeenCalledWith({ denoise: "off" });
    await userEvent.click(screen.getByRole("switch", { name: "エコー除去" }));
    await expect(args.onChange).toHaveBeenCalledWith({ echoCancellation: false });
  }),
};

/** 通話バーのパネル。説明を省いて 1 行ずつ並べる。 */
export const Panel: Story = {
  args: { variant: "panel" },
  play: playForImplementation(async () => {
    await expect(screen.queryByText(/音楽や楽器を流すとき/)).not.toBeInTheDocument();
    await expect(screen.getByRole("switch", { name: "ノイズ抑制（標準）" })).not.toBeChecked();
  }),
};

/** AI ノイズ除去を使えない環境。使わずに通話していることを知らせる。 */
export const Unavailable: Story = {
  args: { variant: "panel", notice: "unavailable" },
  play: playForImplementation(async () => {
    // 画面の共通部品にも role="status" の領域があるので、文言で探してから役割を確かめる
    const notice = await screen.findByText(/AI ノイズ除去を使えません/);
    await expect(notice).toHaveAttribute("role", "status");
  }),
};

/** 高品質を取得している間。軽量で代わりをしていることを知らせる。 */
export const DeepFilterLoading: Story = {
  args: {
    variant: "panel",
    notice: "loading",
    processing: { ...DEFAULT_CALL_AUDIO_PROCESSING, denoise: "deepfilter" },
  },
  play: playForImplementation(async () => {
    await expect(screen.getByLabelText("AI ノイズ除去")).toHaveValue("deepfilter");
    const notice = await screen.findByText(/高品質のノイズ除去を準備しています/);
    await expect(notice).toHaveAttribute("role", "status");
  }),
};

/** 端末に重すぎて、高品質から軽量に切り替えた。 */
export const DeepFilterOverloaded: Story = {
  args: {
    variant: "panel",
    notice: "overloaded",
    processing: { ...DEFAULT_CALL_AUDIO_PROCESSING, denoise: "deepfilter" },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/軽量に切り替えました/)).toBeInTheDocument();
  }),
};

/** AI ノイズ除去と標準の処理をすべてオフにした状態。使えない環境でも案内は出さない。 */
export const AllOff: Story = {
  args: {
    notice: null,
    processing: {
      denoise: "off",
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  },
  play: playForImplementation(async () => {
    await expect(screen.queryByText(/AI ノイズ除去を使えません/)).not.toBeInTheDocument();
  }),
};

export const Retry: Story = {
  args: { variant: "panel", retry: fn() },
  play: playForImplementation(async ({ args }) => {
    await userEvent.click(screen.getByRole("button", { name: "もう一度反映する" }));
    await expect(args.retry).toHaveBeenCalled();
  }),
};
