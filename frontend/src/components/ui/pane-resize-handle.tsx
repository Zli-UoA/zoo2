"use client";

import { cn } from "cn";
import type { ComponentProps } from "react";

export interface PaneResizeHandleProps extends Omit<
  ComponentProps<"div">,
  "role" | "aria-orientation" | "aria-valuemin" | "aria-valuemax" | "aria-valuenow"
> {
  /** スクリーンリーダー向けの操作名（例:「チャンネル一覧の幅を調整」）。 */
  label: string;
  /** 対象ペインの DOM id。 */
  controls?: string;
  /** 現在の有効幅（px）。折りたたみ中は 0。 */
  value: number;
  min: number;
  max: number;
  valueText?: string;
  collapsed?: boolean;
  dragging?: boolean;
  /** ドラッグ中に折りたたみスナップ閾値を下回っているか。 */
  snapCollapse?: boolean;
  disabled?: boolean;
}

/**
 * 左右ペインの境界に置くリサイズハンドル（WAI-ARIA Window Splitter パターン）。
 *
 * レイアウト幅を 0px に保ちながら 12px の当たり判定を既存の境界線へ重ねる。
 * 通常時は既存の 1px 罫線に溶け込み、ホバー・キーボードフォーカス・ドラッグ中のみ
 * インジケーターを強調する。
 */
export function PaneResizeHandle({
  label,
  controls,
  value,
  min,
  max,
  valueText,
  collapsed = false,
  dragging = false,
  snapCollapse = false,
  disabled = false,
  className,
  ...props
}: PaneResizeHandleProps) {
  return (
    <div
      role="separator"
      data-slot="pane-resize-handle"
      data-collapsed={collapsed ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-snap-collapse={snapCollapse ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      tabIndex={disabled ? -1 : 0}
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      className={cn(
        "group/resize relative z-10 flex shrink-0 self-stretch items-center justify-center touch-none outline-none select-none",
        collapsed ? "ml-0 -mr-2.5 w-2.5 justify-start" : "-mx-1.5 w-3",
        disabled ? "pointer-events-none cursor-default" : "cursor-col-resize",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        data-slot="pane-resize-line"
        className={cn(
          "pointer-events-none h-full transition-colors",
          collapsed ? "w-0.5" : "w-0.5",
          !disabled && "bg-transparent group-hover/resize:bg-ring/55",
          !disabled &&
            "group-focus-visible/resize:bg-ring group-focus-visible/resize:ring-2 group-focus-visible/resize:ring-ring/40",
          dragging && !snapCollapse && "w-0.5 bg-ring",
          snapCollapse && "w-1 bg-warning-strong",
          disabled && "bg-transparent",
        )}
      />
      <span
        aria-hidden="true"
        data-slot="pane-resize-grip"
        className={cn(
          "pointer-events-none absolute h-8 w-1 rounded-full transition-opacity",
          collapsed ? "left-0.5" : "",
          "opacity-0",
          !disabled &&
            "bg-ring/80 group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100",
          dragging && !snapCollapse && "bg-ring opacity-100",
          snapCollapse && "bg-warning-strong opacity-100",
        )}
      />
    </div>
  );
}
