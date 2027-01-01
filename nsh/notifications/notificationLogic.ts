import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { displayNameOf, isDmName, notificationTimestamp, type ApubNotification, type NotificationItem } from "../src/types";
import { apubAvatarUrl } from "../home/HomeParts";

export function notificationActorName(item: NotificationItem, session: Session): string {
  const embedded = item.display_data.actor;
  if (embedded) {
    const name = embedded.display_name?.trim() || embedded.user_name?.trim();
    if (name) return name;
  }
  const user = session.users()[item.actor_id];
  if (user) return displayNameOf(user);
  return item.actor_id.slice(0, 8) || "?";
}

export function notificationChannelName(item: NotificationItem, session: Session): string {
  const channel = session.channels().find((entry) => entry.id === item.channel_id);
  if (channel) return session.channelTitle(channel);
  const embedded = item.display_data.channel;
  if (embedded) {
    const name = embedded.channel_name;
    if (name && !isDmName(name)) return name;
  }
  return t("notifications.channel");
}

export function notificationText(item: NotificationItem, session: Session): string {
  const actor = notificationActorName(item, session);
  const channel = notificationChannelName(item, session);
  const type = item.notification_type;
  if (type === "mention") return t("notifications.type.mention", { actor, channel });
  if (type === "reply") return t("notifications.type.reply", { actor, channel });
  if (type === "dm") return t("notifications.type.dm", { actor });
  if (type === "reaction") return t("notifications.type.reaction", { actor, channel });
  if (type === "keyword") return t("notifications.type.keyword", { actor, channel });
  if (type === "channel_message" || type === "channel_message_notify") {
    return t("notifications.type.channelMessage", { actor, channel });
  }
  if (type === "missed_call") return t("notifications.type.missedCall", { actor, channel });
  if (type.startsWith("follow_")) return t("notifications.type.follow", { actor });
  return t("notifications.type.other", { actor, channel });
}

export function notificationExcerpt(item: NotificationItem): string {
  const preview = item.display_data.message?.content?.trim() ?? "";
  const reaction = item.display_data.reactions?.[0]?.emoji;
  if (reaction && !preview) return reaction;
  return preview;
}

export interface NotificationFeedEntry {
  key: string;
  source: "channel" | "activitypub";
  created_at: string;
  channel: NotificationItem | null;
  mirrors: ApubNotification[];
  apub: ApubNotification | null;
}

export interface NotificationFeed {
  entries: NotificationFeedEntry[];
  duplicateUnread: number;
}

export function buildNotificationFeed(
  channelItems: NotificationItem[],
  apubItems: ApubNotification[],
  hasOlderApub: boolean,
): NotificationFeed {
  const channels: NotificationFeedEntry[] = channelItems.map((item) => ({
    key: `channel:${item.id}`,
    source: "channel",
    created_at: item.created_at,
    channel: item,
    mirrors: [],
    apub: null,
  }));
  const matches = new Map<string, NotificationFeedEntry[]>();
  for (const entry of channels) {
    const item = entry.channel;
    if (!item) continue;
    const kind =
      item.notification_type === "reaction"
        ? "like"
        : item.notification_type === "mention" ||
            item.notification_type === "reply"
          ? "reply"
          : null;
    if (!kind) continue;
    const key = `${kind}:${item.actor_id}:${item.message_id ?? ""}`;
    const list = matches.get(key) ?? [];
    list.push(entry);
    matches.set(key, list);
  }
  let duplicateUnread = 0;
  const entries = [...channels];
  for (const item of apubItems) {
    if (item.actor_id.startsWith("local:") && item.post_id) {
      const kind =
        item.kind === "like" ? "like" : item.kind === "reply" ? "reply" : null;
      if (kind) {
        const list = matches.get(
          `${kind}:${item.actor_id.slice(6)}:${item.post_id}`,
        );
        if (list && list.length > 0) {
          const unreadMatches = list.filter(
            (entry) => entry.channel !== null && !entry.channel.is_read,
          );
          const target = unreadMatches[0] ?? list[0];
          if (!target.mirrors.some((mirror) => mirror.id === item.id)) {
            target.mirrors.push(item);
          }
          if (!item.is_read && unreadMatches.length > 0) duplicateUnread++;
          continue;
        }
      }
    }
    entries.push({
      key: `activitypub:${item.id}`,
      source: "activitypub",
      created_at: item.created_at,
      channel: null,
      mirrors: [],
      apub: item,
    });
  }
  const cutoff =
    hasOlderApub && apubItems.length > 0
      ? apubItems.reduce(
          (oldest, item) =>
            Math.min(oldest, notificationTimestamp(item.created_at)),
          Infinity,
        )
      : -Infinity;
  return {
    entries: entries
      .filter((entry) => notificationTimestamp(entry.created_at) >= cutoff)
      .sort(
        (a, b) =>
          notificationTimestamp(b.created_at) -
            notificationTimestamp(a.created_at) ||
          b.key.localeCompare(a.key),
      ),
    duplicateUnread,
  };
}

export function notificationFeed(session: Session): NotificationFeed {
  return buildNotificationFeed(
    session.notifications(),
    session.apubNotifications(),
    session.apubNotificationsNextCursor() !== null,
  );
}

export function unreadNotificationsTotal(session: Session): number {
  const feed = notificationFeed(session);
  const channelUnread = session
    .notifications()
    .filter((item) => !item.is_read).length;
  return Math.max(
    0,
    channelUnread + session.apubNotificationUnread() - feed.duplicateUnread,
  );
}

export function apubNotificationActorName(item: ApubNotification): string {
  const name = item.display_name.trim();
  if (name) return name;
  const id = item.actor_id.replace(/^local:/, "");
  return id.slice(0, 8) || "?";
}

export function apubNotificationActorTarget(actorId: string): string {
  return actorId.replace(/^local:/, "");
}

export function apubNotificationAvatar(
  item: ApubNotification,
  session: Session,
): string | null {
  if (item.actor_id.startsWith("local:")) {
    const user = session.users()[item.actor_id.slice(6)];
    if (user?.avatar_url) return session.resolveUrl(user.avatar_url);
  }
  return apubAvatarUrl(item.avatar, null, true, item.actor_id, session);
}

export function apubNotificationKindText(item: ApubNotification): string {
  if (item.kind === "follow_request") return t("notifications.apub.followRequest");
  if (item.kind === "follow_accepted") return t("notifications.apub.followAccepted");
  if (item.kind === "like") return t("notifications.apub.like");
  if (item.kind === "reply") return t("notifications.apub.reply");
  if (item.kind === "repost") return t("notifications.apub.repost");
  return "";
}

export function noticeText(session: Session): string {
  const value = session.notice();
  if (!value) return "";
  if (value === "DENIED") return t("login.rejected");
  if (value === "EXPIRED") return t("login.expired");
  return value;
}
