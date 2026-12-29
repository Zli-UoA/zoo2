import type {
  AttachmentRow,
  ChannelLeaveRow,
  ChannelNotificationSettingRow,
  ChannelRow,
  ChannelUserRow,
  MessageReactionRow,
  MessageRow,
  NotificationRow,
  CallInviteRow,
  TableName,
  UserPinnedChannelRow,
  TableRowMap,
  UserRow,
} from "./types";
import { asTableRow } from "./rowTypes";

export type ElectricType =
  | "bool"
  | "int2"
  | "int4"
  | "int8"
  | "float4"
  | "float8"
  | "numeric"
  | "text"
  | "varchar"
  | "uuid"
  | "timestamp"
  | "timestamptz"
  | "date"
  | "time"
  | "jsonb";

export const NUMERIC_ELECTRIC_TYPES: ReadonlySet<ElectricType> = new Set<ElectricType>([
  "int2",
  "int4",
  "float4",
  "float8",
]);

export type ShapeName =
  | "channels"
  | "messages"
  | "messageReactions"
  | "users"
  | "allUsers"
  | "channelUsers"
  | "channelNotificationSettings"
  | "channelLeaves"
  | "notifications"
  | "callInvites"
  | "attachments"
  | "userPinnedChannels";

export interface ShapeMeta {
  table: TableName;
  proxyPath: string;
}

export const SHAPE_META: Record<ShapeName, ShapeMeta> = {
  notifications: { table: "notifications", proxyPath: "notifications" },
  channels: { table: "channels", proxyPath: "channels" },
  messages: { table: "messages", proxyPath: "messages" },
  messageReactions: { table: "message_reactions", proxyPath: "message_reactions" },
  users: { table: "users", proxyPath: "users" },
  allUsers: { table: "users", proxyPath: "users" },
  channelUsers: { table: "channel_user", proxyPath: "channel_users" },
  // 通知設定は専用テーブル。自分の行だけを配信する別の Shape を使う。
  channelNotificationSettings: {
    table: "user_channel_notification_settings",
    proxyPath: "channel_notification_settings",
  },
  channelLeaves: { table: "channel_leave", proxyPath: "channel_leaves" },
  callInvites: { table: "call_invites", proxyPath: "call_invites" },
  attachments: { table: "attachments", proxyPath: "attachments" },
  userPinnedChannels: {
    table: "user_pinned_channels",
    proxyPath: "user_pinned_channels",
  },
};

export interface ShapeSchema<Row> {
  table: TableName;
  columns: Record<keyof Row & string, ElectricType>;
}

export const USER_SCHEMA: ShapeSchema<UserRow> = {
  table: "users",
  columns: {
    id: "text",
    user_name: "text",
    display_name: "varchar",
    is_bot: "bool",
    is_deactivated: "bool",
    app_id: "text",
    avatar_url: "text",
    bot_mentionable: "bool",
    bot_dm_enabled: "bool",
    status_text: "text",
    status_emoji: "text",
    status_expires_at: "timestamptz",
    profile_rev: "int8",
    created_at: "timestamp",
    updated_at: "timestamp",
  },
};

export const CHANNEL_SCHEMA: ShapeSchema<ChannelRow> = {
  table: "channels",
  columns: {
    id: "text",
    channel_name: "varchar",
    description: "varchar",
    created_user_id: "text",
    is_private: "bool",
    is_nsfw: "bool",
    is_dm: "bool",
    created_at: "timestamp",
    updated_at: "timestamp",
    archive_at: "timestamp",
    deleted_at: "timestamp",
    imported_from_slack: "bool",
    slack_import_kind: "text",
    slack_imported_at: "timestamp",
    encrypted: "bool",
    membership_epoch: "int8",
    posting_policy: "text",
  },
};

export const MESSAGE_SCHEMA: ShapeSchema<MessageRow> = {
  table: "messages",
  columns: {
    display_data: "jsonb",
    id: "text",
    user_id: "text",
    channel_id: "text",
    content: "text",
    card: "text",
    components: "text",
    app_blocks: "text",
    app_attachments: "text",
    app_unfurls: "text",
    app_origin_id: "text",
    mcp_app_name: "varchar",
    home_post_id: "text",
    apub: "bool",
    apub_visibility: "text",
    created_at: "timestamp",
    updated_at: "timestamp",
    deleted_at: "timestamp",
    parent_id: "text",
    thread_archive_at: "timestamp",
    thread_activity_at: "timestamp",
    ciphertext: "jsonb",
    epoch: "int8",
    revision: "int4",
    message_kind: "text",
    forwarded_message_ids: "jsonb",
  },
};

export const MESSAGE_REACTION_SCHEMA: ShapeSchema<MessageReactionRow> = {
  table: "message_reactions",
  columns: {
    id: "text",
    message_id: "text",
    user_id: "text",
    emoji: "text",
    created_at: "timestamp",
  },
};

export const CHANNEL_USER_SCHEMA: ShapeSchema<ChannelUserRow> = {
  table: "channel_user",
  columns: {
    user_id: "text",
    channel_id: "text",
    joined_at: "timestamp",
  },
};

/** 本人の通知設定だけを配信する Shape の列定義。 */
export const CHANNEL_NOTIFICATION_SETTINGS_SCHEMA: ShapeSchema<ChannelNotificationSettingRow> = {
  table: "user_channel_notification_settings",
  columns: {
    user_id: "text",
    channel_id: "text",
    notification_level: "text",
  },
};

export const CHANNEL_LEAVE_SCHEMA: ShapeSchema<ChannelLeaveRow> = {
  table: "channel_leave",
  columns: {
    user_id: "text",
    channel_id: "text",
    left_at: "timestamp",
  },
};

export const NOTIFICATION_SCHEMA: ShapeSchema<NotificationRow> = {
  table: "notifications",
  columns: {
    display_data: "jsonb",
    id: "text",
    user_id: "text",
    actor_id: "text",
    channel_id: "text",
    message_id: "text",
    notification_type: "text",
    in_app_only: "bool",
    is_read: "bool",
    created_at: "timestamp",
  },
};

export const ATTACHMENT_SCHEMA: ShapeSchema<AttachmentRow> = {
  table: "attachments",
  columns: {
    id: "text",
    message_id: "text",
    uploader_id: "text",
    channel_id: "text",
    file_name: "text",
    file_size: "int8",
    content_type: "text",
    storage_key: "text",
    is_sensitive: "bool",
    width: "int4",
    height: "int4",
    blurhash: "text",
    created_at: "timestamp",
  },
};

export const CALL_INVITE_SCHEMA: ShapeSchema<CallInviteRow> = {
  table: "call_invites",
  columns: {
    id: "uuid",
    channel_id: "text",
    inviter_id: "text",
    invitee_id: "text",
    status: "text",
    created_at: "timestamptz",
    expires_at: "timestamptz",
  },
};

export const USER_PINNED_CHANNEL_SCHEMA: ShapeSchema<UserPinnedChannelRow> = {
  table: "user_pinned_channels",
  columns: {
    user_id: "text",
    channel_id: "text",
    position: "int4",
    created_at: "timestamp",
    updated_at: "timestamp",
  },
};

export const SHAPE_SCHEMAS: { [K in TableName]: ShapeSchema<TableRowMap[K]> } = {
  notifications: NOTIFICATION_SCHEMA,
  users: USER_SCHEMA,
  channels: CHANNEL_SCHEMA,
  messages: MESSAGE_SCHEMA,
  message_reactions: MESSAGE_REACTION_SCHEMA,
  channel_user: CHANNEL_USER_SCHEMA,
  user_channel_notification_settings: CHANNEL_NOTIFICATION_SETTINGS_SCHEMA,
  channel_leave: CHANNEL_LEAVE_SCHEMA,
  call_invites: CALL_INVITE_SCHEMA,
  attachments: ATTACHMENT_SCHEMA,
  user_pinned_channels: USER_PINNED_CHANNEL_SCHEMA,
};

export function toNumber(value: number | string): number {
  return typeof value === "number" ? value : Number(value);
}

export function coerceElectricValue(type: ElectricType, value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (type === "jsonb" && typeof value === "string") return JSON.parse(value);
  if (NUMERIC_ELECTRIC_TYPES.has(type) && typeof value === "string") {
    return toNumber(value);
  }
  // Electric は boolean も文字列（"true" / "false"、稀に "t" / "f"）で配信する。
  // 文字列のまま扱うと "false" が truthy になり、真偽の判定を誤る。
  if (type === "bool" && typeof value === "string") {
    if (value === "true" || value === "t") {
      return true;
    }
    if (value === "false" || value === "f") {
      return false;
    }
  }
  return value;
}

export function coerceElectricRow<K extends TableName>(
  table: K,
  row: Record<string, unknown>,
): TableRowMap[K] {
  const schema = SHAPE_SCHEMAS[table];
  const coerced: Record<string, unknown> = { ...row };
  const columns = Object.entries(schema.columns) as [string, ElectricType][];
  for (const [column, type] of columns) {
    if (column in coerced) {
      coerced[column] = coerceElectricValue(type, coerced[column]);
    }
  }
  return asTableRow<K>(coerced);
}
