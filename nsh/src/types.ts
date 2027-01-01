export type Row = Record<string, unknown>;

export interface User {
  id: string;
  user_name: string;
  display_name: string;
  avatar_url: string | null;
  is_bot: boolean;
  is_guest: boolean;
  is_deactivated: boolean;
  is_admin?: boolean;
  zeee_enabled?: boolean;
  zeee_connected?: boolean;
  zeee_revision?: string | null;
}

export interface Channel {
  id: string;
  channel_name: string;
  description: string | null;
  created_user_id: string;
  is_private: boolean;
  is_dm: boolean;
  encrypted: boolean;
  membership_epoch: number;
  archive_at: string | null;
  deleted_at: string | null;
  created_at: string | null;
}

export type NotificationLevel = "all" | "mentions" | "mute";

export function normalizeNotificationLevel(value: unknown): NotificationLevel | null {
  return value === "all" || value === "mentions" || value === "mute" ? value : null;
}

export interface NotificationKeyword {
  keyword: string;
  in_app_only: boolean;
}

export interface ChannelNoteSummary {
  id: string;
  channel_id: string;
  title: string;
  position: number;
  version: number;
  created_user_id: string;
  created_at: string;
  updated_at: string;
  order_token: string;
}

export interface ChannelNote extends ChannelNoteSummary {
  content: string;
  zeee?: { page_id: string; failed: boolean } | null;
}

export interface ZeeePage {
  id: string;
  title: string;
  author: string;
  linked: boolean;
}

export interface ZeeeCatalogue {
  pages: ZeeePage[];
  cursor: string | null;
}

export function normalizeZeeeCatalogue(value: unknown): ZeeeCatalogue | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.pages)) return null;
  const pages: ZeeePage[] = [];
  for (const entry of object.pages) {
    const page = parseJsonObject(entry);
    if (!page) continue;
    const id = asString(page.id);
    const title = asString(page.title);
    if (!id || title === null) continue;
    pages.push({
      id,
      title,
      author: asString(page.author) ?? "",
      linked: asBoolean(page.linked),
    });
  }
  return {
    pages,
    cursor: asString(object.cursor),
  };
}

export function normalizeChannelNoteSummary(value: unknown): ChannelNoteSummary | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const channelId = asString(object.channel_id);
  const title = asString(object.title);
  if (!id || !channelId || title === null) return null;
  return {
    id,
    channel_id: channelId,
    title,
    position: typeof object.position === "number" ? object.position : Number(asString(object.position) ?? "0") || 0,
    version: typeof object.version === "number" ? object.version : Number(asString(object.version) ?? "1") || 1,
    created_user_id: asString(object.created_user_id) ?? "",
    created_at: asString(object.created_at) ?? "",
    updated_at: asString(object.updated_at) ?? "",
    order_token: asString(object.order_token) ?? "",
  };
}

export function normalizeChannelNote(value: unknown): ChannelNote | null {
  const summary = normalizeChannelNoteSummary(value);
  if (!summary) return null;
  const object = parseJsonObject(value);
  if (!object) return null;
  const rawZeee = parseJsonObject(object.zeee);
  return {
    ...summary,
    content: asString(object.content) ?? "",
    zeee: rawZeee
      ? {
          page_id: asString(rawZeee.page_id) ?? "",
          failed: asBoolean(rawZeee.failed),
        }
      : null,
  };
}

export interface LinkPreviewData {
  url: string;
  title: string;
  description: string;
  siteName: string;
  imageSrc: string | null;
  iconSrc: string | null;
}

export interface AttachmentDisplay {
  id?: string;
  file_name?: string;
  file_size?: number;
  content_type?: string;
  width?: number | null;
  height?: number | null;
  blurhash?: string | null;
  is_sensitive?: boolean;
}

export interface MessageDisplayAuthor {
  id?: string;
  user_name?: string;
  display_name?: string;
  avatar_url?: string | null;
  is_bot?: boolean;
}

export interface DisplayReaction {
  id?: string;
  message_id?: string;
  user_id?: string;
  emoji: string;
  created_at?: string;
  user_name?: string;
  display_name?: string;
}

export interface DisplayEmoji {
  image_id?: string | null;
  url: string;
  width?: number | null;
  height?: number | null;
}

export interface WorkspaceEmoji {
  width?: number | null;
  height?: number | null;
  name: string;
  url: string;
  category: string;
  aliases: string[];
}

export interface AuthZAccount {
  username: string;
  display_name: string;
  avatar_url: string | null;
}

export function normalizeAuthZAccount(value: unknown): AuthZAccount | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const username = asString(object.username);
  if (
    !username ||
    username.length > 80 ||
    !/^[A-Za-z0-9._-]+$/.test(username)
  ) {
    return null;
  }
  const displayName = asString(object.display_name) ?? "";
  const rawAvatar = asString(object.avatar_url);
  const avatarUrl =
    rawAvatar &&
    rawAvatar.length <= 4096 &&
    (/^https?:\/\//i.test(rawAvatar) || /^\/(?!\/)/.test(rawAvatar))
      ? rawAvatar
      : null;
  return {
    username,
    display_name: displayName,
    avatar_url: avatarUrl,
  };
}

export interface EmojiUploadInput {
  name: string;
  previousName?: string | null;
  category: string;
  aliases: string[];
  contentType: string;
  data: string;
}

export interface EmojiSaveInput {
  name: string;
  previousName?: string | null;
  category: string;
  aliases: string[];
  url: string;
}

export interface MessageDisplayData {
  author?: MessageDisplayAuthor;
  emojis?: Record<string, DisplayEmoji>;
  attachments?: AttachmentDisplay[];
  reply_count?: number;
  reactions?: DisplayReaction[];
}

/** 平文チャンネルで送信した、サーバーが受け付けたかまだ確かめていない本文。 */
export type PendingSendStatus = "sending" | "unconfirmed" | "failed";

export interface PendingSend {
  id: string;
  channel_id: string;
  thread_root_id: string | null;
  key: string;
  text: string;
  created_at: string;
  status: PendingSendStatus;
  attachments: AttachmentDisplay[];
}

/** 「下書きに戻す」で入力欄へ戻した送信の元 ID。本文と添付が変わらなければ再送に使う。 */
export interface RecoveredSend {
  id: string;
  text: string;
  attachment_ids: string[];
  attachments?: AttachmentDisplay[];
}

export interface EncryptedAttachmentKey {
  kty: string;
  key_ops: string[];
  alg: string;
  k: string;
  ext: boolean;
}

export interface EncryptedFile {
  v: string;
  key: EncryptedAttachmentKey;
  iv: string;
  hashes: Record<string, string>;
}

export interface EncryptedAttachmentInfo {
  attachment_id: string;
  name: string;
  mimetype: string;
  size: number;
  width?: number;
  height?: number;
  sensitive?: boolean;
  file: EncryptedFile;
}

export interface DecryptedMessage {
  status: "decrypted" | "undecryptable";
  body?: string;
  kind?: string;
  sender?: "verified" | "unverified" | "unauthenticated";
  revision?: { status: string; latest?: number };
  attachments?: EncryptedAttachmentInfo[];
  reason?: "key_missing" | "locked" | "stale_epoch" | "invalid" | "failed" | "unencrypted";
}

export interface Message {
  id: string;
  user_id: string;
  channel_id: string;
  content: string;
  card: string | null;
  components: string | null;
  app_blocks: string | null;
  created_at: string;
  updated_at: string | null;
  deleted_at: string | null;
  parent_id: string | null;
  message_kind: string | null;
  ciphertext: Record<string, unknown> | null;
  epoch: number | null;
  revision: number;
  forwarded_message_ids: string[];
  optimistic_text?: string;
  optimistic_attachments?: EncryptedAttachmentInfo[];
  display_data: MessageDisplayData;
  pending?: PendingSendStatus;
}

const TRUE_VALUES = new Set(["t", "true", "1", "yes"]);
const FALSE_VALUES = new Set(["f", "false", "0", "no", ""]);

export function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
  }
  return fallback;
}

export function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeUser(row: Row): User | null {
  const id = asString(row.id);
  if (!id) return null;
  return {
    id,
    user_name: asString(row.user_name) ?? "",
    display_name: asString(row.display_name) ?? "",
    avatar_url: asString(row.avatar_url),
    is_bot: asBoolean(row.is_bot),
    is_guest: asBoolean(row.is_guest),
    is_deactivated: asBoolean(row.is_deactivated),
    is_admin: row.is_admin === undefined ? undefined : asBoolean(row.is_admin),
    zeee_enabled:
      row.zeee_enabled === undefined ? undefined : asBoolean(row.zeee_enabled),
    zeee_connected:
      row.zeee_connected === undefined ? undefined : asBoolean(row.zeee_connected),
    zeee_revision: asString(row.zeee_revision),
  };
}

export function normalizeChannel(row: Row): Channel | null {
  const id = asString(row.id);
  const name = asString(row.channel_name);
  if (!id || !name) return null;
  const epoch =
    typeof row.membership_epoch === "number"
      ? row.membership_epoch
      : Number(asString(row.membership_epoch) ?? "0") || 0;
  return {
    id,
    channel_name: name,
    description: asString(row.description),
    created_user_id: asString(row.created_user_id) ?? "",
    is_private: asBoolean(row.is_private),
    is_dm: asBoolean(row.is_dm),
    encrypted: asBoolean(row.encrypted),
    membership_epoch: epoch,
    archive_at: asString(row.archive_at),
    deleted_at: asString(row.deleted_at),
    created_at: asString(row.created_at),
  };
}

export function normalizeDisplayData(value: unknown): MessageDisplayData {
  const object = parseJsonObject(value);
  if (!object) return {};
  const authorObject = parseJsonObject(object.author);
  const author: MessageDisplayAuthor | undefined = authorObject
    ? {
        id: asString(authorObject.id) ?? undefined,
        user_name: asString(authorObject.user_name) ?? undefined,
        display_name: asString(authorObject.display_name) ?? undefined,
        avatar_url: asString(authorObject.avatar_url),
        ...(authorObject.is_bot === true || authorObject.is_bot === "t"
          ? { is_bot: true }
          : {}),
      }
    : undefined;
  const emojis: Record<string, DisplayEmoji> = {};
  if (object.emojis && typeof object.emojis === "object" && !Array.isArray(object.emojis)) {
    for (const [name, value] of Object.entries(object.emojis as Record<string, unknown>)) {
      const emoji = parseJsonObject(value);
      const url = asString(emoji?.url);
      if (!name || !url) continue;
      emojis[name] = {
        image_id: asString(emoji?.image_id),
        url,
        width: typeof emoji?.width === "number" ? emoji.width : null,
        height: typeof emoji?.height === "number" ? emoji.height : null,
      };
    }
  }
  const attachments = Array.isArray(object.attachments)
    ? object.attachments
        .map((entry) => parseJsonObject(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => ({
          id: asString(entry.id) ?? undefined,
          file_name: asString(entry.file_name) ?? undefined,
          file_size:
            typeof entry.file_size === "number"
              ? entry.file_size
              : typeof entry.file_size === "string" && entry.file_size.trim() !== ""
                ? Number(entry.file_size)
                : undefined,
          content_type: asString(entry.content_type) ?? undefined,
          width: typeof entry.width === "number" ? entry.width : null,
          height: typeof entry.height === "number" ? entry.height : null,
          blurhash: asString(entry.blurhash),
          is_sensitive: asBoolean(entry.is_sensitive),
        }))
    : undefined;
  const reactions = Array.isArray(object.reactions)
    ? object.reactions
        .map((entry) => parseJsonObject(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => ({
          id: asString(entry.id) ?? undefined,
          message_id: asString(entry.message_id) ?? undefined,
          user_id: asString(entry.user_id) ?? undefined,
          emoji: asString(entry.emoji) ?? "",
          created_at: asString(entry.created_at) ?? undefined,
          user_name: asString(entry.user_name) ?? undefined,
          display_name: asString(entry.display_name) ?? undefined,
        }))
        .filter((reaction) => reaction.emoji !== "")
    : undefined;
  return {
    author,
    emojis: Object.keys(emojis).length > 0 ? emojis : undefined,
    attachments,
    reply_count: typeof object.reply_count === "number" ? object.reply_count : undefined,
    reactions,
  };
}

export function normalizeWorkspaceEmoji(value: unknown): WorkspaceEmoji | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const name = asString(object.name);
  const url = asString(object.url);
  if (!name || !url) return null;
  const aliases = Array.isArray(object.aliases)
    ? object.aliases.filter((alias): alias is string => typeof alias === "string" && alias !== "")
    : [];
  return {
    name,
    url,
    category: asString(object.category) ?? "",
    aliases,
    width: typeof object.width === "number" ? object.width : null,
    height: typeof object.height === "number" ? object.height : null,
  };
}

export interface NotificationDisplayMessage {
  id: string;
  user_id: string;
  content: string;
}

export interface NotificationDisplayData {
  message?: NotificationDisplayMessage | null;
  channel?: Partial<Channel>;
  actor?: MessageDisplayAuthor;
  reactions?: DisplayReaction[];
}

export interface NotificationItem {
  id: string;
  user_id: string;
  actor_id: string;
  channel_id: string;
  message_id: string | null;
  notification_type: string;
  in_app_only: boolean;
  is_read: boolean;
  created_at: string;
  display_data: NotificationDisplayData;
}

/** 連合通知とチャンネル通知を混ぜるときのマイクロ秒まで保つ時刻。 */
export function notificationTimestamp(value: string): number {
  const fraction = /[T ]\d{2}:\d{2}:\d{2}\.(\d+)/.exec(value)?.[1] ?? "";
  const date = parseTimestamp(value);
  if (!date) return 0;
  return date.getTime() * 1000 + Number((fraction + "000000").slice(3, 6));
}

export interface ReadState {
  channel_id: string;
  has_unread: boolean;
  last_read_at: string | null;
  unread_count: number | null;
  unread_count_truncated: boolean;
  first_unread_at: string | null;
}

export interface HomeReaction {
  reaction: string;
  emoji?: DisplayEmoji | null;
  count: number;
  selected: boolean;
}

export interface HomeQuote {
  uri: string;
  local: boolean;
  post: HomePost | null;
}

export interface HomeMedia {
  url: string;
  name: string;
  media_type: string;
  width: number | null;
  height: number | null;
  blurhash: string | null;
  is_sensitive: boolean;
  description: string;
}

export interface HomeImageInput {
  image_id: string;
  description?: string;
  sensitive?: boolean;
}

export interface HomeImageUploaded {
  id: string;
  width: number;
  height: number;
  blurhash: string;
}

export interface ApubAvatar {
  image_id: string;
}

export interface ApubAccount {
  id: string;
  user_name: string;
  display_name: string;
  summary: string;
  remote: boolean;
  url: string | null;
  avatar_url: string | null;
  avatar: ApubAvatar | null;
  emojis?: Record<string, DisplayEmoji>;
  following: boolean | null;
}

export interface ApubSearchUser {
  id: string;
  user_name: string;
  display_name: string;
  created_at: string | null;
  remote: boolean;
  url: string | null;
  avatar_url: string | null;
  avatar: ApubAvatar | null;
  emojis?: Record<string, DisplayEmoji>;
}

export interface ApubFollow {
  actor_id: string;
  activity_id: string;
  accepted: boolean;
  direction: string;
  user_name: string;
  display_name: string;
}

export interface ApubStatus {
  enabled: boolean;
  actor: string | null;
  pending: number;
  failed: number;
}

export interface ApubProfile {
  display_name: string;
  default_display_name: string;
  summary: string;
  federation_enabled: boolean;
}

export function normalizeApubProfile(value: unknown): ApubProfile | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  return {
    display_name: asString(object.display_name) ?? "",
    default_display_name: asString(object.default_display_name) ?? "",
    summary: asString(object.summary) ?? "",
    federation_enabled: object.federation_enabled === true,
  };
}

export interface ApubNotification {
  id: string;
  actor_id: string;
  display_name: string;
  actor_emojis?: Record<string, DisplayEmoji>;
  avatar: ApubAvatar | null;
  kind: string;
  activity_id: string;
  post_id: string | null;
  target_post_id: string | null;
  content: string | null;
  content_emojis?: Record<string, DisplayEmoji>;
  is_read: boolean;
  created_at: string;
  pending: boolean;
  reaction: string | null;
  emoji: DisplayEmoji | null;
}

function normalizeApubAvatar(value: unknown): ApubAvatar | null {
  const object = parseJsonObject(value);
  const imageId = asString(object?.image_id);
  if (!imageId || !/^[a-f0-9]{64}$/.test(imageId)) return null;
  return { image_id: imageId };
}

function normalizeApubEmojiDescriptor(value: unknown): DisplayEmoji | null {
  const item = parseJsonObject(value);
  if (!item) return null;
  const local = asBoolean(item.local);
  const imageId = asString(item.image_id);
  const rawUrl = asString(item.url) ?? "";
  let url = rawUrl;
  if (local) {
    url = rawUrl;
  } else if (imageId && /^[a-f0-9]{64}$/.test(imageId)) {
    url = `/api/activitypub/emoji-images/${imageId}`;
  } else if (rawUrl.startsWith("/api/emoji-images/")) {
    url = rawUrl;
  } else {
    return null;
  }
  if (!url) return null;
  const width = item.width;
  const height = item.height;
  return {
    image_id: imageId,
    url,
    width:
      typeof width === "number"
        ? width
        : typeof width === "string" && width.trim() !== ""
          ? Number(width)
          : null,
    height:
      typeof height === "number"
        ? height
        : typeof height === "string" && height.trim() !== ""
          ? Number(height)
          : null,
  };
}

function normalizeApubEmojis(value: unknown): Record<string, DisplayEmoji> | undefined {
  if (!Array.isArray(value)) return undefined;
  const emojis: Record<string, DisplayEmoji> = {};
  for (const entry of value) {
    const item = parseJsonObject(entry);
    if (!item) continue;
    const name = asString(item.name)?.replace(/^:|:$/g, "");
    if (!name) continue;
    const descriptor = normalizeApubEmojiDescriptor(item);
    if (!descriptor) continue;
    emojis[name] = descriptor;
  }
  return Object.keys(emojis).length > 0 ? emojis : undefined;
}

export function normalizeApubAccount(value: unknown): ApubAccount | null {
  const object = parseJsonObject(value);
  const id = asString(object?.id);
  if (!object || !id) return null;
  const rawFollowing = object.following;
  const following =
    rawFollowing === true ? true : rawFollowing === false ? false : null;
  return {
    id,
    user_name: asString(object.user_name) ?? "",
    display_name: asString(object.display_name) ?? "",
    summary: asString(object.summary) ?? "",
    remote: asBoolean(object.remote),
    url: asString(object.url),
    avatar_url: asString(object.avatar_url),
    avatar: normalizeApubAvatar(object.avatar),
    emojis: normalizeApubEmojis(object.emojis),
    following,
  };
}

export function normalizeApubSearchUser(value: unknown): ApubSearchUser | null {
  const object = parseJsonObject(value);
  const id = asString(object?.id);
  if (!object || !id) return null;
  return {
    id,
    user_name: asString(object.user_name) ?? "",
    display_name: asString(object.display_name) ?? "",
    created_at: asString(object.created_at),
    remote: asBoolean(object.remote),
    url: asString(object.url),
    avatar_url: asString(object.avatar_url),
    avatar: normalizeApubAvatar(object.avatar),
    emojis: normalizeApubEmojis(object.emojis),
  };
}

export function normalizeApubFollow(value: unknown): ApubFollow | null {
  const object = parseJsonObject(value);
  const actorId = asString(object?.actor_id);
  if (!object || !actorId) return null;
  return {
    actor_id: actorId,
    activity_id: asString(object.activity_id) ?? "",
    accepted: asBoolean(object.accepted),
    direction: asString(object.direction) ?? "",
    user_name: asString(object.user_name) ?? "",
    display_name: asString(object.display_name) ?? "",
  };
}

export function normalizeApubStatus(value: unknown): ApubStatus | null {
  const object = parseJsonObject(value);
  if (!object || typeof object.enabled !== "boolean") return null;
  const delivery = parseJsonObject(object.delivery);
  const count = (key: string) => {
    const raw = delivery?.[key];
    if (typeof raw === "number") return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  };
  return {
    enabled: object.enabled,
    actor: asString(object.actor),
    pending: count("pending"),
    failed: count("failed"),
  };
}

export function normalizeApubNotification(value: unknown): ApubNotification | null {
  const object = parseJsonObject(value);
  const id = asString(object?.id);
  if (!object || !id) return null;
  return {
    id,
    actor_id: asString(object.actor_id) ?? "",
    display_name: asString(object.display_name) ?? "",
    actor_emojis: normalizeApubEmojis(object.actor_emojis),
    avatar: normalizeApubAvatar(object.avatar),
    kind: asString(object.kind) ?? "",
    activity_id: asString(object.activity_id) ?? "",
    post_id: asString(object.post_id),
    target_post_id: asString(object.target_post_id),
    content: asString(object.content),
    content_emojis: normalizeApubEmojis(object.content_emojis),
    is_read: asBoolean(object.is_read),
    created_at: asString(object.created_at) ?? "",
    pending: asBoolean(object.pending),
    reaction: asString(object.reaction),
    emoji: normalizeApubEmojiDescriptor(object.emoji),
  };
}

export interface HomePost {
  id: string;
  user_id: string;
  user_name: string;
  display_name: string;
  content: string;
  created_at: string;
  apub: boolean;
  visibility: string | null;
  channel_id: string | null;
  channel_name: string | null;
  remote: boolean;
  avatar_url: string | null;
  parent_id: string | null;
  parent: HomePost | null;
  likes: number;
  liked: boolean;
  my_reaction: string | null;
  reactions: HomeReaction[];
  replies: number;
  reposts: number;
  reposted: boolean;
  reposted_by: string | null;
  entry_id: string | null;
  quote: HomeQuote | null;
  media: HomeMedia[];
  tree_depth: number | null;
  emojis?: Record<string, DisplayEmoji>;
}

export function normalizeHomePost(value: unknown): HomePost | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  if (!id) return null;
  const parentValue = normalizeHomePost(object.parent);
  const rawQuote = parseJsonObject(object.quote);
  const quote: HomeQuote | null = rawQuote
    ? {
        uri: asString(rawQuote.uri) ?? "",
        local: asBoolean(rawQuote.local),
        post: normalizeHomePost(rawQuote.post),
      }
    : null;
  const rawDepth = object.tree_depth;
  const treeDepth =
    typeof rawDepth === "number"
      ? rawDepth
      : typeof rawDepth === "string" && rawDepth.trim() !== ""
        ? Number(rawDepth)
        : null;
  const media: HomeMedia[] = [];
  if (Array.isArray(object.media)) {
    for (const entry of object.media) {
      const item = parseJsonObject(entry);
      const url = asString(item?.url);
      if (!item || !url) continue;
      const width = item.width;
      const height = item.height;
      media.push({
        url,
        name: asString(item.name) ?? "",
        media_type: asString(item.media_type) ?? "",
        width:
          typeof width === "number"
            ? width
            : typeof width === "string" && width.trim() !== ""
              ? Number(width)
              : null,
        height:
          typeof height === "number"
            ? height
            : typeof height === "string" && height.trim() !== ""
              ? Number(height)
              : null,
        blurhash: asString(item.blurhash),
        is_sensitive: asBoolean(item.is_sensitive),
        description: asString(item.description) ?? "",
      });
    }
  }
  const reactions: HomeReaction[] = [];
  if (Array.isArray(object.reactions)) {
    for (const entry of object.reactions) {
      const item = parseJsonObject(entry);
      if (!item) continue;
      const reaction = asString(item.reaction);
      if (!reaction) continue;
      const rawEmoji = parseJsonObject(item.emoji);
      const emoji: DisplayEmoji | null = rawEmoji
        ? {
            image_id: asString(rawEmoji.image_id),
            url: asString(rawEmoji.url) ?? "",
            width: typeof rawEmoji.width === "number" ? rawEmoji.width : null,
            height: typeof rawEmoji.height === "number" ? rawEmoji.height : null,
          }
        : null;
      reactions.push({
        reaction,
        emoji: emoji && emoji.url ? emoji : null,
        count: typeof item.count === "number" ? item.count : Number(asString(item.count) ?? "0") || 0,
        selected: asBoolean(item.selected),
      });
    }
  }
  const emojis: Record<string, DisplayEmoji> = {};
  if (Array.isArray(object.emojis)) {
    for (const entry of object.emojis) {
      const item = parseJsonObject(entry);
      if (!item) continue;
      const name = asString(item.name)?.replace(/^:|:$/g, "");
      const url = asString(item.url);
      if (!name || !url) continue;
      emojis[name] = {
        image_id: asString(item.image_id),
        url,
        width: typeof item.width === "number" ? item.width : null,
        height: typeof item.height === "number" ? item.height : null,
      };
    }
  }
  return {
    id,
    user_id: asString(object.user_id) ?? "",
    user_name: asString(object.user_name) ?? "",
    display_name: asString(object.display_name) ?? "",
    content: asString(object.content) ?? "",
    created_at: asString(object.created_at) ?? "",
    apub: asBoolean(object.apub),
    visibility: asString(object.visibility),
    channel_id: asString(object.channel_id),
    channel_name: asString(object.channel_name),
    remote: asBoolean(object.remote),
    avatar_url: asString(object.avatar_url),
    parent_id: asString(object.parent_id),
    parent: parentValue,
    likes: typeof object.likes === "number" ? object.likes : 0,
    liked: asBoolean(object.liked),
    my_reaction: asString(object.my_reaction),
    reactions,
    replies: typeof object.replies === "number" ? object.replies : 0,
    reposts: typeof object.reposts === "number" ? object.reposts : 0,
    reposted: asBoolean(object.reposted),
    reposted_by: asString(object.reposted_by),
    entry_id: asString(object.entry_id),
    quote,
    media,
    tree_depth: treeDepth !== null && Number.isFinite(treeDepth) ? treeDepth : null,
    emojis: Object.keys(emojis).length > 0 ? emojis : undefined,
  };
}

export type SearchKind = "all" | "messages" | "files" | "notes";

export interface SearchItem {
  id: string;
  kind: string | null;
  channel_id: string;
  channel_name: string;
  is_dm: boolean;
  parent_id: string | null;
  message_id: string | null;
  user_id: string | null;
  author: string | null;
  file_name: string | null;
  title: string | null;
  snippet: string;
  created_at: string;
}

export interface SearchPage {
  items: SearchItem[];
  next_cursor: string | null;
  searched_until: string | null;
}

export function normalizeSearchItem(value: unknown): SearchItem | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const channelId = asString(object.channel_id);
  if (!id || !channelId) return null;
  const authorObject = parseJsonObject(object.author);
  const author =
    asString(object.author) ??
    (authorObject
      ? asString(authorObject.display_name) ?? asString(authorObject.user_name)
      : null);
  return {
    id,
    kind: asString(object.kind),
    channel_id: channelId,
    channel_name: asString(object.channel_name) ?? "",
    is_dm: asBoolean(object.is_dm),
    parent_id: asString(object.parent_id),
    message_id: asString(object.message_id),
    user_id: asString(object.user_id),
    author,
    file_name: asString(object.file_name),
    title: asString(object.title),
    snippet: asString(object.snippet) ?? "",
    created_at: asString(object.created_at) ?? "",
  };
}

export interface ThreadSummary {
  id: string;
  channel_id: string;
  content: string;
  thread_archive_at: string | null;
  reply_count: number;
}

export interface ThreadListPage {
  items: ThreadSummary[];
  next_cursor: string | null;
}

export function normalizeThreadSummary(value: unknown): ThreadSummary | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const channelId = asString(object.channel_id);
  if (!id || !channelId) return null;
  const rawReplyCount = object.reply_count;
  const replyCount =
    typeof rawReplyCount === "number"
      ? rawReplyCount
      : typeof rawReplyCount === "string" && rawReplyCount.trim() !== ""
        ? Number(rawReplyCount)
        : 0;
  return {
    id,
    channel_id: channelId,
    content: asString(object.content) ?? "",
    thread_archive_at: asString(object.thread_archive_at),
    reply_count:
      Number.isFinite(replyCount) && replyCount > 0 ? Math.floor(replyCount) : 0,
  };
}

export function normalizeThreadList(value: unknown): ThreadListPage | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.items)) return null;
  const items: ThreadSummary[] = [];
  for (const entry of object.items) {
    const summary = normalizeThreadSummary(entry);
    if (summary) items.push(summary);
  }
  return {
    items,
    next_cursor: asString(object.next_cursor),
  };
}

export function normalizeNotification(row: Row): NotificationItem | null {
  const id = asString(row.id);
  const userId = asString(row.user_id);
  const channelId = asString(row.channel_id);
  if (!id || !userId || !channelId) return null;
  const display = parseJsonObject(row.display_data) ?? {};
  const messageObject = parseJsonObject(display.message);
  const channelObject = parseJsonObject(display.channel);
  const actorObject = parseJsonObject(display.actor);
  const message: NotificationDisplayMessage | null = messageObject
    ? {
        id: asString(messageObject.id) ?? "",
        user_id: asString(messageObject.user_id) ?? "",
        content: asString(messageObject.content) ?? "",
      }
    : null;
  const channel: Partial<Channel> | undefined = channelObject
    ? {
        id: asString(channelObject.id) ?? undefined,
        channel_name: asString(channelObject.channel_name) ?? undefined,
        is_dm: asBoolean(channelObject.is_dm),
        is_private: asBoolean(channelObject.is_private),
        encrypted: asBoolean(channelObject.encrypted),
      }
    : undefined;
  const actor: MessageDisplayAuthor | undefined = actorObject
    ? {
        id: asString(actorObject.id) ?? undefined,
        user_name: asString(actorObject.user_name) ?? undefined,
        display_name: asString(actorObject.display_name) ?? undefined,
        avatar_url: asString(actorObject.avatar_url),
      }
    : undefined;
  const displayData: NotificationDisplayData = { message, channel, actor };
  if (Array.isArray(display.reactions)) {
    displayData.reactions = display.reactions
      .map((entry) => parseJsonObject(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
      .map((entry) => ({
        id: asString(entry.id) ?? undefined,
        message_id: asString(entry.message_id) ?? undefined,
        user_id: asString(entry.user_id) ?? undefined,
        emoji: asString(entry.emoji) ?? "",
        created_at: asString(entry.created_at) ?? undefined,
      }))
      .filter((reaction) => reaction.emoji !== "");
  }
  return {
    id,
    user_id: userId,
    actor_id: asString(row.actor_id) ?? "",
    channel_id: channelId,
    message_id: asString(row.message_id),
    notification_type: asString(row.notification_type) ?? "other",
    in_app_only: asBoolean(row.in_app_only),
    is_read: asBoolean(row.is_read),
    created_at: asString(row.created_at) ?? "",
    display_data: displayData,
  };
}

export function normalizeReadState(value: unknown): ReadState | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const channelId = asString(object.channel_id);
  if (!channelId) return null;
  return {
    channel_id: channelId,
    has_unread: asBoolean(object.has_unread),
    last_read_at: asString(object.last_read_at),
    unread_count:
      typeof object.unread_count === "number"
        ? object.unread_count
        : typeof object.unread_count === "string" && object.unread_count.trim() !== ""
          ? Number(object.unread_count)
          : null,
    unread_count_truncated: asBoolean(object.unread_count_truncated),
    first_unread_at: asString(object.first_unread_at),
  };
}

export function normalizeMessage(row: Row): Message | null {
  const id = asString(row.id);
  const channelId = asString(row.channel_id);
  const userId = asString(row.user_id);
  if (!id || !channelId || !userId) return null;
  const ciphertext =
    typeof row.ciphertext === "string"
      ? parseJsonObject(row.ciphertext)
      : parseJsonObject(row.ciphertext);
  const epochRaw = row.epoch;
  const epoch =
    typeof epochRaw === "number"
      ? epochRaw
      : typeof epochRaw === "string" && epochRaw.trim() !== ""
        ? Number(epochRaw)
        : null;
  const revisionRaw = row.revision;
  const revision =
    typeof revisionRaw === "number"
      ? revisionRaw
      : typeof revisionRaw === "string" && revisionRaw.trim() !== ""
        ? Number(revisionRaw)
        : 0;
  let forwardedRaw = row.forwarded_message_ids;
  if (typeof forwardedRaw === "string") {
    try {
      forwardedRaw = JSON.parse(forwardedRaw);
    } catch {
      forwardedRaw = [];
    }
  }
  const forwarded = Array.isArray(forwardedRaw)
    ? forwardedRaw.filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  return {
    id,
    user_id: userId,
    channel_id: channelId,
    content: asString(row.content) ?? "",
    card: asString(row.card),
    components: asString(row.components),
    app_blocks: asString(row.app_blocks),
    created_at: asString(row.created_at) ?? "",
    updated_at: asString(row.updated_at),
    deleted_at: asString(row.deleted_at),
    parent_id: asString(row.parent_id),
    message_kind: asString(row.message_kind),
    ciphertext,
    epoch: epoch !== null && Number.isFinite(epoch) ? epoch : null,
    revision: Number.isFinite(revision) ? revision : 0,
    forwarded_message_ids: forwarded,
    display_data: normalizeDisplayData(row.display_data),
  };
}

export function parseOneToOneDmIds(channelName: string): [string, string] | null {
  if (channelName.startsWith("dm:group:")) return null;
  const match = /^e?dm:([^:]+):([^:]+)$/.exec(channelName);
  return match ? [match[1], match[2]] : null;
}

export function isGroupDm(channelName: string): boolean {
  return channelName.startsWith("dm:group:");
}

export function isDmName(channelName: string): boolean {
  return channelName.startsWith("dm:") || channelName.startsWith("edm:");
}

export function displayNameOf(user: User | null | undefined): string {
  if (!user) return "";
  return user.display_name.trim() || user.user_name || user.id;
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseTimestamp(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let normalized = trimmed;
  if (trimmed.includes(" ") && !trimmed.includes("T")) {
    normalized = trimmed.replace(" ", "T");
  } else if (trimmed.includes("T") && !/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(trimmed)) {
    normalized = `${trimmed}Z`;
  }
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatTimestamp(value: string, now = new Date()): string {
  const date = parseTimestamp(value);
  if (!date) return "";
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
