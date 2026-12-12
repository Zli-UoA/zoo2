import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  useCollectionsScope,
  useDiscardChannelOnFailure,
  useReleaseChannelOnUnmount,
} from "./useRetainChannel";
import { useActiveChannels, useMessageFeed } from "./useRealtime";
import { useOptionalUnread, type ChannelReadState } from "./useUnread";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import { parseUtcTimestamp } from "../lib/timestamps";
import { useOfflineStatus } from "../lib/offline/offline-context";

/** 通常画面で、表示中のチャンネルの同期後に先読みする未読チャンネルの数。 */
const UNREAD_PREFETCH_COUNT = 2;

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
  onLeave,
}: {
  channelId: string;
  pageSize: number;
  onDone: (channelId: string, ok: boolean) => void;
  onLeave: (channelId: string, synced: boolean) => void;
}) {
  const feed = useMessageFeed(channelId, { pageSize, prefetch: true });
  const failed = feed.isSyncError || feed.isLoadingError || feed.isCrashed;
  const settled = !feed.isInitialSyncLoading || failed;
  useEffect(() => {
    if (settled) onDone(channelId, !failed);
  }, [settled, failed, channelId, onDone]);
  useDiscardChannelOnFailure(channelId, failed, PREFETCH_OWN_REFS);
  // 画面遷移で本表示が同じコレクションを使えるよう、解放を少し待つ。
  useReleaseChannelOnUnmount(channelId, PREFETCH_HANDOVER_MS);
  // 購読を外した時点で初回同期に成功していた場合だけ、次の先読みが引き継げる。
  const syncedRef = useRef(false);
  syncedRef.current = settled && !failed;
  useEffect(
    () => () => {
      onLeave(channelId, syncedRef.current);
    },
    [channelId, onLeave],
  );
  return null;
}

/**
 * 1 つの `PrefetchChannel` が持つ保持の参照数 (`useMessageFeed` と、そこから呼ぶ
 * `useOptimisticDisplay` が、それぞれ `useRetainChannel` する)。これを超える参照は本表示のもの。
 */
const PREFETCH_OWN_REFS = 2;

/** 購読を外してから、同じコレクションに開始待ちなしで戻れる時間。 */
const PREFETCH_HANDOVER_MS = 30_000;
// アカウントごとの CollectionsBundle と、ページサイズ・チャンネルで記録を分ける。
const handoverByScope = new WeakMap<object, Map<string, number>>();
function handoverFor(scope: object) {
  let records = handoverByScope.get(scope);
  if (!records) {
    records = new Map();
    handoverByScope.set(scope, records);
  }
  return records;
}
const handoverKey = (pageSize: number, channelId: string) => `${pageSize}:${channelId}`;

/** 先読みを始める間隔。表示中の画面の取得と競合しないよう、1件ずつ空き時間に始める。 */
const PREFETCH_STAGGER_MS = 400;
/** 空き時間待ちの期限。 */
const PREFETCH_IDLE_TIMEOUT_MS = 1_000;
/** テストで間隔を縮めるための値 (通常は既定のまま)。 */
export const prefetchTiming = {
  staggerMs: PREFETCH_STAGGER_MS,
  idleTimeoutMs: PREFETCH_IDLE_TIMEOUT_MS,
};

/** ブラウザーの空き時間に1件ずつ始め、対象に残っている購読は維持する。 */
function useStaggeredStart(channelIdList: readonly string[], enabled: boolean, pageSize: number) {
  const scope = useCollectionsScope();
  // 親の再描画で配列が作り直されても、中身が同じなら待機をやり直さない。
  const key = channelIdList.join("\n");
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  const channelIds = useMemo(() => channelIdList, [key]);
  const [initial] = useState<ReadonlySet<string>>(() => {
    const at = Date.now();
    const records = handoverByScope.get(scope);
    return new Set(
      channelIds.filter(
        (id) => at - (records?.get(handoverKey(pageSize, id)) ?? -Infinity) < PREFETCH_HANDOVER_MS,
      ),
    );
  });
  const [started, setStarted] = useState<ReadonlySet<string>>(initial);
  const [done, setDone] = useState<ReadonlySet<string>>(initial);
  // 同期に失敗したもの。本表示へ引き継がず解放する。
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const markDone = useCallback((id: string, ok: boolean) => {
    setDone((current) => (current.has(id) ? current : new Set(current).add(id)));
    setFailed((current) => {
      if (ok === !current.has(id)) return current;
      const next = new Set(current);
      if (ok) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const markLeft = useCallback(
    (id: string, synced: boolean) => {
      const key = handoverKey(pageSize, id);
      if (synced) handoverFor(scope).set(key, Date.now());
      else handoverByScope.get(scope)?.delete(key);
    },
    [pageSize, scope],
  );
  useEffect(() => {
    if (!enabled) {
      // 復帰時は通常の開始間隔で先読みする。
      if (started.size > 0) setStarted(new Set());
      if (done.size > 0) setDone(new Set());
      if (failed.size > 0) setFailed(new Set());
      return;
    }
    // 候補から外れた未完了のものは、候補に戻ったときに改めて開始する。
    const wanted = new Set(channelIds);
    if ([...started].some((id) => !wanted.has(id) && !done.has(id))) {
      setStarted((current) => new Set([...current].filter((id) => wanted.has(id) || done.has(id))));
      return;
    }
    const next = channelIds.find((id) => !started.has(id));
    if (next === undefined) return;
    // 忙しい間も先読みが止まらないよう、空き時間待ちには期限を付ける。
    // 候補が入れ替わったら、待機中のタイマーも空き時間の予約も取り消す (古い予約で上限を超えない)。
    const win = window as {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let cancelled = false;
    let idleHandle: number | undefined;
    const add = () => {
      if (!cancelled) setStarted((current) => new Set(current).add(next));
    };
    const timer = window.setTimeout(
      () => {
        if (cancelled) return;
        if (win.requestIdleCallback) {
          idleHandle = win.requestIdleCallback.call(window, add, {
            timeout: prefetchTiming.idleTimeoutMs,
          });
        } else {
          add();
        }
      },
      started.size === 0 ? 0 : prefetchTiming.staggerMs,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idleHandle !== undefined) win.cancelIdleCallback?.call(window, idleHandle);
    };
  }, [channelIds, started, done, failed, enabled]);
  const active = channelIds.filter((id) => started.has(id) && !failed.has(id));
  return { active, markDone, markLeft };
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
  const enabled = isOnline && visible;
  const { active, markDone, markLeft } = useStaggeredStart(channelIds, enabled, pageSize);
  if (!enabled) return null;
  return (
    <>
      {active.map((channelId) => (
        <PrefetchChannel
          key={channelId}
          channelId={channelId}
          pageSize={pageSize}
          onDone={markDone}
          onLeave={markLeft}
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
  // 控え由来でない未読一覧 (`isStale` が偽) は、サーバーが参加中のチャンネル (DM・非公開を含む) だけに
  // 絞って返す。そこにあるもののうち、チャンネル一覧にあるもの (削除済みでない) を先読みする。
  const knownIds = new Set((channelsQuery.data ?? []).map((channel) => channel.id));
  // 直近まで読んでいたチャンネルほど、続けて開かれやすい。共有の取得には `first_unread_at` が無いので、
  // 既読位置が新しい順にする。
  const channelIds = [...unread.unreadStates]
    .sort(compareByLastRead)
    .map((state) => state.channel_id)
    .filter((id) => id !== activeChannelId && knownIds.has(id))
    .slice(0, UNREAD_PREFETCH_COUNT);
  return <ChannelPrefetcher channelIds={channelIds} pageSize={MESSAGE_PAGE_SIZE} />;
}
