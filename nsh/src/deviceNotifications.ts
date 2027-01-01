import type { NotificationPermission } from "nsh";
import type { NotificationItem, NotificationLevel } from "./types";

/** 端末通知を出してよいかの判断に使う、その時点の状態。 */
export interface DeviceNotificationContext {
  enabled: boolean;
  permission: NotificationPermission;
  notificationsSynced: boolean;
  contextReady: boolean;
  dndUntil: number | null;
  now: number;
  meId: string | null;
  focusedChannelId: string | null;
  notificationLevel: (channelId: string) => NotificationLevel;
  notificationSettingKnown: (channelId: string) => boolean;
}

export function notificationLevelAllows(
  level: NotificationLevel,
  notificationType: string,
): boolean {
  if (notificationType === "missed_call") return true;
  if (level === "all") return true;
  if (level === "mute") return notificationType === "mention";
  return notificationType !== "channel_message";
}

export function isDndActive(dndUntil: number | null, now: number): boolean {
  return dndUntil !== null && dndUntil > now;
}

/**
 * 新しく届いた未読の通知を端末通知として出すか。既読・自分・アプリ内限定・
 * ミュート中・今見ているチャンネル・おやすみモードのものは出さない。
 */
export function shouldShowDeviceNotification(
  item: Pick<
    NotificationItem,
    | "actor_id"
    | "channel_id"
    | "in_app_only"
    | "is_read"
    | "notification_type"
  >,
  context: DeviceNotificationContext,
): boolean {
  if (
    !context.enabled ||
    context.permission !== "granted" ||
    !context.notificationsSynced ||
    !context.contextReady
  ) {
    return false;
  }
  if (isDndActive(context.dndUntil, context.now)) return false;
  if (item.in_app_only || item.is_read) return false;
  if (!item.channel_id || !context.meId || item.actor_id === context.meId) {
    return false;
  }
  if (
    context.focusedChannelId !== null &&
    item.channel_id === context.focusedChannelId
  ) {
    return false;
  }
  const known = context.notificationSettingKnown(item.channel_id);
  if (!known && item.notification_type === "channel_message") return true;
  return notificationLevelAllows(
    context.notificationLevel(item.channel_id),
    item.notification_type,
  );
}

/** 本文のプレビューは Web Push と同じく先頭240文字までにする。 */
export function notificationExcerpt(content: string, limit = 240): string {
  const chars = Array.from(content);
  if (chars.length <= limit) return content;
  return `${chars.slice(0, limit).join("")}…`;
}

export type DeviceNotificationBodyKey =
  | "notifications.device.body.mention"
  | "notifications.device.body.reply"
  | "notifications.device.body.dm"
  | "notifications.device.body.reaction"
  | "notifications.device.body.channel_message"
  | "notifications.device.body.keyword"
  | "notifications.device.body.missed_call"
  | "notifications.device.body.follow"
  | "notifications.device.body.other";

export interface DeviceNotificationLookups {
  actorName: string;
  /** DM では null。公開・通常チャンネルの名前（# を含まない）。 */
  channelName: string | null;
  isDm: boolean;
  reactionEmoji?: string | null;
  reactionHidden?: boolean;
  translate: (
    key: DeviceNotificationBodyKey,
    params: { actor: string },
  ) => string;
}

export interface DeviceNotificationContent {
  id: string;
  title: string;
  body: string;
  notificationId: string;
  channelId: string;
  messageId: string | null;
  notificationType: string;
}

const DEVICE_NOTIFICATION_PREFIX = "zoo:";

/** 通知を押したときに、通知一覧の購読より先に宛先を開けるよう、ID に宛先を入れる。 */
export function deviceNotificationShowId(item: NotificationItem): string {
  return `${DEVICE_NOTIFICATION_PREFIX}${encodeURIComponent(item.id)}:${encodeURIComponent(item.channel_id)}:${encodeURIComponent(item.message_id ?? "")}`;
}

export interface DeviceNotificationTarget {
  notificationId: string;
  channelId: string;
  messageId: string | null;
}

export function parseDeviceNotificationShowId(
  value: string,
): DeviceNotificationTarget | null {
  if (!value.startsWith(DEVICE_NOTIFICATION_PREFIX)) return null;
  const rest = value.slice(DEVICE_NOTIFICATION_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) return null;
  try {
    const notificationId = decodeURIComponent(parts[0]);
    const channelId = decodeURIComponent(parts[1]);
    const messageId = decodeURIComponent(parts[2]);
    if (!notificationId || !channelId) return null;
    return {
      notificationId,
      channelId,
      messageId: messageId === "" ? null : messageId,
    };
  } catch {
    return null;
  }
}

function deviceBodyKey(notificationType: string): DeviceNotificationBodyKey {
  switch (notificationType) {
    case "mention":
    case "reply":
    case "dm":
    case "reaction":
    case "keyword":
    case "missed_call":
      return `notifications.device.body.${notificationType}`;
    case "channel_message":
    case "channel_message_notify":
      return "notifications.device.body.channel_message";
    default:
      if (notificationType.startsWith("follow_")) {
        return "notifications.device.body.follow";
      }
      return "notifications.device.body.other";
  }
}

export function buildDeviceNotification(
  item: NotificationItem,
  lookups: DeviceNotificationLookups,
): DeviceNotificationContent | null {
  if (!item.channel_id) return null;
  const actor = lookups.actorName.trim() || "Zoo";
  const emoji =
    item.notification_type === "reaction" &&
    !lookups.reactionHidden &&
    lookups.reactionEmoji?.trim()
      ? lookups.reactionEmoji.trim()
      : "";
  const sender = emoji ? `${emoji} ${actor}` : actor;
  const channel = lookups.channelName?.trim() ?? "";
  const title =
    channel !== "" && !lookups.isDm
      ? `${sender} · #${channel}`
      : sender;
  const content = item.display_data.message?.content?.trim() ?? "";
  const body =
    content !== ""
      ? notificationExcerpt(content)
      : lookups.translate(deviceBodyKey(item.notification_type), { actor });
  return {
    id: deviceNotificationShowId(item),
    title,
    body,
    notificationId: item.id,
    channelId: item.channel_id,
    messageId: item.message_id,
    notificationType: item.notification_type,
  };
}
