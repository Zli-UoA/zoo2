import type { ElectricCollectionUtils } from "@tanstack/electric-db-collection";
import type {
  DeleteMutationFnParams,
  InsertMutationFnParams,
  UpdateMutationFnParams,
} from "@tanstack/react-db";

import {
  createChannelNotificationSettingsApi,
  createChannelPinsApi,
  type ApiClient,
} from "../api/client";
import { postThreadReply } from "../api/threadReply";
import type {
  AddChannelUserRequest,
  CreateChannelRequest,
  CreateMessageRequest,
  UpdateChannelRequest,
  UpdateMessageRequest,
} from "../api/types";
import { reactionKey } from "../emoji/kitchen";
import type { TxidMode } from "../config";
import {
  anyChangeMessageMatcher,
  changeMessageMatcher,
  syncTxid,
  type TxidSyncTarget,
} from "./txid";
import { THREADS_CHANGED, THREAD_REPLY_REDIRECTED, type ThreadReplyRedirect } from "./threads";
import type {
  ChannelNotificationSettingRow,
  ChannelRow,
  ChannelUserRow,
  MessageReactionRow,
  MessageRow,
  NotificationRow,
} from "./types";
import { apiPath } from "../api/path";

export interface WriteDependencies {
  client: ApiClient;
  txidMode: TxidMode;
  /**
   * 認証中のユーザー id を返す。`useCurrentUser` と同じストアを参照し、OIDC では
   * `/api/users/me` の解決後（dev では `VITE_DEV_USER_ID`）の値を返す。
   * `leave_channel` は認証ユーザー自身の行しか消せないため、channel_user の
   * 削除ハンドラで本人確認に使う（解決前は null なので拒否される）。
   */
  getCurrentUserId: () => string | null;
  /** 503 `THREAD_BUSY` の再送で待つ関数。既定は `setTimeout`（テストで差し替える）。 */
  replyRetryDelay?: (ms: number) => Promise<void>;
}

type MessageInsertParams = InsertMutationFnParams<
  MessageRow,
  string | number,
  ElectricCollectionUtils<MessageRow>
>;
type MessageUpdateParams = UpdateMutationFnParams<
  MessageRow,
  string | number,
  ElectricCollectionUtils<MessageRow>
>;
type MessageDeleteParams = DeleteMutationFnParams<
  MessageRow,
  string | number,
  ElectricCollectionUtils<MessageRow>
>;

type ChannelInsertParams = InsertMutationFnParams<
  ChannelRow,
  string | number,
  ElectricCollectionUtils<ChannelRow>
>;
type ChannelUpdateParams = UpdateMutationFnParams<
  ChannelRow,
  string | number,
  ElectricCollectionUtils<ChannelRow>
>;

type ChannelUserInsertParams = InsertMutationFnParams<
  ChannelUserRow,
  string | number,
  ElectricCollectionUtils<ChannelUserRow>
>;
type ChannelUserDeleteParams = DeleteMutationFnParams<
  ChannelUserRow,
  string | number,
  ElectricCollectionUtils<ChannelUserRow>
>;
type NotificationSettingsUpdateParams = UpdateMutationFnParams<
  ChannelNotificationSettingRow,
  string | number,
  ElectricCollectionUtils<ChannelNotificationSettingRow>
>;

/**
 * channel_user の書き込み種別。join と add はどちらも INSERT だが、叩く
 * エンドポイントが違う（`/join` は認証ユーザー自身、`/users` は指定ユーザー）。
 * `collection.insert()` の metadata に載せて使い分ける。
 */
export type ChannelUserWriteMetadata =
  | { action: "join" }
  | { action: "add"; user_id: string }
  | { action: "leave" };

function readChannelUserMetadata(metadata: unknown): ChannelUserWriteMetadata {
  if (metadata && typeof metadata === "object" && "action" in metadata) {
    return metadata as ChannelUserWriteMetadata;
  }
  return { action: "join" };
}

/** 通知設定 Shape の楽観更新種別。自分の行の通知レベルだけを書き換える。 */
export type ChannelNotificationSettingsWriteMetadata = { action: "notificationLevel" };

function readNotificationSettingsMetadata(
  metadata: unknown,
): ChannelNotificationSettingsWriteMetadata {
  if (metadata && typeof metadata === "object" && "action" in metadata) {
    return metadata as ChannelNotificationSettingsWriteMetadata;
  }
  return { action: "notificationLevel" };
}

export interface MessageWriteMetadata {
  attachment_ids?: string[];
  sensitive?: boolean;
  sensitive_attachment_ids?: string[];
  forwarded_message_ids?: string[];
}

function readMessageMetadata(metadata: unknown): MessageWriteMetadata {
  if (!metadata || typeof metadata !== "object") {
    return {};
  }
  const typed = metadata as MessageWriteMetadata;
  const out: MessageWriteMetadata = {};
  if (Array.isArray(typed.attachment_ids)) {
    out.attachment_ids = typed.attachment_ids.filter((id): id is string => typeof id === "string");
    if (typed.sensitive) out.sensitive = true;
    if (Array.isArray(typed.sensitive_attachment_ids)) {
      out.sensitive_attachment_ids = typed.sensitive_attachment_ids.filter(
        (id): id is string => typeof id === "string",
      );
    }
  }
  if (Array.isArray(typed.forwarded_message_ids)) {
    out.forwarded_message_ids = typed.forwarded_message_ids.filter(
      (id): id is string => typeof id === "string",
    );
  }
  return out;
}

/**
 * メッセージの送信・編集・論理削除。
 *
 * 論理削除は「`deleted_at` を更新する」楽観更新として扱い、REST は
 * `DELETE /api/messages/{id}` を叩く。サーバ側も `deleted_at` の UPDATE なので、
 * Electric が流す operation は `delete` ではなく `update` になる。楽観更新も
 * `update` に揃えることで、delete→insert の再出現（ちらつき）を避ける。
 */
export function createMessageWrites({ client, txidMode, replyRetryDelay }: WriteDependencies) {
  async function onInsert({ transaction, collection }: MessageInsertParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const body: CreateMessageRequest = {
        id: row.id,
        channel_id: row.channel_id,
        content: row.content,
      };
      // 通常メッセージではキー自体を送らない（バックエンドの既定はルート）。
      if (row.parent_id) {
        body.parent_id = row.parent_id;
      }
      const meta = readMessageMetadata(mutation.metadata);
      const attachmentIds = meta.attachment_ids;
      if (attachmentIds?.length) {
        body.attachment_ids = attachmentIds;
        if (meta.sensitive) body.sensitive = true;
        if (meta.sensitive_attachment_ids?.length)
          body.sensitive_attachment_ids = meta.sensitive_attachment_ids;
      }
      if (meta.forwarded_message_ids?.length) {
        body.forwarded_message_ids = meta.forwarded_message_ids;
      } else if (row.forwarded_message_ids?.length) {
        body.forwarded_message_ids = row.forwarded_message_ids;
      }
      // 返信だけ 503 THREAD_BUSY の対象。同じ body（同じ id・本文）で上限まで再送する。
      const { data, txid } = row.parent_id
        ? await postThreadReply<MessageRow>(client, body, { delay: replyRetryDelay })
        : await client.post<MessageRow>("/api/messages", body);
      if (row.parent_id && data?.parent_id && data.parent_id !== row.parent_id) {
        // 未移行の子スレッドからの返信は最上位へ正規化される。表示先も追従させる。
        window.dispatchEvent(
          new CustomEvent<ThreadReplyRedirect>(THREAD_REPLY_REDIRECTED, {
            detail: { from: row.parent_id, to: data.parent_id },
          }),
        );
      }
      if (row.parent_id) {
        // 保存が確定した返信は、Electric の同期や定期取得を待たず一覧に反映する。
        window.dispatchEvent(new Event(THREADS_CHANGED));
      }
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<MessageRow>("insert", (value) => value.id === row.id),
      });
    }
  }

  async function onUpdate({ transaction, collection }: MessageUpdateParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const changes = mutation.changes as Partial<MessageRow>;
      const isSoftDelete = "deleted_at" in changes && changes.deleted_at != null;

      if (isSoftDelete) {
        const { txid } = await client.delete<MessageRow>(apiPath`/api/messages/${row.id}`);
        window.dispatchEvent(new Event(THREADS_CHANGED));
        await syncTxid({
          mode: txidMode,
          txid,
          target: collection.utils,
          match: changeMessageMatcher<MessageRow>(
            "update",
            (value) => value.id === row.id && value.deleted_at != null,
          ),
        });
        continue;
      }

      const body: UpdateMessageRequest = { content: row.content };
      const { txid } = await client.patch<MessageRow>(apiPath`/api/messages/${row.id}`, body);
      window.dispatchEvent(new Event(THREADS_CHANGED));
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<MessageRow>(
          "update",
          (value) => value.id === row.id && value.content === row.content,
        ),
      });
    }
  }

  async function onDelete({ transaction, collection }: MessageDeleteParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.original;
      const { txid } = await client.delete<MessageRow>(apiPath`/api/messages/${row.id}`);
      window.dispatchEvent(new Event(THREADS_CHANGED));
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<MessageRow>(
          "update",
          (value) => value.id === row.id && value.deleted_at != null,
        ),
      });
    }
  }

  return { onInsert, onUpdate, onDelete };
}

/** チャンネルの作成・更新。作成時はサーバ側で作成者の channel_user も追加される。 */
export function createChannelWrites({ client, txidMode }: WriteDependencies) {
  async function onInsert({ transaction, collection }: ChannelInsertParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const body: CreateChannelRequest = {
        id: row.id,
        channel_name: row.channel_name,
        description: row.description,
        is_private: row.is_private,
        ...(row.is_nsfw !== undefined ? { is_nsfw: row.is_nsfw } : {}),
        // 暗号化はオプトイン。平文のチャンネルでは、今までどおり `encrypted` を送らない。
        ...(row.encrypted ? { encrypted: true } : {}),
      };
      const { txid } = await client.post<ChannelRow>("/api/channels", body);
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<ChannelRow>("insert", (value) => value.id === row.id),
      });
    }
  }

  async function onUpdate({ transaction, collection }: ChannelUpdateParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const changes = mutation.changes as Partial<ChannelRow>;
      const body: UpdateChannelRequest = {};
      if ("channel_name" in changes) {
        body.channel_name = changes.channel_name;
      }
      if ("description" in changes) {
        body.description = changes.description ?? null;
      }
      if ("is_nsfw" in changes) {
        body.is_nsfw = changes.is_nsfw;
      }
      if ("is_private" in changes) {
        body.is_private = changes.is_private;
      }

      const { txid } = await client.patch<ChannelRow>(apiPath`/api/channels/${row.id}`, body);
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<ChannelRow>("update", (value) => value.id === row.id),
      });
    }
  }

  return { onInsert, onUpdate };
}

/**
 * channel_user の参加・退出・メンバー追加。
 *
 * 参加/追加は INSERT、退出は DELETE として扱い、いずれも channel_user
 * コレクションで `txid` を待つ。既定の proxy では channels Shape をバックエンドが
 * メンバーシップで絞るため、参加/退出に応じて channels 側の行が move-in / move-out
 * する（同じトランザクションの `txid` で配信される）。ここで待つのは channel_user
 * 側の `txid` で、チャンネル一覧は続けて更新される。
 *
 * なお join / add は同じ行が既にあるとサーバは既存行を返すだけで Electric に変更が
 * 流れず、`awaitTxId` がタイムアウトする。呼び出し側で重複追加を避けること。
 *
 * 退出も同様に制約がある。`POST /api/channels/{id}/leave` は「認証ユーザー自身」の
 * 行を消すエンドポイントで、他メンバーの行を指定して消す手段はない。したがって
 * 現在のユーザー以外の行を削除しようとしたら throw して楽観状態を戻す（他人を
 * 退出させたように見せかけつつ実際は自分が抜ける、という取り違えを防ぐ）。
 * メンバー削除 API ができたらここを差し替える。
 */
export function createChannelUserWrites({ client, txidMode, getCurrentUserId }: WriteDependencies) {
  async function onInsert({ transaction, collection }: ChannelUserInsertParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const metadata = readChannelUserMetadata(mutation.metadata);
      const action = metadata.action === "add" ? "add" : "join";

      if (action === "add") {
        const body: AddChannelUserRequest = { user_id: row.user_id };
        const { txid } = await client.post<ChannelUserRow>(
          apiPath`/api/channels/${row.channel_id}/users`,
          body,
        );
        if (row.user_id === getCurrentUserId()) window.dispatchEvent(new Event(THREADS_CHANGED));
        await waitForChannelUserSync("insert", row, collection.utils, txid, txidMode);
        continue;
      }

      const { txid } = await client.post<ChannelUserRow>(
        apiPath`/api/channels/${row.channel_id}/join`,
      );
      window.dispatchEvent(new Event(THREADS_CHANGED));
      await waitForChannelUserSync("insert", row, collection.utils, txid, txidMode);
    }
  }

  async function onDelete({ transaction, collection }: ChannelUserDeleteParams): Promise<void> {
    for (const mutation of transaction.mutations) {
      const row = mutation.original;
      const currentUserId = getCurrentUserId();
      if (row.user_id !== currentUserId) {
        throw new Error(
          `/leave only removes the current user's membership; refusing to leave for user ${row.user_id}`,
        );
      }
      const { txid } = await client.post<ChannelUserRow>(
        apiPath`/api/channels/${row.channel_id}/leave`,
      );
      window.dispatchEvent(new Event(THREADS_CHANGED));
      await waitForChannelUserSync("delete", row, collection.utils, txid, txidMode);
    }
  }

  return { onInsert, onDelete };
}

async function waitForChannelUserSync(
  operation: "insert" | "delete",
  row: ChannelUserRow,
  target: ElectricCollectionUtils<ChannelUserRow>,
  txid: string | null,
  txidMode: TxidMode,
): Promise<void> {
  await syncTxid({
    mode: txidMode,
    txid,
    target,
    match: changeMessageMatcher<ChannelUserRow>(
      operation,
      (value) => value.user_id === row.user_id && value.channel_id === row.channel_id,
    ),
  });
}

/**
 * チャンネルごとの通知レベル（本人の user_channel_notification_settings 行だけを配信する Shape）。
 *
 * REST は `PATCH /api/channels/{id}/notification-settings` を叩き、`txid` は
 * メンバー一覧ではなく通知設定 Shape の更新で待つ。他のメンバーの行は Shape に
 * 届かないため、書き込み前に認証ユーザーとの一致を確認して楽観状態を戻す。
 */
export function createChannelNotificationSettingsWrites({
  client,
  txidMode,
  getCurrentUserId,
}: WriteDependencies) {
  async function onUpdate({
    transaction,
    collection,
  }: NotificationSettingsUpdateParams): Promise<void> {
    const api = createChannelNotificationSettingsApi(client);
    for (const mutation of transaction.mutations) {
      const row = mutation.modified;
      const changes = mutation.changes as Partial<ChannelNotificationSettingRow>;
      const metadata = readNotificationSettingsMetadata(mutation.metadata);
      if (metadata.action !== "notificationLevel" || !("notification_level" in changes)) {
        throw new Error("Only notification_level can be updated on notification settings");
      }
      const currentUserId = getCurrentUserId();
      if (!currentUserId || row.user_id !== currentUserId) {
        throw new Error("Only your own notification settings can be changed");
      }
      const level = changes.notification_level;
      if (level !== "all" && level !== "mentions" && level !== "mute") {
        throw new Error(`Invalid notification level: ${String(level)}`);
      }
      const { txid } = await api.updateChannelNotificationSettings(row.channel_id, level);
      await syncTxid({
        mode: txidMode,
        txid,
        target: collection.utils,
        match: changeMessageMatcher<ChannelNotificationSettingRow>(
          "update",
          (value) =>
            value.user_id === row.user_id &&
            value.channel_id === row.channel_id &&
            value.notification_level === level,
        ),
      });
    }
  }
  return { onUpdate };
}

type MessageSyncTarget = TxidSyncTarget<MessageRow>;

/** 追加は、こちらが決めた id の行で照合する (同じ絵文字の過去の変更に一致させない)。 */
function hasReactionId(value: MessageRow, row: MessageReactionRow): boolean {
  return (value.display_data?.reactions ?? []).some((reaction) => reaction.id === row.id);
}

/** 解除は、同じユーザー・絵文字のリアクションが残っていないかで照合する。 */
function hasReaction(value: MessageRow, row: MessageReactionRow): boolean {
  const key = reactionKey(row.emoji);
  return (value.display_data?.reactions ?? []).some(
    (reaction) =>
      reaction.id === row.id ||
      (reaction.user_id === row.user_id && reactionKey(reaction.emoji) === key),
  );
}

/**
 * リアクションの追加・解除。
 *
 * 表示用のリアクションは `messages.display_data` に同梱され、DB トリガー
 * (`reactions_display`) が同一トランザクションで更新して `txid` を返す。そのため
 * `message_reactions` の Shape を購読せず、`messages` の変更で確定を待つ。
 * 楽観表示は呼び出し側の `optimisticReactions` ストアが担う。失敗は例外のまま伝播させ、
 * 呼び出し側が楽観変更を取り消す。
 */
export function createReactionActions({ client, txidMode, getCurrentUserId }: WriteDependencies) {
  async function add(row: MessageReactionRow, target: MessageSyncTarget): Promise<void> {
    if (!getCurrentUserId() || row.user_id !== getCurrentUserId())
      throw new Error("自分のリアクションだけ追加できます");
    const { data, txid } = await client.post<MessageReactionRow>(
      apiPath`/api/messages/${row.message_id}/reactions`,
      { id: row.id, emoji: row.emoji },
    );
    // A concurrent tab may have added this reaction already. In that case the
    // API returns the existing row without a new INSERT or replicated txid.
    if (data.id !== row.id) return;
    await syncTxid({
      mode: txidMode,
      txid,
      target,
      match: anyChangeMessageMatcher<MessageRow>(
        ["insert", "update"],
        (value) => value.id === row.message_id && hasReactionId(value, row),
      ),
    });
  }
  async function remove(row: MessageReactionRow, target: MessageSyncTarget): Promise<void> {
    if (!getCurrentUserId() || row.user_id !== getCurrentUserId())
      throw new Error("自分のリアクションだけ解除できます");
    const { txid } = await client.delete<MessageReactionRow>(
      `/api/messages/${encodeURIComponent(row.message_id)}/reactions?${new URLSearchParams({ emoji: row.emoji })}`,
    );
    await syncTxid({
      mode: txidMode,
      txid,
      target,
      match: changeMessageMatcher<MessageRow>(
        "update",
        (value) => value.id === row.message_id && !!value.display_data && !hasReaction(value, row),
      ),
    });
  }
  return { add, remove };
}

export type ReactionActions = ReturnType<typeof createReactionActions>;

/**
 * チャンネル・DM のピン留め。
 *
 * 並び順と `version` をサーバーが持つため、コレクションの楽観更新ではなく
 * `hooks/usePinnedChannels.tsx` が応答をそのまま採用する。409 の競合では
 * 応答の `version` / `pins` を使い、最新の状態の上でやり直す。
 */
export function createChannelPinWrites({ client }: Pick<WriteDependencies, "client">) {
  return createChannelPinsApi(client);
}

/** 通知の既読化。まとめて更新する場合は read-all API を使う。 */
export function createNotificationWrites({
  client,
  txidMode,
  getCurrentUserId,
}: WriteDependencies) {
  async function onUpdate({
    transaction,
    collection,
  }: UpdateMutationFnParams<
    NotificationRow,
    string | number,
    ElectricCollectionUtils<NotificationRow>
  >): Promise<void> {
    const mutations = transaction.mutations;
    for (const mutation of mutations) {
      if (
        !getCurrentUserId() ||
        mutation.modified.user_id !== getCurrentUserId() ||
        !mutation.modified.is_read
      )
        throw new Error("Only your own notifications can be marked read");
    }
    if (mutations.length === 0) return;
    const { txid } =
      mutations.length > 1
        ? await client.post<{ updated_count: number }>("/api/notifications/read-all")
        : await client.patch<NotificationRow>(
            apiPath`/api/notifications/${mutations[0]!.modified.id}/read`,
          );
    const ids = new Set(mutations.map((mutation) => mutation.modified.id));
    await syncTxid({
      mode: txidMode,
      txid,
      target: collection.utils,
      match: changeMessageMatcher<NotificationRow>(
        "update",
        (row) => ids.has(row.id) && row.is_read,
      ),
    });
  }
  return { onUpdate };
}
