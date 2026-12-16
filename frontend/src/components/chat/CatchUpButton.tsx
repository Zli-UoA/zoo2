import { useMemo } from "react";

import { useMutedChannelIds } from "../../hooks/useMutedChannelIds";
import { catchUpConversations, useUnread } from "../../hooks/useUnread";
import { CatchUpRailLink } from "../layout/RailNavigation";

/** 左レールのキャッチアップ入口。ミュート以外で未読のある会話数をバッジに出す。 */
export function CatchUpButton() {
  const { states } = useUnread();
  const { mutedChannelIds } = useMutedChannelIds();
  const count = useMemo(
    () => catchUpConversations(states, mutedChannelIds).length,
    [states, mutedChannelIds],
  );
  return <CatchUpRailLink unreadCount={count} />;
}
