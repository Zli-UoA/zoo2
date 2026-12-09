import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../.storybook/shell";
import { CallStage, type StageTile } from "./CallStage";

/** A live video track drawn on a canvas, so the stories need no camera or screen permission. */
function paintedTrack(
  label: string,
  hue: number,
  width = 640,
  height = 360,
): MediaStreamTrack | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function") return null;
  const draw = () => {
    ctx.fillStyle = `hsl(${hue} 45% 35%)`;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "white";
    ctx.font = `${Math.round(height / 8)}px sans-serif`;
    ctx.fillText(label, width / 12, height / 2);
  };
  draw();
  const stream = canvas.captureStream(5);
  // captureStream sends a frame only after a draw; keep drawing so the track stays live.
  window.setInterval(draw, 200);
  return stream.getVideoTracks()[0] ?? null;
}

const alice: Omit<StageTile, "key" | "kind" | "track"> = { name: "Alice" };
const bob: Omit<StageTile, "key" | "kind" | "track"> = { name: "Bob", isSpeaking: true };
const carol: Omit<StageTile, "key" | "kind" | "track"> = { name: "Carol", isMuted: true };

function StatefulStage({ tiles }: { tiles: StageTile[] }) {
  const [collapsed, setCollapsed] = useState(false);
  return <CallStage tiles={tiles} collapsed={collapsed} onCollapsedChange={setCollapsed} />;
}

const meta = {
  title: "Features/Calls/VideoStage",
  component: StatefulStage,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="w-[28rem] max-w-full bg-background p-4">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof StatefulStage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** カメラが 2 人。自分のカメラは鏡像で、話している人に枠が付く。 */
export const Cameras: Story = {
  args: {
    tiles: [
      { ...alice, key: "a", kind: "camera", isSelf: true, track: paintedTrack("Alice", 200) },
      { ...bob, key: "b", kind: "camera", track: paintedTrack("Bob", 20) },
    ],
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("region", { name: "映像" })).toBeInTheDocument();
    await expect(screen.getByRole("figure", { name: "Bob" })).toBeInTheDocument();
  }),
};

/** 画面共有があると大きく出し、カメラはその下に小さく並べる。 */
export const ScreenShare: Story = {
  args: {
    tiles: [
      { ...bob, key: "bs", kind: "screen", track: paintedTrack("Slides", 260, 1280, 720) },
      { ...alice, key: "a", kind: "camera", isSelf: true, track: paintedTrack("Alice", 200) },
      { ...bob, key: "b", kind: "camera", track: paintedTrack("Bob", 20) },
      { ...carol, key: "c", kind: "camera", track: paintedTrack("Carol", 120) },
    ],
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("figure", { name: "Bob の画面" })).toBeInTheDocument();
  }),
};

/** 映像がまだ届かない・相手が止めたときは、アバターを出す。 */
export const WaitingForVideo: Story = {
  args: {
    tiles: [
      { ...bob, key: "b", kind: "camera", track: null },
      { ...carol, key: "c", kind: "camera", track: null },
    ],
  },
};

/** 回線が不安定で自分のカメラを止めているとき、理由を出す。 */
export const QualityPaused: Story = {
  args: {
    tiles: [
      {
        ...alice,
        key: "a",
        kind: "camera",
        isSelf: true,
        quality: "paused",
        track: paintedTrack("Alice", 200),
      },
    ],
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/カメラの映像を止めています/)).toBeVisible();
  }),
};

/** 回線が混んでいるときは、画質を下げていることを出す。 */
export const QualityReduced: Story = {
  args: {
    tiles: [
      {
        ...alice,
        key: "as",
        kind: "screen",
        quality: "medium",
        track: paintedTrack("Code", 160, 1280, 720),
      },
    ],
  },
};

/** 名前が長くても、タイルの中で切り詰める。 */
export const LongNames: Story = {
  args: {
    tiles: [
      {
        key: "l",
        kind: "camera",
        name: "とても長い表示名のユーザーさん（研究室・プロジェクトマネージャー）",
        track: null,
      },
      {
        key: "ls",
        kind: "screen",
        name: "とても長い表示名のユーザーさん（研究室・プロジェクトマネージャー）",
        track: null,
      },
    ],
  },
};

/** 隠すボタンで畳み、もう一度押すと戻る。 */
export const Collapse: Story = {
  args: {
    tiles: [{ ...bob, key: "b", kind: "camera", track: paintedTrack("Bob", 20) }],
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: "映像を隠す" }));
    await waitFor(() => expect(screen.queryByRole("figure")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "映像を表示する" }));
    await expect(await screen.findByRole("figure", { name: "Bob" })).toBeInTheDocument();
  }),
};
