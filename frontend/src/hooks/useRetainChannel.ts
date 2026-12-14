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

/**
 * 先読み用。取得をやめて参照が外れたら、そのチャンネルのコレクション (同期の接続) を閉じる。
 * 本表示が使っている間や書き込み待ちの間は、`releaseChannel` が解放しない。
 * 宣言順の都合で、取得する hook の保持解除の後に実行される。
 */
export function useReleaseChannelOnUnmount(channelId: string, delayMs?: number): void {
  const collections = useCollections();
  useEffect(
    () => () => collections.releaseChannel?.(channelId, delayMs),
    [collections, channelId, delayMs],
  );
}

/** 先読みの同期に失敗したら、停止したコレクションを本表示へ渡さないよう、すぐ捨てる。 */
export function useDiscardChannelOnFailure(
  channelId: string,
  failed: boolean,
  ownRefs: number,
): void {
  const collections = useCollections();
  useEffect(() => {
    if (failed) collections.discardChannel?.(channelId, ownRefs);
  }, [collections, channelId, failed]);
}

/** 保存先 (アカウントごとの `CollectionsBundle`) と同じ範囲で記録を持つための鍵。 */
export function useCollectionsScope(): object {
  return useCollections();
}
