import { MaximizeIcon, MicOffIcon, MinimizeIcon, MonitorUpIcon, WifiLowIcon } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { TileQuality } from "../../lib/call/media-quality";
import { cn } from "../../lib/utils";
import { AppAvatar } from "../chat/AppIdentity";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useCallPortalContainer } from "./call-portal";
import { useFullscreen } from "./useFullscreen";

export interface VideoTileProps {
  name: string;
  avatarUrl?: string | null;
  /** 映像のトラック。無い・まだ届かないときはアバターを出す。 */
  track: MediaStreamTrack | null;
  kind: "camera" | "screen";
  isMuted?: boolean;
  isSpeaking?: boolean;
  /** 自分のカメラ。鏡像で表示する。 */
  isSelf?: boolean;
  /** 自分の送信の段階。下げているときに理由を出す（自分のタイルだけ）。 */
  quality?: TileQuality | null;
  /** 受信の回線やデコードが追いつかないため、相手にカメラを止めてもらっている（相手のタイルだけ）。 */
  receivePaused?: boolean;
  /**
   * タイルが画面に出ているか（折りたたみ・スクロールで隠れたら false）。出ていない相手の映像は、
   * 送信側に止めてもらう（docs/calls.md「受信側からの停止の依頼」）。
   */
  onVisibleChange?: (visible: boolean) => void;
  /** タイルを押したときの操作（通話の画面で、大きく出す・戻す）。`activateLabel` がその名前。 */
  onActivate?: () => void;
  activateLabel?: string;
  /** 全画面のボタンを出す（全画面を使えない環境では出さない）。 */
  allowFullscreen?: boolean;
  className?: string;
}

/** タイルが画面に出ているかを知らせる。外したときは出ていないと知らせる。 */
function useVisibility(
  ref: RefObject<HTMLElement | null>,
  onVisibleChange: ((visible: boolean) => void) | undefined,
) {
  const callbackRef = useRef(onVisibleChange);
  // 映像のタイルがアバターに替わると、コールバックは undefined になる。監視を外すときの
  // 「出ていない」は、監視していたときのコールバックへ届ける（届かないと受信の統計を取り続ける）
  if (onVisibleChange) callbackRef.current = onVisibleChange;
  const enabled = !!onVisibleChange;
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const report = (visible: boolean) => callbackRef.current?.(visible);
    // タイルを描いているウィンドウ（別のウィンドウに出しているときは、そのウィンドウ）の観測器で
    // 見る。メインのウィンドウの観測器では、別のウィンドウのタイルは交差しないと判定される
    const view = (el.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const Observer = view.IntersectionObserver;
    if (typeof Observer === "undefined") {
      report(true);
      return () => report(false);
    }
    const observer = new Observer((entries) => {
      const last = entries[entries.length - 1];
      if (last) report(last.isIntersecting);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      report(false);
    };
  }, [enabled, ref]);
}

/** 届いているフレームがあるか。相手が止めた・回線で止めたときは `mute` になる。 */
function useTrackLive(track: MediaStreamTrack | null) {
  const [live, setLive] = useState(() => !!track && !track.muted && track.readyState === "live");
  useEffect(() => {
    if (!track) {
      setLive(false);
      return;
    }
    const update = () => setLive(!track.muted && track.readyState === "live");
    update();
    track.addEventListener("mute", update);
    track.addEventListener("unmute", update);
    track.addEventListener("ended", update);
    return () => {
      track.removeEventListener("mute", update);
      track.removeEventListener("unmute", update);
      track.removeEventListener("ended", update);
    };
  }, [track]);
  return live;
}

/** 通話の映像 1 つ。音声は通話の処理が別に再生するので、ここは常に無音で再生する。 */
export function VideoTile({
  name,
  avatarUrl,
  track,
  kind,
  isMuted,
  isSpeaking,
  isSelf,
  quality,
  receivePaused,
  onVisibleChange,
  onActivate,
  activateLabel,
  allowFullscreen,
  className,
}: VideoTileProps) {
  const { t } = useTranslation();
  const portalContainer = useCallPortalContainer();
  const videoRef = useRef<HTMLVideoElement>(null);
  const figureRef = useRef<HTMLElement>(null);
  const live = useTrackLive(track);
  useVisibility(figureRef, onVisibleChange);
  const fullscreen = useFullscreen(figureRef);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = track ? new MediaStream([track]) : null;
    if (track) void video.play().catch(() => {});
    return () => {
      video.srcObject = null;
    };
  }, [track]);

  const label = kind === "screen" ? t("call.screenOf", { name }) : name;
  // 音声の保護: 相手には映像を送らず、音声だけを送っている（media-quality.ts）。手元のプレビューは映るが、
  // 相手に届いていないので、ぼかした背景にアバターを出し、理由はホバー・フォーカスで出す
  const audioOnly = quality === "audio";
  const showVideo = live && !audioOnly;
  const qualityNote = audioOnly
    ? null
    : quality === "audioSome"
      ? // 一部の相手だけ止めている。ほかの相手には映像が届いているので、プレビューはそのまま出す
        t("call.qualityAudioSome")
      : quality === "paused"
        ? // 画面共有は止めずに、ごく低いコマ数で続ける（media-quality.ts）
          t(kind === "screen" ? "call.qualityScreenPaused" : "call.qualityPaused")
        : quality === "low"
          ? t("call.qualityLow")
          : quality === "medium"
            ? t("call.qualityMedium")
            : receivePaused
              ? t("call.receivePaused")
              : null;

  return (
    <figure
      ref={figureRef}
      aria-label={label}
      className={cn(
        // 押せるタイルのフォーカスの枠は、タイル全体に付ける（中の透明なボタンが受ける）
        "group/tile relative m-0 flex aspect-video min-w-0 items-center justify-center overflow-hidden rounded-xl bg-muted has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring [&:fullscreen]:rounded-none",
        isSpeaking && kind === "camera" ? "ring-2 ring-success" : "",
        className,
      )}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-hidden="true"
        className={cn(
          "size-full",
          kind === "screen" ? "object-contain" : "object-cover",
          isSelf && kind === "camera" ? "-scale-x-100" : "",
          showVideo ? "" : "invisible",
        )}
      />
      {onActivate ? (
        <button
          type="button"
          aria-label={activateLabel}
          title={activateLabel}
          onClick={onActivate}
          className="absolute inset-0 cursor-pointer outline-none"
        />
      ) : null}
      {audioOnly ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 size-full scale-125 object-cover opacity-60 blur-2xl"
            />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  // キーボードでもフォーカスして理由を読めるようにする
                  tabIndex={0}
                  role="img"
                  aria-label={t("call.qualityAudioOnly")}
                  className="pointer-events-auto relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <AppAvatar label={name} src={avatarUrl} className="size-12" aria-hidden />
                  <span className="absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full bg-background text-warning ring-1 ring-border">
                    <WifiLowIcon className="size-3" aria-hidden="true" />
                  </span>
                </span>
              }
            />
            <TooltipContent container={portalContainer}>
              {t("call.qualityAudioOnly")}
            </TooltipContent>
          </Tooltip>
        </div>
      ) : live ? null : (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <AppAvatar label={name} src={avatarUrl} className="size-12" aria-hidden />
        </div>
      )}
      <figcaption className="pointer-events-none absolute bottom-1.5 left-1.5 flex max-w-[calc(100%-0.75rem)] items-center gap-1 rounded-md bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-foreground backdrop-blur">
        {kind === "screen" ? (
          <MonitorUpIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : null}
        <span className="truncate">{label}</span>
        {isMuted && kind === "camera" ? (
          <MicOffIcon
            className="size-3 shrink-0 text-destructive"
            aria-label={t("call.muted")}
            role="img"
          />
        ) : null}
      </figcaption>
      {allowFullscreen && fullscreen.supported ? (
        // ホバー・フォーカスのときだけ出す（タッチの端末では常に出す）
        <span className="absolute right-1.5 bottom-1.5 opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100">
          <Button
            type="button"
            variant="secondary"
            size="icon-sm"
            aria-label={fullscreen.active ? t("call.exitFullscreen") : t("call.fullscreen")}
            title={fullscreen.active ? t("call.exitFullscreen") : t("call.fullscreen")}
            onClick={fullscreen.toggle}
          >
            {fullscreen.active ? <MinimizeIcon /> : <MaximizeIcon />}
          </Button>
        </span>
      ) : null}
      {/*
        段階の表示とスクリーンリーダーへの通知。ライブリージョンは常に置き、文言だけを変える（現れたときの
        内容は読み上げない読み上げソフトがあるため）。音声の保護（全員）の理由は、見た目はツールチップだけ
      */}
      <p
        role="status"
        className={
          qualityNote
            ? "pointer-events-none absolute top-1.5 right-1.5 left-1.5 flex items-start gap-1 rounded-md bg-background/85 px-1.5 py-1 text-2xs text-foreground backdrop-blur"
            : "sr-only"
        }
      >
        {qualityNote ? (
          <>
            <WifiLowIcon className="mt-px size-3 shrink-0 text-warning" aria-hidden="true" />
            <span>{qualityNote}</span>
          </>
        ) : audioOnly ? (
          t("call.qualityAudioOnly")
        ) : null}
      </p>
    </figure>
  );
}
