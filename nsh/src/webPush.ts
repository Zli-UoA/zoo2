import type { NotificationPermission } from "nsh";
import type { ChannelLinkTarget } from "./channelLinks";

export interface WebPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface WebPushHostStatus {
  supported: boolean;
  permission: NotificationPermission;
  subscription: WebPushSubscription | null;
}

export type WebPushConfigResult =
  | { ok: true; publicKey: string | null }
  | { ok: false; error: string };

export type WebPushSubscribeResult =
  | { ok: true; subscription: WebPushSubscription }
  | { ok: false; error: string };

export type WebPushSaveResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export type WebPushDeleteResult = { ok: true } | { ok: false; error: string };

export type WebPushUnsubscribeResult =
  | { ok: true; endpoint: string | null }
  | { ok: false; endpoint: string | null; error: string };

export interface WebPushClickDestination {
  target: ChannelLinkTarget;
  notificationId: string | null;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Host の `push.status` / `push.subscribe` が返す購読情報を検証する。 */
export function normalizeWebPushSubscription(value: unknown): WebPushSubscription | null {
  const object = objectValue(value);
  if (!object) return null;
  const endpoint = nonEmptyString(object.endpoint);
  if (!endpoint) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const keys = objectValue(object.keys);
  const p256dh = nonEmptyString(keys?.p256dh);
  const auth = nonEmptyString(keys?.auth);
  if (!p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export function normalizeWebPushHostStatus(value: unknown): WebPushHostStatus {
  const object = objectValue(value);
  const permission: NotificationPermission =
    object?.permission === "granted" ||
    object?.permission === "denied" ||
    object?.permission === "default"
      ? object.permission
      : "unavailable";
  return {
    supported: object?.supported === true,
    permission,
    subscription: normalizeWebPushSubscription(object?.subscription),
  };
}

/** `GET /api/push/config` の publicKey。null はサーバーで未設定。 */
export function readWebPushPublicKey(value: unknown): string | null | undefined {
  const object = objectValue(value);
  if (!object) return undefined;
  if (object.publicKey === null) return null;
  if (typeof object.publicKey === "string") {
    const key = object.publicKey.trim();
    return key.length > 0 ? key : null;
  }
  return undefined;
}

/**
 * Push のクリック通知に含まれる URL とタグから、NSH の会話・メッセージと通知 ID を取り出す。
 * サーバーの URL は `/channels/<id>?message=<id>`（スレッドは `thread`）。タグは `zoo-<通知 ID>`。
 */
export function readWebPushClickDestination(
  value: unknown,
): WebPushClickDestination | null {
  const object = objectValue(value);
  if (!object) return null;
  const urlText = nonEmptyString(object.url);
  if (!urlText) return null;
  let url: URL;
  try {
    url = new URL(urlText, "https://zoo.invalid");
  } catch {
    return null;
  }
  const match = /^\/channels\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  let channelId: string;
  try {
    channelId = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (
    !channelId ||
    channelId.length > 128 ||
    /[/\\\u0000-\u001f\u007f]/.test(channelId)
  ) {
    return null;
  }
  const message = nonEmptyString(url.searchParams.get("message"));
  const thread = nonEmptyString(url.searchParams.get("thread"));
  const messageId = message ?? null;
  const threadId = thread ?? null;
  const tag = typeof object.tag === "string" ? object.tag : "";
  const notificationId =
    tag.startsWith("zoo-") && tag.length > 4 && tag.slice(4).trim().length > 0
      ? tag.slice(4).trim()
      : null;
  return {
    target: {
      channelId,
      messageId,
      threadId: messageId ? null : threadId,
    },
    notificationId,
  };
}
