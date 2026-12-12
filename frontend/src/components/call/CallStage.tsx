import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { VideoTile, type VideoTileProps } from "./VideoTile";

export interface StageTile extends VideoTileProps {
  key: string;
}

export interface CallStageProps {
  tiles: StageTile[];
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  className?: string;
}

/**
 * 通話の映像をまとめて出すパネル。画面共有を大きく、カメラをその下に並べる。映像が 1 つも無ければ出さない。
 * 置き場所（通話バーの上など）は呼び出し側が決める。
 */
export function CallStage({ tiles, collapsed, onCollapsedChange, className }: CallStageProps) {
  const { t } = useTranslation();
  if (tiles.length === 0) return null;
  const screens = tiles.filter((tile) => tile.kind === "screen");
  const cameras = tiles.filter((tile) => tile.kind === "camera");

  return (
    <section
      aria-label={t("call.stageTitle")}
      className={cn(
        "rounded-2xl border bg-card/95 p-2 shadow-xl backdrop-blur supports-backdrop-filter:bg-card/85",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-xs font-semibold">{t("call.stageTitle")}</h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("call.showVideo") : t("call.hideVideo")}
          title={collapsed ? t("call.showVideo") : t("call.hideVideo")}
          onClick={() => onCollapsedChange(!collapsed)}
        >
          {collapsed ? <ChevronUpIcon /> : <ChevronDownIcon />}
        </Button>
      </div>
      {collapsed ? null : (
        <div className="@container mt-2 max-h-[min(70vh,40rem)] space-y-2 overflow-y-auto">
          {screens.map(({ key, ...tile }) => (
            <VideoTile key={key} {...tile} />
          ))}
          {cameras.length > 0 ? (
            <div
              className={cn(
                "grid gap-2",
                screens.length > 0
                  ? "grid-cols-3"
                  : cameras.length === 1
                    ? "grid-cols-1"
                    : "grid-cols-1 @xs:grid-cols-2",
              )}
            >
              {cameras.map(({ key, ...tile }) => (
                <VideoTile key={key} {...tile} />
              ))}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
