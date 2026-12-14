import { describe, expect, it } from "vite-plus/test";

import { displayReactionGroups, groupReactions, reactionUserLabel } from "./reactions";

const row = {
  id: "r1",
  message_id: "m1",
  user_id: "u1",
  emoji: "kitchen:1f600_2764",
  created_at: "2026-01-01T00:00:00Z",
};

describe("reaction groups", () => {
  it("handles missing reactions in cached message projections without crashing", () => {
    expect(groupReactions(undefined, "u1")).toEqual(new Map());
    expect(groupReactions(null, "u1")).toEqual(new Map());
    expect(groupReactions([], "u1")).toEqual(new Map());
  });
  it("distinguishes users with the same display name by username", () => {
    expect(reactionUserLabel({ display_name: "Alex", user_name: "alex1" })).toBe("Alex (@alex1)");
    expect(reactionUserLabel({ display_name: "Alex", user_name: "alex2" })).toBe("Alex (@alex2)");
  });
  it("counts people, combines equivalent Kitchen spellings and identifies only my reaction", () => {
    const result = groupReactions(
      [
        row,
        { ...row, id: "r2", user_id: "u2", emoji: "kitchen:2764-fe0f_1f600" },
        { ...row, id: "r3", user_id: "u2" },
        { ...row, id: "r4", message_id: "m2", user_id: "u2" },
      ],
      "u1",
    );
    expect(result.get("m1")).toEqual([
      { emoji: row.emoji, count: 2, ownId: "r1", userIds: ["u1", "u2"] },
    ]);
    expect(result.get("m2")).toEqual([
      { emoji: row.emoji, count: 1, ownId: null, userIds: ["u2"] },
    ]);
    expect(groupReactions([row], null).get("m1")?.[0].ownId).toBeNull();
  });
  it("groups display_data reactions per message and skips messages without them", () => {
    const displayData = (reactions: (typeof row)[]) => ({
      emojis: {},
      attachments: [],
      reactions,
      reply_count: 0,
    });
    const result = displayReactionGroups(
      [
        { id: "m1", display_data: displayData([row]) },
        { id: "m2", display_data: displayData([]) },
        { id: "m3" },
      ],
      "u1",
    );
    expect(result.get("m1")).toEqual([
      { emoji: row.emoji, count: 1, ownId: "r1", userIds: ["u1"] },
    ]);
    expect(result.has("m2")).toBe(false);
    expect(result.has("m3")).toBe(false);
  });
});

it("combines channel and federated people while retaining external account labels", () => {
  const remote = {
    ...row,
    id: "remote-like",
    user_id: "https://peer.example/users/alice",
    emoji: "👍",
    display_name: "Alice",
    user_name: "alice@peer.example",
  };
  const groups = groupReactions([{ ...row, emoji: "👍" }, remote], "u1").get("m1")!;
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({
    count: 2,
    ownId: "r1",
    userNames: { [remote.user_id]: "Alice (@alice@peer.example)" },
  });
});
