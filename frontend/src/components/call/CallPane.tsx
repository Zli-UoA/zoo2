import {
  MessageSquareIcon,
  MessageSquareOffIcon,
  PictureInPicture2Icon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import type { CallBarOutgoingInvite } from "./CallBarView";
import type { StageTile } from "./CallStage";
import { VideoTile } from "./VideoTile";

export interface CallPaneProps {
  /** 通話しているチャンネルの名前。 */
  channelName: string;
  /** 参加人数や接続中などの状態。 */
  status: string;
  /** 参加者のタイル。映像のない人もアバターのタイルで渡す。 */
  tiles: StageTile[];
  /** チャットの開閉。別のウィンドウに出すときは渡さない（チャットのボタンを出さない）。 */
  chatOpen?: boolean;
  onChatOpenChange?: (open: boolean) => void;
  /** 通話の画面を閉じて、右下の通話バーに戻す。`inWindow` のときは、メインのウィンドウに戻す。 */
  onMinimize?: () => void;
  /** 通話の画面を別のウィンドウに出す。 */
  onPopOut?: () => void;
  /** 別のウィンドウに出している。全画面のボタンは出さない（小さいウィンドウでは要らない）。 */
  inWindow?: boolean;
  /** 呼び出し中の相手。通話バーと同じく、取り消せる。 */
  outgoing?: CallBarOutgoingInvite[];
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
  chatOpen = false,
  onChatOpenChange,
  onMinimize,
  onPopOut,
  inWindow = false,
  outgoing = [],
  controls,
  className,
}: CallPaneProps) {
  const { t } = useTranslation();
  const minimizeLabel = inWindow ? t("call.popIn") : t("call.minimizePane");
  const minimizeIcon = inWindow ? (
    <SquareArrowDownLeftIcon className="size-4" />
  ) : (
    <PictureInPicture2Icon className="size-4" />
  );
  // undefined: 自動（画面共有があれば最初の画面共有）、null: 一覧、文字列: 選んだタイル
  const [chosenKey, setChosenKey] = useState<string | null | undefined>(undefined);
  const autoKey = tiles.find((tile) => tile.kind === "screen")?.key ?? null;
  const liveKey =
    chosenKey === undefined || (chosenKey !== null && !tiles.some((tile) => tile.key === chosenKey))
      ? autoKey
      : chosenKey;
  // タイルを全画面で出している間は、並べ方を変えない。注目表示と一覧ではタイルの親が違うので、
  // 画面共有が始まるなどで並べ方が変わるとタイルを作り直し、全画面が解けてしまう。
  const sectionRef = useRef<HTMLElement>(null);
  const [frozenKey, setFrozenKey] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    // 別のウィンドウに出しているときは、そのウィンドウの文書の全画面を見る
    const doc = sectionRef.current?.ownerDocument ?? document;
    const onChange = () => {
      const el = doc.fullscreenElement;
      const inside = !!el && !!sectionRef.current?.contains(el);
      setFrozenKey((prev) => (inside ? (prev === undefined ? liveKey : prev) : undefined));
    };
    doc.addEventListener("fullscreenchange", onChange);
    return () => doc.removeEventListener("fullscreenchange", onChange);
  }, [liveKey]);
  // 固定した注目のタイルが消えても（画面共有の終了など）、全画面の間は注目表示の並べ方を保ち、
  // 大きいタイルの場所を空けておく。一覧に戻すと、下の列のタイルを作り直してしまう。
  const focusedKey = frozenKey !== undefined ? frozenKey : liveKey;
  const focused = tiles.find((tile) => tile.key === focusedKey) ?? null;
  const focusLayout = focusedKey !== null && (focused !== null || frozenKey !== undefined);
  const others = focused ? tiles.filter((tile) => tile.key !== focused.key) : tiles;

  const renderTile = ({ key, ...tile }: StageTile, className?: string) => {
    const label = tile.kind === "screen" ? t("call.screenOf", { name: tile.name }) : tile.name;
    const isFocused = key === focusedKey;
    return (
      <VideoTile
        key={key}
        {...tile}
        allowFullscreen={!inWindow}
        // 大きく出しているタイルだけ拡大できる（一覧の小さいタイルと、通話バーの上の小さいステージでは出さない）
        zoomable={isFocused}
        zoomableInFullscreen
        activateLabel={isFocused ? t("call.unfocusTile") : t("call.focusTile", { name: label })}
        // 全画面の間は並べ方を固定しているので、押しても注目を変えない（変えると、全画面を
        // 抜けたときに、押した覚えのない並べ方に替わる）
        onActivate={
          frozenKey === undefined ? () => setChosenKey(isFocused ? null : key) : undefined
        }
        className={className}
      />
    );
  };

  return (
    <section
      ref={sectionRef}
      aria-label={t("call.paneLabel")}
      // 低いとき（スマートフォンでチャットに入力している間など）は、見出しと小さいタイルの列を
      // 畳み、画面共有を読める高さを残す
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background [container-name:callpane] [container-type:size]",
        className,
      )}
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 [@container_callpane_(max-height:24rem)]:hidden">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{channelName}</h2>
          <p className="truncate text-micro text-muted-foreground">{status}</p>
        </div>
        {onPopOut ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("call.popOut")}
            title={t("call.popOut")}
            onClick={onPopOut}
          >
            <SquareArrowOutUpRightIcon />
          </Button>
        ) : null}
        {onMinimize ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={minimizeLabel}
            title={minimizeLabel}
            onClick={onMinimize}
          >
            {minimizeIcon}
          </Button>
        ) : null}
      </header>
      {outgoing.length > 0 ? (
        <ul className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-b px-4 py-1.5 text-xs text-muted-foreground">
          {outgoing.map((invite) => (
            <li key={invite.id} className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 truncate">{t("call.calling", { name: invite.name })}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                shape="circle"
                aria-label={t("call.cancelInvite", { name: invite.name })}
                title={t("call.cancelInvite", { name: invite.name })}
                onClick={invite.onCancel}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="@container flex min-h-0 flex-1 flex-col gap-2 p-3">
        {focusLayout ? (
          <>
            {/* 大きいタイルは、領域の幅と高さの両方に収まる 16:9 にする */}
            <div className="flex min-h-0 flex-1 items-center justify-center [container-type:size]">
              {focused ? renderTile(focused, "w-[min(100cqw,calc(100cqh*16/9))]") : null}
            </div>
            {others.length > 0 ? (
              <ul className="flex shrink-0 gap-2 overflow-x-auto pb-1 [@container_callpane_(max-height:30rem)]:hidden">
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
      <footer className="flex shrink-0 flex-wrap items-center justify-center gap-1.5 border-t px-4 py-3 [@container_callpane_(max-height:24rem)]:py-1.5">
        {onPopOut ? (
          // 低くて見出しを畳んでいる間は、見出しのボタン（別のウィンドウ・小さくする）を下端に出す
          <span className="hidden [@container_callpane_(max-height:24rem)]:contents">
            <Button
              type="button"
              variant="secondary"
              size="icon-lg"
              shape="circle"
              aria-label={t("call.popOut")}
              title={t("call.popOut")}
              onClick={onPopOut}
            >
              <SquareArrowOutUpRightIcon />
            </Button>
          </span>
        ) : null}
        {onMinimize ? (
          <span className="hidden [@container_callpane_(max-height:24rem)]:contents">
            <Button
              type="button"
              variant="secondary"
              size="icon-lg"
              shape="circle"
              aria-label={minimizeLabel}
              title={minimizeLabel}
              onClick={onMinimize}
            >
              {minimizeIcon}
            </Button>
          </span>
        ) : null}
        {onChatOpenChange ? (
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
        ) : null}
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
  // 横に並べるのは、チャットにスレッド（幅 20rem）を開いても投稿一覧の幅が残る広さ（72rem）から。
  // それより狭いときは、通話を上、チャットを下に重ねる。
  return (
    <div className="@container/call-channel h-full min-h-0">
      <div className="flex h-full min-h-0 flex-col @6xl/call-channel:flex-row">
        <div
          hidden={Boolean(call) && !chatOpen}
          className={
            !call
              ? "flex min-h-0 min-w-0 flex-1 flex-col"
              : chatOpen
                ? "order-2 flex min-h-0 min-w-0 flex-1 flex-col @6xl/call-channel:order-1"
                : "hidden"
          }
        >
          {chat}
        </div>
        {call ? (
          <div
            className={
              chatOpen
                ? "order-1 flex h-1/2 min-h-0 shrink-0 border-b @6xl/call-channel:order-2 @6xl/call-channel:h-auto @6xl/call-channel:w-[min(45%,36rem)] @6xl/call-channel:border-b-0 @6xl/call-channel:border-l"
                : "flex min-h-0 min-w-0 flex-1"
            }
          >
            {call}
          </div>
        ) : null}
      </div>
    </div>
  );
}
