import { useOptimisticDisplay } from "./useOptimisticDisplay";
import { eq, isNull, useLiveInfiniteQuery, useLiveQuery } from "@tanstack/react-db";
import { useEffect, useMemo, useState } from "react";

import { createConfiguredApiClient } from "../lib/api/client";
import { useCollections } from "../lib/electric/collections-context";
import { messageFeedQuery } from "../lib/electric/messageFeed";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import type { ChannelRow, ChannelUserRow } from "../lib/electric/types";
import { useOfflineStatus } from "../lib/offline/offline-context";
import {
  clearLegacyFeedCache,
  loadLegacyFeedCache,
  saveFeedCache,
} from "../lib/offline/legacyFeedCacheInterim";
import type { FeedMessage as FeedRow } from "../components/chat/messages/messageFormat";
import { canAddChannelMember, canManageChannel } from "./channelPermissions";
import { useCurrentUser } from "./useCurrentUser";
import {
  collectionDemand,
  messageFeedDemand,
  useInitialNetworkSync,
} from "./useInitialNetworkSync";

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

/** _interim_: Shape サーバーに届かないときに旧控えへ切り替えるまでの待ち時間。 */
const LEGACY_FALLBACK_MS = 1_500;

/**
 * 指定チャンネルのルートメッセージ（`parent_id IS NULL`）を投稿者名（users）と
 * 結合して購読する。返信は同じ messages コレクションを `parent_id` で絞る。
 *
 * 端末に同期するのは、画面に出す範囲 (新しい方から `MESSAGE_PAGE_SIZE` 件ずつ) だけ。`loadOlder()` で、
 * 1 ページ分、古い方へ範囲を広げる (Electric の subset snapshot で、そのページだけを取る)。`data` は古い順。
 *
 * messages は on-demand だが RC の `initialRender` に対応した。オンラインで確定した要求は SQLite の
 * 保存行から load が settle し、オフライン再読み込みでもその行が表示される。未確定の要求は loading のまま。
 */

export function useMessageFeed(channelId: string, options: MessageFeedOptions = {}) {
  const { messages, users, namespace } = useCollections();
  const { isOnline, persistenceStatus } = useOfflineStatus();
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
  const listDemand = useMemo(
    () => messageFeedDemand(namespace, channelId, null, MESSAGE_PAGE_SIZE),
    [namespace, channelId],
  );
  const demandSynced = useInitialNetworkSync(messageCollection, demand);
  const cacheable = parentId === null;
  // 旧控えの表示・削除は通常一覧の最新ページが復元できるかどうかで決める。
  const listSynced = useInitialNetworkSync(messageCollection, cacheable ? listDemand : null);
  // クエリは新しい順。画面は古い順に並べる。
  const oldestFirst = useMemo(() => [...(query.data ?? [])].reverse(), [query.data]);

  // _interim_ 移行: 旧版が IndexedDB に控えた最新ページを、新しい形式の coverage が無い間に
  // 読み取り専用で表示する。新規の保存は下の save effect（この interim 経路だけ）が行う。
  // オフラインだけでなく、Wi-Fi に接続していても Shape サーバーに届かない場合と応答が遅い場合にも表示する。
  // 控えは通常一覧 (parentId=null, pageSize=MESSAGE_PAGE_SIZE) だけ。返信や別 pageSize の要求には使わない。
  const isListDemand = cacheable && pageSize === MESSAGE_PAGE_SIZE;
  const [loadingTimedOut, setLoadingTimedOut] = useState(false);
  useEffect(() => {
    if (listSynced || oldestFirst.length > 0) {
      setLoadingTimedOut(false);
      return;
    }
    if (!query.isLoading) {
      // network-first の締め切りで isLoading が落ちた、または取得失敗。まだ coverage は無い。
      setLoadingTimedOut(true);
      return;
    }
    const timer = setTimeout(() => setLoadingTimedOut(true), LEGACY_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [listSynced, oldestFirst.length, query.isLoading]);

  const [legacy, setLegacy] = useState<{ channelId: string; rows: FeedRow[] } | null>(null);
  // 通常一覧のオフラインは、listSynced が真でも coverage のキー集合が live の変更で
  // 失われていることがある。ライブ行が無いなら控えを出す（P1）。それ以外の要求では
  // 旧控えの表示を coverage が無い場合だけに留める。
  const wantLegacy =
    cacheable &&
    oldestFirst.length === 0 &&
    ((isListDemand && !isOnline) ||
      (!listSynced &&
        (!isOnline ||
          query.isLoadingError ||
          query.isCrashed ||
          query.isSyncError ||
          loadingTimedOut)));
  useEffect(() => {
    if (!wantLegacy) {
      setLegacy(null);
      return;
    }
    let cancelled = false;
    void loadLegacyFeedCache<FeedRow>(namespace, channelId).then((entry) => {
      if (cancelled) return;
      // 新規保存した控えは通常一覧の最新ページ。返信・別 pageSize の要求には使わない。
      // 旧版から残った控え（source なし）は、coverage が無い任意の要求のフォールバック。
      if (entry && entry.rows.length > 0 && (isListDemand || entry.source !== "interim")) {
        setLegacy({ channelId, rows: entry.rows });
      } else {
        setLegacy(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [wantLegacy, isListDemand, namespace, channelId]);
  const legacyRows =
    wantLegacy && legacy?.channelId === channelId && legacy.rows.length > 0 ? legacy.rows : null;

  // _interim_: 表示中の最新ページを変更のたびに控え直す。coverage は load が settle した
  // 時点のキー集合なので、live の新着・削除で窓が変わるとオフラインで一致しなくなる。
  // 通常一覧 (parentId=null, MESSAGE_PAGE_SIZE) だけを保存し、返信やキャッチアップの
  // 要求で上書きしない。RC が demand 単位で coverage を維持するか、#2456 の
  // settle-local が来たら、この effect と legacyFeedCacheInterim をまとめて削除する。
  useEffect(() => {
    if (!isListDemand || oldestFirst.length === 0) return;
    void saveFeedCache(namespace, channelId, oldestFirst as FeedRow[], MESSAGE_PAGE_SIZE);
  }, [isListDemand, namespace, channelId, oldestFirst]);

  // 旧控えの削除は、通常一覧と同じ条件 (parentId=null, pageSize=MESSAGE_PAGE_SIZE) の
  // 最新ページが永続化され、オンラインで復元できるようになったときだけ。キャッチアップ
  // 150 件の成功や、OPFS 初期化失敗でメモリのみのときは控えを残す。
  const canClearLegacy = isListDemand && listSynced && isOnline && persistenceStatus === "ready";
  useEffect(() => {
    if (!canClearLegacy) return;
    void clearLegacyFeedCache(namespace, channelId);
  }, [canClearLegacy, namespace, channelId]);

  const data = useOptimisticDisplay(channelId, legacyRows ?? (oldestFirst as FeedRow[]));
  return {
    ...query,
    data,
    // 保存済み行は先に表示するが、投稿先の消去・既読境界の確定は、この要求の初回ネットワーク
    // 同期が正常に完了するまで待つ（取得失敗は別途 isError で表示する）。
    isInitialSyncLoading: query.isLoading || !demandSynced,
    // 旧控えを表示している間は、本文があるものとして扱う。
    isLoading: query.isLoading && !legacyRows,
    loadOlder: query.fetchNextPage,
    // オフラインで保存済みの最新ページを表示している間は、coverage の無い古いページを
    // 要求しない。MessageList は hasOlder を見て loadOlder を呼ぶため、false に止める。
    hasOlder: !isOnline || legacyRows ? false : query.hasNextPage,
    isLoadingOlder: query.isFetchingNextPage,
  };
}

/** 指定チャンネルの参加メンバー（channel_user）を購読する。 */
export function useChannelMembers(channelId: string | null) {
  const { channelUsers } = useCollections();
  const query = useLiveQuery((q) =>
    channelId
      ? q.from({ channelUsers }).where(({ channelUsers }) => eq(channelUsers.channel_id, channelId))
      : undefined,
  );
  return { ...query, isInitialSyncLoading: query.isLoading };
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
