import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { useCallScreen } from "../call/call-screen-context";
import { nextJumpNonce } from "../layout/navigation";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { requestAcceptCallInvite } from "../../lib/call/call-invites";
import {
  DESKTOP_CALL_ACCEPT_EVENT,
  desktopListen,
  desktopReportNotifications,
  desktopSetBadge,
  desktopSetFocus,
  desktopTakeCallAccept,
  isDesktopSession,
  type DesktopChange,
  type DesktopOpenTarget,
} from "../../lib/desktop";
import { useUnifiedNotifications } from "../../hooks/useUnifiedNotifications";
import { useCollections } from "../../lib/electric/collections-context";

/**
 * デスクトップ版（Tauri）の中だけで動く。通常の Web では何もしない。
 *
 * - 通知のコレクションの変化を Rust 側に渡す（OS の通知は Rust 側が判定して出す）。
 * - 未読数を Dock やランチャーのバッジに出す。
 * - 表示中のチャンネルと前面かどうかを知らせる（見ているチャンネルの通知を出さないため）。
 * - 通知のクリックで届く `zoo://open` で、そのメッセージへ移る。
 */
export function DesktopBridge({ channelId }: { channelId: string | null }) {
  if (!isDesktopSession()) return null;
  return <DesktopBridgeInner channelId={channelId} />;
}

function DesktopBridgeInner({ channelId }: { channelId: string | null }) {
  const router = useRouter();
  const { setChatOpen } = useCallScreen();
  const collections = useCollections();
  const { currentUserId } = useCurrentUser();

  const { unreadCount } = useUnifiedNotifications();
  useEffect(() => {
    desktopSetBadge(unreadCount);
  }, [unreadCount]);
  useEffect(() => () => desktopSetBadge(0), []);

  useEffect(() => {
    desktopSetFocus(channelId);
    const update = () => desktopSetFocus(channelId);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, [channelId]);

  useEffect(() => {
    if (!currentUserId) return;
    const collection = collections.notifications(currentUserId);
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    // 初回の読み込みが済んでから、その時点の全行を reset 付きで送る。
    // Rust 側は reset のバッチでは通知を出さないので、起動時に過去の通知は出ない。
    // stateWhenReady は preload (サーバーとの初回同期) を待つ。永続化したキャッシュを
    // 先に表示する initialRender の準備完了とは別なので、キャッシュだけでは解決しない。
    // 行が 0 件でも送る（Rust 側が「初回の同期が済んだ」と分かるように）。
    // 全行の取得と購読の開始の間に await を挟まないので、その間の変化を取りこぼさない。
    void collection.stateWhenReady().then((state) => {
      if (cancelled) return;
      // 古いデスクトップアプリでも OS 通知を出さないよう、WebView 側でも除く。
      // Dock の未読数は上の useUnifiedNotifications で全件を数える。
      const initial: DesktopChange[] = [...state]
        .filter(([, row]) => !row.in_app_only)
        .map(([key, row]) => ({
          op: "upsert",
          key: String(key),
          row: row as unknown as Record<string, unknown>,
        }));
      desktopReportNotifications({ reset: true, changes: initial, up_to_date: true });
      // 初期行は上で送信済み。false を明示しないと、TanStack DB はその行の削除を購読者に渡さない。
      const subscription = collection.subscribeChanges(
        (changes) => {
          const batch: DesktopChange[] = changes.map((change) =>
            change.type === "delete" || change.value.in_app_only
              ? { op: "delete", key: String(change.key) }
              : {
                  op: "upsert",
                  key: String(change.key),
                  row: change.value as unknown as Record<string, unknown>,
                },
          );
          desktopReportNotifications({ reset: false, changes: batch, up_to_date: true });
        },
        { includeInitialState: false },
      );
      unsubscribe = () => subscription.unsubscribe();
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [collections, currentUserId]);

  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    void desktopListen<DesktopOpenTarget>("zoo://open", (target) => {
      // 通話の画面がチャットを格納していても、通知を押したら本文を出す。同じ URL（表示中の
      // メッセージ）への移動では、移動したことが画面に伝わらないので、ここで開く
      setChatOpen(true);
      const messageId = target.message_id ?? undefined;
      const destination = {
        to: "/channels/$channelId",
        params: { channelId: target.channel_id },
        search: { message: messageId },
      } as const;
      // 表示中と同じ URL なら、履歴を積まずに置き換える（「戻る」1回で元の画面へ戻れるように）
      const sameHref = router.state.location.href === router.buildLocation(destination).href;
      void router.navigate({
        ...destination,
        replace: sameHref,
        // 押すたびに、そのメッセージへ移り直す（一覧は一度移ったメッセージへの移動を省くので、
        // 同じ URL でも、チャットを開いた後に移るよう、履歴の状態に移動先を残す）
        state: messageId
          ? (prev) => ({ ...prev, zooMessageJump: { messageId, nonce: nextJumpNonce() } })
          : undefined,
      });
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else stop = unlisten;
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [router, setChatOpen]);

  // 着信のトーストの「応答」。イベントは「印を取りに来て」の合図にすぎず、応答するのは、Rust 側の
  // 印（`zoo_take_call_accept`）を一度だけ取れたときだけ。起動の直後にも、押されたまま残った印を取る。
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    const take = () => {
      void desktopTakeCallAccept().then((inviteId) => {
        // 印は取った時点で消えるので、画面が離れていても、取れたら必ず頼む（window へのイベント）。
        if (inviteId) requestAcceptCallInvite(inviteId);
      });
    };
    // 合図を受けられるようになってから、押されたまま残った印を取る。先に取ると、取ってから購読が
    // 有効になるまでの間に押された「応答」を、取りこぼす（購読の登録は非同期の IPC）。
    void desktopListen<null>(DESKTOP_CALL_ACCEPT_EVENT, take).then((unlisten) => {
      if (cancelled) {
        unlisten();
        return;
      }
      stop = unlisten;
      take();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  return null;
}
