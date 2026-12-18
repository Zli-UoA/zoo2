import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { StoryCallMenus, StoryCallMoreMenu } from "../../../.storybook/call-menus";
import { avatarDataUrl, type Paint, usePaintedTiles } from "../../../.storybook/call-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../.storybook/shell";
import { CallPortalContainerContext } from "./call-portal";
import { openCallWindow, syncCallWindow } from "./call-window";
import { CallControls } from "./CallControls";
import { CallChannelLayout, CallPane } from "./CallPane";
import type { StageTile } from "./CallStage";

type StoryTile = StageTile & { paint?: Paint };
type Person = Omit<StageTile, "key" | "kind" | "track">;

const alice: Person = { name: "Alice", avatarUrl: avatarDataUrl };
const bob: Person = { name: "Bob", isSpeaking: true };
const carol: Person = { name: "Carol", isMuted: true };
const dave: Person = { name: "Dave" };

/** チャットを開いたときに左に出す、チャンネルの本文の代わり（通話の画面の並べ方を見るためのもの）。 */
function ChatPlaceholder() {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center border-b px-4 text-sm font-semibold">
        # 定例ミーティング
      </div>
      <ul className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-sm">
        {["資料を共有します", "見えています", "次のページお願いします", "了解です"].map(
          (text, i) => (
            <li key={text}>
              <span className="font-semibold">{["Bob", "Alice", "Carol", "Bob"][i]}</span>
              <p className="text-muted-foreground">{text}</p>
            </li>
          ),
        )}
      </ul>
      <div className="m-3 rounded-xl border px-3 py-2 text-sm text-muted-foreground">
        メッセージを入力
      </div>
    </div>
  );
}

interface CallScreenStoryProps {
  tiles: StoryTile[];
  initialChatOpen?: boolean;
  status?: string;
  /** SFU の部屋など、カメラと画面共有を送れないとき。 */
  videoDisabledReason?: string | null;
}

/** 通話中のチャンネルの画面。操作は手元の状態だけを変える。 */
function CallScreenStory({
  tiles,
  initialChatOpen = false,
  status = "4 人が参加中",
  videoDisabledReason = null,
}: CallScreenStoryProps) {
  const [chatOpen, setChatOpen] = useState(initialChatOpen);
  const [muted, setMuted] = useState(false);
  const [camera, setCamera] = useState(true);
  const [sharing, setSharing] = useState(false);
  const shown = usePaintedTiles<StageTile>(tiles);
  const [popout, setPopout] = useState<Window | null>(null);
  useEffect(() => {
    if (!popout) return;
    const stop = syncCallWindow(popout);
    const onClosed = () => setPopout(null);
    popout.addEventListener("pagehide", onClosed);
    return () => {
      stop();
      popout.removeEventListener("pagehide", onClosed);
    };
  }, [popout]);
  const controls = (
    <CallControls
      isMuted={muted}
      onToggleMute={() => setMuted((v) => !v)}
      onLeave={() => {}}
      menus={<StoryCallMenus slots={2} grouped />}
      more={<StoryCallMoreMenu />}
      camera={{
        on: camera && !videoDisabledReason,
        disabledReason: videoDisabledReason,
        onToggle: () => setCamera((v) => !v),
      }}
      screen={{
        on: sharing && !videoDisabledReason,
        disabledReason: videoDisabledReason,
        supported: true,
        onToggle: () => setSharing((v) => !v),
      }}
    />
  );
  // 別のウィンドウに出している間は、そのウィンドウに描き、こちらにはチャットだけを出す
  if (popout)
    return (
      <>
        {createPortal(
          <CallPortalContainerContext.Provider value={popout.document.body}>
            <CallPane
              channelName="# 定例ミーティング"
              status={status}
              tiles={shown}
              inWindow
              onMinimize={() => {
                popout.close();
                setPopout(null);
              }}
              controls={controls}
            />
          </CallPortalContainerContext.Provider>,
          popout.document.body,
        )}
        <ChatPlaceholder />
      </>
    );
  return (
    <CallChannelLayout
      chatOpen={chatOpen}
      chat={<ChatPlaceholder />}
      call={
        <CallPane
          channelName="# 定例ミーティング"
          status={status}
          tiles={shown}
          chatOpen={chatOpen}
          onChatOpenChange={setChatOpen}
          onMinimize={() => {}}
          onPopOut={() => void openCallWindow("通話 - # 定例ミーティング").then(setPopout)}
          controls={controls}
        />
      }
    />
  );
}

const meta = {
  title: "Features/Calls/CallScreen",
  component: CallScreenStory,
  parameters: { a11y: { test: "error" }, layout: "fullscreen" },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="h-[44rem] max-h-dvh w-full bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof CallScreenStory>;

export default meta;
type Story = StoryObj<typeof meta>;

const cameras: StoryTile[] = [
  { ...alice, key: "a", kind: "camera", isSelf: true, track: null, paint: ["Alice", 200] },
  { ...bob, key: "b", kind: "camera", track: null, paint: ["Bob", 20] },
  { ...carol, key: "c", kind: "camera", track: null, paint: ["Carol", 120] },
  // カメラをオフにしている人も、アバターのタイルで出す
  { ...dave, key: "d", kind: "camera", track: null },
];

const withScreen: StoryTile[] = [
  { ...bob, key: "bs", kind: "screen", track: null, paint: ["Slides", 260, 1280, 720] },
  ...cameras,
];

/** 画面共有がないときは、全員のタイルを一覧で並べる。カメラをオフにしている人はアバターで出す。 */
export const Grid: Story = {
  args: { tiles: cameras },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("region", { name: "通話" })).toBeInTheDocument();
    const daveTile = () => within(screen.getByRole("figure", { name: "Dave" }));
    // 画面共有がない一覧から、カメラを切っている参加者のアバターも拡大できる。
    await userEvent.click(daveTile().getByRole("button", { name: "Daveを大きく表示" }));
    await userEvent.click(await daveTile().findByRole("button", { name: "一覧の表示に戻す" }));
    await expect(await daveTile().findByRole("button", { name: "Daveを大きく表示" })).toBeVisible();
    // 通話バーと同じく、招待も下の操作に並べる
    await userEvent.click(screen.getByRole("button", { name: "メンバーを招待" }));
    await expect(await screen.findByRole("checkbox", { name: /Dave/ })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    // 画面共有・カメラ・マイク・三点・退出の順に並べる
    const order = ["画面を共有", "カメラ", "ミュート", "その他の操作", "通話から退出"];
    const labels = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? "");
    const positions = order.map((name) => labels.findIndex((label) => label.includes(name)));
    await expect(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]))).toBe(true);
    // 三点のボタンは項目の一覧を出し、選ぶとその設定に切り替わる
    await userEvent.click(screen.getByRole("button", { name: "その他の操作" }));
    await userEvent.click(await screen.findByRole("button", { name: "オーディオデバイス" }));
    await expect(await screen.findByText(/機器の選択は/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "一覧に戻る" }));
    await userEvent.click(await screen.findByRole("button", { name: "通信状況" }));
    await expect(await screen.findByText(/通話の状態/)).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    // チャットは既定で格納している
    await expect(screen.getByRole("button", { name: "チャットを表示" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  }),
};

/** 画面共有があれば大きく出し、ほかの人は下に小さく並べる。 */
export const ScreenShareFocused: Story = {
  args: { tiles: withScreen },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("figure", { name: "Bob の画面" })).toBeInTheDocument();
    await expect(screen.getByRole("button", { name: "一覧の表示に戻す" })).toBeInTheDocument();
  }),
};

/** タイルを押すとそのタイルを大きく出し、もう一度押すと一覧に戻る。 */
export const SwitchFocus: Story = {
  args: { tiles: withScreen },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Carolを大きく表示" }));
    await expect(
      await screen.findByRole("button", { name: "一覧の表示に戻す" }),
    ).toBeInTheDocument();
    await expect(
      screen.getByRole("button", { name: "Bob の画面を大きく表示" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "一覧の表示に戻す" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "一覧の表示に戻す" })).not.toBeInTheDocument(),
    );
  }),
};

/** チャットを開くと、チャットを左に、通話を右に並べる。 */
export const ChatOpen: Story = {
  args: { tiles: withScreen, initialChatOpen: true },
  play: playForImplementation(async () => {
    await expect(await screen.findByText("資料を共有します")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "チャットを隠す" }));
    await waitFor(() => expect(screen.queryByText("資料を共有します")).not.toBeVisible());
  }),
};

/** SFU の部屋（音声だけ）。全員をアバターで出し、カメラと画面共有のボタンは理由付きで押せない。 */
export const AudioOnly: Story = {
  args: {
    tiles: [
      { ...alice, key: "a", kind: "camera", isSelf: true, track: null },
      { ...bob, key: "b", kind: "camera", track: null },
      { ...carol, key: "c", kind: "camera", track: null },
      { ...dave, key: "d", kind: "camera", track: null },
      { name: "Erin", key: "e", kind: "camera", track: null },
      { name: "Frank", key: "f", kind: "camera", track: null },
      { name: "Grace", key: "g", kind: "camera", track: null },
    ],
    status: "7 人が参加中",
    videoDisabledReason: "大人数の通話では映像を使えません",
  },
};

/** 名前が長くても、見出しとタイルの中で切り詰める。 */
export const LongNames: Story = {
  args: {
    tiles: [
      {
        key: "ls",
        kind: "screen",
        name: "とても長い表示名のユーザーさん（研究室・プロジェクトマネージャー）",
        track: null,
        paint: ["Spreadsheet", 140, 1280, 720],
      },
      {
        key: "l",
        kind: "camera",
        name: "とても長い表示名のユーザーさん（研究室・プロジェクトマネージャー）",
        track: null,
      },
    ],
  },
};

/** スマートフォンの幅。チャットを開くと、通話を上、チャットを下に並べる。 */
export const Mobile: Story = {
  args: { tiles: withScreen },
  globals: { viewport: { value: "mobile" } },
};

export const MobileChatOpen: Story = {
  args: { tiles: withScreen, initialChatOpen: true },
  globals: { viewport: { value: "mobile" } },
};
