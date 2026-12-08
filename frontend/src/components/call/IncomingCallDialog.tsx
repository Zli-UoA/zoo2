import { useLiveQuery } from "@tanstack/react-db";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useCallInviteApi, useCallInvites } from "../../hooks/useCallInvites";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import {
  CALL_ACCEPT_REQUEST_EVENT,
  acceptCallInvite,
  closeCallInviteNotification,
  consumeCallMark,
  declineCallInvite,
  parseCallInviteLaunch,
  stripCallInviteLaunch,
} from "../../lib/call/call-invites";
import { useCall } from "../../lib/call/call-context";
import { startRingtone } from "../../lib/call/call-sounds";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import { isLocale } from "../../lib/i18n/locale";
import { formatDmDisplayName, resolveDmDisplayName } from "../chat/dm";
import { IncomingCallCard } from "./IncomingCallCard";

/** Service Worker から、開いているタブに送る「応答」「拒否」の依頼（`public/sw.js`）。 */
const SW_MESSAGE_TYPE = "zoo-call-invite";

/**
 * 着信のダイアログ。自分が呼ばれている招待があれば、応答・拒否を出して着信音を鳴らす。
 *
 * Web Push の「応答」は、Service Worker が残す一度きりの印（`consumeCallAcceptMark`）があるときだけ、
 * 応答して通話に入る。URL（`?call_invite=ID`）だけでは応答しない。
 */
export function IncomingCallDialog() {
  const { t, i18n } = useTranslation();
  const locale = isLocale(i18n.language) ? i18n.language : "ja";
  const { currentUserId } = useCurrentUser();
  const { incoming } = useCallInvites();
  const { joinCall, getActiveCallParticipantName } = useCall();
  const api = useCallInviteApi();
  const collections = useOptionalCollections();
  const users =
    useLiveQuery((q) => (collections ? q.from({ users: collections.users }) : undefined))?.data ??
    [];
  const channels =
    useLiveQuery((q) => (collections ? q.from({ channels: collections.channels }) : undefined))
      ?.data ?? [];
  const memberships =
    useLiveQuery((q) =>
      collections ? q.from({ channelUsers: collections.channelUsers }) : undefined,
    )?.data ?? [];
  // 処理中の招待。招待ごとに持つ（先に終わった処理が、別の招待の処理中を外さないように）。
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [failedInviteId, setFailedInviteId] = useState<string | null>(null);
  const setBusy = useCallback((inviteId: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(inviteId);
      else next.delete(inviteId);
      return next;
    });
  }, []);

  // 応答・拒否が済んだ招待。Electric の shape から行が消えるまでの間は、出さない（もう一度押すと、
  // 409 で「終了しました」と誤って表示されるため）。失敗したときは入れず、押し直せる。
  const [handledIds, setHandledIds] = useState<ReadonlySet<string>>(new Set());
  const markHandled = useCallback((inviteId: string) => {
    setHandledIds((current) => new Set(current).add(inviteId));
  }, []);
  useEffect(() => {
    // shape から消えた招待は、済みの記録から外す。
    setHandledIds((current) => {
      const live = new Set(incoming.map((row) => row.id));
      const next = new Set([...current].filter((id) => live.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [incoming]);

  const invite = incoming.find((row) => !handledIds.has(row.id));
  const ringing = Boolean(invite);
  useEffect(() => {
    if (!ringing) return;
    return startRingtone();
  }, [ringing]);

  const accept = useCallback(
    async (inviteId: string) => {
      // 接続時間の計測は、応答の操作から始める（招待の受理を待つ時間も含める）。
      const startedAt = performance.now();
      setBusy(inviteId, true);
      setFailedInviteId(null);
      try {
        const channelId = await acceptCallInvite(api, inviteId);
        markHandled(inviteId);
        // 終わっていた（期限切れ・取り消し）なら、入らない。
        if (!channelId) {
          toast.error(t("call.inviteEnded"));
          return;
        }
        // `joinCall` は、通話が終わるまで戻らない。待たずに、次の着信を操作できるようにする。
        void joinCall(channelId, { startedAt }).catch(() => {});
      } catch {
        setFailedInviteId(inviteId);
      } finally {
        setBusy(inviteId, false);
        void closeCallInviteNotification(inviteId);
      }
    },
    [api, joinCall, markHandled, setBusy, t],
  );

  const decline = useCallback(
    async (inviteId: string) => {
      setBusy(inviteId, true);
      try {
        await declineCallInvite(api, inviteId);
        markHandled(inviteId);
      } catch {
        // 拒否できなくても、期限で呼び出しは終わる。
      } finally {
        setBusy(inviteId, false);
        void closeCallInviteNotification(inviteId);
      }
    },
    [api, markHandled, setBusy],
  );

  // Web Push の通知から開かれた。URL から外し、「応答」の印があったときだけ応答する。
  const launched = useRef(false);
  useEffect(() => {
    if (launched.current || !currentUserId) return;
    const inviteId = parseCallInviteLaunch(window.location.search);
    if (!inviteId) return;
    launched.current = true;
    window.history.replaceState(
      window.history.state,
      "",
      stripCallInviteLaunch(window.location.href),
    );
    // 通知のボタンを押した印があるときだけ、応答か拒否をする（URL だけでは何もしない）。
    void (async () => {
      if (await consumeCallMark("accept", inviteId)) await accept(inviteId);
      else if (await consumeCallMark("decline", inviteId)) await decline(inviteId);
    })();
  }, [accept, decline, currentUserId]);

  // デスクトップ版のトーストの「応答」。印を Rust 側から取れた `DesktopBridge` が頼んでくる。
  useEffect(() => {
    const onRequest = (event: Event) => {
      const inviteId = (event as CustomEvent<unknown>).detail;
      if (typeof inviteId === "string") void accept(inviteId);
    };
    window.addEventListener(CALL_ACCEPT_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(CALL_ACCEPT_REQUEST_EVENT, onRequest);
  }, [accept]);

  // Web Push の「応答」「拒否」（Service Worker が、開いているタブへ依頼する）。
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; action?: string; inviteId?: string } | null;
      if (data?.type !== SW_MESSAGE_TYPE || typeof data.inviteId !== "string") return;
      const inviteId = data.inviteId;
      if (data.action === "decline") void decline(inviteId);
      else if (data.action === "accept") {
        void consumeCallMark("accept", inviteId).then((marked) => {
          if (marked) void accept(inviteId);
        });
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [accept, decline]);

  const inviter = invite ? users.find((user) => user.id === invite.inviter_id) : undefined;
  const channel = invite ? channels.find((row) => row.id === invite.channel_id) : undefined;
  const activeInviterName = invite
    ? getActiveCallParticipantName(invite.channel_id, invite.inviter_id)
    : undefined;
  const inviterName =
    inviter?.display_name || inviter?.user_name || activeInviterName || invite?.inviter_id || "";
  const channelLabel = useMemo(() => {
    if (!channel) return "";
    if (!channel.is_dm) return `#${channel.channel_name}`;
    return formatDmDisplayName(
      resolveDmDisplayName({
        channelName: channel.channel_name,
        members: memberships.filter((member) => member.channel_id === channel.id),
        users,
        currentUserId,
        locale,
      }),
      t,
    );
  }, [channel, currentUserId, locale, memberships, t, users]);

  if (!invite) return null;
  return (
    <IncomingCallCard
      inviterName={inviterName}
      inviterAvatarUrl={inviter?.avatar_url}
      channelLabel={channelLabel}
      isDm={Boolean(channel?.is_dm)}
      busy={busyIds.has(invite.id)}
      error={failedInviteId === invite.id ? t("call.inviteAcceptFailed") : null}
      onAccept={() => void accept(invite.id)}
      onDecline={() => void decline(invite.id)}
    />
  );
}
