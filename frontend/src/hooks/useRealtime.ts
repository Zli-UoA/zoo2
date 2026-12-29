import { useOptimisticDisplay } from "./useOptimisticDisplay";
import { eq, isNull, useLiveInfiniteQuery, useLiveQuery } from "@tanstack/react-db";
import { useEffect, useMemo, useState } from "react";

import { createConfiguredApiClient } from "../lib/api/client";
import { useRetainChannel } from "./useRetainChannel";
import { useCollections } from "../lib/electric/collections-context";
import { messageFeedQuery } from "../lib/electric/messageFeed";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import type { ChannelRow, ChannelUserRow } from "../lib/electric/types";
import {
  checkFeedCacheHasCiphertext,
  loadFeedCache,
  saveFeedCache,
  feedCacheSource,
} from "../lib/offline/feedCache";
import { useOfflineStatus } from "../lib/offline/offline-context";
import type { FeedMessage as FeedRow } from "../components/chat/messages/messageFormat";
import { canAddChannelMember, canManageChannel } from "./channelPermissions";
import { useCurrentUser } from "./useCurrentUser";
import {
  collectionDemand,
  messageFeedDemand,
  networkSyncProgress,
  useInitialNetworkSync,
} from "./useInitialNetworkSync";
import { useAnyWritePending } from "./useWriteRunner";

/** 投稿者名の解決に使うユーザーのうち、本人と共同チャンネルにいるものを購読する。 */
export function useUsers(enabled = true) {
  const { users } = useCollections();
  return useLiveQuery({
    query: (q) => (enabled ? q.from({ users }) : undefined),
    queryKey: ["users", enabled, users.id],
  });
}

/**
 * 共有名簿（users Shape）の初回ネットワーク同期が終わったか。保存済みの行だけでも isReady に
 * なるため、名簿の値を確定として扱う前（本人のステータスの編集など）にこれを待つ。
 */
export function useUsersNetworkSynced(enabled = true) {
  const { users, namespace } = useCollections();
  const demand = useMemo(
    () => (enabled ? collectionDemand(namespace, "users") : null),
    [enabled, namespace],
  );
  return useInitialNetworkSync(users, demand);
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
export function useActiveChannels(enabled = true) {
  const { channels, namespace } = useCollections();
  const query = useLiveQuery({
    query: (q) =>
      enabled
        ? q
            .from({ channels })
            .where(({ channels }) => isNull(channels.deleted_at))
            .orderBy(({ channels }) => channels.channel_name, "asc")
        : undefined,
    queryKey: ["channels", enabled, channels.id],
  });
  // 保存済み行はそのまま表示するが、キャッシュに無い対象の不存在判定は初回ネットワーク
  // 同期まで保留する。isLoading は RC の initialRender の締め切りで落ちるため代用できない。
  // 取得失敗 (isLoadingError / isCrashed) は画面側で表示し、投稿先を消す判定には使わない。
  const demand = useMemo(
    () => (enabled ? collectionDemand(namespace, "channels") : null),
    [enabled, namespace],
  );
  const networkSynced = useInitialNetworkSync(channels, demand);
  return {
    ...query,
    isInitialSyncLoading: enabled && (query.isLoading || !networkSynced),
  };
}

export interface MessageFeedOptions {
  /** スレッドの返信を購読する場合のルート ID。未指定はチャンネル直下。 */
  parentId?: string | null;
  /** 1ページで取得する件数。キャッチアップでは未読範囲を早く覆うため大きくする。 */
  pageSize?: number;
  /** 大きい窓の先読みは、本表示が開くまで最新ページの控えを更新しない。 */
  prefetch?: boolean;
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
  useRetainChannel(channelId);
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
  const cacheable = parentId === null;
  const canSaveCache = cacheable && (!options.prefetch || pageSize === MESSAGE_PAGE_SIZE);
  const demandSynced = useInitialNetworkSync(messageCollection, demand, cacheable);
  const progress = networkSyncProgress(messageCollection, demand.key);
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
  const [cached, setCached] = useState<{
    namespace: string;
    channelId: string;
    rows: FeedRow[] | null;
  } | null>(null);
  // 初回の描画後すぐに、Electric の同期と並行して IndexedDB の控えを読む。
  // この要求の同期済みの空応答は、通信断になっても控えで上書きしない。
  const wantCache =
    cacheable &&
    live.length === 0 &&
    !loadedEmpty &&
    !emptyConfirmed &&
    (!isOnline || hasError || !demandSynced || query.isLoading);
  useEffect(() => {
    if (!wantCache) {
      setCached(null);
      return;
    }
    let cancelled = false;
    void loadFeedCache<FeedRow>(namespace, channelId).then((entry) => {
      if (!cancelled) setCached({ namespace, channelId, rows: entry?.rows ?? null });
    });
    return () => {
      cancelled = true;
    };
  }, [wantCache, namespace, channelId]);
  const cachedRows =
    wantCache && cached?.namespace === namespace && cached.channelId === channelId
      ? cached.rows
      : null;

  // 本文の保存は messages の状態で判断する。空の確定だけは users の結合失敗も除外する。
  const cacheReady =
    live.length === 0 ? loadedEmpty : !query.isLoading && !messageCollection.health?.hasErrors;
  // 確定した最新ページをすぐ書き始める。画面を離れても IndexedDB の書き込みは続く。
  useEffect(() => {
    if (!canSaveCache || !isOnline || !demandSynced || !cacheReady || isWritePending || !progress)
      return;
    const confirmed = confirmedRows(live, messageCollection);
    if (live.length > 0 && confirmed.length === 0) return;
    void saveFeedCache(namespace, channelId, confirmed, MESSAGE_PAGE_SIZE, {
      source: feedCacheSource(messageCollection),
      startedAt: progress.startedAt,
      position: progress.position,
    });
  }, [
    canSaveCache,
    isOnline,
    demandSynced,
    cacheReady,
    isWritePending,
    namespace,
    channelId,
    progress,
    live,
    messageCollection,
  ]);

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

export type FeedCacheCiphertextCheckState = {
  hasCiphertext: boolean;
  checking: boolean;
  failed: boolean;
};

/**
 * 指定チャンネルの保存済みページ（IndexedDB）に暗号文の行が残っているかを独立して確認する。
 * `useMessageFeed` の表示用フォールバック（`wantCache`）とは切り離しているため、ライブ行が先に
 * 届いても確認を打ち切らず、読み取り失敗時も `failed: true` として送信保留＋再試行できるようにする。
 */
export function useFeedCacheCiphertextCheck(
  channelId: string,
  { enabled, retryNonce = 0 }: { enabled: boolean; retryNonce?: number },
): FeedCacheCiphertextCheckState {
  const { namespace } = useCollections();
  const active = enabled && typeof namespace === "string" && namespace.length > 0;
  const [result, setResult] = useState<{
    namespace: string;
    channelId: string;
    retryNonce: number;
    status: "ok" | "error";
    hasCiphertext: boolean;
  } | null>(null);

  useEffect(() => {
    if (!active) {
      // 止めたら前の結果を捨てる。再び有効にしたとき（Labs をオンに戻したなど）に、古い「暗号文なし」を
      // 使わず、確かめ直すまで確認中にする。
      setResult(null);
      return;
    }
    let cancelled = false;
    void checkFeedCacheHasCiphertext(namespace, channelId).then((outcome) => {
      if (cancelled) return;
      if (outcome.status === "error") {
        setResult({ namespace, channelId, retryNonce, status: "error", hasCiphertext: false });
        return;
      }
      setResult({
        namespace,
        channelId,
        retryNonce,
        status: "ok",
        hasCiphertext: outcome.status === "ok" && outcome.hasCiphertext,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [active, namespace, channelId, retryNonce]);

  if (!active) {
    return { hasCiphertext: false, checking: false, failed: false };
  }
  const settled =
    result !== null &&
    result.namespace === namespace &&
    result.channelId === channelId &&
    result.retryNonce === retryNonce;
  if (!settled) {
    return { hasCiphertext: false, checking: true, failed: false };
  }
  if (result.status === "error") {
    return { hasCiphertext: false, checking: true, failed: true };
  }
  return { hasCiphertext: result.hasCiphertext, checking: false, failed: false };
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

/**
 * `display_data` を持たない旧キャッシュ行があるときだけ、チャンネル内のリアクションを購読する。
 *
 * 通常の表示用リアクション (連合ユーザー含む) は `messages.display_data` に同梱される。
 * 全履歴の `message_reactions` Shape を常時購読すると初回表示の接続・帯域を奪うため、
 * `useMessageAttachments` と同じく、旧行の表示に必要なときだけ起動する。
 */
export function useMessageReactions(channelId: string, enabled = true) {
  const { reactions } = useCollections();
  useRetainChannel(enabled ? channelId : null);
  return useLiveQuery((q) => (enabled ? q.from({ reactions: reactions(channelId) }) : undefined));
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
export function useMyChannelMemberships(enabled = true): MyChannelMemberships {
  const { channelUsers, namespace } = useCollections();
  const { currentUserId } = useCurrentUser();
  const membershipsQuery = useLiveQuery({
    query: (q) => (enabled ? q.from({ channelUsers }) : undefined),
    queryKey: ["channelUsers", enabled, channelUsers.id],
  });
  const demand = useMemo(
    () => (enabled ? collectionDemand(namespace, "channelUsers") : null),
    [enabled, namespace],
  );
  const networkSynced = useInitialNetworkSync(channelUsers, demand);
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
    isInitialSyncLoading: enabled && (membershipsQuery.isLoading || !networkSynced),
    isLoading: enabled && membershipsQuery.isLoading,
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
  const { currentUserId, isLoading: currentUserLoading, isRestored, isAdmin } = useCurrentUser();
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
    canAddMember:
      channel && !isRestored
        ? canAddChannelMember({
            isAdmin,
            isCreator,
            isPrivate: channel.is_private,
            isMember,
          })
        : false,
    canManageChannel: channel && !isRestored ? canManageChannel({ isAdmin, isCreator }) : false,
    isArchived: !!channel?.archive_at,
    isLoading: membersQuery.isLoading,
    isMembershipPending:
      !!channel?.is_private &&
      !isMember &&
      (currentUserLoading || membersQuery.isInitialSyncLoading),
    isSyncing: currentUserLoading || membersQuery.isInitialSyncLoading,
    isError: membersQuery.isLoadingError || membersQuery.isCrashed || membersQuery.isSyncError,
  };
}
