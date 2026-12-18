import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent } from "storybook/test";

import { StoryCallMenus } from "../../../.storybook/call-menus";
import { avatarDataUrl, type Paint, usePaintedTiles } from "../../../.storybook/call-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../.storybook/shell";
import { type CallBarParticipant, CallBarView } from "./CallBarView";
import { CallControls } from "./CallControls";
import { CallStage, type StageTile } from "./CallStage";

type StoryTile = StageTile & { paint?: Paint };

const alice: CallBarParticipant = {
  key: "a",
  name: "Alice",
  avatarUrl: avatarDataUrl,
  isMuted: false,
  isSpeaking: false,
};
const bob: CallBarParticipant = { key: "b", name: "Bob", isMuted: false, isSpeaking: true };
const carol: CallBarParticipant = { key: "c", name: "Carol", isMuted: true, isSpeaking: false };

/** 映像がないとき。描画ごとに新しい配列を作ると、映像の描き直しが止まらなくなる。 */
const noTiles: StoryTile[] = [];

interface CallBarStoryProps {
  channelName?: string;
  connecting?: boolean;
  participants: CallBarParticipant[];
  /** 呼び出し中の相手の名前。 */
  calling?: string[];
  /** DM では招待のボタンを出さない。 */
  isDm?: boolean;
  /** 映像に対応していない環境（カメラ・画面共有のボタンを出さない）。 */
  videoSupported?: boolean;
  screenShareSupported?: boolean;
  /** SFU の部屋など、映像を送れない理由。 */
  videoDisabledReason?: string | null;
  initialCamera?: boolean;
  initialSharing?: boolean;
  tiles?: StoryTile[];
}

/** 通話バー。操作は手元の状態だけを変える。 */
function CallBarStory({
  channelName = "general",
  connecting = false,
  participants,
  calling = [],
  isDm = false,
  videoSupported = true,
  screenShareSupported = true,
  videoDisabledReason = null,
  initialCamera = false,
  initialSharing = false,
  tiles = noTiles,
}: CallBarStoryProps) {
  const [muted, setMuted] = useState(false);
  const [camera, setCamera] = useState(initialCamera);
  const [sharing, setSharing] = useState(initialSharing);
  const [outgoing, setOutgoing] = useState(calling);
  const [collapsed, setCollapsed] = useState(false);
  const shown = usePaintedTiles<StageTile>(tiles);
  const disabledReason = connecting ? "接続中…" : videoDisabledReason;
  return (
    <CallBarView
      channelId="00000000-0000-4000-8000-000000000001"
      channelName={channelName}
      connecting={connecting}
      participants={participants}
      outgoing={outgoing.map((name) => ({
        id: name,
        name,
        onCancel: () => setOutgoing((list) => list.filter((n) => n !== name)),
      }))}
      sharingScreen={sharing}
      stage={<CallStage tiles={shown} collapsed={collapsed} onCollapsedChange={setCollapsed} />}
      controls={
        <CallControls
          isMuted={muted}
          onToggleMute={() => setMuted((v) => !v)}
          onLeave={() => {}}
          camera={
            videoSupported
              ? { on: camera, disabledReason, onToggle: () => setCamera((v) => !v) }
              : undefined
          }
          screen={
            videoSupported
              ? {
                  on: sharing,
                  disabledReason,
                  supported: screenShareSupported,
                  onToggle: () => setSharing((v) => !v),
                }
              : undefined
          }
          menus={
            <StoryCallMenus
              isDm={isDm}
              disabled={connecting}
              slots={6 - participants.length - outgoing.length}
            />
          }
        />
      }
    />
  );
}

const meta = {
  title: "Features/Calls/CallBar",
  component: CallBarStory,
  parameters: { a11y: { test: "error" }, layout: "fullscreen" },
  decorators: [
    (Story) => (
      <StoryShell>
        {/* 通話バーは画面の右下に固定して出す */}
        <div className="h-[40rem] max-h-dvh w-full bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof CallBarStory>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 参加者がそろって話している。話している人の枠と、ミュートの印を出す。 */
export const Connected: Story = {
  args: { participants: [alice, bob, carol] },
  play: playForImplementation(async () => {
    const bar = await screen.findByRole("complementary", { name: "通話中" });
    await expect(bar).toHaveTextContent("3人が参加中");
    await expect(screen.getByRole("img", { name: "Bob (発話中)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "ミュート" }));
    await expect(screen.getByRole("button", { name: "ミュート解除" })).toBeInTheDocument();
    // 右上の拡大ボタンは、通話のチャンネルへのリンク
    await expect(screen.getByRole("link", { name: "通話の画面を開く" })).toHaveAttribute(
      "href",
      "/channels/00000000-0000-4000-8000-000000000001",
    );
  }),
};

/** DM の通話。招待のボタンは出さない。 */
export const DirectMessage: Story = {
  args: { participants: [alice, bob], channelName: "Bob", isDm: true },
};

/** 映像があるときは、通話バーの上に映像のパネルを出す。自分の画面共有中は、その旨を出す。 */
export const WithVideo: Story = {
  args: {
    participants: [alice, bob, carol],
    initialCamera: true,
    initialSharing: true,
    tiles: [
      { name: "Bob", key: "bs", kind: "screen", track: null, paint: ["Slides", 260, 1280, 720] },
      { name: "Alice", key: "a", kind: "camera", isSelf: true, track: null, paint: ["Alice", 200] },
      { name: "Bob", key: "b", kind: "camera", isSpeaking: true, track: null, paint: ["Bob", 20] },
    ],
  },
};

/** SFU の部屋（大人数）。カメラと画面共有のボタンは理由付きで押せない。 */
export const VideoUnavailable: Story = {
  args: {
    participants: [alice, bob, carol],
    videoDisabledReason: "大人数の通話では映像を使えません",
  },
};

/** 画面共有に対応していない環境。画面共有のボタンは理由付きで押せない。 */
export const ScreenShareUnsupported: Story = {
  args: { participants: [alice, bob], screenShareSupported: false },
};

/** スマートフォンの幅。通話バーは左右いっぱいに広げる。 */
export const Mobile: Story = {
  args: { participants: [alice, bob, carol], initialCamera: true },
  globals: { viewport: { value: "mobile" } },
};
