import { useCallback, useEffect, useMemo, useState } from "react";

import { useReleaseChannelOnUnmount } from "./useRetainChannel";
import { useActiveChannels, useMessageFeed } from "./useRealtime";
import { useOptionalUnread, type ChannelReadState } from "./useUnread";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import { parseUtcTimestamp } from "../lib/timestamps";
import { useOfflineStatus } from "../lib/offline/offline-context";

/** Catch Up で、表示中の次に先読みする未読会話の数。 */
export const CATCHUP_PREFETCH_COUNT = 100;
/** 通常画面で、表示中のチャンネルの同期後に先読みする未読チャンネルの数。 */
export const UNREAD_PREFETCH_COUNT = 100;
/** 同時に同期する先読みの数。残りは、終わったものから順に始める (接続を積み上げない)。 */
export const PREFETCH_CONCURRENCY = 2;
/**
 * 先頭からこの件数までは、同期が済んでも購読を保つ。本表示が開いたとき、同じコレクション
 * (同期済みの状態) を引き継ぎ、既読境界の確定を待たせない。それより後ろは、端末への保存だけ
 * 済ませて接続を閉じる (接続を積み上げない)。
 */
export const PREFETCH_KEEP_COUNT = 4;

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
function PrefetchChannel({
  channelId,
  pageSize,
  onDone,
}: {
  channelId: string;
  pageSize: number;
  onDone: (channelId: string) => void;
}) {
  const feed = useMessageFeed(channelId, { pageSize });
  // 初回同期が済んだら (失敗でも) 終える。取得した行は端末に保存されるので、購読は外してよい。
  // 初回の取得失敗 (isLoadingError / isCrashed) でも終える。終えないと枠が空かず、後続が始まらない。
  const settled =
    !feed.isInitialSyncLoading || feed.isSyncError || feed.isLoadingError || feed.isCrashed;
  useEffect(() => {
    if (settled) onDone(channelId);
  }, [settled, channelId, onDone]);
  // 先読みだけが使っていた接続は、購読を外したらすぐ閉じる (同時の接続数を積み上げない)。
  useReleaseChannelOnUnmount(channelId);
  return null;
}

/** 先読みを始める間隔。表示中の画面の取得と競合しないよう、1件ずつ空き時間に始める。 */
export const PREFETCH_STAGGER_MS = 400;

/**
 * ブラウザの空き時間に、まだ始めていないチャンネルを `PREFETCH_CONCURRENCY` 件までずつ始める。
 * 終えたもの (`done`) は購読を外し、次を始める。開始済みは ID で持つので、対象が入れ替わっても
 * 続けて対象のものは維持され、新しく入ったものだけが間隔を空けて始まる。
 */
function useStaggeredStart(channelIdList: readonly string[], enabled: boolean) {
  // 親の再描画で配列が作り直されても、中身が同じなら待機をやり直さない。
  const key = channelIdList.join("\n");
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  const channelIds = useMemo(() => channelIdList, [key]);
  const [started, setStarted] = useState<ReadonlySet<string>>(new Set());
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const markDone = useCallback(
    (id: string) => setDone((current) => (current.has(id) ? current : new Set(current).add(id))),
    [],
  );
  useEffect(() => {
    if (!enabled) {
      // 途中のものは、復帰したら改めて始める (終えたものは控え済みなので繰り返さない)。
      setStarted((current) => {
        const kept = new Set([...current].filter((id) => done.has(id)));
        return kept.size === current.size ? current : kept;
      });
      return;
    }
    // 候補から外れた未完了のものは開始済みから外す。戻ったときは空き枠と間隔を待つ。
    const wanted = new Set(channelIds);
    if ([...started].some((id) => !wanted.has(id) && !done.has(id))) {
      setStarted((current) => new Set([...current].filter((id) => wanted.has(id) || done.has(id))));
      return;
    }
    const inFlight = channelIds.filter((id) => started.has(id) && !done.has(id)).length;
    const next = channelIds.find((id) => !started.has(id));
    if (next === undefined || inFlight >= PREFETCH_CONCURRENCY) return;
    const idle = (window as { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    const add = () => setStarted((current) => new Set(current).add(next));
    const timer = window.setTimeout(
      () => (idle ? idle(add) : add()),
      started.size === 0 ? 0 : PREFETCH_STAGGER_MS,
    );
    return () => window.clearTimeout(timer);
  }, [channelIds, started, done, enabled]);
  const active = channelIds.filter(
    (id, index) => started.has(id) && (!done.has(id) || index < PREFETCH_KEEP_COUNT),
  );
  return { active, markDone };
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
  const { active, markDone } = useStaggeredStart(channelIds, isOnline && visible);
  if (!isOnline || !visible) return null;
  return (
    <>
      {active.map((channelId) => (
        <PrefetchChannel
          key={channelId}
          channelId={channelId}
          pageSize={pageSize}
          onDone={markDone}
        />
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
