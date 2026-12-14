import { memo } from "react";
import { useTranslation } from "react-i18next";
import { ContextMenu } from "@base-ui/react/context-menu";
import { useRef, type ReactElement } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { toast } from "sonner";

import { usePinnedChannels } from "../../hooks/usePinnedChannels";
import { Button } from "../ui/button";
import { cn } from "cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

export type PinMoveActions = {
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
};

/**
 * チャンネル・DM のピン留めメニュー。ピン中は解除と並び替えを出す。
 * 並び替えは手元の順序を受けて `reorderPins` に渡す。
 */
export const ChannelPinMenu = memo(function ChannelPinMenu({
  channelId,
  itemLabel,
  isDm = false,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
  className,
  row,
}: {
  channelId: string;
  /** 対象のチャンネル名・DM 名。読み上げで、どの行のメニューかを区別する。 */
  itemLabel?: string;
  isDm?: boolean;
  className?: string;
  row?: ReactElement;
} & PinMoveActions) {
  const { t } = useTranslation();
  const pins = usePinnedChannels();
  const pinned = pins.isPinned(channelId);
  const pending = pins.pending.has(channelId);
  const rowRef = useRef<HTMLElement | null>(null);
  const menuOpen = useRef(false);
  if (!pins.available) {
    return row ?? null;
  }
  const label = itemLabel
    ? t(isDm ? "channelPins.dmMenu" : "channelPins.channelMenu", { name: itemLabel })
    : t("channelPins.menu");

  const items = (
    <>
      <DropdownMenuItem
        className="min-h-11"
        disabled={pending}
        onClick={() => {
          void (pinned ? pins.unpinChannel(channelId) : pins.pinChannel(channelId));
        }}
      >
        {pinned ? <PinOffIcon /> : <PinIcon />}
        {t(pinned ? "channelPins.unpin" : "channelPins.pin")}
      </DropdownMenuItem>
      {pinned && (onMoveUp || onMoveDown) ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="min-h-11"
            disabled={pending || !canMoveUp}
            onClick={onMoveUp}
          >
            <ArrowUpIcon />
            {t("channelPins.moveUp")}
          </DropdownMenuItem>
          <DropdownMenuItem
            className="min-h-11"
            disabled={pending || !canMoveDown}
            onClick={onMoveDown}
          >
            <ArrowDownIcon />
            {t("channelPins.moveDown")}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );

  if (row) {
    return (
      <ContextMenu.Root
        onOpenChange={(open) => {
          menuOpen.current = open;
        }}
      >
        <ContextMenu.Trigger
          ref={(element) => {
            rowRef.current = element;
          }}
          render={row}
          aria-haspopup="menu"
          aria-keyshortcuts="Shift+F10 ContextMenu"
          onKeyDown={(event) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            event.currentTarget.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: bounds.left,
                clientY: bounds.bottom,
              }),
            );
          }}
          onTouchEnd={(event) => {
            // 長押しの指を離したときに、同じタッチでリンクの遷移やメニューの外側の押下を起こさない。
            if (menuOpen.current) event.preventDefault();
          }}
          onClickCapture={(event) => {
            if (menuOpen.current) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        />
        <DropdownMenuContent aria-label={label} finalFocus={() => rowRef.current}>
          {items}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="min-h-11"
            onClick={async () => {
              const link = rowRef.current;
              if (!(link instanceof HTMLAnchorElement)) return;
              try {
                await navigator.clipboard.writeText(link.href);
                toast.success(t("channels.linkCopied"));
              } catch {
                toast.error(t("channels.linkCopyFailed"));
              }
            }}
          >
            <LinkIcon />
            {t("channels.copyLink")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </ContextMenu.Root>
    );
  }

  return (
    <DropdownMenu>
      {/* 書き込み中もトリガーを有効にしてフォーカスを戻せるようにする。二重操作は項目側で止める。 */}
      <span className={cn("inline-flex", pending && "opacity-50", className)}>
        <DropdownMenuTrigger
          aria-label={label}
          title={label}
          render={
            <Button type="button" variant="ghost" size="icon-sm" className="size-9 md:size-7" />
          }
        >
          <MoreHorizontalIcon />
        </DropdownMenuTrigger>
      </span>
      <DropdownMenuContent align="end">{items}</DropdownMenuContent>
    </DropdownMenu>
  );
});
