import { locale, openUrl } from "nsh";
import { channelLabelText, linkedMessageId, type ChannelLinkTarget } from "../src/channelLinks";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { type Channel, type DecryptedMessage, type Message, type NotificationLevel, type SearchKind } from "../src/types";

export type Pane = "channels" | "notifications" | "search" | "home";

export type PressEventLike = {
  modifiers: { control: boolean; platform: boolean; shift: boolean; alt: boolean };
};

export function openInNewTabModified(event?: PressEventLike): boolean {
  const modifiers = event?.modifiers;
  return Boolean(
    modifiers && (modifiers.control || modifiers.platform || modifiers.shift || modifiers.alt),
  );
}

export function openExternalUrl(href: string, session: Session) {
  void openUrl(href).catch((error) => {
    session.notice.set(error instanceof Error ? error.message : String(error));
  });
}

export function linkedChannelLabel(channel: Pick<Channel, "channel_name" | "is_dm">): string {
  return channelLabelText(channel, t("chat.dm"));
}

export function channelLinkCardKey(target: ChannelLinkTarget): string {
  return `${target.channelId}-${linkedMessageId(target) ?? "channel"}`;
}

export type HomeTimeline = "home" | "local" | "social";
export type HomeVisibility = "public" | "unlisted" | "followers";

export const SEARCH_KINDS: SearchKind[] = ["all", "messages", "files", "notes"];
export const HOME_TIMELINES: HomeTimeline[] = ["home", "local", "social"];
export const HOME_VISIBILITIES: HomeVisibility[] = ["public", "unlisted", "followers"];

export const QUICK_REACTIONS = ["👍", "❤️", "🎉", "😄", "👀", "✅"];
export const NOTIFICATION_LEVELS: NotificationLevel[] = ["all", "mentions", "mute"];

export function notificationLevelShort(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelShortAll");
  if (level === "mute") return t("notifications.levelShortMute");
  return t("notifications.levelShortMentions");
}

export function notificationLevelLabel(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelAll");
  if (level === "mute") return t("notifications.levelMute");
  return t("notifications.levelMentions");
}

export function notificationLevelHelp(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelAllHelp");
  if (level === "mute") return t("notifications.levelMuteHelp");
  return t("notifications.levelMentionsHelp");
}

export const LOCALE_KEY = "zoo.nsh.locale";

export function messageIsEncrypted(message: Message): boolean {
  return message.ciphertext !== null || message.epoch !== null;
}

export type EncryptionMark = "divider" | "unencrypted";

/** 暗号化に切り替える前の平文のメッセージ（暗号文も epoch もなく、送信中の暗号化メッセージでもない）。 */
export function isLegacyPlaintextMessage(message: Message): boolean {
  return (
    message.optimistic_text === undefined &&
    message.ciphertext === null &&
    message.epoch === null
  );
}

/**
 * 表示する一覧（古い順）で、暗号化の境目と、暗号化したメッセージより後ろにある平文の行を決める。
 * 最初の暗号化したメッセージの前に区切りを置き（上に平文があるときだけ）、それより後ろの平文の行だけに印を付ける。
 */
export function encryptedBoundaryMarks(
  messages: Message[],
  encryptedChannel: boolean,
): Record<string, EncryptionMark> {
  if (!encryptedChannel || messages.length === 0) return {};
  const first = messages.findIndex((message) => !isLegacyPlaintextMessage(message));
  if (first < 0) return {};
  const marks: Record<string, EncryptionMark> = {};
  if (first > 0) marks[messages[first].id] = "divider";
  for (let index = first + 1; index < messages.length; index += 1) {
    if (isLegacyPlaintextMessage(messages[index])) {
      marks[messages[index].id] = "unencrypted";
    }
  }
  return marks;
}

export function messageEditableText(session: Session, message: Message): string {
  if (message.optimistic_text !== undefined) return message.optimistic_text;
  if (messageIsEncrypted(message)) {
    const decrypted = session.decryptedMessage(message.id);
    if (decrypted?.status === "decrypted") return decrypted.body ?? "";
  }
  return message.content;
}

export function undecryptableLabel(reason: DecryptedMessage["reason"]): string {
  switch (reason) {
    case "key_missing":
      return t("e2ee.undecryptable.keyMissing");
    case "locked":
      return t("e2ee.undecryptable.locked");
    case "stale_epoch":
      return t("e2ee.undecryptable.staleEpoch");
    case "invalid":
      return t("e2ee.undecryptable.invalid");
    case "unencrypted":
      return t("e2ee.undecryptable.unencrypted");
    case "failed":
    default:
      return t("e2ee.undecryptable.failed");
  }
}

export function languageName(tag: string): string {
  if (tag === "ja" || tag.startsWith("ja-")) return "日本語";
  if (tag === "en" || tag.startsWith("en-")) return "English";
  return tag;
}
