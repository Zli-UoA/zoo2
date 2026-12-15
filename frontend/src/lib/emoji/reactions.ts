import type { MessageDisplayData, MessageReactionRow } from "../electric/types";
import { reactionKey } from "./kitchen";

export function reactionUserLabel(user: { display_name: string; user_name: string }): string {
  return user.display_name ? `${user.display_name} (@${user.user_name})` : `@${user.user_name}`;
}

export interface ReactionGroup {
  emoji: string;
  count: number;
  ownId: string | null;
  userIds?: string[];
  userNames?: Record<string, string>;
  usersLoading?: boolean;
}

export function groupReactions(
  rows: (MessageReactionRow & { display_name?: string; user_name?: string })[] | null | undefined,
  currentUserId: string | null,
): Map<string, ReactionGroup[]> {
  const messages = new Map<
    string,
    Map<string, { emoji: string; users: Set<string>; ownId: string | null }>
  >();
  const names: Record<string, string> = {};
  for (const row of rows ?? []) {
    if (row.user_name)
      names[row.user_id] = reactionUserLabel({
        display_name: row.display_name ?? "",
        user_name: row.user_name,
      });
    let groups = messages.get(row.message_id);
    if (!groups) {
      groups = new Map();
      messages.set(row.message_id, groups);
    }
    const key = reactionKey(row.emoji);
    let group = groups.get(key);
    if (!group) {
      group = { emoji: row.emoji, users: new Set(), ownId: null };
      groups.set(key, group);
    }
    group.users.add(row.user_id);
    if (row.user_id === currentUserId) group.ownId = row.id;
  }
  return new Map(
    Array.from(messages, ([messageId, groups]) => [
      messageId,
      Array.from(groups.values(), ({ emoji, users, ownId }) => ({
        emoji,
        count: users.size,
        ownId,
        userIds: Array.from(users),
        ...(Object.keys(names).length ? { userNames: names } : {}),
      })),
    ]),
  );
}

/**
 * サーバーが `display_data.reactions` に同梱したリアクションをメッセージごとに集計する。
 * 行の再描画のたびに集計し直さないよう、呼び出し側は結果をメモ化する。
 * `display_data` の無いメッセージは含めない（ネイティブのリアクション購読の結果を使う）。
 */
export function displayReactionGroups(
  messages: readonly { id: string; display_data?: MessageDisplayData }[],
  currentUserId: string | null,
): Map<string, ReactionGroup[]> {
  const byId = new Map<string, ReactionGroup[]>();
  for (const message of messages) {
    if (!message.display_data?.reactions?.length) continue;
    const groups = groupReactions(message.display_data.reactions, currentUserId).get(message.id);
    if (groups) byId.set(message.id, groups);
  }
  return byId;
}
