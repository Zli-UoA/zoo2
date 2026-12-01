import { useOptimisticDisplay } from "./useOptimisticDisplay";
import { eq, isNull, useLiveInfiniteQuery, useLiveQuery } from "@tanstack/react-db";
import { useEffect, useMemo, useRef, useState } from "react";

import { createConfiguredApiClient } from "../lib/api/client";
import { useCollections } from "../lib/electric/collections-context";
import { messageFeedQuery } from "../lib/electric/messageFeed";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import type { ChannelRow, ChannelUserRow } from "../lib/electric/types";
import { clearFeedCache, loadFeedCache, saveFeedCache } from "../lib/offline/feedCache";
import { useOfflineStatus } from "../lib/offline/offline-context";
import type { FeedMessage as FeedRow } from "../components/chat/messages/messageFormat";
import { canAddChannelMember, canManageChannel } from "./channelPermissions";
import { useCurrentUser } from "./useCurrentUser";
import {
  collectionDemand,
  messageFeedDemand,
  useInitialNetworkSync,
} from "./useInitialNetworkSync";
import { useAnyWritePending } from "./useWriteRunner";

/** 投稿者名の解決に使うユーザーのうち、本人と共同チャンネルにいるものを購読する。 */
export function useUsers() {
  const { users } = useCollections();
  return useLiveQuery((q) => q.from({ users }));
}

/** 全ユーザーが必要な画面専用。起動時の全件購読を避けるため、ここだけが allUsers Shape を使う。 */
export function useAllUsers(enabled = true) {
  const { allUsers } = useCollections();
  return useLiveQuery({
    query: (q) => (enabled ? q.from({ users: allUsers }) : undefined),
    queryKey: ["allUsers", enabled, allUsers.id],
  });
}

/** 論理削除されていないチャンネル一覧をチャンネル名の昇順で購読する。 */
export function useActiveChannels() {
  const { channels, namespace } = useCollections();
  const query = useLiveQuery((q) =>
    q
      .from({ channels })
      .where(({ channels }) => isNull(channels.deleted_at))
      .orderBy(({ channels }) => channels.channel_name, "asc"),
  );
  // 保存済み行はそのまま表示するが、キャッシュに無い対象の不存在判定は初回ネットワーク
  // 同期まで保留する。isLoading は RC の initialRender の締め切りで落ちるため代用できない。
  // 取得失敗 (isLoadingError / isCrashed) は画面側で表示し、投稿先を消す判定には使わない。
  const networkSynced = useInitialNetworkSync(
    channels,
    useMemo(() => collectionDemand(namespace, "channels"), [namespace]),
  );
  return {
    ...query,
    isInitialSyncLoading: query.isLoading || !networkSynced,
  };
}

export interface MessageFeedOptions {
  /** スレッドの返信を購読する場合のルート ID。未指定はチャンネル直下。 */
  parentId?: string | null;
  /** 1ページで取得する件数。キャッチアップでは未読範囲を早く覆うため大きくする。 */
  pageSize?: number;
}

/**
 * 楽観更新中の行は控えに書かない。
 *
 * `messageFeedQuery` は `.select()` の射影なので、元の行の `$hasPendingWrites` は結果に
 * 引き継がれない。元の messages コレクションの確定済み行 (base) だけを控えに残す。
 * トランザクション未確定の行は base に無いか、`$hasPendingWrites` が真なので除外される。
 */
type MessageCollectionForCache = {
  get(key: string | number): unknown;
  base: { get(key: string | number): unknown };
};

function confirmedRows<Row extends { id: string }>(
  rows: readonly Row[],
  collection: MessageCollectionForCache | null | undefined,
): Row[] {
  if (!collection) return [];
  return rows.filter((row) => {
    const source = collection.get(row.id) as { $hasPendingWrites?: boolean } | undefined;
    return collection.base.get(row.id) != null && source?.$hasPendingWrites !== true;
  });
}

/**
 * 指定チャンネルのルートメッセージ（`parent_id IS NULL`）を投稿者名（users）と
 * 結合して購読する。返信は同じ messages コレクションを `parent_id` で絞る。
 *
 * 端末に同期するのは、画面に出す範囲 (新しい方から `MESSAGE_PAGE_SIZE` 件ずつ) だけ。`loadOlder()` で、
 * 1 ページ分、古い方へ範囲を広げる (Electric の subset snapshot で、そのページだけを取る)。`data` は古い順。
 *
 * RC の coverage は live の変更で窓が変わると失われるため、on-demand のオフライン復元を
 * ライブラリ単独に寄せるのは諦め、BASE の `feedCache`（最新ページの IndexedDB 控え）を
 * interim として維持する。#2456 の settle-local が来たら置き換える。
 */
export function useMessageFeed(channelId: string, options: MessageFeedOptions = {}) {
  const { messages, users, namespace } = useCollections();
  const { isOnline } = useOfflineStatus();
  // 楽観削除の行は live query から消えて 0 件に見える。書き込みが確定するまで
  // 控えの保存・消去と「正常な空応答」の記録を止め、直前の控えを保持する。
  const isWritePending = useAnyWritePending(channelId);
  const parentId = options.parentId ?? null;
  const pageSize = options.pageSize ?? MESSAGE_PAGE_SIZE;
  const messageCollection = messages(channelId);
  const query = useLiveInfiniteQuery(
    (q) => messageFeedQuery(q, { messages: messageCollection, users }, { parentId }),
    { pageSize },
  );
  // 同期待ちは要求 (parentId + pageSize) 単位。通常一覧 50 件が同期してもキャッチアップ
  // 150 件の coverage は無いので、こちらの既読境界は確定しない。
  const demand = useMemo(
    () => messageFeedDemand(namespace, channelId, parentId, pageSize),
    [namespace, channelId, parentId, pageSize],
  );
  const demandSynced = useInitialNetworkSync(messageCollection, demand);
  // クエリは新しい順。画面は古い順に並べる。
  const oldestFirst = useMemo(() => [...(query.data ?? [])].reverse(), [query.data]);
  const live = oldestFirst as FeedRow[];

  // RC の isLoading は network-first の期限切れで落ち、保存済み行だけでも ready になる。
  // 正常な空の応答だけを「控えを消してよい」確定結果とし、初回取得待ちや失敗の 0 件では
  // 既存の控えを残す (BASE の loadedEmpty 判定)。
  const hasError = query.isLoadingError || query.isCrashed || query.isSyncError;
  const loadedEmpty =
    isOnline && demandSynced && !hasError && !query.isLoading && live.length === 0;
  // 正常な空応答を受けた事実を要求キー単位で残す。通信が切れて loadedEmpty が
  // 偽に戻っても、この要求の控えを再表示しない。楽観削除の一時的な 0 件は
  // 書き込み未確定の間は記録しない (確定してから空として扱う)。
  const [confirmedEmptyKeys, setConfirmedEmptyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const demandKey = demand.key;
  useEffect(() => {
    if (!loadedEmpty || isWritePending || !demandKey) return;
    setConfirmedEmptyKeys((prev) => (prev.has(demandKey) ? prev : new Set(prev).add(demandKey)));
  }, [loadedEmpty, isWritePending, demandKey]);
  const emptyConfirmed = confirmedEmptyKeys.has(demandKey);
  // 控えは画面に出ている行をそのまま残すものなので、同期状態や別の Shape のエラーで
  // 保存を止めない (BASE と同じ)。楽観更新中・未確定の行は confirmedRows が除く。
  const liveReady = !query.isLoading && live.length > 0;

  const cacheable = parentId === null;
  // 控えの保存・削除は通常一覧 (parentId=null, MESSAGE_PAGE_SIZE) の最新ページだけを対象にする。
  // キャッチアップ (別 pageSize) の結果で上書き・削除しない。表示は BASE と同じく
  // parentId=null なら控えを使い、この要求の demandSynced で終了する。
  const isListDemand = cacheable && pageSize === MESSAGE_PAGE_SIZE;
  const [cached, setCached] = useState<{ channelId: string; rows: FeedRow[] | null } | null>(null);
  const [fallbackChannelId, setFallbackChannelId] = useState<string | null>(null);
  const showingCache = cached?.channelId === channelId && cached.rows !== null;
  // 保存済み控えはオフライン・取得失敗だけでなく、オンラインで応答を待っている間も
  // すぐ表示する。Android / iOS と同じく、確定済みの行を先に見せ、ネットワークの
  // 結果が届いたら live の行へ差し替える。coverage の無い要求は demandSynced が
  // 立つまで isInitialSyncLoading を維持するので、既読境界と投稿先は確定しない。
  const immediateCache =
    cacheable && !loadedEmpty && !emptyConfirmed && live.length === 0 && (!isOnline || hasError);
  const waitingOnline =
    cacheable &&
    !loadedEmpty &&
    !emptyConfirmed &&
    isOnline &&
    live.length === 0 &&
    !hasError &&
    !showingCache &&
    fallbackChannelId !== channelId;
  useEffect(() => {
    if (!cacheable || live.length > 0 || loadedEmpty || emptyConfirmed) {
      setFallbackChannelId(null);
      setCached((prev) => (prev?.channelId === channelId ? null : prev));
      return;
    }
    if (immediateCache || waitingOnline) {
      setFallbackChannelId(channelId);
      return;
    }
    // 控えが無かった場合も含め、いったん試した要求は保つ。クリアすると
    // waitingOnline がまた真になって無限に再試行する。
    if (fallbackChannelId !== channelId) setFallbackChannelId(null);
  }, [
    cacheable,
    live.length,
    loadedEmpty,
    emptyConfirmed,
    immediateCache,
    waitingOnline,
    fallbackChannelId,
    channelId,
  ]);
  // 控えの表示終了は現在の要求の demandSynced で決める。キャッチアップで正常な 0 件が
  // 届いたら emptyConfirmed が立ち、通信が切れても控えを出さず空を反映する。
  // 50 件の listSynced は参照しない。
  const wantCache =
    cacheable &&
    live.length === 0 &&
    !loadedEmpty &&
    !emptyConfirmed &&
    (immediateCache ||
      ((!demandSynced || query.isLoading) && (fallbackChannelId === channelId || showingCache)));
  useEffect(() => {
    if (!wantCache) return;
    let cancelled = false;
    void loadFeedCache<FeedRow>(namespace, channelId).then((entry) => {
      if (!cancelled) setCached({ channelId, rows: entry?.rows ?? null });
    });
    return () => {
      cancelled = true;
    };
  }, [wantCache, namespace, channelId]);
  const cachedRows = wantCache && cached?.channelId === channelId ? cached.rows : null;

  // オンラインで確定した最新ページを間引いて控える。保存と削除は同じキーなので、
  // 保存に成功したときだけ控えが置き換わり、失敗したときは旧控えが残る。
  // persistenceStatus は SQLite を開けただけなので削除条件には使わない。
  const latest = useRef(live);
  latest.current = live;
  useEffect(() => {
    if (!isListDemand || !isOnline || !liveReady || isWritePending) return;
    const timer = setTimeout(() => {
      const confirmed = confirmedRows(latest.current, messageCollection);
      if (confirmed.length > 0) {
        void saveFeedCache(namespace, channelId, confirmed, MESSAGE_PAGE_SIZE);
      }
    }, 1_000);
    return () => clearTimeout(timer);
  }, [
    isListDemand,
    isOnline,
    liveReady,
    isWritePending,
    namespace,
    channelId,
    query.data,
    messageCollection,
  ]);

  // 通常一覧で削除が同期されて 0 件になったら、空の結果を控えに反映する。
  // 楽観削除の応答待ちの間は確定していないので、直前の控えを消さない。
  useEffect(() => {
    if (!isListDemand || !loadedEmpty || isWritePending) return;
    const timer = setTimeout(() => void clearFeedCache(namespace, channelId), 1_000);
    return () => clearTimeout(timer);
  }, [isListDemand, loadedEmpty, isWritePending, namespace, channelId]);

  const data = useOptimisticDisplay(channelId, cachedRows ?? oldestFirst);
  const fromCache = cachedRows !== null;
  return {
    ...query,
    data,
    // 保存済み行は先に表示するが、投稿先の消去・既読境界の確定は、この要求の初回ネットワーク
    // 同期が正常に完了するまで待つ（取得失敗は別途フラグで表示する）。
    // 控えを表示している間も、削除済みの行を既読境界に使わないよう確定を保留する。
    isInitialSyncLoading: query.isLoading || !demandSynced || fromCache,
    // 控えを表示している間は本文があるものとして扱う。
    isLoading: query.isLoading && !fromCache,
    loadOlder: query.fetchNextPage,
    // 控えには古いページが無い。オフラインでは coverage の無い古いページを要求しない。
    hasOlder: fromCache || !isOnline ? false : query.hasNextPage,
    isLoadingOlder: query.isFetchingNextPage,
  };
}

/** 指定チャンネルの参加メンバー（channel_user）を購読する。 */
export function useChannelMembers(channelId: string | null) {
  const { channelUsers, namespace } = useCollections();
  const query = useLiveQuery((q) =>
    channelId
      ? q.from({ channelUsers }).where(({ channelUsers }) => eq(channelUsers.channel_id, channelId))
      : undefined,
  );
  // 保存済みの参加行だけでは「未参加」と断定しない。networkTimeoutMs=0 では
  // 保存済み行から即座に isLoading が落ちるため、参加行の有無を判定する前に
  // channelUsers の初回ネットワーク同期を待つ（useMyChannelMemberships と同じ）。
  const networkSynced = useInitialNetworkSync(
    channelUsers,
    useMemo(() => collectionDemand(namespace, "channelUsers"), [namespace]),
  );
  return { ...query, isInitialSyncLoading: query.isLoading || !networkSynced };
}

/** チャンネル内のメッセージへのリアクションを購読する。 */
export function useMessageReactions(channelId: string) {
  const { reactions } = useCollections();
  const native = useLiveQuery((q) => q.from({ reactions: reactions(channelId) }));
  // Display reactions, including federated actors, arrive with messages.display_data.
  // Keep this collection for optimistic writes and legacy cached messages only.
  return native;
}

export interface WorkspaceAdminIds {
  /** ワークスペース管理者の user_id 集合。 */
  adminIds: ReadonlySet<string>;
  /** 取得中か。失敗時も false になり、その場合はキック可否をバックエンドに委ねる。 */
  isLoading: boolean;
}

/**
 * キック可否の UI 判定に使うワークスペース管理者の一覧を取得する。
 *
 * 管理者ロールは `users` / `channel_user` の Shape に含まれないため、
 * `GET /api/users/admins` の軽量エンドポイントから一度だけ取得する。Shape を
 * 増やさず、管理者をキック対象として表示しないための最小限の情報にとどめる。
 */
export function useWorkspaceAdminIds(): WorkspaceAdminIds {
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [adminIds, setAdminIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      client
        .get<{ user_ids: string[] }>("/api/users/admins")
        .then((response) => {
          if (cancelled) return;
          setAdminIds(new Set(response.user_ids));
          setIsLoading(false);
        })
        .catch((cause) => {
          if (cancelled) return;
          console.warn("ワークスペース管理者の取得に失敗しました", cause);
          setAdminIds(new Set());
          setIsLoading(false);
        });
    void load();
    window.addEventListener("zoo:admins-changed", load);
    return () => {
      window.removeEventListener("zoo:admins-changed", load);
      cancelled = true;
    };
  }, [client]);

  return { adminIds, isLoading };
}

export interface MyChannelMemberships {
  /** キャッシュにない投稿先を判定するための初回同期状態。 */
  isInitialSyncLoading: boolean;
  /** 現在ユーザーが参加している channel_user 行。 */
  memberships: ChannelUserRow[];
  /** 全チャンネルの channel_user 行（グループ DM 転送先の表示名解決に使用する）。 */
  allMemberships: ChannelUserRow[];
  /** 参加中チャンネル ID の集合（一覧の参加バッジ判定用）。 */
  joinedChannelIds: ReadonlySet<string>;
  /** 現在ユーザーが解決できているか。false なら参加状態を表示しない。 */
  hasCurrentUser: boolean;
  /** チャンネル参加状態の初回読み込み中。 */
  isLoading: boolean;
}

/**
 * 現在ユーザーが参加している channel_user を購読する。
 *
 * 現在ユーザーは `useCurrentUser()`（dev は `VITE_DEV_USER_ID`、OIDC は
 * `/api/users/me`）から取る。`channel_user` の Shape は `getCollections()` が
 * 1 本だけ持つため、一覧とメンバーパネルが同時に購読しても購読は増えない。
 * `user_id` の索引を持たないコレクションのため、絞り込みは live query の述語に
 * 押し込まず購読後に走査する。
 */
export function useMyChannelMemberships(): MyChannelMemberships {
  const { channelUsers, namespace } = useCollections();
  const { currentUserId } = useCurrentUser();
  const membershipsQuery = useLiveQuery((q) => q.from({ channelUsers }));
  const networkSynced = useInitialNetworkSync(
    channelUsers,
    useMemo(() => collectionDemand(namespace, "channelUsers"), [namespace]),
  );
  const allMemberships = useMemo(() => membershipsQuery.data ?? [], [membershipsQuery.data]);
  const memberships = useMemo(
    () => allMemberships.filter((row) => row.user_id === currentUserId),
    [allMemberships, currentUserId],
  );
  const joinedChannelIds = useMemo(
    () => new Set(memberships.map((row) => row.channel_id)),
    [memberships],
  );
  return {
    memberships,
    allMemberships,
    joinedChannelIds,
    hasCurrentUser: currentUserId !== null,
    // 保存済みの参加行だけでは「未参加」と断定しない。初回ネットワーク同期を待つ。
    // 取得失敗はエラー表示に回し、投稿先を消す判定には使わない。
    isInitialSyncLoading: membershipsQuery.isLoading || !networkSynced,
    isLoading: membershipsQuery.isLoading,
  };
}

export interface ChannelAccess {
  /** チャンネルの参加メンバー（一覧表示にも使う）。 */
  members: ChannelUserRow[];
  /** 現在ユーザーが参加しているか。 */
  isMember: boolean;
  /** 現在ユーザーがチャンネル作成者か。 */
  isCreator: boolean;
  /** 現在ユーザーがワークスペース管理者か。 */
  isAdmin: boolean;
  /** 非公開チャンネルは参加者のみ読める（direct の全件配信に対する UI 側ガード）。 */
  canRead: boolean;
  /** 追加は管理者か作成者、公開チャンネルの既存メンバー（バックエンドと同じ条件）。 */
  canAddMember: boolean;
  /** アーカイブ・キック・強制削除（管理者か作成者）。 */
  canManageChannel: boolean;
  /** アーカイブ済み（読み取り専用）か。 */
  isArchived: boolean;
  /** メンバー購読の読み込み中（ヘッダーの件数表示用）。 */
  isLoading: boolean;
  /**
   * 非公開チャンネルで、参加判定に必要な購読（メンバー / 現在ユーザー）が
   * 揃うまで保留する。解決前に「非公開です」を出すのを避ける。
   */
  isMembershipPending: boolean;
  /** 本人IDとメンバー購読の初回同期が揃うまで参加判定を保留するか。 */
  isSyncing: boolean;
  /** メンバー購読の失敗。 */
  isError: boolean;
}

/**
 * チャンネルの権限判定をまとめる。
 *
 * 条件はバックエンドの認可と同じ: 非公開は参加者のみ閲覧、追加は管理者か作成者
 * または公開の既存メンバー、管理は管理者か作成者。direct モードの Shape は認可
 * せず全件配信するため UI 側のガードが必要（proxy 切替後も同じ）。現在ユーザーと
 * `is_admin` は `useCurrentUser()` から取る。`channel` が未解決の間はメンバーを
 * 購読せず、判定はすべて false。
 */
export function useChannelAccess(channel: ChannelRow | null): ChannelAccess {
  const { currentUserId, isLoading: currentUserLoading, isAdmin } = useCurrentUser();
  const membersQuery = useChannelMembers(channel?.id ?? null);
  const members = membersQuery.data ?? [];
  const isMember = currentUserId
    ? members.some((member) => member.user_id === currentUserId)
    : false;
  const isCreator = !!channel && currentUserId === channel.created_user_id;
  return {
    members,
    isMember,
    isCreator,
    isAdmin,
    canRead: channel ? !channel.is_private || isMember : false,
    canAddMember: channel
      ? canAddChannelMember({
          isAdmin,
          isCreator,
          isPrivate: channel.is_private,
          isMember,
        })
      : false,
    canManageChannel: channel ? canManageChannel({ isAdmin, isCreator }) : false,
    isArchived: !!channel?.archive_at,
    isLoading: membersQuery.isLoading,
    isMembershipPending:
      !!channel?.is_private &&
      (currentUserLoading || (!isMember && membersQuery.isInitialSyncLoading)),
    isSyncing: currentUserLoading || membersQuery.isInitialSyncLoading,
    isError: membersQuery.isLoadingError || membersQuery.isCrashed || membersQuery.isSyncError,
  };
}
