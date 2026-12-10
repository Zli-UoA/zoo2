import { Link } from "@tanstack/react-router";
import { HeadphonesIcon, Maximize2Icon, MicOffIcon, MonitorUpIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/utils";
import { AppAvatar } from "../chat/AppIdentity";
import { buttonVariants } from "../ui/button";

export interface CallBarParticipant {
  key: string;
  name: string;
  avatarUrl?: string | null;
  isMuted: boolean;
  isSpeaking: boolean;
}

export interface CallBarOutgoingInvite {
  id: string;
  /** 呼んでいる相手の名前。 */
  name: string;
  onCancel: () => void;
}

export interface CallBarViewProps {
  channelId: string;
  channelName: string;
  /** 接続を待っている間（点が黄色く点滅し、人数の代わりに「接続中…」を出す）。 */
  connecting: boolean;
  participants: CallBarParticipant[];
  outgoing?: CallBarOutgoingInvite[];
  /** 自分が画面を共有している。 */
  sharingScreen?: boolean;
  /** 操作のボタン（`CallControls`）。 */
  controls: ReactNode;
  /** 通話バーの上に出す映像（`CallStage`）。 */
  stage?: ReactNode;
  /**
   * 右上の拡大ボタンを押したとき。ボタンは通話のチャンネルへ移り、通話の画面を開く。
   * 同じチャンネルで通話の画面を閉じていたときに開き直すのに使う。
   */
  onOpenCallScreen?: () => void;
}

/** 右下に浮かぶ通話バーの見た目。通話の状態は `CallBar` が渡す。 */
export function CallBarView({
  channelId,
  channelName,
  connecting,
  participants,
  outgoing = [],
  sharingScreen = false,
  controls,
  stage,
  onOpenCallScreen,
}: CallBarViewProps) {
  const { t } = useTranslation();
  return (
    <div className="fixed right-4 bottom-4 left-4 z-50 flex flex-col gap-2 md:left-auto md:w-[28rem]">
      {stage}
      <aside
        aria-label={t("call.inCall")}
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border bg-card/95 px-4 py-2.5 shadow-xl backdrop-blur supports-backdrop-filter:bg-card/85"
      >
        <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
          <div className="relative flex size-3 shrink-0 items-center justify-center">
            {connecting ? (
              <span className="relative inline-flex size-2.5 animate-pulse rounded-full bg-warning" />
            ) : (
              <>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-75" />
                <span className="relative inline-flex size-2.5 rounded-full bg-success" />
              </>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <HeadphonesIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <Link
                to="/channels/$channelId"
                params={{ channelId }}
                className="truncate text-xs font-semibold hover:underline"
              >
                {channelName}
              </Link>
            </div>

            {outgoing.map((invite) => (
              <div
                key={invite.id}
                className="mt-0.5 flex items-center gap-1 text-micro text-muted-foreground"
              >
                <span className="min-w-0 truncate">{t("call.calling", { name: invite.name })}</span>
                <button
                  type="button"
                  className="-m-1 shrink-0 rounded-full p-1.5 hover:bg-muted"
                  aria-label={t("call.cancelInvite", { name: invite.name })}
                  title={t("call.cancelInvite", { name: invite.name })}
                  onClick={invite.onCancel}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              </div>
            ))}

            <div className="mt-0.5 flex items-center gap-1">
              <span className="text-micro text-muted-foreground">
                {connecting
                  ? t("call.connecting")
                  : t("call.participantCount", { count: participants.length })}
              </span>
              <div className="flex -space-x-1 overflow-hidden">
                {participants.slice(0, 4).map((p) => {
                  const statusDetails: string[] = [];
                  if (p.isSpeaking) statusDetails.push(t("call.speaking"));
                  if (p.isMuted) statusDetails.push(t("call.muted"));
                  const label =
                    statusDetails.length > 0 ? `${p.name} (${statusDetails.join(", ")})` : p.name;
                  return (
                    <div
                      key={p.key}
                      role="img"
                      aria-label={label}
                      title={label}
                      className={cn(
                        "relative flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium transition-shadow",
                        p.isSpeaking && "ring-2 ring-success",
                      )}
                    >
                      <AppAvatar label={p.name} src={p.avatarUrl} className="size-5" />
                      {p.isMuted ? (
                        <span
                          aria-hidden="true"
                          className="absolute -right-0.5 -bottom-0.5 rounded-full bg-destructive p-0.5 text-destructive-foreground"
                        >
                          <MicOffIcon className="size-2" />
                        </span>
                      ) : null}
                    </div>
                  );
                })}
                {participants.length > 4 ? (
                  <div className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-3xs text-muted-foreground">
                    +{participants.length - 4}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          {/* 操作のボタンが次の行へ折り返すので、この行の右端が通話バーの右上になる */}
          <Link
            to="/channels/$channelId"
            params={{ channelId }}
            onClick={onOpenCallScreen}
            aria-label={t("call.openCallScreen")}
            title={t("call.openCallScreen")}
            className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "self-start")}
          >
            <Maximize2Icon />
          </Link>
        </div>

        <div className="ml-auto">{controls}</div>
        {sharingScreen ? (
          // 文字は小さいので、緑は印だけに使い、文字はコントラストの足りる色にする
          <p
            role="status"
            className="flex w-full items-center gap-1.5 text-micro text-muted-foreground"
          >
            <MonitorUpIcon className="size-3 shrink-0 text-success" aria-hidden="true" />
            {t("call.sharingScreen")}
          </p>
        ) : null}
      </aside>
    </div>
  );
}
