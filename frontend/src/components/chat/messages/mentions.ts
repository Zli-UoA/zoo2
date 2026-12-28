import type { UserRow } from "../../../lib/electric/types";
import type { NotificationMentions } from "../../../lib/e2ee/channelSend";
import { insertSuggestion } from "./composerSuggestions";

// Keep boundaries and username characters aligned with backend/domains/notify/src/notifications.rs.
export const MENTION_PATTERN = /(^|[\s([{<（「『"'。、])(@[a-zA-Z0-9._-]+)/g;
export const WARM_MARK = "🔕";
const mentionSuffix = new RegExp(`^[a-zA-Z0-9._-]*${WARM_MARK}?`, "u");

export function mentionQuery(value: string, caret: number) {
  const match = /(?:^|[\s([{<（「『"'。、])@([\p{L}\p{M}\p{N}._-]*)$/u.exec(value.slice(0, caret));
  return match
    ? { start: caret - match[1]!.length - 1, end: caret, query: match[1]!.normalize("NFKC") }
    : null;
}

export interface MentionOption {
  name: string;
  label: string;
  warm?: boolean;
  /** ユーザーの候補だけ持つ。zoobot のような標準 App の Bot は同梱アイコンの相対パスが入る。 */
  avatar_url?: string | null;
  is_bot?: boolean;
}
export function mentionOptions(
  users: UserRow[],
  memberIds: ReadonlySet<string>,
  query: string,
): MentionOption[] {
  const search = query.normalize("NFKC").toLowerCase();
  return [
    { name: "channel", label: "@channel" },
    { name: "here", label: "@here" },
    ...users
      .filter(
        (user) =>
          memberIds.has(user.id) &&
          // Slack から取り込んだ未連携のプレースホルダなど、無効化済みのユーザーは選ばせない
          !user.is_deactivated &&
          /^[a-zA-Z0-9._-]+$/.test(user.user_name) &&
          !["channel", "here"].includes(user.user_name.toLowerCase()),
      )
      .map((user) => ({
        name: user.user_name,
        label: user.display_name || user.user_name,
        avatar_url: user.avatar_url,
        is_bot: !!user.is_bot,
      })),
  ]
    .filter(
      (option) =>
        option.name.normalize("NFKC").toLowerCase().includes(search) ||
        option.label.normalize("NFKC").toLowerCase().includes(search),
    )
    .slice(0, 8)
    .flatMap((option) =>
      "is_bot" in option && !option.is_bot ? [option, { ...option, warm: true }] : [option],
    );
}

export function insertMention(
  value: string,
  range: { start: number; end: number },
  name: string,
  warm = false,
) {
  return insertSuggestion(value, range, `@${name}${warm ? WARM_MARK : ""}`, mentionSuffix);
}

/** 候補一覧を持たないホーム・転送欄では、カーソルの直前の個人宛てに印を付ける。 */
export function warmMentionAtCaret(value: string, caret: number) {
  if (caret < 0 || caret > value.length) return null;
  const end = value.slice(0, caret).trimEnd().length;
  const range = mentionQuery(value, end);
  if (
    !range ||
    !/^[a-zA-Z0-9._-]+$/.test(value.slice(range.start + 1, end)) ||
    /^(channel|here)?\.*$/i.test(range.query) ||
    /^[a-zA-Z0-9._@-]/.test(value.slice(end)) ||
    value.startsWith(WARM_MARK, end)
  )
    return null;
  return {
    value: value.slice(0, end) + WARM_MARK + value.slice(end),
    caret: caret + WARM_MARK.length,
  };
}

const MENTION_PUNCTUATION = /[.,!?:;。、！？]+$/u;

/**
 * 暗号化チャンネルの送信に付ける平文の `mentions`（docs/e2ee.md の「メッセージ」）。サーバーは本文を
 * 読めないので、平文チャンネルでサーバーが本文から作るのと同じ規則（`backend/domains/notify/src/notifications.rs` の
 * `extract_mentions`）で、送信側が作る。ユーザー名は、語のまま、なければ末尾の句読点を外して引く。
 */
export function encryptedMentions(
  content: string,
  users: readonly Pick<UserRow, "id" | "user_name">[],
): NotificationMentions {
  const byName = new Map(users.map((user) => [user.user_name, user.id]));
  const userIds = new Set<string>();
  const ordinary = new Set<string>();
  let channel = false;
  let here = false;
  for (const match of content.matchAll(MENTION_PATTERN)) {
    const raw = match[2]!.slice(1);
    const trimmed = raw.replace(MENTION_PUNCTUATION, "");
    if (trimmed.toLowerCase() === "channel") channel = true;
    else if (trimmed.toLowerCase() === "here") here = true;
    else {
      const id = byName.get(raw) ?? byName.get(trimmed);
      if (id) {
        userIds.add(id);
        if (!content.startsWith(WARM_MARK, match.index + match[0].length)) ordinary.add(id);
      }
    }
  }
  const user_ids = [...userIds].sort();
  const warm = channel || here ? [] : user_ids.filter((id) => !ordinary.has(id));
  return { user_ids, channel, here, ...(warm.length ? { warm_user_ids: warm } : {}) };
}

/**
 * 暗号化メッセージで、メンションとして表示してよい `@name`。復号した `mentions` から作る
 * （{@link decryptedMentionAllowlist}）。本文に `@name` があっても、ここにないものはメンションとして
 * 表示しない（docs/e2ee.md の「Megolm の平文」と「機能ごとの扱い」のメンション通知）。
 */
export interface MentionAllowlist {
  /** メンションしたユーザーのユーザー名。 */
  userNames: ReadonlySet<string>;
  channel: boolean;
  here: boolean;
}

/**
 * 復号した `mentions` を、本文の `@name` と突き合わせられる形にする。`userNames` はユーザー ID から
 * ユーザー名を引く表で、引けない ID（ユーザー一覧にまだない、削除された）は表示に使わない。
 */
export function decryptedMentionAllowlist(
  mentions: { user_ids: readonly string[]; channel: boolean; here: boolean },
  userNames: ReadonlyMap<string, string>,
): MentionAllowlist {
  const names = new Set<string>();
  for (const id of mentions.user_ids) {
    const name = userNames.get(id);
    if (name) names.add(name);
  }
  return { userNames: names, channel: mentions.channel, here: mentions.here };
}

/**
 * 本文の `@name`（先頭の `@` を含む）が、`allowlist` のメンションに当たるか。送信側の
 * {@link encryptedMentions} と同じく、`@channel` と `@here` は大文字と小文字を区別せず、ユーザー名は
 * 語のまま、なければ末尾の句読点を外して引く。
 */
export function isAllowedMention(token: string, allowlist: MentionAllowlist): boolean {
  const raw = token.startsWith("@") ? token.slice(1) : token;
  const trimmed = raw.replace(MENTION_PUNCTUATION, "");
  const lower = trimmed.toLowerCase();
  if (lower === "channel") return allowlist.channel;
  if (lower === "here") return allowlist.here;
  return allowlist.userNames.has(raw) || allowlist.userNames.has(trimmed);
}
