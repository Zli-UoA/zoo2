import type { UserRow } from "../../../lib/electric/types";
import type { NotificationMentions } from "../../../lib/e2ee/channelSend";
import { insertSuggestion } from "./composerSuggestions";

// Keep boundaries and username characters aligned with backend/domains/notify/src/notifications.rs.
const MENTION_BOUNDARY = String.raw`(?:^|[\s([{<（「『"'。、]|(?:\*\*|~~|<(?:b|i|s|small|center)>)(?=@@))`;
const MENTION_PATTERN = new RegExp(`(${MENTION_BOUNDARY})(@@?[a-zA-Z0-9._-]+)`, "g");
const MENTION_QUERY = new RegExp(String.raw`${MENTION_BOUNDARY}(@@?)([\p{L}\p{M}\p{N}._-]*)$`, "u");

// MFM の URL と同じく、対応する括弧だけを含める。閉じ括弧の先読みは 1,024 文字まで。
export function mfmUrlEnd(content: string, afterScheme: number) {
  let end = afterScheme;
  const stack: string[] = [];
  for (let i = end; i < content.length && i - end <= 1024; i++) {
    const ch = content[i]!;
    if (ch === "(" || ch === "[") stack.push(ch === "(" ? ")" : "]");
    else if (ch === ")" || ch === "]") {
      if (stack.pop() !== ch) break;
    } else if (!/[a-zA-Z0-9._,/:%#@$&?!~=+-]/.test(ch)) break;
    if (stack.length === 0) end = i + 1;
  }
  return end;
}

function* mentionUrls(content: string) {
  const scheme = /https?:\/\//gi;
  for (let match = scheme.exec(content); match; match = scheme.exec(content)) {
    const end = mfmUrlEnd(content, scheme.lastIndex);
    scheme.lastIndex = end;
    yield { start: match.index, end };
  }
}

function mentionUrlCheck(content: string) {
  const urls = mentionUrls(content);
  let url = urls.next().value;
  return (start: number) => {
    while (url && url.end <= start) url = urls.next().value;
    return url && url.start <= start;
  };
}

export function mentionQuery(value: string, caret: number) {
  const match = MENTION_QUERY.exec(value.slice(0, caret));
  // @@ の途中や連合先の名前を、別の通常メンションに分割しない。
  if (!match || /^[a-zA-Z0-9._０-９Ａ-Ｚａ-ｚ＿－．-]*[@＠]/u.test(value.slice(caret))) return null;
  const start = caret - match[1]!.length - match[2]!.length;
  if (match[1] === "@@" && mentionUrlCheck(value)(start)) return null;
  return {
    start,
    end: caret,
    warm: match[1] === "@@",
    query: match[2]!.normalize("NFKC"),
  };
}

export interface MentionOption {
  name: string;
  label: string;
  /** ユーザーの候補だけ持つ。zoobot のような標準 App の Bot は同梱アイコンの相対パスが入る。 */
  avatar_url?: string | null;
  is_bot?: boolean;
}
export function mentionOptions(
  users: UserRow[],
  memberIds: ReadonlySet<string>,
  query: string,
  warm = false,
): MentionOption[] {
  const search = query.normalize("NFKC").toLowerCase();
  return [
    ...(warm
      ? []
      : [
          { name: "channel", label: "@channel" },
          { name: "here", label: "@here" },
        ]),
    ...users
      .filter(
        (user) =>
          memberIds.has(user.id) &&
          (!warm || !user.is_bot) &&
          // Slack から取り込んだ未連携のプレースホルダなど、無効化済みのユーザーは選ばせない
          !user.is_deactivated &&
          /^[a-zA-Z0-9._-]+$/.test(user.user_name) &&
          !/^(channel|here)\.*$/i.test(user.user_name),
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
    .slice(0, 8);
}

export function insertMention(
  value: string,
  range: { start: number; end: number; warm: boolean },
  name: string,
) {
  // 名前の途中のドットも置換する。末尾の句点は補完後の空白の後ろに残す。
  return insertSuggestion(
    value,
    range,
    (range.warm ? "@@" : "@") + name,
    /^[a-zA-Z0-9._０-９Ａ-Ｚａ-ｚ＿－．-]*[a-zA-Z0-9_０-９Ａ-Ｚａ-ｚ＿－-]/u,
  );
}

const MENTION_PUNCTUATION = /[.,!?:;。、！？]+$/u;

/** 表示と暗号化送信で同じ宛先を使う。全角英数字や連合先が続くときは途中で切らない。 */
export function* mentionTokens(content: string) {
  const inUrl = mentionUrlCheck(content);
  for (const match of content.matchAll(MENTION_PATTERN)) {
    const start = match.index + match[1]!.length;
    const token = match[2]!;
    const warm = token.startsWith("@@");
    const raw = token.slice(warm ? 2 : 1);
    const trimmed = raw.replace(MENTION_PUNCTUATION, "");
    if (
      warm &&
      (inUrl(start) ||
        /^(channel|here)$/i.test(trimmed) ||
        /[@＠０-９Ａ-Ｚａ-ｚ＿－．]/u.test(content[match.index + match[0].length] ?? ""))
    )
      continue;
    yield { start, token, raw, trimmed, warm };
  }
}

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
  for (const { raw, trimmed, warm } of mentionTokens(content)) {
    if (trimmed.toLowerCase() === "channel") channel = true;
    else if (trimmed.toLowerCase() === "here") here = true;
    else {
      const id = byName.get(raw) ?? byName.get(trimmed);
      if (id) {
        userIds.add(id);
        if (!warm) ordinary.add(id);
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
export function isAllowedMention(
  token: string,
  allowlist: MentionAllowlist,
  hasExactName?: (name: string) => boolean,
): boolean {
  const raw = token.replace(/^@@?/, "");
  const trimmed = raw.replace(MENTION_PUNCTUATION, "");
  const lower = trimmed.toLowerCase();
  if (lower === "channel") return !token.startsWith("@@") && allowlist.channel;
  if (lower === "here") return !token.startsWith("@@") && allowlist.here;
  return (
    allowlist.userNames.has(raw) ||
    (raw !== trimmed && !hasExactName?.(raw) && allowlist.userNames.has(trimmed))
  );
}
