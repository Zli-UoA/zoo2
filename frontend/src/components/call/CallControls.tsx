import { Popover } from "@base-ui/react/popover";
import {
  ActivityIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MicIcon,
  MicOffIcon,
  MonitorUpIcon,
  MoreVerticalIcon,
  PhoneOffIcon,
  Settings2Icon,
  VideoIcon,
  VideoOffIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { useCallPortalContainer } from "./call-portal";

export interface CallVideoControl {
  on: boolean;
  /** 押せない理由（SFU の部屋・接続中など）。あれば押せなくし、操作名に理由を添える。 */
  disabledReason: string | null;
  onToggle: () => void;
}

export interface CallControlsProps {
  isMuted: boolean;
  onToggleMute: () => void;
  onLeave: () => void;
  /** カメラ。映像に対応していない環境では渡さない。 */
  camera?: CallVideoControl;
  /** 画面共有。映像に対応していない環境では渡さない。`supported` が false なら押せない。 */
  screen?: CallVideoControl & { supported: boolean };
  /** 招待・状態・機器の設定など、ポップオーバーを開くボタン。操作のボタンの前に並べる。 */
  menus?: ReactNode;
  /** 三点のボタン（`CallMoreMenu`）。退出のボタンのすぐ左に置く。 */
  more?: ReactNode;
  className?: string;
}

/** 通話の操作のボタン（画面共有・カメラ・ミュート・退出）。通話バーと通話の画面で使う。 */
export function CallControls({
  isMuted,
  onToggleMute,
  onLeave,
  camera,
  screen,
  menus,
  more,
  className,
}: CallControlsProps) {
  const { t } = useTranslation();
  const cameraLabel = camera?.on ? t("call.cameraOff") : t("call.cameraOn");
  const screenLabel = !screen?.supported
    ? t("call.screenShareUnsupported")
    : screen.on
      ? t("call.screenShareStop")
      : t("call.screenShareStart");

  return (
    <div className={cn("flex flex-wrap items-center justify-center gap-1.5", className)}>
      {menus}
      {screen ? (
        <Button
          type="button"
          variant={screen.on ? "default" : "secondary"}
          size="icon-lg"
          shape="circle"
          aria-pressed={screen.on}
          aria-label={screenLabel}
          aria-description={screen.disabledReason ?? undefined}
          title={screen.disabledReason ?? screenLabel}
          disabled={!!screen.disabledReason || !screen.supported}
          onClick={screen.onToggle}
        >
          <MonitorUpIcon className="size-4" />
        </Button>
      ) : null}
      {camera ? (
        <Button
          type="button"
          variant={camera.on ? "default" : "secondary"}
          size="icon-lg"
          shape="circle"
          aria-pressed={camera.on}
          aria-label={cameraLabel}
          aria-description={camera.disabledReason ?? undefined}
          title={camera.disabledReason ?? cameraLabel}
          disabled={!!camera.disabledReason}
          onClick={camera.onToggle}
        >
          {camera.on ? <VideoIcon className="size-4" /> : <VideoOffIcon className="size-4" />}
        </Button>
      ) : null}
      <Button
        type="button"
        variant={isMuted ? "destructive" : "secondary"}
        size="icon-lg"
        shape="circle"
        aria-label={isMuted ? t("call.unmute") : t("call.mute")}
        title={isMuted ? t("call.unmute") : t("call.mute")}
        onClick={onToggleMute}
      >
        {isMuted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
      </Button>
      {more}
      <Button
        type="button"
        variant="destructive"
        size="icon-lg"
        shape="circle"
        aria-label={t("call.leave")}
        title={t("call.leave")}
        onClick={onLeave}
      >
        <PhoneOffIcon className="size-4" />
      </Button>
    </div>
  );
}

export interface CallMenuProps {
  /** ボタンの名前。ポップオーバーの見出しにも使う。 */
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  /** 状態の一覧など、幅の要る中身。 */
  wide?: boolean;

  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/** 通話の操作の並びに置く、ポップオーバーを開く丸いボタン（招待・状態・機器の設定）。 */
export function CallMenu({ label, icon, disabled, wide, onOpenChange, children }: CallMenuProps) {
  const portalContainer = useCallPortalContainer();
  return (
    <Popover.Root onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="secondary"
            size="icon-lg"
            shape="circle"
            aria-label={label}
            title={label}
            disabled={disabled}
          />
        }
      >
        {icon}
      </Popover.Trigger>
      <Popover.Portal container={portalContainer}>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[60]">
          <Popover.Popup
            className={
              wide
                ? "max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
                : "max-h-[70vh] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
            }
          >
            <Popover.Title className="mb-3 text-sm font-semibold">{label}</Popover.Title>
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface CallMoreMenuProps {
  /** オーディオデバイスの選択（`CallDeviceSelects`）。 */
  devices: ReactNode;
  /** 通信状況（`CallStatusPanel`）。 */
  status: ReactNode;
}

type MoreView = "list" | "devices" | "status";

/**
 * 三点のボタン。開くと項目の一覧（オーディオデバイス・通信状況）を出し、項目を選ぶと
 * 同じポップオーバーの中でその設定に切り替える。機器の選択肢を開いても閉じないよう、
 * メニューではなくポップオーバーで作る。
 */
export function CallMoreMenu({ devices, status }: CallMoreMenuProps) {
  const { t } = useTranslation();
  const portalContainer = useCallPortalContainer();
  const [view, setView] = useState<MoreView>("list");
  const label = t("call.more");
  const items: { key: Exclude<MoreView, "list">; label: string; icon: ReactNode }[] = [
    { key: "devices", label: t("call.devicesButton"), icon: <Settings2Icon /> },
    { key: "status", label: t("call.statusButton"), icon: <ActivityIcon /> },
  ];
  const current = items.find((item) => item.key === view);

  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (!open) setView("list");
      }}
    >
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="secondary"
            size="icon-lg"
            shape="circle"
            aria-label={label}
            title={label}
          />
        }
      >
        <MoreVerticalIcon className="size-4" />
      </Popover.Trigger>
      <Popover.Portal container={portalContainer}>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[60]">
          <Popover.Popup
            className={
              current
                ? "max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
                : "w-[min(18rem,calc(100vw-2rem))] rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl outline-none"
            }
          >
            {current ? (
              <>
                <div className="mb-3 flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("call.moreBack")}
                    title={t("call.moreBack")}
                    onClick={() => setView("list")}
                  >
                    <ChevronLeftIcon />
                  </Button>
                  <Popover.Title className="text-sm font-semibold">{current.label}</Popover.Title>
                </div>
                {view === "devices" ? devices : status}
              </>
            ) : (
              <>
                <Popover.Title className="sr-only">{label}</Popover.Title>
                <ul className="flex flex-col">
                  {items.map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0"
                        onClick={() => setView(item.key)}
                      >
                        {item.icon}
                        <span className="flex-1">{item.label}</span>
                        <ChevronRightIcon className="text-muted-foreground" />
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
