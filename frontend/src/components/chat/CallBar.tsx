import { useLiveQuery } from "@tanstack/react-db";
import { useRouter } from "@tanstack/react-router";
import { ActivityIcon, Settings2Icon, UserPlusIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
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
import { CallBarView } from "../call/CallBarView";
import { CallControls, CallMenu, CallMoreMenu } from "../call/CallControls";
import { CallPane } from "../call/CallPane";
import { useCallScreen } from "../call/call-screen-context";
import { CallPortalContainerContext } from "../call/call-portal";
import { CallDeviceSelects } from "../call/CallDeviceSelects";
import { CallInvitePicker, type CallInviteCandidate } from "../call/CallInvitePicker";
import { CallStage, type StageTile } from "../call/CallStage";
import { CallStatusPanel } from "../call/CallStatusPanel";
import { formatDmDisplayName, resolveDmDisplayName } from "./dm";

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
    stopScreenShare,
    selectedCameraId,
    setCamera,
    sendQuality,
    setRemoteVideoVisible,
    setVideoDocument,
    receivePausedVideo,
  } = useCall();
  const [stageCollapsed, setStageCollapsed] = useState(false);
  const callScreen = useCallScreen();
  const restoreCallScreen = callScreen.restore;
  // 別のウィンドウに出している間は、そのウィンドウが見えているかで、映像を止めてもらうかを決める
  // （メインのタブを隠しても、別のウィンドウで見続けられる）
  // 別のウィンドウで取った画面共有は、そのウィンドウを閉じたら止める（閉じた文書のトラックには、
  // 終わりの知らせ（ended）が届かないことがある）
  const screenCaptureWindowRef = useRef<Window | null>(null);
  const popoutWindow = callScreen.popout;
  useEffect(() => {
    const from = screenCaptureWindowRef.current;
    if (!from || from === popoutWindow) return;
    screenCaptureWindowRef.current = null;
    void stopScreenShare();
  }, [popoutWindow, stopScreenShare]);
  useEffect(() => {
    // 自分で止めた・共有が終わったら、覚えたウィンドウを忘れる
    if (!localScreen) screenCaptureWindowRef.current = null;
  }, [localScreen]);
  const popoutDocument = callScreen.popout?.document ?? null;
  useEffect(() => {
    setVideoDocument(popoutDocument);
    return () => setVideoDocument(null);
  }, [popoutDocument, setVideoDocument]);
  const router = useRouter({ warn: false });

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

  // 参加者のタイル。映像は mesh の部屋だけで送る。右下のステージには映像のあるものだけを、
  // 通話の画面には映像のない人もアバターのタイルで出す。
  const { stageTiles, paneTiles } = useMemo(() => {
    const stage: StageTile[] = [];
    const pane: StageTile[] = [];
    for (const p of participants) {
      const isSelf = p.session_id === currentSessionId;
      const remote = isSelf || roomMode !== "mesh" ? null : remoteVideos.get(p.session_id);
      const common = {
        name: p.display_name || p.user_name,
        avatarUrl: users.find((user) => user.id === p.user_id)?.avatar_url,
        isMuted: p.is_muted,
        isSpeaking: speakingUserIds.has(p.user_id),
      };
      const video: StageTile[] = [];
      // 映像の m-line がない相手（映像に対応していない組み合わせ）からは届かない
      if (roomMode === "mesh" && (isSelf || remote)) {
        const screen = isSelf ? localScreen : (remote?.screen ?? null);
        const camera = isSelf ? localCamera : (remote?.camera ?? null);
        if (isSelf ? screen : p.is_screen_sharing)
          video.push({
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
          video.push({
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
      stage.push(...video);
      pane.push(...video);
      // カメラを使っていない人は、通話の画面ではアバターのタイルで出す
      if (!video.some((tile) => tile.kind === "camera"))
        pane.push({
          ...common,
          key: `${p.session_id}:camera`,
          kind: "camera",
          track: null,
          isSelf,
        });
    }
    return { stageTiles: stage, paneTiles: pane };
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

  // ほかの人が画面共有を始めたら、通話の画面を出していないときだけ案内する。自動では切り替えない。
  const sharingSessions = useMemo(
    () =>
      participants
        .filter((p) => p.is_screen_sharing && p.session_id !== currentSessionId)
        .map((p) => ({ sessionId: p.session_id, name: p.display_name || p.user_name })),
    [currentSessionId, participants],
  );
  // 比べる基準は、通話に入って最初に届いた参加者の一覧（自分が入っている一覧）。通話先は
  // 参加者より先に決まるので、通話先が変わった時点の空の一覧を基準にすると、入室前から続く
  // 共有を「始めた」と案内してしまう。
  const announcedShares = useRef<{ channelId: string | null; sessions: Set<string> | null }>({
    channelId: null,
    sessions: null,
  });
  const screenOpenRef = useRef(callScreen.open);
  // 通話の画面（チャンネルの中か別のウィンドウ）を出している間は案内しない
  screenOpenRef.current = callScreen.open || !!callScreen.popout;
  const roomStateReady =
    connectionState !== "idle" && participants.some((p) => p.session_id === currentSessionId);
  useEffect(() => {
    if (announcedShares.current.channelId !== currentChannelId)
      announcedShares.current = { channelId: currentChannelId, sessions: null };
    if (!currentChannelId || !roomStateReady) return;
    const known = announcedShares.current.sessions;
    const current = new Set(sharingSessions.map((share) => share.sessionId));
    announcedShares.current = { channelId: currentChannelId, sessions: current };
    // 最初の一覧では、すでに共有している人を案内しない（共有の開始ではない）
    if (!known) return;
    for (const share of sharingSessions) {
      // 共有を止めた人は一覧から外れるので、次に始めたときにもう一度案内する
      if (known.has(share.sessionId) || screenOpenRef.current) continue;
      const channelId = currentChannelId;
      toast(t("call.screenShareStarted", { name: share.name }), {
        id: `call-screen-share:${share.sessionId}`,
        action: {
          label: t("call.openCallScreen"),
          onClick: () => {
            restoreCallScreen();
            void router?.navigate({ to: "/channels/$channelId", params: { channelId } });
          },
        },
      });
    }
  }, [currentChannelId, restoreCallScreen, roomStateReady, router, sharingSessions, t]);

  if (!currentChannelId || connectionState === "idle") {
    return null;
  }

  const videoDisabledReason =
    roomMode === "sfu"
      ? t("call.videoUnavailableSfu")
      : connectionState !== "connected"
        ? t("call.connecting")
        : null;
  const camera = videoSupported
    ? {
        on: !!localCamera,
        disabledReason: videoDisabledReason,
        onToggle: () => void toggleCamera(),
      }
    : undefined;
  const screen = videoSupported
    ? {
        on: !!localScreen,
        disabledReason: videoDisabledReason,
        supported: screenShareSupported,
        // 別のウィンドウで押したときは、メインのウィンドウには操作の許可がない（ポップアップの
        // クリックは開いた側を活性にしない）ので、そのウィンドウで画面を選ぶ。Document
        // Picture-in-Picture は開いた側にも許可が伝わるので、メインのウィンドウで選ぶ
        onToggle: () => {
          const win = callScreen.popout;
          const mainActive = navigator.userActivation?.isActive ?? true;
          const fromPopout = !!win && !mainActive;
          // 押すたびに、どこで取ったかを記録し直す（メインのウィンドウで始めた共有を、前に
          // 選択を取り消した別のウィンドウの記録で止めない）
          screenCaptureWindowRef.current = fromPopout ? win : null;
          void toggleScreenShare(fromPopout ? win.navigator.mediaDevices : undefined);
        },
      }
    : undefined;
  const inviteMenu =
    channel && !channel.is_dm ? (
      <CallMenu
        label={t("call.inviteButton")}
        icon={<UserPlusIcon className="size-4" />}
        disabled={connectionState !== "connected"}
        onOpenChange={(open) => !open && setInviteError(null)}
      >
        <CallInvitePicker
          candidates={inviteCandidates}
          slots={inviteSlots}
          busy={inviteBusy}
          error={inviteError}
          onInvite={(ids) => void sendInvites(ids)}
        />
      </CallMenu>
    ) : null;
  const outgoingInvites = channelOutgoing.map((invite) => ({
    id: invite.id,
    name: userName(invite.invitee_id),
    onCancel: () => void cancelCallInvite(inviteApi, invite.id).catch(() => {}),
  }));
  const statusPanel = <CallStatusPanel />;
  const deviceSelects = (
    <CallDeviceSelects
      variant="panel"
      micId={selectedMicId}
      speakerId={selectedSpeakerId}
      onMicChange={(id) => void setMicrophone(id)}
      onSpeakerChange={(id) => void setSpeaker(id)}
      cameraId={selectedCameraId}
      onCameraChange={videoSupported ? (id) => void setCamera(id) : undefined}
    />
  );

  // 通話の画面を出している間は、右下の通話バーとステージを丸ごと消し、操作は通話の画面の下端に置く
  const paneStatus =
    connectionState !== "connected"
      ? t("call.connecting")
      : t("call.participantCount", { count: participants.length });
  const paneControls = (
    <CallControls
      isMuted={isMuted}
      onToggleMute={() => void toggleMute()}
      onLeave={() => void leaveCall()}
      camera={camera}
      screen={screen}
      menus={inviteMenu}
      more={<CallMoreMenu devices={deviceSelects} status={statusPanel} />}
    />
  );
  const windowTitle = t("call.windowTitle", { name: channelName });

  // 通話の画面を出している間は、右下の通話バーとステージを丸ごと消し、操作は通話の画面の下端に置く
  if (callScreen.open && callScreen.element) {
    return createPortal(
      <CallPane
        channelName={channelName}
        status={paneStatus}
        tiles={paneTiles}
        chatOpen={callScreen.chatOpen}
        onChatOpenChange={callScreen.setChatOpen}
        onMinimize={callScreen.minimize}
        onPopOut={() => callScreen.openPopout(windowTitle)}
        outgoing={outgoingInvites}
        controls={paneControls}
      />,
      callScreen.element,
    );
  }

  // 別のウィンドウに出している間は、通話の画面をそのウィンドウに描き、メインのウィンドウには
  // 映像のない通話バーだけを残す（映像のタイルを2か所に出すと、見えているかの知らせが食い違う）
  const popout = callScreen.popout;
  const popoutBody = popout ? popout.document.body : null;
  const popoutPane = popoutBody
    ? createPortal(
        <CallPortalContainerContext.Provider value={popoutBody}>
          <CallPane
            channelName={channelName}
            status={paneStatus}
            tiles={paneTiles}
            onMinimize={callScreen.closePopout}
            inWindow
            outgoing={outgoingInvites}
            controls={paneControls}
          />
        </CallPortalContainerContext.Provider>,
        popoutBody,
      )
    : null;

  return (
    <>
      {popoutPane}
      <CallBarView
        channelId={currentChannelId}
        channelName={channelName}
        connecting={connectionState !== "connected"}
        participants={participants.map((p) => ({
          key: p.session_id,
          name: p.display_name,
          avatarUrl: users.find((user) => user.id === p.user_id)?.avatar_url,
          isMuted: p.is_muted,
          isSpeaking: speakingUserIds.has(p.user_id),
        }))}
        outgoing={outgoingInvites}
        sharingScreen={!!localScreen}
        onOpenCallScreen={() => {
          callScreen.closePopout();
          restoreCallScreen();
        }}
        stage={
          popoutPane ? undefined : (
            <CallStage
              tiles={stageTiles}
              collapsed={stageCollapsed}
              onCollapsedChange={setStageCollapsed}
            />
          )
        }
        controls={
          <CallControls
            isMuted={isMuted}
            onToggleMute={() => void toggleMute()}
            onLeave={() => void leaveCall()}
            camera={camera}
            screen={screen}
            menus={
              <>
                {inviteMenu}
                <CallMenu
                  label={t("call.statusButton")}
                  icon={<ActivityIcon className="size-4" />}
                  wide
                >
                  {statusPanel}
                </CallMenu>
                <CallMenu
                  label={t("call.devicesButton")}
                  icon={<Settings2Icon className="size-4" />}
                >
                  {deviceSelects}
                </CallMenu>
              </>
            }
          />
        }
      />
    </>
  );
}
