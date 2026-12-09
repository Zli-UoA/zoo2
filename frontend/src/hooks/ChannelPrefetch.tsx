import { useEffect, useState } from "react";

import { useActiveChannels, useMessageFeed } from "./useRealtime";
import { useOptionalUnread, type ChannelReadState } from "./useUnread";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import { parseUtcTimestamp } from "../lib/timestamps";
import { useOfflineStatus } from "../lib/offline/offline-context";

/** Catch Up で、表示中の次に先読みする未読会話の数。 */
export const CATCHUP_PREFETCH_COUNT = 3;
/** 通常画面で、表示中のチャンネルの同期後に先読みする未読チャンネルの数。 */
export const UNREAD_PREFETCH_COUNT = 5;

function compareByLastRead(a: ChannelReadState, b: ChannelReadState): number {
  if (a.last_read_at === b.last_read_at) return a.channel_id.localeCompare(b.channel_id);
  // 直近まで読んでいたチャンネルが先。一度も読んでいないものは最後。
  if (a.last_read_at === null) return 1;
  if (b.last_read_at === null) return -1;
  return parseUtcTimestamp(b.last_read_at).getTime() - parseUtcTimestamp(a.last_read_at).getTime();
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

/**
 * 1 チャンネルの最新ページを、表示しないまま同期する。
 *
 * 本表示と同じ `useMessageFeed(channelId, { pageSize })` を使う。同期待ちは要求
 * (parentId + pageSize) 単位で数えるため、別の取り方をすると本表示で初回同期が済んだことにならない。
 * 保持 (`retainChannel`) は `useMessageFeed` が行い、本表示に切り替わった後も解放されない。
 */
function PrefetchChannel({ channelId, pageSize }: { channelId: string; pageSize: number }) {
  useMessageFeed(channelId, { pageSize });
  return null;
}

/** 先読みを始める間隔。表示中の画面の取得と競合しないよう、1件ずつ空き時間に始める。 */
export const PREFETCH_STAGGER_MS = 400;

/** ブラウザの空き時間に、1件ずつ数を増やす (背景で順に始める)。 */
function useStaggeredCount(total: number, enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setCount(0);
      return;
    }
    if (count >= total) return;
    const idle = (window as { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    const timer = window.setTimeout(
      () => (idle ? idle(() => setCount((n) => n + 1)) : setCount((n) => n + 1)),
      count === 0 ? 0 : PREFETCH_STAGGER_MS,
    );
    return () => window.clearTimeout(timer);
  }, [count, total, enabled]);
  return Math.min(count, total);
}

/**
 * 次に開きそうなチャンネルを、少数だけ先に同期する。非表示・オフライン中は何もしない
 * (接続を増やさず、復帰したら先読みを始める)。
 */
export function ChannelPrefetcher({
  channelIds,
  pageSize,
}: {
  channelIds: readonly string[];
  pageSize: number;
}) {
  const { isOnline } = useOfflineStatus();
  const visible = useDocumentVisible();
  const started = useStaggeredCount(channelIds.length, isOnline && visible);
  if (!isOnline || !visible) return null;
  return (
    <>
      {channelIds.slice(0, started).map((channelId) => (
        <PrefetchChannel key={channelId} channelId={channelId} pageSize={pageSize} />
      ))}
    </>
  );
}

/**
 * 通常画面: 表示中のチャンネルの初回同期が済んだ後に、既読位置が新しい順の上位の未読チャンネルを先読みする。
 * `UnreadProvider` の外では何もしない。
 */
export function UnreadChannelPrefetch({ activeChannelId }: { activeChannelId: string }) {
  const unread = useOptionalUnread();
  const channelsQuery = useActiveChannels();
  // 保存済みの行は古い可能性がある (公開→非公開の変更)。ネットワーク同期が済むまで保留する。
  // 控え由来の一覧 (isStale) には、不在中に閲覧権限を失ったチャンネルが残りうる (ゲストの参加など。
  // direct モードでは Shape が認可しない)。参加中に絞られたサーバーの応答が届くまで保留する。
  if (!unread || unread.isStale || channelsQuery.isInitialSyncLoading) return null;
  // 控えには閲覧権限を失ったチャンネルが残りうる。direct モードでは Shape が認可しないため、
  // 公開と確認できたチャンネルだけを先読みする (未解決・非公開は先読みしない)。
  const publicIds = new Set(
    (channelsQuery.data ?? [])
      .filter((channel) => !channel.is_private)
      .map((channel) => channel.id),
  );
  // 直近まで読んでいたチャンネルほど、続けて開かれやすい。共有の取得には `first_unread_at` が無いので、
  // 既読位置が新しい順にする。
  const channelIds = [...unread.unreadStates]
    .sort(compareByLastRead)
    .map((state) => state.channel_id)
    .filter((id) => id !== activeChannelId && publicIds.has(id))
    .slice(0, UNREAD_PREFETCH_COUNT);
  return <ChannelPrefetcher channelIds={channelIds} pageSize={MESSAGE_PAGE_SIZE} />;
}
