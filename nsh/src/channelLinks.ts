import type { Channel, Message } from "./types";

/** A target of a same-origin `/channels/<id>` link. */
export interface ChannelLinkTarget {
  channelId: string;
  messageId: string | null;
  threadId: string | null;
}

export interface ChannelLinkEntry {
  url: string;
  target: ChannelLinkTarget;
}

export interface ChannelLinkPlan {
  embedded: ChannelLinkEntry[];
  bare: ChannelLinkEntry[];
  all: ChannelLinkEntry[];
  fetch: ChannelLinkTarget[];
}

/** リンク先の取得を始めてから、これだけたっても終わらないときは読み込めなかったものとする。 */
export const LINK_LOAD_TIMEOUT_MS = 10_000;

export const EMPTY_CHANNEL_LINK_PLAN: ChannelLinkPlan = {
  embedded: [],
  bare: [],
  all: [],
  fetch: [],
};

function cleanString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** チャンネルノートの URL か。ノートの ID を Summaly に送らず、カードも出さない。 */
export function isChannelNotesLink(href: string): boolean {
  try {
    const url = new URL(href);
    return url.searchParams.has("notes") || url.searchParams.has("note");
  } catch {
    return false;
  }
}

export function parseChannelLinkTargetJson(raw: string | null): ChannelLinkTarget | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const channelId = cleanString(object.channelId);
    if (!channelId) return null;
    return {
      channelId,
      messageId: cleanString(object.messageId),
      threadId: cleanString(object.threadId),
    };
  } catch {
    return null;
  }
}

export function parseChannelLinkPlanJson(raw: string): ChannelLinkPlan {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return EMPTY_CHANNEL_LINK_PLAN;
    }
    const object = value as Record<string, unknown>;
    const entries = (input: unknown): ChannelLinkEntry[] => {
      if (!Array.isArray(input)) return [];
      const output: ChannelLinkEntry[] = [];
      for (const entry of input) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        const url = cleanString(item.url);
        const channelId = cleanString(item.channelId);
        if (!url || !channelId) continue;
        output.push({
          url,
          target: {
            channelId,
            messageId: cleanString(item.messageId),
            threadId: cleanString(item.threadId),
          },
        });
      }
      return output;
    };
    const targets = (input: unknown): ChannelLinkTarget[] => {
      if (!Array.isArray(input)) return [];
      const output: ChannelLinkTarget[] = [];
      for (const entry of input) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        const channelId = cleanString(item.channelId);
        if (!channelId) continue;
        output.push({
          channelId,
          messageId: cleanString(item.messageId),
          threadId: cleanString(item.threadId),
        });
      }
      return output;
    };
    return {
      embedded: entries(object.embedded),
      bare: entries(object.bare),
      all: entries(object.all),
      fetch: targets(object.fetch),
    };
  } catch {
    return EMPTY_CHANNEL_LINK_PLAN;
  }
}

export function linkedMessageId(target: ChannelLinkTarget): string | null {
  return target.messageId ?? target.threadId;
}

export function channelLinkKey(channelId: string, messageId: string): string {
  return `${channelId}\u0000${messageId}`;
}

export function channelLabelText(
  channel: Pick<Channel, "channel_name" | "is_dm">,
  directMessageLabel: string,
): string {
  return channel.is_dm ? directMessageLabel : `#${channel.channel_name}`;
}

function parseComponentDocument(value: unknown): { flags: number } | null {
  if (typeof value === "string") {
    if (!value.trim()) return null;
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.components) || raw.components.length > 500) return null;
  const valid = raw.components.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const type = (entry as Record<string, unknown>).type;
    return (
      (typeof type === "number" && Number.isInteger(type)) ||
      (typeof type === "string" && type.trim() !== "")
    );
  });
  if (!valid) return null;
  return { flags: typeof raw.flags === "number" ? raw.flags : 0 };
}

function validMessageCard(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const card = value as Record<string, unknown>;
  if (typeof card.title !== "string" || card.title.trim() === "" || card.title.length > 2000) {
    return false;
  }
  for (const key of ["description", "url", "source", "context", "author", "badge"]) {
    if (card[key] !== undefined && typeof card[key] !== "string") return false;
  }
  if (card.fields !== undefined) {
    if (!Array.isArray(card.fields) || card.fields.length > 10) return false;
    for (const field of card.fields) {
      if (!field || typeof field !== "object" || Array.isArray(field)) return false;
      const item = field as Record<string, unknown>;
      if (typeof item.title !== "string" || item.title.length > 100) return false;
      if (typeof item.value !== "string" || item.value.length > 4000) return false;
      if (item.url !== undefined && typeof item.url !== "string") return false;
      if (item.short !== undefined && typeof item.short !== "boolean") return false;
      if (item.code !== undefined && typeof item.code !== "boolean") return false;
    }
  }
  return true;
}

function hasMessageCards(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if ("cards" in parsed) {
      const cards = (parsed as { cards?: unknown }).cards;
      return (
        Array.isArray(cards) &&
        cards.length > 0 &&
        cards.length <= 101 &&
        cards.every(validMessageCard)
      );
    }
    return validMessageCard(parsed);
  } catch {
    return false;
  }
}

function hasCardBlocks(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      Array.isArray(parsed) &&
      parsed.length <= 50 &&
      parsed.some((block) => {
        if (!block || typeof block !== "object" || Array.isArray(block)) return false;
        const item = block as Record<string, unknown>;
        return item.type === "card" && validMessageCard(item.card);
      })
    );
  } catch {
    return false;
  }
}

/** Whether a message draws components or cards instead of its plain content. */
export function replacesContent(
  message: Pick<Message, "card" | "components" | "app_blocks">,
): boolean {
  const doc = parseComponentDocument(message.components);
  if (doc) return (doc.flags & 0x8000) !== 0;
  if (hasCardBlocks(message.app_blocks)) return true;
  return hasMessageCards(message.card);
}

export type LinkedMessageKind = "text" | "encrypted" | "app";

export interface LinkedMessageView {
  id: string;
  parentId: string | null;
  authorName: string;
  avatarUrl: string | null;
  isBot: boolean;
  createdAt: string;
  kind: LinkedMessageKind;
  excerpt: string;
  attachmentCount: number;
  forwarded: boolean;
}

export function linkedMessageView(
  message: Message,
  encryptedChannel: boolean,
  authorName: string,
  avatarUrl: string | null,
  isBot: boolean,
  excerpt: (content: string) => string,
): LinkedMessageView {
  const kind: LinkedMessageKind =
    encryptedChannel || message.ciphertext !== null
      ? "encrypted"
      : replacesContent(message)
        ? "app"
        : "text";
  return {
    id: message.id,
    parentId: message.parent_id,
    authorName,
    avatarUrl,
    isBot,
    createdAt: message.created_at,
    kind,
    excerpt: kind === "text" ? excerpt(message.content) : "",
    attachmentCount: message.display_data.attachments?.length ?? 0,
    forwarded: kind !== "encrypted" && message.forwarded_message_ids.length > 0,
  };
}

export type LinkedMessageLoad =
  | { status: "loading" }
  | { status: "found"; message: LinkedMessageView }
  | { status: "missing" }
  | { status: "failed" };

export type ChannelLinkInfo =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "unavailable"; subject: "channel" | "message" }
  | { status: "channel"; channel: Channel; encrypted: boolean }
  | {
      status: "message";
      channel: Channel;
      encrypted: boolean;
      message: LinkedMessageView;
    };
