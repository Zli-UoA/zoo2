import { useLiveQuery } from "@tanstack/react-db";
import { Link } from "@tanstack/react-router";
import { Popover } from "@base-ui/react/popover";
import {
  ActivityIcon,
  HeadphonesIcon,
  MicIcon,
  MicOffIcon,
  MonitorUpIcon,
  PhoneOffIcon,
  Settings2Icon,
  UserPlusIcon,
  VideoIcon,
  VideoOffIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useCallInviteApi, useCallInvites } from "../../hooks/useCallInvites";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useAllUsers } from "../../hooks/useRealtime";
import { useCall } from "../../lib/call/call-context";
import { cancelCallInvite, inviteToCall } from "../../lib/call/call-invites";
import { startRingback } from "../../lib/call/call-sounds";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import type { ChannelRow } from "../../lib/electric/types";
import { isLocale } from "../../lib/i18n/locale";
import { Button } from "../ui/button";
import { CallDeviceSelects } from "../call/CallDeviceSelects";
import { CallInvitePicker, type CallInviteCandidate } from "../call/CallInvitePicker";
import { CallStage, type StageTile } from "../call/CallStage";
import { CallStatusPanel } from "../call/CallStatusPanel";
import { formatDmDisplayName, resolveDmDisplayName } from "./dm";

import { AppAvatar } from "./AppIdentity";

interface CallBarProps {
  channels?: ChannelRow[];
}

export function CallBar({ channels = [] }: CallBarProps) {
  const { t, i18n } = useTranslation();
  const locale = isLocale(i18n.language) ? i18n.language : "ja";
  const { currentUserId } = useCurrentUser();
  const collections = useOptionalCollections();
  const memberships =
    useLiveQuery((q) =>
      collections ? q.from({ channelUsers: collections.channelUsers }) : undefined,
    )?.data ?? [];

  const {
    currentChannelId,
    connectionState,
    isMuted,
    participants,
    speakingUserIds,
    toggleMute,
    leaveCall,
    selectedMicId,
    selectedSpeakerId,
    setMicrophone,
    setSpeaker,
    currentSessionId,
    roomMode,
    videoSupported,
    screenShareSupported,
    localCamera,
    localScreen,
    remoteVideos,
    toggleCamera,
    toggleScreenShare,
    selectedCameraId,
    setCamera,
    sendQuality,
    setRemoteVideoVisible,
    receivePausedVideo,
  } = useCall();
  const [stageCollapsed, setStageCollapsed] = useState(false);

  // 通話中だけ招待候補の名前が必要。起動時の全件 Shape は購読しない。
  const users = useAllUsers(connectionState !== "idle").data ?? [];

  const { outgoing } = useCallInvites();
  const inviteApi = useCallInviteApi();
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  // 通話が変わったら、前の通話の招待の失敗は消す。
  useEffect(() => {
    setInviteError(null);
  }, [currentChannelId]);

  const channel = channels.find((c) => c.id === currentChannelId);
  const channelOutgoing = outgoing.filter((invite) => invite.channel_id === currentChannelId);

  // 呼んでいる相手がいる間、発信側の呼び出し音を鳴らす（通話に入っているときだけ）。
  const calling = channelOutgoing.length > 0 && connectionState !== "idle";
  useEffect(() => {
    if (!calling) return;
    return startRingback();
  }, [calling]);
  const userName = (id: string) => {
    const user = users.find((row) => row.id === id);
    return user?.display_name || user?.user_name || id;
  };

  // 呼べる人: チャンネルのメンバーで、通話に入っておらず、呼び出し中でもない人間のユーザー。
  const inviteCandidates = useMemo<CallInviteCandidate[]>(() => {
    if (!channel || channel.is_dm) return [];
    const busyIds = new Set([
      ...participants.map((p) => p.user_id),
      ...channelOutgoing.map((invite) => invite.invitee_id),
    ]);
    return memberships
      .filter((member) => member.channel_id === channel.id && member.user_id !== currentUserId)
      .map((member) => users.find((user) => user.id === member.user_id))
      .filter((user): user is NonNullable<typeof user> =>
        Boolean(user && !user.is_bot && !user.is_deactivated && !busyIds.has(user.id)),
      )
      .map((user) => ({
        id: user.id,
        name: user.display_name || user.user_name,
        avatarUrl: user.avatar_url,
      }));
  }, [channel, channelOutgoing, currentUserId, memberships, participants, users]);
  const inviteSlots = Math.max(0, 6 - participants.length - channelOutgoing.length);

  async function sendInvites(userIds: string[]) {
    if (!currentChannelId) return;
    setInviteBusy(true);
    setInviteError(null);
    try {
      await inviteToCall(inviteApi, currentChannelId, userIds);
    } catch {
      setInviteError(t("call.inviteFailed"));
    } finally {
      setInviteBusy(false);
    }
  }

  const channelName = useMemo(() => {
    if (!channel) return t("call.inCall");
    if (!channel.is_dm) return channel.channel_name;
    const members = memberships.filter((cu) => cu.channel_id === channel.id);
    const resolved = resolveDmDisplayName({
      channelName: channel.channel_name,
      members,
      users,
      currentUserId,
      locale,
    });
    return formatDmDisplayName(resolved, t);
  }, [channel, currentUserId, locale, memberships, t, users]);

  // 映像のタイル。映像は mesh の部屋だけで送るので、SFU の部屋では出さない。
  const stageTiles = useMemo<StageTile[]>(() => {
    if (roomMode !== "mesh") return [];
    const tiles: StageTile[] = [];
    for (const p of participants) {
      const isSelf = p.session_id === currentSessionId;
      const remote = isSelf ? null : remoteVideos.get(p.session_id);
      // 映像の m-line がない相手（映像に対応していない組み合わせ）からは届かない
      if (!isSelf && !remote) continue;
      const common = {
        name: p.display_name || p.user_name,
        avatarUrl: users.find((user) => user.id === p.user_id)?.avatar_url,
        isMuted: p.is_muted,
        isSpeaking: speakingUserIds.has(p.user_id),
      };
      const screen = isSelf ? localScreen : (remote?.screen ?? null);
      const camera = isSelf ? localCamera : (remote?.camera ?? null);
      if (isSelf ? screen : p.is_screen_sharing)
        tiles.push({
          ...common,
          key: `${p.session_id}:screen`,
          kind: "screen",
          track: screen,
          quality: isSelf ? (sendQuality?.screen ?? null) : null,
          onVisibleChange: isSelf
            ? undefined
            : (visible: boolean) => setRemoteVideoVisible(p.session_id, "screen", visible),
        });
      if (isSelf ? camera : p.is_video_on)
        tiles.push({
          ...common,
          key: `${p.session_id}:camera`,
          kind: "camera",
          track: camera,
          isSelf,
          // 段階は、カメラと画面それぞれのタイルに、その種類の段階を出す
          quality: isSelf ? (sendQuality?.camera ?? null) : null,
          receivePaused: !isSelf && receivePausedVideo.has(p.session_id),
          onVisibleChange: isSelf
            ? undefined
            : (visible: boolean) => setRemoteVideoVisible(p.session_id, "camera", visible),
        });
    }
    return tiles;
  }, [
    currentSessionId,
    localCamera,
    localScreen,
    participants,
    receivePausedVideo,
    remoteVideos,
    roomMode,
    sendQuality,
    setRemoteVideoVisible,
    speakingUserIds,
    users,
  ]);

  if (!currentChannelId || connectionState === "idle") {
    return null;
  }

  const videoDisabledReason =
    roomMode === "sfu"
      ? t("call.videoUnavailableSfu")
      : connectionState !== "connected"
        ? t("call.connecting")
        : null;
  const cameraLabel = localCamera ? t("call.cameraOff") : t("call.cameraOn");
  const screenLabel = !screenShareSupported
    ? t("call.screenShareUnsupported")
    : localScreen
      ? t("call.screenShareStop")
      : t("call.screenShareStart");

  return (
    <div className="fixed bottom-4 right-4 left-4 z-50 flex flex-col gap-2 md:left-auto md:w-[28rem]">
      <CallStage
        tiles={stageTiles}
        collapsed={stageCollapsed}
        onCollapsedChange={setStageCollapsed}
      />
      <aside
        aria-label={t("call.inCall")}
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border bg-card/95 px-4 py-2.5 shadow-xl backdrop-blur supports-backdrop-filter:bg-card/85"
      >
        <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
          <div className="relative flex size-3 shrink-0 items-center justify-center">
            {connectionState === "connected" ? (
              <>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-75" />
                <span className="relative inline-flex size-2.5 rounded-full bg-success" />
              </>
            ) : (
              <span className="relative inline-flex size-2.5 animate-pulse rounded-full bg-warning" />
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
                params={{ channelId: currentChannelId }}
                className="truncate text-xs font-semibold hover:underline"
              >
                {channelName}
              </Link>
            </div>

            {channelOutgoing.map((invite) => (
              <div
                key={invite.id}
                className="mt-0.5 flex items-center gap-1 text-micro text-muted-foreground"
              >
                <span className="min-w-0 truncate">
                  {t("call.calling", { name: userName(invite.invitee_id) })}
                </span>
                <button
                  type="button"
                  className="-m-1 shrink-0 rounded-full p-1.5 hover:bg-muted"
                  aria-label={t("call.cancelInvite", { name: userName(invite.invitee_id) })}
                  title={t("call.cancelInvite", { name: userName(invite.invitee_id) })}
                  onClick={() => void cancelCallInvite(inviteApi, invite.id).catch(() => {})}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              </div>
            ))}

            <div className="mt-0.5 flex items-center gap-1">
              <span className="text-micro text-muted-foreground">
                {connectionState === "connecting"
                  ? t("call.connecting")
                  : t("call.participantCount", { count: participants.length })}
              </span>
              <div className="flex -space-x-1 overflow-hidden">
                {participants.slice(0, 4).map((p) => {
                  const isSpeaking = speakingUserIds.has(p.user_id);
                  const statusDetails: string[] = [];
                  if (isSpeaking) statusDetails.push(t("call.speaking"));
                  if (p.is_muted) statusDetails.push(t("call.muted"));
                  const label =
                    statusDetails.length > 0
                      ? `${p.display_name} (${statusDetails.join(", ")})`
                      : p.display_name;

                  return (
                    <div
                      key={p.session_id}
                      role="img"
                      aria-label={label}
                      title={label}
                      className={`relative flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium transition-shadow ${
                        isSpeaking ? "ring-2 ring-success" : ""
                      }`}
                    >
                      <AppAvatar
                        label={p.display_name}
                        src={users.find((user) => user.id === p.user_id)?.avatar_url}
                        className="size-5"
                      />
                      {p.is_muted ? (
                        <span
                          aria-hidden="true"
                          className="absolute -bottom-0.5 -right-0.5 rounded-full bg-destructive p-0.5 text-destructive-foreground"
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
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {channel && !channel.is_dm ? (
            <Popover.Root onOpenChange={(open) => !open && setInviteError(null)}>
              <Popover.Trigger
                render={
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-lg"
                    shape="circle"
                    aria-label={t("call.inviteButton")}
                    title={t("call.inviteButton")}
                    disabled={connectionState !== "connected"}
                  />
                }
              >
                <UserPlusIcon className="size-4" />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[60]">
                  <Popover.Popup className="w-[min(20rem,calc(100vw-2rem))] rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
                    <Popover.Title className="mb-3 text-sm font-semibold">
                      {t("call.inviteButton")}
                    </Popover.Title>
                    <CallInvitePicker
                      candidates={inviteCandidates}
                      slots={inviteSlots}
                      busy={inviteBusy}
                      error={inviteError}
                      onInvite={(ids) => void sendInvites(ids)}
                    />
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          ) : null}

          <Popover.Root>
            <Popover.Trigger
              render={
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-lg"
                  shape="circle"
                  aria-label={t("call.statusButton")}
                  title={t("call.statusButton")}
                />
              }
            >
              <ActivityIcon className="size-4" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[60]">
                <Popover.Popup className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
                  <Popover.Title className="mb-3 text-sm font-semibold">
                    {t("call.statusButton")}
                  </Popover.Title>
                  <CallStatusPanel />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <Popover.Root>
            <Popover.Trigger
              render={
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-lg"
                  shape="circle"
                  aria-label={t("call.devicesButton")}
                  title={t("call.devicesButton")}
                />
              }
            >
              <Settings2Icon className="size-4" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[60]">
                <Popover.Popup className="max-h-[70vh] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
                  <Popover.Title className="mb-3 text-sm font-semibold">
                    {t("call.devicesButton")}
                  </Popover.Title>
                  <CallDeviceSelects
                    variant="panel"
                    micId={selectedMicId}
                    speakerId={selectedSpeakerId}
                    onMicChange={(id) => void setMicrophone(id)}
                    onSpeakerChange={(id) => void setSpeaker(id)}
                    cameraId={selectedCameraId}
                    onCameraChange={videoSupported ? (id) => void setCamera(id) : undefined}
                  />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {videoSupported ? (
            <>
              <Button
                type="button"
                variant={localCamera ? "default" : "secondary"}
                size="icon-lg"
                shape="circle"
                aria-pressed={!!localCamera}
                aria-label={videoDisabledReason ?? cameraLabel}
                title={videoDisabledReason ?? cameraLabel}
                disabled={!!videoDisabledReason}
                onClick={() => void toggleCamera()}
              >
                {localCamera ? (
                  <VideoIcon className="size-4" />
                ) : (
                  <VideoOffIcon className="size-4" />
                )}
              </Button>
              <Button
                type="button"
                variant={localScreen ? "default" : "secondary"}
                size="icon-lg"
                shape="circle"
                aria-pressed={!!localScreen}
                aria-label={videoDisabledReason ?? screenLabel}
                title={videoDisabledReason ?? screenLabel}
                disabled={!!videoDisabledReason || !screenShareSupported}
                onClick={() => void toggleScreenShare()}
              >
                <MonitorUpIcon className="size-4" />
              </Button>
            </>
          ) : null}

          <Button
            type="button"
            variant={isMuted ? "destructive" : "secondary"}
            size="icon-lg"
            shape="circle"
            aria-label={isMuted ? t("call.unmute") : t("call.mute")}
            title={isMuted ? t("call.unmute") : t("call.mute")}
            onClick={() => void toggleMute()}
          >
            {isMuted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
          </Button>

          <Button
            type="button"
            variant="destructive"
            size="icon-lg"
            shape="circle"
            aria-label={t("call.leave")}
            title={t("call.leave")}
            onClick={() => void leaveCall()}
          >
            <PhoneOffIcon className="size-4" />
          </Button>
        </div>
        {localScreen ? (
          <p role="status" className="flex w-full items-center gap-1.5 text-micro text-success">
            <MonitorUpIcon className="size-3 shrink-0" aria-hidden="true" />
            {t("call.sharingScreen")}
          </p>
        ) : null}
      </aside>
    </div>
  );
}
