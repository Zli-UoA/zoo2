import { BasicIndex, createCollection } from "@tanstack/react-db";
import {
  persistedCollectionOptions,
  type PersistedCollectionPersistence,
} from "@tanstack/db-sqlite-persistence-core";
import { electricCollectionOptions } from "@tanstack/electric-db-collection";

import { getAuthSessionGeneration } from "../auth";
import { createConfiguredApiClient } from "../api/client";
import { resolveConfig, type AppConfig } from "../config";
import { getCurrentUserStore } from "../currentUser";
import { rowsHaveCiphertext } from "../e2ee/encryptionGuard";
import { OFFLINE_SCHEMA_VERSION } from "../offline/schema";
import { createShapeFetch, type ShapeFetchSource } from "./headers";
import { MESSAGE_INDEX_COMPARE_OPTIONS } from "./messageOrder";
import { buildShapeRequestUrl, resolveShapeUrl, type ShapeQueryOptions } from "./query";
import { SHAPE_META, coerceElectricRow, type ShapeName } from "./schema";
import type {
  AttachmentRow,
  ChannelRow,
  CallInviteRow,
  ChannelLeaveRow,
  ChannelNotificationSettingRow,
  ChannelUserRow,
  MessageReactionRow,
  MessageRow,
  NotificationRow,
  UserPinnedChannelRow,
  UserRow,
} from "./types";
import { hasPendingWrites } from "../../hooks/useWriteRunner";
import { createChannelRetention } from "./channelRetention";
import { optimisticReactionsFor } from "./optimisticReactions";
import {
  createChannelNotificationSettingsWrites,
  createChannelUserWrites,
  createChannelWrites,
  createMessageWrites,
  createReactionActions,
  type ReactionActions,
  createNotificationWrites,
  type WriteDependencies,
} from "./writes";

/**
 * Shape 購読に付与する認証情報を決める。
 *
 * direct（Electric 直結）は認可なしの開発専用経路で、Electric の CORS は
 * `authorization` / `X-Dev-User` を許可していないため、認証ヘッダを一切付けない
 * （付けると preflight で全リクエストが失敗する）。proxy はバックエンドが REST と
 * 同じヘッダを受け付けるため、`X-Dev-User` をそのまま渡す。
 */
export function shapeAuthSource(config: AppConfig): ShapeFetchSource {
  if (config.shapeMode === "proxy") {
    return {
      devUserId: config.devUserId,
      apiBaseUrl: config.apiBaseUrl,
      telemetry: config.telemetryEnabled,
      ...(config.oidc ? { authSessionGeneration: getAuthSessionGeneration() } : {}),
    };
  }
  return {
    auth: false,
    telemetry: config.telemetryEnabled,
    ...(config.oidc
      ? {
          authSessionGeneration: getAuthSessionGeneration(),
          waitForVerification: (signal?: AbortSignal) =>
            getCurrentUserStore(config).waitForStartupVerification({ signal }),
        }
      : {}),
  };
}

function shapeOptions(shape: ShapeName, config: AppConfig, options: ShapeQueryOptions = {}) {
  // 実テーブルとスキーマのキーは一致する（通知設定も専用テーブルになった）。
  const schemaKey = SHAPE_META[shape].table;
  return {
    url: resolveShapeUrl(buildShapeRequestUrl(shape, config, options), window.location.href),
    fetchClient: createShapeFetch(shapeAuthSource(config)),
    // 初期同期後は SSE で更新を受信し、空の long-poll を繰り返さない。
    // 認証・再接続・offset による再開は Electric のクライアントに任せる。
    liveSse: true,
    // Electric は integer を文字列、boolean を "true" / "false" で配信する。
    // そのままだと `"false"` が truthy になるなど型が崩れるため、Shape ごとの
    // スキーマで行を正規化してから TanStack DB に渡す。
    transformer: (row: Record<string, unknown>) => coerceElectricRow(schemaKey, row),
  };
}

type PersistentRow =
  | ChannelRow
  | UserRow
  | ChannelUserRow
  | ChannelNotificationSettingRow
  | MessageRow
  | NotificationRow
  | UserPinnedChannelRow;

/**
 * Electric のコレクションを、指定があれば TanStack DB の SQLite 永続化で包む。
 *
 * `schemaMismatchPolicy` は永続化側の設定（`sync-present-reset`）に任せ、
 * スキーマ変更時は古いキャッシュを捨てて Electric から取り直す。
 * `initialRender` は eager と on-demand の両方で使える。on-demand では、要求
 * (filter / order / limit) ごとの coverage がオンラインで確定したときだけ、
 * オフラインで SQLite の行から load を settle させる (docs/offline-windowed-messages.md)。
 * networkTimeoutMs は 0 にする。coverage が有効な要求は保存済み行から即座に settle し、
 * ネットワーク取得は裏で続く。2 秒待つと保存済み行が見えている間も isLoading が落ちず、
 * 送信欄と既読境界が遅れるため待たない。
 */
function withPersistence<
  T extends PersistentRow,
  TKey extends string | number,
  TOptions extends object,
>(
  options: TOptions,
  persistence: PersistedCollectionPersistence | null | undefined,
  getKey: (row: T) => TKey,
): TOptions {
  if (!persistence) {
    return options;
  }
  // RC の永続化オプションは Electric のオプションと直接揃う。キャストは汎用ヘルパの
  // 型引数 TOptions を呼び出し側へ戻すためだけに残し、値は一切触らない。
  return persistedCollectionOptions({
    ...options,
    getKey,
    persistence,
    schemaVersion: OFFLINE_SCHEMA_VERSION,
    initialRender: { strategy: "network-first", networkTimeoutMs: 0 },
  }) as TOptions;
}

function channelsCollection(
  config: AppConfig,
  dependencies: WriteDependencies,
  persistence?: PersistedCollectionPersistence | null,
) {
  const writes = createChannelWrites(dependencies);
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<ChannelRow>({
        id: "channels",
        getKey: (row) => row.id,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("channels", config),
        onInsert: writes.onInsert,
        onUpdate: writes.onUpdate,
      }),
      persistence,
      (row: ChannelRow) => row.id,
    ),
  );
  collection.createIndex((row) => row.id);
  return collection;
}

function usersCollection(config: AppConfig, persistence?: PersistedCollectionPersistence | null) {
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<UserRow>({
        // 旧版の全件コレクションの ID は全件用へ引き継ぐため、共有用には新しい ID を使う。
        id: "sharedUsers",
        getKey: (row) => row.id,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("users", config),
      }),
      persistence,
      (row: UserRow) => row.id,
    ),
  );
  // messages ⋈ users の結合キー。live query の警告を避けるため索引を張る。
  collection.createIndex((row) => row.id);
  return collection;
}

/**
 * 全ユーザーのディレクトリ用。起動時の `users` Shape は同じチャンネルの成员だけを流すため、
 * ディレクトリ・DM 作成など「全件が必要な画面」だけがこのコレクションを購読する。
 * 初回描画には使わないよう、呼び出し側で遅延マウントする。
 */
function allUsersCollection(
  config: AppConfig,
  persistence?: PersistedCollectionPersistence | null,
) {
  return createCollection(
    withPersistence(
      electricCollectionOptions<UserRow>({
        // 旧版が全件 Shape を保存していた ID をそのまま使い、更新後の再ダウンロードを避ける。
        id: "users",
        getKey: (row) => row.id,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("allUsers", config),
      }),
      persistence,
      (row: UserRow) => row.id,
    ),
  );
}

/**
 * メンバー一覧用の channel_user。今は `channel_id` を指定せず購読し、
 * `useChannelMembers` がチャンネル単位で絞り込む。`shapeQueryParams` の
 * `channelUsers` + `channelId` 分岐は、将来チャンネル単位で購読する場合用。
 *
 * proxy で `channel_id` なしの場合、バックエンドは channel_user のサブクエリ経路を
 * 使う（`channel_id IN (SELECT ...)`）。`ELECTRIC_FEATURE_FLAGS=allow_subqueries`
 * の Electric 1.8.1 で `params[1]` 付きでも通ることは Phase 5 で確認済み
 * （docs/electric-sync-requirements.md §1）。
 */
function channelUsersCollection(
  config: AppConfig,
  dependencies: WriteDependencies,
  persistence?: PersistedCollectionPersistence | null,
) {
  const writes = createChannelUserWrites(dependencies);
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<ChannelUserRow>({
        id: "channel_user",
        getKey: (row) => `${row.user_id}:${row.channel_id}`,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("channelUsers", config),
        onInsert: writes.onInsert,
        onDelete: writes.onDelete,
      }),
      persistence,
      (row: ChannelUserRow) => `${row.user_id}:${row.channel_id}`,
    ),
  );
  // channel_id 単位に絞り込む `useChannelMembers` の述語に合わせて索引を張る。
  collection.createIndex((row) => row.channel_id);
  return collection;
}

/**
 * 自分が参加しているチャンネルの通知レベル。設定は `user_channel_notification_settings`
 * にあり、メンバー一覧（channel_user）には設定列がない。本人の行だけを配信する
 * 専用 Shape を購読し、proxy ではバックエンドが認証ユーザーの行だけに絞る。
 * 更新は PATCH + この Shape の txid 待ちで確定させる。
 */
function channelNotificationSettingsCollection(
  userId: string,
  config: AppConfig,
  dependencies: WriteDependencies,
  persistence?: PersistedCollectionPersistence | null,
) {
  const writes = createChannelNotificationSettingsWrites(dependencies);
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<ChannelNotificationSettingRow>({
        id: `channel_notification_settings:${userId}`,
        getKey: (row) => `${row.user_id}:${row.channel_id}`,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("channelNotificationSettings", config, { userId }),
        onUpdate: writes.onUpdate,
      }),
      persistence,
      (row: ChannelNotificationSettingRow) => `${row.user_id}:${row.channel_id}`,
    ),
  );
  collection.createIndex((row) => row.channel_id);
  return collection;
}

/**
 * 自分がピン留めしたチャンネル・DM。proxy ではバックエンドが認証ユーザーの行だけに絞る。
 * `position` の小さい順に並べ、端末をまたいだ変更を Electric で受ける。並びの版は
 * `GET /api/channel-pins` と書き込みの応答で管理する（`hooks/usePinnedChannels.tsx`）。
 */
function userPinnedChannelsCollection(
  userId: string,
  config: AppConfig,
  persistence?: PersistedCollectionPersistence | null,
) {
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<UserPinnedChannelRow>({
        id: `user_pinned_channels:${userId}`,
        getKey: (row) => `${row.user_id}:${row.channel_id}`,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("userPinnedChannels", config, { userId }),
      }),
      persistence,
      (row: UserPinnedChannelRow) => `${row.user_id}:${row.channel_id}`,
    ),
  );
  collection.createIndex((row) => row.channel_id);
  return collection;
}

/**
 * 自分が退出した日時。proxy ではバックエンドが認証ユーザーの行だけに絞る。
 * 退出日での並び替えにだけ使うため、永続化はしない。
 */
function channelLeavesCollection(userId: string, config: AppConfig) {
  const collection = createCollection(
    electricCollectionOptions<ChannelLeaveRow>({
      id: `channel_leave:${userId}`,
      getKey: (row) => `${row.user_id}:${row.channel_id}`,
      defaultIndexType: BasicIndex,
      shapeOptions: shapeOptions("channelLeaves", config, { userId }),
    }),
  );
  collection.createIndex((row) => row.channel_id);
  return collection;
}

/**
 * 自分が呼んだ・呼ばれた、呼び出し中の通話の招待。proxy ではバックエンドが where を固定する。
 * 短命な行なので、永続化はしない。
 */
function callInvitesCollection(userId: string, config: AppConfig) {
  return createCollection(
    electricCollectionOptions<CallInviteRow>({
      id: `call_invites:${userId}`,
      getKey: (row) => row.id,
      defaultIndexType: BasicIndex,
      shapeOptions: shapeOptions("callInvites", config, { userId }),
    }),
  );
}

function messagesCollection(
  channelId: string,
  config: AppConfig,
  dependencies: WriteDependencies,
  persistence?: PersistedCollectionPersistence | null,
) {
  const writes = createMessageWrites(dependencies);
  const shape = shapeOptions("messages", config, { channelId });
  let snapshotStartedAt: number | undefined;
  const fetchClient: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    // Electric は同じコレクションの subset 要求を直列に処理する。
    if (url.searchParams.has("subset__limit")) {
      snapshotStartedAt = performance.timeOrigin + performance.now();
    }
    return shape.fetchClient(input, init);
  };
  const collection = createCollection(
    withPersistence(
      electricCollectionOptions<MessageRow>({
        id: `messages:${channelId}`,
        getKey: (row) => row.id,
        defaultIndexType: BasicIndex,
        // 全件を同期せず、画面の live query が要求した範囲だけを Electric の subset snapshot で取る
        // (`messageFeedQuery` の `orderBy(created_at desc).limit(N)`)。新着・編集・削除は、同期している
        // 範囲について live で届く。詳細は docs/offline-windowed-messages.md。
        syncMode: "on-demand",
        shapeOptions: { ...shape, fetchClient },
        onInsert: writes.onInsert,
        onUpdate: writes.onUpdate,
        onDelete: writes.onDelete,
      }),
      persistence,
      (row: MessageRow) => row.id,
    ),
  );
  Object.assign(collection.utils, { messageSnapshotStartedAt: () => snapshotStartedAt });
  collection.createIndex((row) => row.id);
  // 並びの `created_at` は文字列なので、`lexical` の比較に合わせたインデックスが要る。ないと、TanStack DB は
  // ページ単位の取得をやめて、チャンネルの全行を取るフォールバックに黙って切り替わる。
  collection.createIndex((row) => row.created_at, {
    indexType: BasicIndex,
    options: { compareOptions: MESSAGE_INDEX_COMPARE_OPTIONS },
  });
  return collection;
}

function attachmentsCollection(channelId: string, config: AppConfig) {
  const collection = createCollection(
    electricCollectionOptions<AttachmentRow>({
      id: `attachments:${channelId}`,
      getKey: (row) => row.id,
      defaultIndexType: BasicIndex,
      shapeOptions: shapeOptions("attachments", config, { channelId }),
    }),
  );
  collection.createIndex((row) => row.message_id);
  return collection;
}

// `display_data` を持たない旧キャッシュ行の表示にだけ使う読み取り専用のコレクション。
// 追加・解除は `reactionActions` (REST + `messages` の同期待ち) で行う。
function reactionsCollection(channelId: string, config: AppConfig) {
  const collection = createCollection(
    electricCollectionOptions<MessageReactionRow>({
      id: `message_reactions:${channelId}`,
      getKey: (row) => row.id,
      defaultIndexType: BasicIndex,
      shapeOptions: shapeOptions("messageReactions", config, { channelId }),
    }),
  );
  // メッセージ単位のチップ集計と、自分のリアクション判定で引く。
  collection.createIndex((row) => row.message_id);
  collection.createIndex((row) => row.user_id);
  return collection;
}

function notificationsCollection(
  userId: string,
  config: AppConfig,
  dependencies: WriteDependencies,
  persistence?: PersistedCollectionPersistence | null,
) {
  const writes = createNotificationWrites(dependencies);
  return createCollection(
    withPersistence(
      electricCollectionOptions<NotificationRow>({
        id: `notifications:${userId}`,
        getKey: (row) => row.id,
        defaultIndexType: BasicIndex,
        shapeOptions: shapeOptions("notifications", config, { userId }),
        onUpdate: writes.onUpdate,
      }),
      persistence,
      (row: NotificationRow) => row.id,
    ),
  );
}

export type NotificationsCollection = ReturnType<typeof notificationsCollection>;
export type ChannelsCollection = ReturnType<typeof channelsCollection>;
export type UsersCollection = ReturnType<typeof usersCollection>;
export type AllUsersCollection = ReturnType<typeof allUsersCollection>;
export type ChannelUsersCollection = ReturnType<typeof channelUsersCollection>;
export type ChannelNotificationSettingsCollection = ReturnType<
  typeof channelNotificationSettingsCollection
>;
export type ChannelLeavesCollection = ReturnType<typeof channelLeavesCollection>;
export type UserPinnedChannelsCollection = ReturnType<typeof userPinnedChannelsCollection>;
export type CallInvitesCollection = ReturnType<typeof callInvitesCollection>;
export type MessagesCollection = ReturnType<typeof messagesCollection>;
export type ReactionsCollection = ReturnType<typeof reactionsCollection>;
export type AttachmentsCollection = ReturnType<typeof attachmentsCollection>;

export interface CollectionsBundle {
  config: AppConfig;
  /** 選択された永続化。null ならメモリのみ（OPFS が使えない環境）。 */
  persistence: PersistedCollectionPersistence | null;
  /** ユーザー単位の OPFS 名前空間。 */
  namespace: string;
  notifications: (userId: string) => NotificationsCollection;
  channels: ChannelsCollection;
  users: UsersCollection;
  allUsers: AllUsersCollection;
  channelUsers: ChannelUsersCollection;
  /** 自分のチャンネル通知設定。ユーザー単位で生成しキャッシュする。 */
  channelNotificationSettings: (userId: string) => ChannelNotificationSettingsCollection;
  /** 自分の退出日。ユーザー単位で生成しキャッシュする。 */
  channelLeaves: (userId: string) => ChannelLeavesCollection;
  /** 自分がピン留めしたチャンネル。ユーザー単位で生成しキャッシュする。 */
  userPinnedChannels: (userId: string) => UserPinnedChannelsCollection;
  /** 自分が呼んだ・呼ばれた、呼び出し中の通話の招待。ユーザー単位で生成しキャッシュする。 */
  callInvites: (userId: string) => CallInvitesCollection;
  /**
   * チャンネル別コレクション (messages / reactions / attachments) を使っている間、解放されないように
   * 保持する。戻り値で解放する。参照が 0 のチャンネルは、アイドルの上限を超えたとき最も古いものから
   * `cleanup()` してキャッシュから外す (SSE 接続とメモリを積み上げない)。
   */
  retainChannel: (channelId: string) => () => void;
  /** 参照が0のチャンネルのコレクションを、猶予を待たずに解放する (先読みの後始末)。 */
  releaseChannel: (channelId: string, delayMs?: number) => void;
  /** 同期に失敗した先読みのコレクションを、本表示が使っていなければすぐ捨てる。 */
  discardChannel: (channelId: string, ownRefs?: number) => void;
  /** `channel_id` 単位で生成しキャッシュした messages コレクションを返す。 */
  messages: (channelId: string) => MessagesCollection;
  /** 既存の行だけを見る。コレクションの作成、保持、同期の開始はしない。 */
  hasLoadedCiphertext: (channelId: string) => boolean;
  /** `channel_id` 単位で生成しキャッシュした message_reactions コレクションを返す。 */
  reactions: (channelId: string) => ReactionsCollection;
  /** リアクションの追加・解除 (REST と `messages` の同期待ち)。 */
  reactionActions: ReactionActions;
  attachments: (channelId: string) => AttachmentsCollection;
}

export function isBrowser(): boolean {
  return typeof window !== "undefined";
}

let resolvedConfig: AppConfig | null = null;
interface CachedBundle {
  authSessionGeneration: number | null;
  config: AppConfig;
  persistence: PersistedCollectionPersistence | null;
  bundle: CollectionsBundle;
}
const bundles = new Map<string, CachedBundle>();

function defaultConfig(): AppConfig {
  resolvedConfig ??= resolveConfig();
  return resolvedConfig;
}

export interface CollectionsOptions {
  /** SQLite 永続化。null / 未指定ならメモリのみ。 */
  persistence?: PersistedCollectionPersistence | null;
  /** ユーザー単位の名前空間（キャッシュのキー）。 */
  namespace?: string;
}

/**
 * ブラウザ専用のコレクションバンドルを返す（SSR では呼ばない）。
 *
 * Electric の ShapeStream はブラウザ API に依存するため、モジュール直下ではなく
 * client コンポーネント / フックから呼び出す。messages だけは channel_id 単位で
 * 遅延生成してキャッシュする。
 */
export function getCollections(
  config?: AppConfig,
  options: CollectionsOptions = {},
): CollectionsBundle {
  if (!isBrowser()) {
    throw new Error("Electric collections can only be created in the browser");
  }
  // ブラウザ判定の後で設定を解決する。dev 用の必須項目（VITE_DEV_USER_ID）が
  // 未設定でも、SSR / テストでは設定エラーではなく「ブラウザ専用」を返す。
  const resolved = config ?? defaultConfig();
  const persistence = options.persistence ?? null;
  const namespace = options.namespace ?? "default";
  const authSessionGeneration = resolved.oidc ? getAuthSessionGeneration() : null;
  const cached = bundles.get(namespace);
  if (
    cached?.config === resolved &&
    cached.persistence === persistence &&
    cached.authSessionGeneration === authSessionGeneration
  ) {
    return cached.bundle;
  }

  const notificationCache = new Map<string, NotificationsCollection>();
  const notificationSettingsCache = new Map<string, ChannelNotificationSettingsCollection>();
  const channelLeaveCache = new Map<string, ChannelLeavesCollection>();
  const userPinnedChannelCache = new Map<string, UserPinnedChannelsCollection>();
  const callInviteCache = new Map<string, CallInvitesCollection>();
  const messageCache = new Map<string, MessagesCollection>();
  const reactionCache = new Map<string, ReactionsCollection>();
  const attachmentCache = new Map<string, AttachmentsCollection>();
  const channelRetention = createChannelRetention({
    cleanup: (channelId) => {
      const messages = messageCache.get(channelId);
      // 確定待ちの書き込みは、手動の cleanup() で待機が壊れるため解放しない。
      if (
        hasPendingWrites(channelId) ||
        (messages && optimisticReactionsFor(messages).hasPending())
      ) {
        return false;
      }
      for (const cache of [messageCache, reactionCache, attachmentCache] as const) {
        const collection = cache.get(channelId);
        if (!collection) continue;
        cache.delete(channelId);
        void collection.cleanup();
      }
      return true;
    },
    cached: () =>
      new Set([...messageCache.keys(), ...reactionCache.keys(), ...attachmentCache.keys()]),
  });
  // 現在ユーザーは `useCurrentUser` と同じストアから引く（OIDC では
  // `/api/users/me` の解決後に値が入る）。退出の本人確認は書き込み時に
  // getCurrentUserId() で最新値を読む。
  const currentUserStore = getCurrentUserStore(resolved);
  const dependencies: WriteDependencies = {
    client: createConfiguredApiClient(resolved),
    txidMode: resolved.txidMode,
    getCurrentUserId: () => currentUserStore.getState().currentUserId,
  };
  // direct モードでは全件 Shape を1つだけ作り、users / allUsers の両方から使う。
  const users = usersCollection(resolved, persistence);
  const allUsers =
    resolved.shapeMode === "direct" ? users : allUsersCollection(resolved, persistence);
  const bundle: CollectionsBundle = {
    config: resolved,
    persistence,
    namespace,
    notifications: (userId) => {
      let collection = notificationCache.get(userId);
      if (!collection) {
        collection = notificationsCollection(userId, resolved, dependencies, persistence);
        notificationCache.set(userId, collection);
      }
      return collection;
    },
    channels: channelsCollection(resolved, dependencies, persistence),
    users,
    allUsers,
    channelUsers: channelUsersCollection(resolved, dependencies, persistence),
    reactionActions: createReactionActions(dependencies),
    channelNotificationSettings: (userId) => {
      let collection = notificationSettingsCache.get(userId);
      if (!collection) {
        collection = channelNotificationSettingsCollection(
          userId,
          resolved,
          dependencies,
          persistence,
        );
        notificationSettingsCache.set(userId, collection);
      }
      return collection;
    },
    channelLeaves: (userId) => {
      let collection = channelLeaveCache.get(userId);
      if (!collection) {
        collection = channelLeavesCollection(userId, resolved);
        channelLeaveCache.set(userId, collection);
      }
      return collection;
    },
    userPinnedChannels: (userId) => {
      let collection = userPinnedChannelCache.get(userId);
      if (!collection) {
        collection = userPinnedChannelsCollection(userId, resolved, persistence);
        userPinnedChannelCache.set(userId, collection);
      }
      return collection;
    },
    callInvites: (userId) => {
      let collection = callInviteCache.get(userId);
      if (!collection) {
        collection = callInvitesCollection(userId, resolved);
        callInviteCache.set(userId, collection);
      }
      return collection;
    },
    retainChannel: channelRetention.retain,
    releaseChannel: channelRetention.release,
    discardChannel: channelRetention.discard,
    reactions: (channelId) => {
      channelRetention.touch(channelId);
      let collection = reactionCache.get(channelId);
      if (!collection) {
        collection = reactionsCollection(channelId, resolved);
        reactionCache.set(channelId, collection);
      }
      return collection;
    },
    hasLoadedCiphertext: (channelId) => rowsHaveCiphertext(messageCache.get(channelId)?.values()),
    messages: (channelId) => {
      channelRetention.touch(channelId);
      let collection = messageCache.get(channelId);
      if (!collection) {
        collection = messagesCollection(channelId, resolved, dependencies, persistence);
        messageCache.set(channelId, collection);
      }
      return collection;
    },
    attachments: (channelId) => {
      channelRetention.touch(channelId);
      let collection = attachmentCache.get(channelId);
      if (!collection) {
        collection = attachmentsCollection(channelId, resolved);
        attachmentCache.set(channelId, collection);
      }
      return collection;
    },
  };
  bundles.set(namespace, { authSessionGeneration, config: resolved, persistence, bundle });
  return bundle;
}

/** ログアウト後に、その名前空間のコレクションをキャッシュから外す。 */
export function forgetCollections(namespace: string): void {
  bundles.delete(namespace);
}
