import type { TFunction } from "i18next";
import type { ChannelRow, ChannelUserRow, UserRow } from "../../lib/electric/types";
import { DEFAULT_LOCALE, INTL_LOCALES, type Locale } from "../../lib/i18n/locale";
import { userLabel } from "./memberCandidates";

export const DM_MAX_MEMBERS = 10;
export const DM_MAX_TARGETS = DM_MAX_MEMBERS - 1;
export const DM_VISIBLE_NAMES = 3;
export const DM_SYNC_TIMEOUT_MS = 8000;
const DM_SYNC_POLL_MS = 100;

const GROUP_DM_PREFIX = "dm:group:";

export function isGroupDm(channelName: string): boolean {
  return channelName.startsWith(GROUP_DM_PREFIX);
}

/**
 * 指定した相手（自分自身を含む）との既存の平文 1 対 1 DM があり、暗号化 DM がまだないか。
 * 新規 DM 画面で暗号化を選んだとき、既存 DM の暗号化切替を確認する判定に使う。
 */
export function hasExistingPlainOneToOneDm(
  channels: readonly Pick<ChannelRow, "channel_name" | "is_dm" | "encrypted" | "deleted_at">[],
  currentUserId: string | null,
  targetUserId: string,
): boolean {
  if (!currentUserId) {
    return false;
  }
  const [userA, userB] =
    currentUserId < targetUserId ? [currentUserId, targetUserId] : [targetUserId, currentUserId];
  const plainName = `dm:${userA}:${userB}`;
  const encName = `edm:${userA}:${userB}`;
  let hasPlain = false;
  for (const channel of channels) {
    if (!channel.is_dm || channel.deleted_at != null) {
      continue;
    }
    if (
      channel.channel_name === encName ||
      (channel.channel_name === plainName && channel.encrypted === true)
    ) {
      return false;
    }
    if (channel.channel_name === plainName && !channel.encrypted) {
      hasPlain = true;
    }
  }
  return hasPlain;
}

/** 自分自身との DM（メモ用）。名前は `dm:<自分>:<自分>`（暗号化は `edm:`）。docs/self-dm.md */
export function isSelfDm(channelName: string, currentUserId: string | null): boolean {
  if (!currentUserId) {
    return false;
  }
  const ids = parseOneToOneDmIds(channelName);
  return ids !== null && ids[0] === currentUserId && ids[1] === currentUserId;
}

export type DmUser = Pick<UserRow, "id" | "display_name" | "user_name" | "avatar_url">;

/**
 * 共有ユーザーの Shape に本人がいないとき（所属が 0 件の利用者など）は、`/api/users/me` のプロフィールで補う。
 * セルフ DM の名前とアバターが、本人の情報を引けるようにするため。
 */
export function withCurrentUser<T extends DmUser>(
  users: readonly T[],
  me: DmUser | null,
): readonly DmUser[] {
  return me && !users.some((user) => user.id === me.id) ? [...users, me] : users;
}

/** DM の行のアバターに使うユーザー。1 対 1 は相手、セルフ DM は本人。グループは持たない。 */
export function dmAvatarPeerId(
  channelName: string,
  currentUserId: string | null,
): string | undefined {
  const ids = parseOneToOneDmIds(channelName);
  if (!currentUserId || !ids?.includes(currentUserId)) {
    return undefined;
  }
  return ids.find((id) => id !== currentUserId) ?? currentUserId;
}

export function parseOneToOneDmIds(channelName: string): [string, string] | null {
  if (isGroupDm(channelName)) {
    return null;
  }
  // 暗号化 DM は edm: の名前（docs/e2ee.md）。どちらも 1 対 1 の DM として扱う。
  const match = /^e?dm:([^:]+):([^:]+)$/.exec(channelName);
  if (!match) {
    return null;
  }
  return [match[1], match[2]];
}

export interface DmDisplayNameInput {
  channelName: string;
  members: readonly Pick<ChannelUserRow, "user_id">[];
  users: readonly Pick<UserRow, "id" | "display_name" | "user_name">[];
  embeddedUsers?: readonly Pick<UserRow, "id" | "display_name" | "user_name">[];
  currentUserId: string | null;
  locale?: Locale;
  maxNames?: number;
}

export interface DmDisplayName {
  names: string[];
  remaining: number;
  /** 自分自身との DM。`names` は自分の名前 1 つ（または空）で、表示では「（自分）」を付ける。 */
  self?: boolean;
}

export function resolveDmDisplayName({
  channelName,
  members,
  users,
  embeddedUsers = [],
  currentUserId,
  locale = DEFAULT_LOCALE,
  maxNames = DM_VISIBLE_NAMES,
}: DmDisplayNameInput): DmDisplayName {
  const labels = new Map(users.map((user) => [user.id, userLabel(user)]));
  for (const user of embeddedUsers) {
    labels.set(user.id, userLabel(user));
  }
  if (isSelfDm(channelName, currentUserId)) {
    const label = currentUserId ? labels.get(currentUserId) : undefined;
    return { names: label ? [label] : [], remaining: 0, self: true };
  }
  const oneToOneIds = parseOneToOneDmIds(channelName);
  const participantIds = oneToOneIds ?? members.map((member) => member.user_id);
  const otherIds = currentUserId
    ? participantIds.filter((userId) => userId !== currentUserId)
    : participantIds;
  const collator = new Intl.Collator(INTL_LOCALES[locale]);
  const names = otherIds
    .map((userId) => labels.get(userId))
    .filter((label): label is string => Boolean(label))
    .sort((a, b) => collator.compare(a, b));
  const limit = Math.max(1, maxNames);
  return {
    names: names.slice(0, limit),
    remaining: Math.max(0, names.length - limit),
  };
}

/** Shared label for the sidebar, conversation header and notifications. */
export function formatDmDisplayName(resolved: DmDisplayName, t: TFunction): string {
  if (resolved.self) {
    return resolved.names[0] ? t("dms.selfName", { name: resolved.names[0] }) : t("dms.selfNotes");
  }
  const names = resolved.names.join(", ") || t("dms.untitled");
  return resolved.remaining > 0
    ? `${names} ${t("dms.moreNames", { count: resolved.remaining })}`
    : names;
}

type DmCandidateUser = Pick<
  UserRow,
  "id" | "display_name" | "user_name" | "is_bot" | "is_deactivated" | "bot_dm_enabled"
>;

export interface DmCandidateFilter<T extends DmCandidateUser> {
  users: T[];
  currentUserId: string | null;
  selectedIds: Iterable<string>;
  query: string;
  /** 暗号化 DM を作るとき。暗号化 DM には Bot を入れない（docs/e2ee.md、#358）。 */
  encrypted?: boolean;
}

/**
 * 新規 DM の宛先にできるか。無効化済みの利用者は除く。Bot は、承認済みで DM を受け付ける App の Bot
 * （`bot_dm_enabled`。`POST /api/dms` の判定と同じ条件をトリガーが入れる）だけを、暗号化しない DM で選べる。
 */
export function canStartDmWith(
  user: Pick<UserRow, "is_bot" | "is_deactivated" | "bot_dm_enabled">,
  encrypted = false,
): boolean {
  if (user.is_deactivated) {
    return false;
  }
  return !user.is_bot || (!encrypted && user.bot_dm_enabled === true);
}

export function filterDmCandidates<T extends DmCandidateUser>({
  users,
  currentUserId,
  selectedIds,
  query,
  encrypted = false,
}: DmCandidateFilter<T>): T[] {
  const selected = new Set(selectedIds);
  // 自分自身（メモ用の DM）は、ほかの人と組み合わせられない。自分を選んだら、ほかの候補は出さない。
  if (currentUserId !== null && selected.has(currentUserId)) {
    return [];
  }
  const needle = query.trim().toLowerCase();
  return users
    .filter((user) => canStartDmWith(user, encrypted))
    .filter((user) => !selected.has(user.id) && (user.id !== currentUserId || selected.size === 0))
    .filter((user) => {
      if (!needle) {
        return true;
      }
      return (
        userLabel(user).toLowerCase().includes(needle) ||
        user.user_name.toLowerCase().includes(needle)
      );
    });
}

export interface DmAvailabilitySource {
  channels: { has: (channelId: string) => boolean };
  channelUsers: { has: (key: string) => boolean };
}

export interface DmAvailabilityOptions {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * DM 作成後に、チャンネル本体と現在ユーザーの参加行がコレクションへ
 * 反映されるまで待つ。Shape の反映が遅い場合に、行のない会話へ遷移して
 * 「見つかりません」になるのを防ぐ。
 */
export async function waitForDmAvailability(
  source: DmAvailabilitySource,
  channelId: string,
  userId: string,
  options: DmAvailabilityOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DM_SYNC_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DM_SYNC_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  while (true) {
    if (source.channels.has(channelId) && source.channelUsers.has(`${userId}:${channelId}`)) {
      return true;
    }
    if (now() >= deadline) {
      return false;
    }
    await sleep(pollMs);
  }
}

/**
 * DM の表示名（channel_id → 表示名）をまとめて作る。サイドバーの DM 一覧と
 * ピン留めの一覧で同じ名前を使う。
 */
export function buildDmLabels({
  channels,
  memberships,
  users,
  currentUserId,
  locale,
  t,
}: {
  channels: readonly Pick<ChannelRow, "id" | "channel_name">[];
  memberships: readonly Pick<ChannelUserRow, "user_id" | "channel_id">[];
  users: readonly Pick<UserRow, "id" | "display_name" | "user_name">[];
  currentUserId: string | null;
  locale?: Locale;
  t: TFunction;
}): Map<string, string> {
  const membersByChannel = new Map<string, Pick<ChannelUserRow, "user_id">[]>();
  for (const membership of memberships) {
    const rows = membersByChannel.get(membership.channel_id);
    if (rows) {
      rows.push(membership);
    } else {
      membersByChannel.set(membership.channel_id, [membership]);
    }
  }
  const labels = new Map<string, string>();
  for (const channel of channels) {
    const resolved = resolveDmDisplayName({
      channelName: channel.channel_name,
      members: membersByChannel.get(channel.id) ?? [],
      users,
      currentUserId,
      locale,
    });
    labels.set(channel.id, formatDmDisplayName(resolved, t));
  }
  return labels;
}
