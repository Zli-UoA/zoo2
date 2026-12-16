import { useMemo } from "react";

import { useMutedChannelIds } from "../../hooks/useMutedChannelIds";
import { catchUpConversations, useUnread } from "../../hooks/useUnread";
import { CatchUpRailLink } from "../layout/RailNavigation";

/**
 * 左レールのキャッチアップ入口。ミュート以外で未読のある会話数をバッジに出す。
 * 通知設定の読み込み中は、ミュートした会話を数えてしまわないようバッジだけを隠す
 * （リンクは操作できる）。読み込みに失敗したら、画面と同じくミュートを除かずに数える。
 */
export function CatchUpButton() {
  const { states } = useUnread();
  const { mutedChannelIds, isSettled } = useMutedChannelIds();
  const count = useMemo(
    () => (isSettled ? catchUpConversations(states, mutedChannelIds).length : 0),
    [states, mutedChannelIds, isSettled],
  );
  return <CatchUpRailLink unreadCount={count} />;
}
