import { useLiveQuery } from "@tanstack/react-db";
import { useEffect, useMemo, useState } from "react";

import { useCollections } from "../lib/electric/collections-context";
import { useCurrentUser } from "./useCurrentUser";

const EMPTY: ReadonlySet<string> = new Set();

/**
 * 通知設定を読み込めないまま、これだけたったら読み込めなかったものとして扱う。
 * サーバーのエラー（5xx）やオフラインでは Electric のクライアントが再試行を続け、
 * `useLiveQuery` は `isLoading` のままで失敗を状態から知れない（`ChannelLinkEmbed` と同じ）。
 */
export const MUTED_SETTINGS_TIMEOUT_MS = 10_000;

/**
 * 本人がミュートしたチャンネルの ID。`channelNotificationSettings` コレクションは
 * アカウントごとに 1 本だけ作られ、通知設定ダイアログと購読を共有する。
 *
 * `isSettled` は、保存済みまたは同期済みの行を読めたか、読み込みに失敗した
 * （`isLoadingError`・`isCrashed`、または `MUTED_SETTINGS_TIMEOUT_MS` を過ぎた）ことを表す。
 * 失敗のときは空集合のまま確定とし、ミュートを判定できないことを理由に呼び出し側
 * （キャッチアップのキューなど）を待たせ続けない。後で行が届けば、その値に切り替わる。
 */
export function useMutedChannelIds(): {
  mutedChannelIds: ReadonlySet<string>;
  isSettled: boolean;
} {
  const { channelNotificationSettings } = useCollections();
  const { currentUserId } = useCurrentUser();
  const settings = currentUserId ? channelNotificationSettings(currentUserId) : null;
  const query = useLiveQuery({
    query: (q) => (settings ? q.from({ settings }) : undefined),
    queryKey: ["channelNotificationSettings", settings?.id ?? null],
  });
  const rows = query.data;
  const mutedChannelIds = useMemo(() => {
    if (!rows?.length) return EMPTY;
    const muted = new Set<string>();
    for (const row of rows) {
      if (row.user_id === currentUserId && row.notification_level === "mute") {
        muted.add(row.channel_id);
      }
    }
    return muted.size ? muted : EMPTY;
  }, [rows, currentUserId]);

  const isReady = !settings || query.isReady;
  const failed = !isReady && (query.isLoadingError || query.isCrashed);
  const pending = !isReady && !failed;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setStalled(true), MUTED_SETTINGS_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      setStalled(false);
    };
  }, [pending]);

  return { mutedChannelIds, isSettled: isReady || failed || (pending && stalled) };
}
