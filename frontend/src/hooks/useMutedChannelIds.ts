import { useLiveQuery } from "@tanstack/react-db";
import { useMemo } from "react";

import { useCollections } from "../lib/electric/collections-context";
import { useCurrentUser } from "./useCurrentUser";

const EMPTY: ReadonlySet<string> = new Set();

/**
 * 本人がミュートしたチャンネルの ID。`channelNotificationSettings` コレクションは
 * アカウントごとに 1 本だけ作られ、通知設定ダイアログと購読を共有する。
 *
 * `isSettled` は、保存済みまたは同期済みの行を読めたか、読み込みに失敗したかを表す。
 * 失敗したときは空集合のまま確定とし、ミュートの判定ができないことを理由に
 * 呼び出し側（キャッチアップのキューなど）を待たせ続けない。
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
  return {
    mutedChannelIds,
    isSettled: !settings || query.isReady || query.isLoadingError,
  };
}
