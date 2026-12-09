import { MessageSquareIcon, MessageSquareOffIcon, PictureInPicture2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import type { StageTile } from "./CallStage";
import { VideoTile } from "./VideoTile";

export interface CallPaneProps {
  /** 通話しているチャンネルの名前。 */
  channelName: string;
  /** 参加人数や接続中などの状態。 */
  status: string;
  /** 参加者のタイル。映像のない人もアバターのタイルで渡す。 */
  tiles: StageTile[];
  chatOpen: boolean;
  onChatOpenChange: (open: boolean) => void;
  /** 通話の画面を閉じて、右下の通話バーに戻す。 */
  onMinimize?: () => void;
  /** 下端の操作（`CallControls`）。招待・通信状況・オーディオデバイスもここに入れる。 */
  controls: ReactNode;
  className?: string;
}

/**
 * 通話の画面。通話中のチャンネルで、スレッドの列と同じ位置に出す。画面共有があれば大きく出し
 * （注目表示）、ほかのタイルを下に並べる。タイルを押すと、そのタイルを大きく出す・一覧に戻す。
 */
export function CallPane({
  channelName,
  status,
  tiles,
  chatOpen,
  onChatOpenChange,
  onMinimize,
  controls,
  className,
}: CallPaneProps) {
  const { t } = useTranslation();
  // undefined: 自動（画面共有があれば最初の画面共有）、null: 一覧、文字列: 選んだタイル
  const [chosenKey, setChosenKey] = useState<string | null | undefined>(undefined);
  const autoKey = tiles.find((tile) => tile.kind === "screen")?.key ?? null;
  const focusedKey =
    chosenKey === undefined || (chosenKey !== null && !tiles.some((tile) => tile.key === chosenKey))
      ? autoKey
      : chosenKey;
  const focused = tiles.find((tile) => tile.key === focusedKey) ?? null;
  const others = focused ? tiles.filter((tile) => tile.key !== focused.key) : tiles;

  const renderTile = ({ key, ...tile }: StageTile, className?: string) => {
    const label = tile.kind === "screen" ? t("call.screenOf", { name: tile.name }) : tile.name;
    const isFocused = key === focusedKey;
    return (
      <VideoTile
        key={key}
        {...tile}
        allowFullscreen
        activateLabel={isFocused ? t("call.unfocusTile") : t("call.focusTile", { name: label })}
        onActivate={() => setChosenKey(isFocused ? null : key)}
        className={className}
      />
    );
  };

  return (
    <section
      aria-label={t("call.paneLabel")}
      className={cn("flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background", className)}
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{channelName}</h2>
          <p className="truncate text-micro text-muted-foreground">{status}</p>
        </div>
        {onMinimize ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("call.minimizePane")}
            title={t("call.minimizePane")}
            onClick={onMinimize}
          >
            <PictureInPicture2Icon />
          </Button>
        ) : null}
      </header>

      <div className="@container flex min-h-0 flex-1 flex-col gap-2 p-3">
        {focused ? (
          <>
            {/* 大きいタイルは、領域の幅と高さの両方に収まる 16:9 にする */}
            <div className="flex min-h-0 flex-1 items-center justify-center [container-type:size]">
              {renderTile(focused, "w-[min(100cqw,calc(100cqh*16/9))]")}
            </div>
            {others.length > 0 ? (
              <ul className="flex shrink-0 gap-2 overflow-x-auto pb-1">
                {others.map((tile) => (
                  <li key={tile.key} className="w-36 shrink-0 @lg:w-44">
                    {renderTile(tile)}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          // 中央に寄せるのは余白（my-auto）で行う。スクロールする要素の中身を中央揃えにすると、
          // 収まらないときに上端が切れて、上へスクロールできなくなる
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <ul
              className={cn(
                "mx-auto my-auto grid w-full gap-2 p-0.5",
                others.length === 1
                  ? "max-w-4xl grid-cols-1"
                  : others.length <= 4
                    ? "max-w-5xl grid-cols-1 @md:grid-cols-2"
                    : "grid-cols-1 @md:grid-cols-2 @3xl:grid-cols-3",
              )}
            >
              {others.map((tile) => (
                <li key={tile.key}>{renderTile(tile)}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* 操作はすべて下にまとめる（見出しには、通話の画面を閉じるボタンだけを置く） */}
      <footer className="flex shrink-0 flex-wrap items-center justify-center gap-1.5 border-t px-4 py-3">
        <Button
          type="button"
          variant={chatOpen ? "default" : "secondary"}
          size="icon-lg"
          shape="circle"
          aria-pressed={chatOpen}
          aria-label={chatOpen ? t("call.chatHide") : t("call.chatShow")}
          title={chatOpen ? t("call.chatHide") : t("call.chatShow")}
          onClick={() => onChatOpenChange(!chatOpen)}
        >
          {chatOpen ? (
            <MessageSquareOffIcon className="size-4" />
          ) : (
            <MessageSquareIcon className="size-4" />
          )}
        </Button>
        {controls}
      </footer>
    </section>
  );
}

export interface CallChannelLayoutProps {
  /** チャンネルの本文（メッセージ・メモ）。 */
  chat: ReactNode;
  /** 通話の画面（`CallPane`）。通話の画面を出さないときは null。 */
  call: ReactNode;
  chatOpen: boolean;
}

/**
 * 通話中のチャンネルの並べ方。チャットを格納しているときは通話の画面だけを全幅で出し、開いたときは
 * チャットを左（狭い画面では下）、通話を右（狭い画面では上）に並べる。
 */
export function CallChannelLayout({ chat, call, chatOpen }: CallChannelLayoutProps) {
  // 通話の画面を出し入れしても本文（入力中の文面・スクロール位置）を作り直さないよう、
  // チャットの要素は常に同じ位置に置き、並び順は order で変える。
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <div
        hidden={Boolean(call) && !chatOpen}
        className={
          !call
            ? "flex min-h-0 min-w-0 flex-1 flex-col"
            : chatOpen
              ? "order-2 flex min-h-0 min-w-0 flex-1 flex-col md:order-1"
              : "hidden"
        }
      >
        {chat}
      </div>
      {call ? (
        <div
          className={
            chatOpen
              ? "order-1 flex h-[45%] min-h-0 shrink-0 border-b md:order-2 md:h-auto md:w-[min(55%,48rem)] md:border-b-0 md:border-l"
              : "flex min-h-0 min-w-0 flex-1"
          }
        >
          {call}
        </div>
      ) : null}
    </div>
  );
}
