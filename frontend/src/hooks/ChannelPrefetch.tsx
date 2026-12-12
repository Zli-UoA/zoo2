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
  handover,
  onDone,
  onLeave,
}: {
  channelId: string;
  pageSize: number;
  /** 先頭の保持分か。そうなら、閉じるのを遅らせて、作り直された部品へ引き継ぐ。 */
  handover: boolean;
  onDone: (channelId: string, ok: boolean) => void;
  onLeave: (channelId: string, synced: boolean) => void;
}) {
  const feed = useMessageFeed(channelId, { pageSize, prefetch: true });
  // 初回同期が済んだら終える。取得した行は端末に保存されるので、購読は外してよい。
  // 初回の取得失敗 (isLoadingError / isCrashed / isSyncError) でも終える (枠を空けて後続を始める)。
  // ただし失敗したものは `ok` を偽にして、本表示へ引き継がず解放する。
  const failed = feed.isSyncError || feed.isLoadingError || feed.isCrashed;
  const settled = !feed.isInitialSyncLoading || failed;
  useEffect(() => {
    if (settled) onDone(channelId, !failed);
  }, [settled, failed, channelId, onDone]);
  useDiscardChannelOnFailure(channelId, failed, PREFETCH_OWN_REFS);
  // 先読みだけが使っていた接続は、購読を外したらすぐ閉じる (同時の接続数を積み上げない)。
  // 引き継ぐのは先頭の保持分だけ。後ろの分は、完了のたびに既定の短い待ちで閉じる (接続を積み上げない)。
  useReleaseChannelOnUnmount(channelId, handover ? PREFETCH_HANDOVER_MS : undefined);
  // 引き継ぎの期限は、購読を外した時刻から数える (同期完了の時刻ではない)。初回同期に成功して
  // いるときだけ記録し、同期中・失敗のときは前の記録も消す (再取得は通常の空き枠と間隔に従う)。
  const syncedRef = useRef(false);
  syncedRef.current = settled && !failed;
  useEffect(
    () => () => {
      if (handover) onLeave(channelId, syncedRef.current);
    },
    [handover, channelId, onLeave],
  );
  return null;
}

/**
 * 1 つの `PrefetchChannel` が持つ保持の参照数 (`useMessageFeed` と、そこから呼ぶ
 * `useOptimisticDisplay` が、それぞれ `useRetainChannel` する)。これを超える参照は本表示のもの。
 */
const PREFETCH_OWN_REFS = 2;

/**
 * 先読みを済ませた記録 (ページサイズ + チャンネル)。画面の切替で `ChannelPrefetcher` が作り直されても、
 * 端末へ保存済みの後ろの分を、短時間のうちに取り直さない。保持4件の購読は引き継がない。
 */
const WARMED_TTL_MS = 10 * 60 * 1000;
/**
 * 先頭の保持分は、先読みの部品が作り直される (画面の切替) あいだ、この時間だけ閉じずに待つ。
 * 作り直された部品は、この間に済んだ記録のある先頭分を、開始待ちなしで同じコレクションへ再購読する。
 */
export const PREFETCH_HANDOVER_MS = 30_000;
// 保存先 (アカウントごとの CollectionsBundle) と同じ範囲で持つ。別アカウントの記録は使わない。
let warmedByScope = new WeakMap<object, Map<string, number>>();
const warmedFor = (scope: object) => {
  let records = warmedByScope.get(scope);
  if (!records) {
    records = new Map();
    warmedByScope.set(scope, records);
  }
  return records;
};
const warmedKey = (pageSize: number, channelId: string) => `${pageSize}:${channelId}`;
const leftKey = (pageSize: number, channelId: string) => `left:${pageSize}:${channelId}`;
export function resetPrefetchRecords(): void {
  warmedByScope = new WeakMap();
}

/** 先読みを始める間隔。表示中の画面の取得と競合しないよう、1件ずつ空き時間に始める。 */
export const PREFETCH_STAGGER_MS = 400;
/** 空き時間待ちの期限。 */
export const PREFETCH_IDLE_TIMEOUT_MS = 1_000;
/** テストで間隔を縮めるための値 (通常は既定のまま)。 */
export const prefetchTiming = {
  staggerMs: PREFETCH_STAGGER_MS,
  idleTimeoutMs: PREFETCH_IDLE_TIMEOUT_MS,
};

/**
 * ブラウザの空き時間に、まだ始めていないチャンネルを `PREFETCH_CONCURRENCY` 件までずつ始める。
 * 終えたもの (`done`) は購読を外し、次を始める。開始済みは ID で持つので、対象が入れ替わっても
 * 続けて対象のものは維持され、新しく入ったものだけが間隔を空けて始まる。
 */
function useStaggeredStart(channelIdList: readonly string[], enabled: boolean, pageSize: number) {
  const scope = useCollectionsScope();
  // 親の再描画で配列が作り直されても、中身が同じなら待機をやり直さない。
  const key = channelIdList.join("\n");
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  const channelIds = useMemo(() => channelIdList, [key]);
  // 直前に先読みを済ませた後ろの分 (保存済み) は、作り直されても取り直さない。
  const [initial] = useState<ReadonlySet<string>>(() => {
    const at = Date.now();
    return new Set(
      channelIdList.filter((id, index) => {
        const records = warmedFor(scope);
        // 後ろの分は保存済みなので取り直さない。先頭の保持分は、購読を外してから短時間なら
        // 閉じる前の同じコレクションへ戻る。
        if (index >= PREFETCH_KEEP_COUNT) {
          return at - (records.get(warmedKey(pageSize, id)) ?? -Infinity) < WARMED_TTL_MS;
        }
        return at - (records.get(leftKey(pageSize, id)) ?? -Infinity) < PREFETCH_HANDOVER_MS;
      }),
    );
  });
  const [started, setStarted] = useState<ReadonlySet<string>>(initial);
  const [done, setDone] = useState<ReadonlySet<string>>(initial);
  // 同期に失敗したもの。本表示へ引き継がず解放する。
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const markDone = useCallback(
    (id: string, ok: boolean) => {
      if (ok) warmedFor(scope).set(warmedKey(pageSize, id), Date.now());
      setDone((current) => (current.has(id) ? current : new Set(current).add(id)));
      setFailed((current) => {
        if (ok === !current.has(id)) return current;
        const next = new Set(current);
        if (ok) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [pageSize, scope],
  );
  const markLeft = useCallback(
    (id: string, synced: boolean) => {
      const records = warmedFor(scope);
      if (synced) records.set(leftKey(pageSize, id), Date.now());
      else records.delete(leftKey(pageSize, id));
    },
    [pageSize, scope],
  );
  useEffect(() => {
    if (!enabled) {
      // 非表示・オフラインの間は購読が外れる。先頭の保持分と失敗したものは、復帰したとき
      // 通常の開始待ち (空き枠と間隔) からやり直す。後ろの終えたものは、端末に保存済みなので繰り返さない。
      const reset = new Set(
        channelIds.filter((id, index) => index < PREFETCH_KEEP_COUNT || failed.has(id)),
      );
      const keepDone = (id: string) => done.has(id) && !reset.has(id);
      if ([...started].some((id) => !keepDone(id))) {
        setStarted(new Set([...started].filter(keepDone)));
      }
      if ([...done].some((id) => reset.has(id))) {
        setDone(new Set([...done].filter((id) => !reset.has(id))));
      }
      if ([...failed].length > 0) setFailed(new Set());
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
  const active = channelIds.filter(
    (id, index) =>
      started.has(id) && (!done.has(id) || (index < PREFETCH_KEEP_COUNT && !failed.has(id))),
  );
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
  const { isOnline, persistenceStatus } = useOfflineStatus();
  const visible = useDocumentVisible();
  // 端末への保存 (OPFS) が使えない環境では、接続を閉じた5件目以降の先読みは、取得した行が OPFS に
  // 残らず、通信の割にあとで使われにくい。通信を抑えるため、購読を保つ先頭の分だけにする。
  // (通常画面の最新ページは `useMessageFeed` が IndexedDB の控えにも保存するが、別のページサイズの
  // Catch Up の先読みは控えに保存されない。)
  const targetIds = useMemo(
    () => (persistenceStatus === "ready" ? channelIds : channelIds.slice(0, PREFETCH_KEEP_COUNT)),
    [channelIds, persistenceStatus],
  );
  const { active, markDone, markLeft } = useStaggeredStart(
    targetIds,
    isOnline && visible,
    pageSize,
  );
  if (!isOnline || !visible) return null;
  return (
    <>
      {active.map((channelId) => (
        <PrefetchChannel
          key={channelId}
          channelId={channelId}
          pageSize={pageSize}
          handover={targetIds.indexOf(channelId) < PREFETCH_KEEP_COUNT}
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
