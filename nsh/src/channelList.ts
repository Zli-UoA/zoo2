import type { ThemeTopic } from "./admin";
import type { Channel, ReadState } from "./types";

/** サイドバーのチャンネル一覧の表示切り替え。 */
export type ChannelListFilter = "all" | "unread" | "threads";

/** テーマトピックのフォルダと、フォルダに入らないチャンネルの並び。 */
export type ThemeTopicEntry<T> =
  | { channel: T }
  | { topic: ThemeTopic; channels: T[] };

/**
 * channel_id ごとのメンバー数。参加情報のキーは `${channelId}:${userId}`。
 * 壊れたキー（区切りがない・ID が空）は数えない。
 */
export function channelMemberCounts(
  memberships: Readonly<Record<string, true>>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of Object.keys(memberships)) {
    if (memberships[key] !== true) continue;
    const separator = key.lastIndexOf(":");
    if (separator <= 0 || separator === key.length - 1) continue;
    const channelId = key.slice(0, separator);
    counts[channelId] = (counts[channelId] ?? 0) + 1;
  }
  return counts;
}

/** アーカイブ・削除されていないチャンネル。 */
export function isActiveChannel(channel: Channel): boolean {
  return !channel.deleted_at && !channel.archive_at;
}

/** サイドバーに出す、参加中でアーカイブ・削除されていないチャンネル。 */
export function joinedChannelsForSidebar(
  channels: readonly Channel[],
  memberships: Readonly<Record<string, true>>,
  currentUserId: string | null,
): Channel[] {
  if (!currentUserId) return [];
  return channels.filter(
    (channel) =>
      isActiveChannel(channel) &&
      (channel.is_dm || memberships[`${channel.id}:${currentUserId}`] === true),
  );
}

/** チャンネルが未読か（既読状態の has_unread を見る）。 */
export function isChannelUnread(
  readStates: Readonly<Record<string, ReadState>>,
  channelId: string,
): boolean {
  return readStates[channelId]?.has_unread === true;
}

/**
 * テーマトピックのプレフィックスでチャンネルをフォルダにまとめる。
 * 複数のプレフィックスに一致するときは最も長いものを使う。
 * チャンネルの並びは入力の順を保ち、フォルダは最初に一致した位置に置く。
 */
export function themeTopicFolders<T extends { channel_name: string }>(
  channels: readonly T[],
  topics: readonly ThemeTopic[],
): ThemeTopicEntry<T>[] {
  const longestFirst = [...topics]
    .filter((topic) => topic.prefix !== "")
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const folders = new Map<string, T[]>();
  const entries: ThemeTopicEntry<T>[] = [];
  for (const channel of channels) {
    const topic = longestFirst.find(({ prefix }) => channel.channel_name.startsWith(prefix));
    if (!topic) {
      entries.push({ channel });
      continue;
    }
    let children = folders.get(topic.prefix);
    if (!children) {
      children = [];
      folders.set(topic.prefix, children);
      entries.push({ topic, channels: children });
    }
    children.push(channel);
  }
  return entries;
}

export interface ChannelSectionsInput {
  channels: readonly Channel[];
  memberships: Readonly<Record<string, true>>;
  currentUserId: string | null;
  pinnedChannels: Readonly<Record<string, number>>;
  readStates: Readonly<Record<string, ReadState>>;
  themeTopics: readonly ThemeTopic[];
  /** 未読だけを残すフィルタ。未指定はすべて表示する。 */
  filter?: "all" | "unread";
  /** DM の並び替えに使う表示名。未指定は channel_name。 */
  titleOf?: (channel: Channel) => string;
}

export interface ChannelSections {
  /** ピン留めされた参加中チャンネル（ピンの位置順）。 */
  pinned: Channel[];
  /** ピン留めしていない通常チャンネル。テーマトピックのフォルダを含む。 */
  entries: ThemeTopicEntry<Channel>[];
  /** ピン留めしていない DM。 */
  dms: Channel[];
  /** フィルタ前の参加中チャンネル数（空状態の判定に使う）。 */
  totalJoined: number;
}

function compareByName(a: Channel, b: Channel): number {
  return a.channel_name.localeCompare(b.channel_name) || a.id.localeCompare(b.id);
}

/**
 * 参加中チャンネルを Pinned / Channels（テーマトピックのフォルダ）/ DMs に分ける。
 * ピン留めは通常・DM の一覧から除き、Pinned にだけ出す。
 * アーカイブ・削除済みは出さない。
 */
export function buildChannelSections(input: ChannelSectionsInput): ChannelSections {
  const filter = input.filter ?? "all";
  const titleOf =
    input.titleOf ?? ((channel: Channel) => channel.channel_name);
  const joined = joinedChannelsForSidebar(
    input.channels,
    input.memberships,
    input.currentUserId,
  );
  const visible =
    filter === "unread"
      ? joined.filter((channel) => isChannelUnread(input.readStates, channel.id))
      : joined;
  const isPinned = (channel: Channel) => input.pinnedChannels[channel.id] !== undefined;
  const pinned = visible.filter(isPinned).sort((a, b) => {
    const pa = input.pinnedChannels[a.id];
    const pb = input.pinnedChannels[b.id];
    if (pa !== pb) return pa - pb;
    return compareByName(a, b);
  });
  const remaining = visible.filter((channel) => !isPinned(channel));
  const regular = remaining.filter((channel) => !channel.is_dm).sort(compareByName);
  const dms = remaining
    .filter((channel) => channel.is_dm)
    .sort(
      (a, b) =>
        titleOf(a).localeCompare(titleOf(b)) || compareByName(a, b),
    );
  return {
    pinned,
    entries: themeTopicFolders(regular, input.themeTopics),
    dms,
    totalJoined: joined.length,
  };
}

/** 通常チャンネルのフォルダ内訳からチャンネル総数を数える。 */
export function regularChannelCount(entries: readonly ThemeTopicEntry<Channel>[]): number {
  let count = 0;
  for (const entry of entries) {
    if ("channel" in entry) count += 1;
    else count += entry.channels.length;
  }
  return count;
}

/** サイドバーの未読フィルタなどで、フォルダ内に未読があるか。 */
export function entryHasUnread(
  readStates: Readonly<Record<string, ReadState>>,
  channels: readonly Channel[],
): boolean {
  return channels.some((channel) => isChannelUnread(readStates, channel.id));
}

/** 未参加の公開チャンネルに参加できるか。アーカイブ・削除済みは不可。 */
export function isChannelJoinable(channel: Channel): boolean {
  return !channel.is_private && !channel.archive_at && !channel.deleted_at;
}

/**
 * 「チャンネルを探す」に出す候補を絞り込む。
 *
 * - DM と削除済みは出さない。
 * - 未参加の非公開チャンネルと、参加済みでアーカイブされていないチャンネルは出さない。
 * - アーカイブ済みは `includeArchived` のときだけ出す（既定は出さない）。
 * - チャンネル名の部分一致（大文字小文字と前後の空白を無視）。
 * - 並び順は変えない。
 */
export function filterDiscoverableChannels(
  channels: readonly Channel[],
  joinedChannelIds: ReadonlySet<string>,
  query: string,
  options: { includeArchived?: boolean } = {},
): Channel[] {
  const needle = query.trim().toLowerCase();
  return channels.filter((channel) => {
    if (channel.is_dm || channel.deleted_at) return false;
    if (channel.archive_at && !options.includeArchived) return false;
    const joined = joinedChannelIds.has(channel.id);
    if (channel.is_private && !(channel.archive_at && joined)) return false;
    if (!channel.archive_at && joined) return false;
    return needle.length === 0 || channel.channel_name.toLowerCase().includes(needle);
  });
}

export const CHANNEL_SORTS = [
  "created-desc",
  "created-asc",
  "name-asc",
  "name-desc",
  "members-desc",
  "members-asc",
] as const;

export type ChannelSort = (typeof CHANNEL_SORTS)[number];

/** 既定はチャンネル作成日の新しい順（Web と同じ）。 */
export const DEFAULT_CHANNEL_SORT: ChannelSort = "created-desc";

export function isChannelSort(value: unknown): value is ChannelSort {
  return CHANNEL_SORTS.includes(value as ChannelSort);
}

function createdAtTime(value: string | null): number {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return 0;
  let normalized = trimmed;
  if (trimmed.includes(" ") && !trimmed.includes("T")) {
    normalized = trimmed.replace(" ", "T");
  }
  if (!/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(normalized)) {
    normalized = `${normalized}Z`;
  }
  const time = Date.parse(normalized);
  return Number.isNaN(time) ? 0 : time;
}

function compareChannelNames(a: Channel, b: Channel): number {
  return (
    a.channel_name.localeCompare(b.channel_name, undefined, { sensitivity: "base" }) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * 「チャンネルを探す」の並び順。入力は変更しない。
 * 同順位（同じ作成日時・同じメンバー数）は名前の昇順で安定させる。
 */
export function sortChannels(
  channels: readonly Channel[],
  sort: ChannelSort,
  memberCounts: Readonly<Record<string, number>> = {},
): Channel[] {
  if (sort === "name-asc" || sort === "name-desc") {
    const direction = sort.endsWith("-desc") ? -1 : 1;
    return [...channels].sort((a, b) => direction * compareChannelNames(a, b));
  }
  if (sort === "members-desc" || sort === "members-asc") {
    const direction = sort.endsWith("-desc") ? -1 : 1;
    return [...channels].sort((a, b) => {
      const order = (memberCounts[a.id] ?? 0) - (memberCounts[b.id] ?? 0);
      return order !== 0 ? direction * order : compareChannelNames(a, b);
    });
  }
  const direction = sort.endsWith("-desc") ? -1 : 1;
  return [...channels].sort((a, b) => {
    const order = createdAtTime(a.created_at) - createdAtTime(b.created_at);
    return order !== 0 ? direction * order : compareChannelNames(a, b);
  });
}
