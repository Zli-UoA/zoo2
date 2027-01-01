import { expect, test } from "nsh/test";
import {
  buildChannelSections,
  channelMemberCounts,
  DEFAULT_CHANNEL_SORT,
  filterDiscoverableChannels,
  isChannelJoinable,
  joinedChannelsForSidebar,
  sortChannels,
  themeTopicFolders,
  type ThemeTopicEntry,
} from "./channelList";
import type { Channel, ReadState } from "./types";
import { normalizeThreadList, normalizeThreadSummary } from "./types";

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: "c1",
    channel_name: "general",
    description: null,
    created_user_id: "u1",
    is_private: false,
    is_dm: false,
    encrypted: false,
    membership_epoch: 1,
    archive_at: null,
    deleted_at: null,
    created_at: "2026-12-30 01:00:00.000",
    ...overrides,
  };
}

function readState(
  channelId: string,
  hasUnread: boolean,
  unreadCount: number | null = null,
): ReadState {
  return {
    channel_id: channelId,
    has_unread: hasUnread,
    last_read_at: null,
    unread_count: unreadCount,
    unread_count_truncated: false,
    first_unread_at: null,
  };
}

test("counts channel members from membership keys and ignores malformed keys", () => {
  expect(
    channelMemberCounts({
      "c1:u1": true,
      "c1:u2": true,
      "c2:u1": true,
      ":u1": true,
      "c3:": true,
      "no-separator": true,
    }),
  ).toEqual({ c1: 2, c2: 1 });
});

test("keeps only active joined channels (DMs included) for the sidebar", () => {
  const channels = [
    channel({ id: "c1", channel_name: "general" }),
    channel({ id: "c2", channel_name: "random" }),
    channel({ id: "c3", channel_name: "archived", archive_at: "2026-12-01 00:00:00.000" }),
    channel({ id: "c4", channel_name: "deleted", deleted_at: "2026-12-01 00:00:00.000" }),
    channel({ id: "dm1", channel_name: "dm:u1:u2", is_dm: true, is_private: true }),
    channel({ id: "dm2", channel_name: "dm:u1:u3", is_dm: true, is_private: true }),
  ];
  expect(
    joinedChannelsForSidebar(
      channels,
      { "c1:u1": true, "c3:u1": true, "c4:u1": true },
      "u1",
    ).map((entry) => entry.id),
  ).toEqual(["c1", "dm1", "dm2"]);
  expect(joinedChannelsForSidebar(channels, { "c1:u1": true }, null)).toEqual([]);
});

test("groups theme topic channels into folders by the longest prefix", () => {
  const topics = [
    { prefix: "z-", name: "Zoo" },
    { prefix: "z-d", name: "Design" },
  ];
  const channels = [
    channel({ id: "c1", channel_name: "general" }),
    channel({ id: "c2", channel_name: "z-design" }),
    channel({ id: "c3", channel_name: "z-ops" }),
  ];
  const entries = themeTopicFolders(channels, topics);
  expect(entries).toHaveLength(3);
  const first = entries[0] as Extract<ThemeTopicEntry<Channel>, { channel: Channel }>;
  expect(first.channel.id).toBe("c1");
  const design = entries[1] as Extract<ThemeTopicEntry<Channel>, { topic: unknown }>;
  expect(design.topic).toEqual({ prefix: "z-d", name: "Design" });
  expect(design.channels.map((entry) => entry.id)).toEqual(["c2"]);
  const zoo = entries[2] as Extract<ThemeTopicEntry<Channel>, { topic: unknown }>;
  expect(zoo.topic).toEqual({ prefix: "z-", name: "Zoo" });
  expect(zoo.channels.map((entry) => entry.id)).toEqual(["c3"]);
  // 空のプレフィックスはすべてに一致するものとして扱わない。
  expect(themeTopicFolders(channels, [{ prefix: "", name: "All" }])).toHaveLength(3);
});

test("builds pinned, theme-folder and DM sections and applies the unread filter", () => {
  const channels = [
    channel({ id: "c1", channel_name: "general" }),
    channel({ id: "c2", channel_name: "z-design", description: "Design" }),
    channel({ id: "c3", channel_name: "z-ops" }),
    channel({ id: "p1", channel_name: "announcements" }),
    channel({ id: "p2", channel_name: "dm:u1:u2", is_dm: true, is_private: true }),
    channel({ id: "dm1", channel_name: "dm:u1:u3", is_dm: true, is_private: true }),
    channel({ id: "dm2", channel_name: "dm:u1:u4", is_dm: true, is_private: true }),
    channel({ id: "old", channel_name: "old", archive_at: "2026-12-01 00:00:00.000" }),
  ];
  const memberships: Record<string, true> = {
    "c1:u1": true,
    "c2:u1": true,
    "c3:u1": true,
    "p1:u1": true,
    "old:u1": true,
  };
  const pinnedChannels = { p1: 1, p2: 0 };
  const titles: Record<string, string> = {
    "dm:u1:u2": "Bob",
    "dm:u1:u3": "Alice",
    "dm:u1:u4": "Carol",
  };
  const sections = buildChannelSections({
    channels,
    memberships,
    currentUserId: "u1",
    pinnedChannels,
    readStates: {},
    themeTopics: [
      { prefix: "z-", name: "Zoo" },
      { prefix: "z-d", name: "Design" },
    ],
    titleOf: (entry) => titles[entry.channel_name] ?? entry.channel_name,
  });
  expect(sections.totalJoined).toBe(7);
  expect(sections.pinned.map((entry) => entry.id)).toEqual(["p2", "p1"]);
  expect(sections.dms.map((entry) => entry.id)).toEqual(["dm1", "dm2"]);
  const entries = sections.entries;
  expect(entries.filter((entry) => "channel" in entry).map((entry) => entry.channel.id)).toEqual([
    "c1",
  ]);
  expect(
    entries
      .filter((entry) => "topic" in entry)
      .map((entry) => ("topic" in entry ? entry.topic.prefix : "")),
  ).toEqual(["z-d", "z-"]);

  const unread = buildChannelSections({
    channels,
    memberships,
    currentUserId: "u1",
    pinnedChannels,
    readStates: {
      c2: readState("c2", true, 2),
      dm2: readState("dm2", true, 1),
      p1: readState("p1", true, 1),
    },
    themeTopics: [{ prefix: "z-", name: "Zoo" }],
    filter: "unread",
  });
  expect(unread.pinned.map((entry) => entry.id)).toEqual(["p1"]);
  expect(unread.dms.map((entry) => entry.id)).toEqual(["dm2"]);
  expect(unread.entries).toHaveLength(1);
  const folder = unread.entries[0] as Extract<ThemeTopicEntry<Channel>, { topic: unknown }>;
  expect(folder.channels.map((entry) => entry.id)).toEqual(["c2"]);
  expect(unread.totalJoined).toBe(7);
});

test("filters discoverable public channels and archived ones only when requested", () => {
  const channels = [
    channel({ id: "m1", channel_name: "General" }),
    channel({ id: "m2", channel_name: "random" }),
    channel({ id: "m3", channel_name: "private", is_private: true }),
    channel({ id: "m4", channel_name: "archived-general", archive_at: "2026-12-01 00:00:00.000" }),
    channel({
      id: "m5",
      channel_name: "archived-joined",
      archive_at: "2026-12-01 00:00:00.000",
    }),
    channel({ id: "m6", channel_name: "deleted", deleted_at: "2026-12-01 00:00:00.000" }),
    channel({ id: "m7", channel_name: "dm:u1:u2", is_dm: true, is_private: true }),
  ];
  const joined = new Set(["m1", "m5"]);
  expect(
    filterDiscoverableChannels(channels, joined, "  ").map((entry) => entry.id),
  ).toEqual(["m2"]);
  expect(
    filterDiscoverableChannels(channels, joined, "RAND").map((entry) => entry.id),
  ).toEqual(["m2"]);
  expect(
    filterDiscoverableChannels(channels, joined, "arch").map((entry) => entry.id),
  ).toEqual([]);
  expect(
    filterDiscoverableChannels(channels, joined, "arch", { includeArchived: true }).map(
      (entry) => entry.id,
    ),
  ).toEqual(["m4", "m5"]);
  expect(isChannelJoinable(channels[1])).toBe(true);
  expect(isChannelJoinable(channels[2])).toBe(false);
  expect(isChannelJoinable(channels[3])).toBe(false);
});

test("sorts discoverable channels by creation, name and member count", () => {
  const channels = [
    channel({
      id: "c1",
      channel_name: "beta",
      created_at: "2026-12-30 01:00:00.000",
    }),
    channel({
      id: "c2",
      channel_name: "alpha",
      created_at: "2026-12-30 02:00:00.000",
    }),
    channel({
      id: "c3",
      channel_name: "gamma",
      created_at: "2026-12-30 02:00:00.000",
    }),
  ];
  const original = channels.map((entry) => entry.id);
  expect(DEFAULT_CHANNEL_SORT).toBe("created-desc");
  expect(sortChannels(channels, "created-desc").map((entry) => entry.id)).toEqual([
    "c2",
    "c3",
    "c1",
  ]);
  expect(sortChannels(channels, "created-asc").map((entry) => entry.id)).toEqual([
    "c1",
    "c2",
    "c3",
  ]);
  expect(sortChannels(channels, "name-asc").map((entry) => entry.id)).toEqual([
    "c2",
    "c1",
    "c3",
  ]);
  expect(sortChannels(channels, "name-desc").map((entry) => entry.id)).toEqual([
    "c3",
    "c1",
    "c2",
  ]);
  expect(
    sortChannels(channels, "members-desc", { c1: 5, c2: 1, c3: 3 }).map((entry) => entry.id),
  ).toEqual(["c1", "c3", "c2"]);
  expect(
    sortChannels(channels, "members-asc", { c1: 5, c2: 1, c3: 1 }).map((entry) => entry.id),
  ).toEqual(["c2", "c3", "c1"]);
  expect(channels.map((entry) => entry.id)).toEqual(original);
});

test("normalizes thread list responses and drops malformed entries", () => {
  expect(
    normalizeThreadSummary({
      id: "t1",
      channel_id: "c1",
      content: "root",
      thread_archive_at: null,
      reply_count: "3",
    }),
  ).toEqual({
    id: "t1",
    channel_id: "c1",
    content: "root",
    thread_archive_at: null,
    reply_count: 3,
  });
  expect(normalizeThreadSummary({ id: "t1" })).toBeNull();
  expect(
    normalizeThreadList({
      items: [
        { id: "t1", channel_id: "c1", content: "root", reply_count: 2 },
        { id: "t2" },
      ],
      next_cursor: "cursor-2",
    }),
  ).toEqual({
    items: [
      {
        id: "t1",
        channel_id: "c1",
        content: "root",
        thread_archive_at: null,
        reply_count: 2,
      },
    ],
    next_cursor: "cursor-2",
  });
  expect(normalizeThreadList({ items: "bad" })).toBeNull();
});
