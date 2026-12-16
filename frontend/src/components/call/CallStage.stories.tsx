import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { avatarDataUrl, type Paint, usePaintedTiles } from "../../../.storybook/call-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../.storybook/shell";
import { CallStage, type StageTile } from "./CallStage";

/** A tile whose track is painted while the story is shown (`paint`), instead of a real track. */
type StoryTile = StageTile & { paint?: Paint };

const alice: Omit<StageTile, "key" | "kind" | "track"> = { name: "Alice" };
const bob: Omit<StageTile, "key" | "kind" | "track"> = { name: "Bob", isSpeaking: true };
const carol: Omit<StageTile, "key" | "kind" | "track"> = { name: "Carol", isMuted: true };

function StatefulStage({ tiles }: { tiles: StoryTile[] }) {
  const [collapsed, setCollapsed] = useState(false);
  const shown = usePaintedTiles<StageTile>(tiles);
  return <CallStage tiles={shown} collapsed={collapsed} onCollapsedChange={setCollapsed} />;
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
      { ...alice, key: "a", kind: "camera", isSelf: true, track: null, paint: ["Alice", 200] },
      { ...bob, key: "b", kind: "camera", track: null, paint: ["Bob", 20] },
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
      { ...bob, key: "bs", kind: "screen", track: null, paint: ["Slides", 260, 1280, 720] },
      { ...alice, key: "a", kind: "camera", isSelf: true, track: null, paint: ["Alice", 200] },
      { ...bob, key: "b", kind: "camera", track: null, paint: ["Bob", 20] },
      { ...carol, key: "c", kind: "camera", track: null, paint: ["Carol", 120] },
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
        track: null,
        paint: ["Alice", 200],
      },
    ],
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText(/相手へのカメラ映像を止めています/)).toBeVisible();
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
        track: null,
        paint: ["Code", 160, 1280, 720],
      },
    ],
  },
  play: playForImplementation(async () => {
    // 原因（回線・人数・CPU）を断定せず、画質を下げていることだけを出す
    await expect(await screen.findByText(/画質を下げて送っています/)).toBeVisible();
  }),
};

/**
 * 回線がとても悪く、音声を守るためにカメラと画面共有を止めているとき。ぼかした背景にアバターを出し、
 * 理由はホバーかキーボードのフォーカスで出す。
 */
export const QualityAudioOnly: Story = {
  args: {
    tiles: [
      {
        ...alice,
        avatarUrl: avatarDataUrl,
        key: "a",
        kind: "camera",
        isSelf: true,
        quality: "audio",
        track: null,
        paint: ["Alice", 200],
      },
      { ...bob, key: "b", kind: "camera", track: null, paint: ["Bob", 20] },
    ],
  },
  play: playForImplementation(async () => {
    const note = /音声を優先して映像を止めています/;
    const tooltip = () => document.querySelector('[data-slot="tooltip-content"]');
    const trigger = await screen.findByRole("img", { name: note });
    // 理由は常には出さない
    await expect(tooltip()).toBeNull();
    await userEvent.hover(trigger);
    await waitFor(() => expect(tooltip()).toHaveTextContent(note));
    await userEvent.unhover(trigger);
    await waitFor(() => expect(tooltip()).toBeNull());
    // キーボードでも読める
    // タイルの前にほかのボタン（折りたたみなど）があるので、届くまで Tab で進む
    for (let i = 0; i < 10 && document.activeElement !== trigger; i++) await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(tooltip()).toHaveTextContent(note));
  }),
};

/** 受信が追いつかず、相手にカメラを止めてもらっているとき、相手のタイルに理由を出す。 */
export const ReceivePaused: Story = {
  args: {
    tiles: [
      { ...bob, key: "b", kind: "camera", receivePaused: true, track: null },
      { ...carol, key: "c", kind: "camera", track: null, paint: ["Carol", 30] },
    ],
  },
  play: playForImplementation(async () => {
    await expect(
      await screen.findByText(/受信が追いつかないため、この人のカメラ映像を止めています/),
    ).toBeVisible();
  }),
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
    tiles: [{ ...bob, key: "b", kind: "camera", track: null, paint: ["Bob", 20] }],
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: "映像を隠す" }));
    await waitFor(() => expect(screen.queryByRole("figure")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "映像を表示する" }));
    await expect(await screen.findByRole("figure", { name: "Bob" })).toBeInTheDocument();
  }),
};

/**
 * 通話の画面（`CallPane`）のタイルは拡大できる（`zoomable`）。「−」「＋」は ×1.25 刻み、スライダーは
 * 対数で 100%〜800%。拡大中はドラッグでパンし、ダブルクリックで 100% に戻す。通話バーの上のステージ
 * では `zoomable` を渡さないので、この Story だけタイルに直接渡している。
 */
export const ZoomedScreenShare: Story = {
  args: {
    tiles: [
      {
        ...bob,
        key: "bs",
        kind: "screen",
        zoomable: true,
        allowFullscreen: true,
        track: null,
        paint: ["Slides", 260, 1280, 720],
      },
    ],
  },
  play: playForImplementation(async () => {
    const zoomIn = await screen.findByRole("button", { name: "拡大" });
    await waitFor(() => expect(zoomIn).toBeEnabled());
    await userEvent.click(zoomIn);
    await userEvent.click(zoomIn);
    await userEvent.click(zoomIn);
    await expect(screen.getByRole("slider", { name: "倍率" })).toHaveAttribute(
      "aria-valuetext",
      "195%",
    );
  }),
};

/** 自分のカメラも鏡像のまま拡大できる（object-cover の見え方を 100% とする）。 */
export const ZoomedSelfCamera: Story = {
  args: {
    tiles: [
      {
        ...alice,
        key: "a",
        kind: "camera",
        isSelf: true,
        zoomable: true,
        allowFullscreen: true,
        track: null,
        paint: ["Alice", 200],
      },
    ],
  },
  play: playForImplementation(async () => {
    const zoomIn = await screen.findByRole("button", { name: "拡大" });
    await waitFor(() => expect(zoomIn).toBeEnabled());
    await userEvent.click(zoomIn);
    await userEvent.click(zoomIn);
    await expect(screen.getByRole("slider", { name: "倍率" })).toHaveAttribute(
      "aria-valuetext",
      "156%",
    );
    await userEvent.dblClick(screen.getByRole("figure", { name: "Alice" }));
    await expect(screen.getByRole("slider", { name: "倍率" })).toHaveAttribute(
      "aria-valuetext",
      "100%",
    );
  }),
};
