import { createCollection, localOnlyCollectionOptions } from "@tanstack/react-db";

import { DEFAULT_CONFIG, type AppConfig } from "../src/lib/config";
import type { CollectionsBundle } from "../src/lib/electric/collections";
import { rowsHaveCiphertext } from "../src/lib/e2ee/encryptionGuard";
import type {
  AttachmentRow,
  ChannelRow,
  ChannelLeaveRow,
  ChannelNotificationSettingRow,
  ChannelUserRow,
  MessageReactionRow,
  MessageRow,
  NotificationRow,
  UserRow,
  UserPinnedChannelRow,
  CallInviteRow,
} from "../src/lib/electric/types";

export interface StoryCollectionsInput {
  currentUserId?: string;
  users?: UserRow[];
  channels?: ChannelRow[];
  channelUsers?: ChannelUserRow[];
  channelNotificationSettings?: ChannelNotificationSettingRow[];
  channelLeaves?: ChannelLeaveRow[];
  callInvites?: CallInviteRow[];
  messages?: MessageRow[];
  messageSyncPending?: boolean;
  reactions?: MessageReactionRow[];
  notifications?: NotificationRow[];
  attachments?: AttachmentRow[];
  userPinnedChannels?: UserPinnedChannelRow[];
  config?: Partial<AppConfig>;
}

let fixtureSequence = 0;

function collectionId(label: string): string {
  fixtureSequence += 1;
  return `story:${label}:${fixtureSequence}`;
}

function rowsCollection<Row extends object>(
  label: string,
  getKey: (row: Row) => string,
  rows: Row[],
) {
  const collection = createCollection(
    localOnlyCollectionOptions<Row>({
      id: collectionId(label),
      getKey,
      initialData: rows,
    }),
  );
  // Storybook には Electric の stream が無い。初回同期の待機を即解決して、
  // 公開プレビューとストーリーテストの両方で「既読にする」等操作を有効にする。
  Object.assign(collection.utils, { awaitMatch: async () => true });
  return collection;
}

function groupBy<Row>(rows: Row[], key: (row: Row) => string): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const value = key(row);
    const bucket = grouped.get(value);
    if (bucket) {
      bucket.push(row);
    } else {
      grouped.set(value, [row]);
    }
  }
  return grouped;
}

/** Storybook コレクションの実効設定。 */
export function createStoryConfig(input: StoryCollectionsInput = {}): AppConfig {
  const currentUserId = input.currentUserId ?? DEFAULT_CURRENT_USER_ID;
  return {
    ...DEFAULT_CONFIG,
    ...input.config,
    txidMode: "skip",
    devUserId: currentUserId,
  };
}

/**
 * Storybook / VRT 用のローカルコレクションを作る。
 * アプリの Electric コレクションと同じ公開 API（get / insert / update / delete /
 * live query）を満たすため、画面コンポーネントはそのまま描画できる。
 */
export function createStoryCollections(input: StoryCollectionsInput = {}): CollectionsBundle {
  const config = createStoryConfig(input);

  const channels = rowsCollection<ChannelRow>("channels", (row) => row.id, input.channels ?? []);
  const users = rowsCollection<UserRow>("users", (row) => row.id, input.users ?? []);
  const allUsers = rowsCollection<UserRow>("allUsers", (row) => row.id, input.users ?? []);
  const channelUsers = rowsCollection<ChannelUserRow>(
    "channelUsers",
    (row) => `${row.user_id}:${row.channel_id}`,
    input.channelUsers ?? [],
  );

  const messagesByChannel = groupBy(input.messages ?? [], (row) => row.channel_id);
  const channelByMessage = new Map(
    (input.messages ?? []).map((message) => [message.id, message.channel_id]),
  );
  const reactionsByChannel = groupBy(
    input.reactions ?? [],
    (row) => channelByMessage.get(row.message_id) ?? "",
  );
  const attachmentsByChannel = groupBy(input.attachments ?? [], (row) => row.channel_id);

  const messageCache = new Map<string, ReturnType<typeof createStoryMessageCollection>>();
  for (const channel of input.channels ?? []) {
    if (!messageCache.has(channel.id)) {
      messageCache.set(
        channel.id,
        createStoryMessageCollection(
          messagesByChannel.get(channel.id) ?? [],
          input.messageSyncPending,
        ),
      );
    }
  }

  const reactionCache = new Map<string, ReturnType<typeof createStoryReactionCollection>>();
  for (const channel of input.channels ?? []) {
    if (!reactionCache.has(channel.id)) {
      reactionCache.set(
        channel.id,
        createStoryReactionCollection(reactionsByChannel.get(channel.id) ?? []),
      );
    }
  }

  const attachmentCache = new Map<string, ReturnType<typeof createStoryAttachmentCollection>>();
  for (const channel of input.channels ?? []) {
    if (!attachmentCache.has(channel.id)) {
      attachmentCache.set(
        channel.id,
        createStoryAttachmentCollection(attachmentsByChannel.get(channel.id) ?? []),
      );
    }
  }

  const notificationsByUser = groupBy(input.notifications ?? [], (row) => row.user_id);
  const notificationCache = new Map<string, ReturnType<typeof createStoryNotificationCollection>>();
  const settingsByUser = groupBy(input.channelNotificationSettings ?? [], (row) => row.user_id);
  const notificationSettingsCache = new Map<
    string,
    ReturnType<typeof createStoryNotificationSettingsCollection>
  >();
  const callInviteCache = new Map<string, ReturnType<typeof rowsCollection<CallInviteRow>>>();
  for (const userId of new Set((input.notifications ?? []).map((row) => row.user_id))) {
    notificationCache.set(
      userId,
      createStoryNotificationCollection(notificationsByUser.get(userId) ?? []),
    );
  }

  const storyReactions = (channelId: string) => {
    let collection = reactionCache.get(channelId);
    if (!collection) {
      collection = createStoryReactionCollection([]);
      reactionCache.set(channelId, collection);
    }
    return collection;
  };

  const bundle = {
    config,
    channels,
    users,
    allUsers,
    channelUsers,
    channelNotificationSettings: (userId: string) => {
      let collection = notificationSettingsCache.get(userId);
      if (!collection) {
        collection = createStoryNotificationSettingsCollection(settingsByUser.get(userId) ?? []);
        notificationSettingsCache.set(userId, collection);
      }
      return collection as unknown as ReturnType<CollectionsBundle["channelNotificationSettings"]>;
    },
    // ユーザーごとに同じコレクションを返す（`useCallInvites` が購読する）。
    callInvites: (userId: string) => {
      let collection = callInviteCache.get(userId);
      if (!collection) {
        collection = rowsCollection<CallInviteRow>(
          "callInvites",
          (row) => row.id,
          (input.callInvites ?? []).filter(
            (row) => row.invitee_id === userId || row.inviter_id === userId,
          ),
        );
        callInviteCache.set(userId, collection);
      }
      return collection as unknown as ReturnType<CollectionsBundle["callInvites"]>;
    },
    channelLeaves: (userId: string) =>
      createStoryChannelLeaveCollection(
        (input.channelLeaves ?? []).filter((row) => row.user_id === userId),
      ) as unknown as ReturnType<CollectionsBundle["channelLeaves"]>,
    userPinnedChannels: (userId: string) =>
      rowsCollection<UserPinnedChannelRow>(
        "userPinnedChannels",
        (row) => `${row.user_id}:${row.channel_id}`,
        (input.userPinnedChannels ?? []).filter((row) => row.user_id === userId),
      ) as unknown as ReturnType<CollectionsBundle["userPinnedChannels"]>,
    notifications: (userId: string) => {
      let collection = notificationCache.get(userId);
      if (!collection) {
        collection = createStoryNotificationCollection([]);
        notificationCache.set(userId, collection);
      }
      return collection as unknown as ReturnType<CollectionsBundle["notifications"]>;
    },
    hasLoadedCiphertext: (channelId: string) =>
      rowsHaveCiphertext(messageCache.get(channelId)?.values()),
    messages: (channelId: string) => {
      let collection = messageCache.get(channelId);
      if (!collection) {
        collection = createStoryMessageCollection([], input.messageSyncPending);
        messageCache.set(channelId, collection);
      }
      return collection as unknown as ReturnType<CollectionsBundle["messages"]>;
    },
    // Storybook には REST も Electric も無い。リアクションの追加・解除は、メッセージの
    // display_data に直接反映する (本番は REST の応答が messages の変更として届く)。
    // display_data を持たない投稿は、表示元の reactions コレクションに反映する。
    reactionActions: {
      add: async (row: MessageReactionRow) => {
        for (const [channelId, collection] of messageCache) {
          const message = collection.get(row.message_id);
          if (!message) continue;
          const { display_data } = message;
          if (display_data) {
            collection.update(row.message_id, (draft) => {
              draft.display_data = { ...display_data, reactions: [...display_data.reactions, row] };
            });
          } else {
            storyReactions(channelId).insert(row);
          }
        }
      },
      remove: async (row: MessageReactionRow) => {
        for (const [channelId, collection] of messageCache) {
          const message = collection.get(row.message_id);
          if (!message) continue;
          const { display_data } = message;
          if (display_data) {
            collection.update(row.message_id, (draft) => {
              draft.display_data = {
                ...display_data,
                reactions: display_data.reactions.filter((reaction) => reaction.id !== row.id),
              };
            });
          } else if (storyReactions(channelId).has(row.id)) {
            storyReactions(channelId).delete(row.id);
          }
        }
      },
    } as unknown as CollectionsBundle["reactionActions"],
    reactions: (channelId: string) =>
      storyReactions(channelId) as unknown as ReturnType<CollectionsBundle["reactions"]>,
    attachments: (channelId: string) => {
      let collection = attachmentCache.get(channelId);
      if (!collection) {
        collection = createStoryAttachmentCollection([]);
        attachmentCache.set(channelId, collection);
      }
      return collection as unknown as ReturnType<CollectionsBundle["attachments"]>;
    },
  };

  return bundle as unknown as CollectionsBundle;
}

function createStoryMessageCollection(rows: MessageRow[], syncPending = false) {
  const collection = rowsCollection<MessageRow>("messages", (row) => row.id, rows);
  if (syncPending) {
    Object.assign(collection.utils, { awaitMatch: () => new Promise<boolean>(() => {}) });
  }
  return collection;
}

function createStoryReactionCollection(rows: MessageReactionRow[]) {
  return rowsCollection<MessageReactionRow>("reactions", (row) => row.id, rows);
}

function createStoryNotificationCollection(rows: NotificationRow[]) {
  return rowsCollection<NotificationRow>("notifications", (row) => row.id, rows);
}

function createStoryNotificationSettingsCollection(rows: ChannelNotificationSettingRow[]) {
  return rowsCollection<ChannelNotificationSettingRow>(
    "channelNotificationSettings",
    (row) => `${row.user_id}:${row.channel_id}`,
    rows,
  );
}

function createStoryChannelLeaveCollection(rows: ChannelLeaveRow[]) {
  return rowsCollection<ChannelLeaveRow>(
    "channelLeaves",
    (row) => `${row.user_id}:${row.channel_id}`,
    rows,
  );
}

function createStoryAttachmentCollection(rows: AttachmentRow[]) {
  return rowsCollection<AttachmentRow>("attachments", (row) => row.id, rows);
}

export const DEFAULT_CURRENT_USER_ID = "user-alice";

const timestamp = (day: number, hour: number, minute = 0): string =>
  `2026-01-${String(day).padStart(2, "0")} ${String(hour).padStart(2, "0")}:${String(
    minute,
  ).padStart(2, "0")}:00.000`;

export const storyUsers: UserRow[] = [
  {
    id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    created_at: timestamp(1, 0),
    updated_at: null,
  },
  {
    id: "user-bob",
    user_name: "bob",
    display_name: "Bob",
    created_at: timestamp(1, 0),
    updated_at: null,
  },
  {
    id: "user-carol",
    user_name: "carol",
    display_name: "Carol",
    created_at: timestamp(1, 0),
    updated_at: null,
  },
  {
    id: "user-dave",
    user_name: "dave",
    display_name: "Dave",
    created_at: timestamp(1, 0),
    updated_at: null,
  },
  {
    id: "user-admin",
    user_name: "admin",
    display_name: "Admin",
    created_at: timestamp(1, 0),
    updated_at: null,
  },
];

export const storyChannels: ChannelRow[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    channel_name: "general",
    description: "チーム全体のお知らせと雑談",
    created_user_id: "user-alice",
    is_private: false,
    is_dm: false,
    created_at: timestamp(1, 0),
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
  {
    id: "channel-design",
    channel_name: "design",
    description: "デザインの相談",
    created_user_id: "user-carol",
    is_private: false,
    is_dm: false,
    created_at: timestamp(1, 0),
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
  {
    id: "channel-secret",
    channel_name: "secret",
    description: "非公開の作戦会議",
    created_user_id: "user-alice",
    is_private: true,
    is_dm: false,
    created_at: timestamp(1, 0),
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
  {
    id: "channel-random",
    channel_name: "random",
    description: "雑談と気軽な共有",
    created_user_id: "user-bob",
    is_private: false,
    is_dm: false,
    created_at: timestamp(1, 0),
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
  {
    id: "channel-archive",
    channel_name: "old-announcements",
    description: "アーカイブ済みのお知らせ",
    created_user_id: "user-admin",
    is_private: false,
    is_dm: false,
    created_at: timestamp(1, 0),
    updated_at: null,
    archive_at: timestamp(1, 1),
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
];

export const storyChannelUsers: ChannelUserRow[] = [
  {
    user_id: "user-alice",
    channel_id: "00000000-0000-4000-8000-000000000001",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-bob",
    channel_id: "00000000-0000-4000-8000-000000000001",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-carol",
    channel_id: "00000000-0000-4000-8000-000000000001",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-alice",
    channel_id: "channel-design",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-carol",
    channel_id: "channel-design",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-dave",
    channel_id: "channel-design",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-alice",
    channel_id: "channel-secret",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-bob",
    channel_id: "channel-secret",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-admin",
    channel_id: "00000000-0000-4000-8000-000000000001",
    joined_at: timestamp(1, 0),
  },
  {
    user_id: "user-admin",
    channel_id: "channel-archive",
    joined_at: timestamp(1, 0),
  },
];

/**
 * 本人の通知設定だけを配信する Shape（`user_channel_notification_settings`）の fixture。
 * メンバー一覧（channel_user）には設定列がない。既定では全チャンネル「メンションのみ」。
 */
export const storyChannelNotificationSettings: ChannelNotificationSettingRow[] = storyChannels.map(
  (channel) => ({
    user_id: "user-alice",
    channel_id: channel.id,
    notification_level: "mentions",
  }),
);

export const storyMessages: MessageRow[] = [
  {
    id: "message-hello",
    user_id: "user-alice",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content:
      "おはようございます。今日のリリースは 18:00 です。詳細は https://example.com/docs を参照してください。",
    created_at: timestamp(2, 9),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
  },
  {
    id: "message-bob-reply",
    user_id: "user-bob",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content: "了解です！デプロイ後に確認します 👍",
    created_at: timestamp(2, 9, 2),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
  },
  {
    id: "message-thread-root",
    user_id: "user-carol",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content: "リリースノートの下書きを共有しました。レビューをお願いします。",
    created_at: timestamp(2, 9, 5),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
  },
  {
    id: "message-thread-reply",
    user_id: "user-bob",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content: "確認しました。2 点だけコメントしました。",
    created_at: timestamp(2, 9, 6),
    updated_at: null,
    deleted_at: null,
    parent_id: "message-thread-root",
  },
  {
    id: "message-thread-reply-2",
    user_id: "user-alice",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content: "ありがとうございます。修正して再共有します。",
    created_at: timestamp(2, 9, 7),
    updated_at: null,
    deleted_at: null,
    parent_id: "message-thread-root",
  },
  {
    id: "message-card",
    user_id: "user-alice",
    channel_id: "00000000-0000-4000-8000-000000000001",
    content: "デプロイが完了しました",
    card: JSON.stringify({
      title: "Deploy complete",
      description: "production へのデプロイが完了しました。",
      source: "Deployment service",
      badge: "success",
    }),
    created_at: timestamp(2, 9, 10),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
  },
  {
    id: "message-design",
    user_id: "user-carol",
    channel_id: "channel-design",
    content: "新しいカードのレイアウト案を Figma に追加しました。",
    created_at: timestamp(2, 10),
    updated_at: null,
    deleted_at: null,
    parent_id: null,
  },
];

export const storyReactions: MessageReactionRow[] = [
  {
    id: "reaction-hello-alice",
    message_id: "message-hello",
    user_id: "user-alice",
    emoji: "👍",
    created_at: timestamp(2, 9, 1),
  },
  {
    id: "reaction-hello-bob",
    message_id: "message-hello",
    user_id: "user-bob",
    emoji: "👍",
    created_at: timestamp(2, 9, 1),
  },
  {
    id: "reaction-hello-carol",
    message_id: "message-hello",
    user_id: "user-carol",
    emoji: "🎉",
    created_at: timestamp(2, 9, 1),
  },
  {
    id: "reaction-thread-kitchen",
    message_id: "message-thread-root",
    user_id: "user-bob",
    emoji: "kitchen:1f431_1f600",
    created_at: timestamp(2, 9, 6),
  },
  {
    id: "reaction-bob-alice",
    message_id: "message-bob-reply",
    user_id: "user-alice",
    emoji: "❤️",
    created_at: timestamp(2, 9, 3),
  },
];

// 返信数・リアクションは、サーバーの表示用 VIEW (display_data) が持つ。スレッドの親は、返信が 2 件ある。
const threadRoot = storyMessages.find((message) => message.id === "message-thread-root");
if (threadRoot) {
  threadRoot.display_data = {
    emojis: {},
    attachments: [],
    reactions: storyReactions.filter((reaction) => reaction.message_id === threadRoot.id),
    reply_count: 2,
  };
}

export const storyNotifications: NotificationRow[] = [
  {
    id: "notification-mention",
    user_id: "user-alice",
    actor_id: "user-bob",
    channel_id: "00000000-0000-4000-8000-000000000001",
    message_id: "message-hello",
    notification_type: "mention",
    is_read: false,
    created_at: timestamp(2, 9),
  },
  {
    id: "notification-reply",
    user_id: "user-alice",
    actor_id: "user-carol",
    channel_id: "00000000-0000-4000-8000-000000000001",
    message_id: "message-thread-reply",
    notification_type: "reply",
    is_read: false,
    created_at: timestamp(2, 9, 6),
  },
  {
    id: "notification-reaction",
    user_id: "user-alice",
    actor_id: "user-bob",
    channel_id: "00000000-0000-4000-8000-000000000001",
    message_id: "message-thread-root",
    notification_type: "reaction",
    is_read: false,
    created_at: timestamp(2, 9, 7),
  },
  {
    id: "notification-reaction-read",
    user_id: "user-alice",
    actor_id: "user-carol",
    channel_id: "00000000-0000-4000-8000-000000000001",
    message_id: "message-bob-reply",
    notification_type: "reaction",
    is_read: true,
    created_at: timestamp(2, 9, 8),
  },
];

export const storyCollections = {
  currentUserId: DEFAULT_CURRENT_USER_ID,
  users: storyUsers,
  channels: storyChannels,
  channelUsers: storyChannelUsers,
  channelNotificationSettings: storyChannelNotificationSettings,
  messages: storyMessages,
  reactions: storyReactions,
  notifications: storyNotifications,
} satisfies StoryCollectionsInput;

/** DM metadata used by notification stories without changing the default channel catalogue. */
export const storyDmChannels: ChannelRow[] = [
  {
    ...storyChannels[0],
    id: "channel-dm",
    channel_name: "dm:user-alice:user-bob",
    is_dm: true,
    is_private: true,
  },
  {
    ...storyChannels[0],
    id: "channel-dm-group",
    channel_name: "dm:group:internal-id",
    is_dm: true,
    is_private: true,
  },
];
export const storyDmMembers: ChannelUserRow[] = storyDmChannels.flatMap((channel, index) =>
  (index === 0 ? storyUsers.slice(0, 2) : storyUsers).map((user) => ({
    channel_id: channel.id,
    user_id: user.id,
    joined_at: channel.created_at,
  })),
);
export const storyDmNotificationSettings: ChannelNotificationSettingRow[] = storyDmChannels.map(
  (channel) => ({
    user_id: "user-alice",
    channel_id: channel.id,
    notification_level: "mentions",
  }),
);
export const storyDmNotifications: NotificationRow[] = storyDmChannels.map((channel, index) => ({
  ...storyNotifications[0],
  id: index === 0 ? "notification-dm" : "notification-dm-group",
  channel_id: channel.id,
  message_id: index === 0 ? "message-dm" : "message-dm-group",
  notification_type: "dm",
}));
