import { describe, expect, it } from "vite-plus/test";

import type { UserRow } from "../../lib/electric/types";
import {
  DM_MAX_MEMBERS,
  DM_MAX_TARGETS,
  canStartDmWith,
  dmAvatarPeerId,
  filterDmCandidates,
  formatDmDisplayName,
  hasExistingEncryptedOneToOneDm,
  isGroupDm,
  isSelfDm,
  parseOneToOneDmIds,
  resolveDmDisplayName,
  waitForDmAvailability,
  withCurrentUser,
} from "./dm";

type DmUser = Pick<
  UserRow,
  "id" | "display_name" | "user_name" | "is_bot" | "is_deactivated" | "bot_dm_enabled"
>;

const users: DmUser[] = [
  { id: "u1", user_name: "alice", display_name: "Alice" },
  { id: "u2", user_name: "bob", display_name: "Bob" },
  { id: "u3", user_name: "carol", display_name: "Carol" },
  { id: "u4", user_name: "dave", display_name: "Dave" },
];

function members(...ids: string[]) {
  return ids.map((user_id) => ({ user_id }));
}

describe("self DM", () => {
  const t = ((key: string, options?: { name?: string }) =>
    options?.name ? `${key}:${options.name}` : key) as never;

  it("recognizes the self DM names, plain and encrypted", () => {
    expect(isSelfDm("dm:u1:u1", "u1")).toBe(true);
    expect(isSelfDm("edm:u1:u1", "u1")).toBe(true);
    expect(isSelfDm("dm:u1:u2", "u1")).toBe(false);
    expect(isSelfDm("dm:u2:u2", "u1")).toBe(false);
    expect(isSelfDm("dm:u1:u1", null)).toBe(false);
  });

  it("detects when an encrypted 1:1 or self DM already exists locally", () => {
    const plainBob = {
      channel_name: "dm:u1:u2",
      is_dm: true,
      encrypted: false,
      deleted_at: null,
    };
    const encBob = {
      channel_name: "edm:u1:u2",
      is_dm: true,
      encrypted: true,
      deleted_at: null,
    };
    const encSelf = {
      channel_name: "edm:u1:u1",
      is_dm: true,
      encrypted: true,
      deleted_at: null,
    };
    expect(hasExistingEncryptedOneToOneDm([], "u1", "u2")).toBe(false);
    expect(hasExistingEncryptedOneToOneDm([plainBob], "u1", "u2")).toBe(false);
    expect(hasExistingEncryptedOneToOneDm([encBob], "u1", "u2")).toBe(true);
    expect(hasExistingEncryptedOneToOneDm([encBob], "u2", "u1")).toBe(true);
    expect(hasExistingEncryptedOneToOneDm([plainBob, encBob], "u1", "u2")).toBe(true);
    expect(hasExistingEncryptedOneToOneDm([encSelf], "u1", "u1")).toBe(true);
    expect(hasExistingEncryptedOneToOneDm([{ ...encBob, encrypted: false }], "u1", "u2")).toBe(
      false,
    );
    expect(
      hasExistingEncryptedOneToOneDm([{ ...encBob, deleted_at: "2026-01-01" }], "u1", "u2"),
    ).toBe(false);
    expect(hasExistingEncryptedOneToOneDm([encBob], null, "u2")).toBe(false);
  });

  it("uses the current user's avatar for the self DM and the peer's for a 1:1 DM", () => {
    expect(dmAvatarPeerId("dm:u1:u1", "u1")).toBe("u1");
    expect(dmAvatarPeerId("edm:u1:u2", "u1")).toBe("u2");
    expect(dmAvatarPeerId("dm:group:x", "u1")).toBeUndefined();
    expect(dmAvatarPeerId("dm:u2:u3", "u1")).toBeUndefined();
  });

  it("falls back to the /me profile when the shared users do not include the current user", () => {
    const me = { id: "u9", user_name: "me", display_name: "Me", avatar_url: null };
    expect(withCurrentUser(users, me)).toHaveLength(users.length + 1);
    expect(withCurrentUser(users, { ...me, id: "u1" })).toBe(users);
    expect(withCurrentUser(users, null)).toBe(users);
  });

  it("labels it with the current user's name marked as yourself", () => {
    const resolved = resolveDmDisplayName({
      channelName: "dm:u1:u1",
      members: members("u1"),
      users,
      currentUserId: "u1",
      locale: "en",
    });
    expect(resolved).toEqual({ names: ["Alice"], remaining: 0, self: true });
    expect(formatDmDisplayName(resolved, t)).toBe("dms.selfName:Alice");
    expect(formatDmDisplayName({ names: [], remaining: 0, self: true }, t)).toBe("dms.selfNotes");
  });
});

describe("DM channel names", () => {
  it("recognizes group and 1:1 channel names", () => {
    expect(isGroupDm("dm:group:abc")).toBe(true);
    expect(isGroupDm("dm:u1:u2")).toBe(false);
    expect(parseOneToOneDmIds("dm:u1:u2")).toEqual(["u1", "u2"]);
    expect(parseOneToOneDmIds("dm:group:abc")).toBeNull();
    expect(parseOneToOneDmIds("edm:u1:u2")).toEqual(["u1", "u2"]);
    expect(parseOneToOneDmIds("general")).toBeNull();
    expect(parseOneToOneDmIds("dm:only-one")).toBeNull();
  });

  it("uses the other participant for a 1:1 conversation", () => {
    expect(
      resolveDmDisplayName({
        channelName: "dm:u1:u2",
        members: members("u1", "u2"),
        users,
        currentUserId: "u1",
        locale: "en",
      }),
    ).toEqual({ names: ["Bob"], remaining: 0 });
  });

  it("lists other participants for a group and summarizes the rest", () => {
    expect(
      resolveDmDisplayName({
        channelName: "dm:group:abc",
        members: members("u1", "u2", "u3", "u4"),
        users,
        currentUserId: "u1",
        locale: "en",
        maxNames: 2,
      }),
    ).toEqual({ names: ["Bob", "Carol"], remaining: 1 });
  });

  it("sorts names using the selected locale", () => {
    expect(
      resolveDmDisplayName({
        channelName: "dm:group:abc",
        members: members("u1", "u2", "u3"),
        users,
        currentUserId: "u4",
        locale: "en",
      }).names,
    ).toEqual(["Alice", "Bob", "Carol"]);
  });

  it("ignores participants whose user row is not loaded yet", () => {
    expect(
      resolveDmDisplayName({
        channelName: "dm:u1:missing",
        members: members("u1"),
        users,
        currentUserId: "u1",
        locale: "en",
      }),
    ).toEqual({ names: [], remaining: 0 });
  });

  it("falls back to the channel participants when the current user is unknown", () => {
    expect(
      resolveDmDisplayName({
        channelName: "dm:group:abc",
        members: members("u1", "u2"),
        users,
        currentUserId: null,
        locale: "en",
      }).names,
    ).toEqual(["Alice", "Bob"]);
  });
});

describe("DM candidate filtering", () => {
  it("offers the current user only as the sole recipient", () => {
    const ids = (selectedIds: string[]) =>
      filterDmCandidates({ users, currentUserId: "u1", selectedIds, query: "" }).map(
        (user) => user.id,
      );
    expect(ids([])).toEqual(["u1", "u2", "u3", "u4"]);
    expect(ids(["u1"])).toEqual([]);
    expect(ids(["u2"])).not.toContain("u1");
  });

  it("excludes the current user once someone else is selected, and already selected users", () => {
    expect(
      filterDmCandidates({
        users,
        currentUserId: "u1",
        selectedIds: ["u2"],
        query: "",
      }).map((user) => user.id),
    ).toEqual(["u3", "u4"]);
  });

  it("matches display names and user names, ignoring case and padding", () => {
    expect(
      filterDmCandidates({
        users,
        currentUserId: "u1",
        selectedIds: [],
        query: "  CAR  ",
      }).map((user) => user.id),
    ).toEqual(["u3"]);
    expect(
      filterDmCandidates({
        users,
        currentUserId: "u1",
        selectedIds: [],
        query: "dave",
      }).map((user) => user.id),
    ).toEqual(["u4"]);
  });

  it("excludes bots that do not accept DMs", () => {
    const withBot: DmUser[] = [
      ...users,
      { id: "bot-1", user_name: "zoo-bot", display_name: "Zoo Bot", is_bot: true },
      {
        id: "bot-2",
        user_name: "zoo-webhook",
        display_name: "Zoo Webhook",
        is_bot: true,
        bot_dm_enabled: false,
      },
    ];
    expect(
      filterDmCandidates({
        users: withBot,
        currentUserId: "u1",
        selectedIds: [],
        query: "zoo",
      }),
    ).toEqual([]);
  });

  it("offers approved DM-enabled bots for plain DMs but not for encrypted DMs", () => {
    const zoobot: DmUser = {
      id: "bot-zoobot",
      user_name: "zoobot",
      display_name: "Zoo Bot",
      is_bot: true,
      bot_dm_enabled: true,
    };
    const withBot: DmUser[] = [...users, zoobot];
    expect(
      filterDmCandidates({
        users: withBot,
        currentUserId: "u1",
        selectedIds: [],
        query: "zoo",
      }).map((user) => user.id),
    ).toEqual(["bot-zoobot"]);
    expect(
      filterDmCandidates({
        users: withBot,
        currentUserId: "u1",
        selectedIds: [],
        query: "zoo",
        encrypted: true,
      }),
    ).toEqual([]);
    expect(canStartDmWith(zoobot)).toBe(true);
    expect(canStartDmWith(zoobot, true)).toBe(false);
    expect(canStartDmWith({ ...zoobot, is_deactivated: true })).toBe(false);
    expect(canStartDmWith({ is_bot: false, is_deactivated: true })).toBe(false);
    expect(canStartDmWith({ is_bot: false }, true)).toBe(true);
  });

  it("keeps the maximum group size at ten including yourself", () => {
    expect(DM_MAX_MEMBERS).toBe(10);
    expect(DM_MAX_TARGETS).toBe(9);
  });
});

describe("waitForDmAvailability", () => {
  it("returns true when the channel and current membership are already available", async () => {
    let slept = false;
    const source = {
      channels: { has: (channelId: string) => channelId === "channel-1" },
      channelUsers: { has: (key: string) => key === "user-1:channel-1" },
    };
    await expect(
      waitForDmAvailability(source, "channel-1", "user-1", {
        sleep: async () => {
          slept = true;
        },
      }),
    ).resolves.toBe(true);
    expect(slept).toBe(false);
  });

  it("waits for both shapes to reflect the new DM", async () => {
    let now = 0;
    const memberships = new Set<string>();
    const source = {
      channels: { has: (channelId: string) => channelId === "channel-1" },
      channelUsers: { has: (key: string) => memberships.has(key) },
    };
    const result = await waitForDmAvailability(source, "channel-1", "user-1", {
      timeoutMs: 1_000,
      pollMs: 100,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        memberships.add("user-1:channel-1");
      },
    });
    expect(result).toBe(true);
    expect(now).toBe(100);
  });

  it("returns false when the shapes do not reflect the DM before the timeout", async () => {
    let now = 0;
    const source = {
      channels: { has: () => false },
      channelUsers: { has: () => false },
    };
    const result = await waitForDmAvailability(source, "channel-1", "user-1", {
      timeoutMs: 250,
      pollMs: 100,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result).toBe(false);
    expect(now).toBe(300);
  });
});
