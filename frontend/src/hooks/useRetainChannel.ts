import { useEffect } from "react";

import { useCollections } from "../lib/electric/collections-context";

/**
 * チャンネル別コレクションを使っている間、解放されないように保持する。
 * 取得する hook (`useMessageFeed` など) と先読みから呼ぶ。Provider の fixture が
 * `retainChannel` を持たない場合は何もしない。
 */
export function useRetainChannel(channelId: string | null | undefined): void {
  const collections = useCollections();
  useEffect(() => {
    if (!channelId) return;
    return collections.retainChannel?.(channelId);
  }, [collections, channelId]);
}
