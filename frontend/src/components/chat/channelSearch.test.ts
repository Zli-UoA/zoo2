import { describe, expect, it } from "vite-plus/test";

import type { ChannelRow } from "../../lib/electric/types";
import {
  buildLeaveDateMap,
  compareByLeaveDate,
  filterDiscoverableChannels,
  filterJoinedChannels,
  isChannelJoinable,
  sortChannels,
} from "./channelSearch";

function channel(
  id: string,
  channel_name: string,
  options: { isPrivate?: boolean; archived?: boolean } = {},
): ChannelRow {
  return {
    id,
    channel_name,
    description: null,
    created_user_id: "user-1",
    is_private: options.isPrivate ?? false,
    is_dm: false,
    created_at: "2026-01-02 00:00:00.000",
    updated_at: null,
    archive_at: options.archived ? "2026-01-03 00:00:00.000" : null,
    deleted_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
  };
}

const channels = [
  channel("c1", "general"),
  channel("c2", "Random"),
  channel("c3", "dev-frontend", { isPrivate: true }),
  channel("c4", "design"),
  channel("c5", "old-town", { archived: true }),
];

describe("filterJoinedChannels", () => {
  it("keeps only joined channels in the original order", () => {
    expect(filterJoinedChannels(channels, new Set(["c4", "c1"])).map((entry) => entry.id)).toEqual([
      "c1",
      "c4",
    ]);
  });

  it("includes private channels but hides archived ones even when joined", () => {
    expect(filterJoinedChannels(channels, new Set(["c3", "c5"])).map((entry) => entry.id)).toEqual([
      "c3",
    ]);
  });
});

describe("isChannelJoinable", () => {
  it("allows public channels that are not archived", () => {
    expect(isChannelJoinable(channel("c1", "general"))).toBe(true);
  });

  it("rejects private and archived channels", () => {
    expect(isChannelJoinable(channel("c1", "general", { isPrivate: true }))).toBe(false);
    expect(isChannelJoinable(channel("c1", "general", { archived: true }))).toBe(false);
  });
});

describe("filterDiscoverableChannels", () => {
  it("excludes joined, private and archived channels by default", () => {
    expect(
      filterDiscoverableChannels(channels, new Set(["c1"]), "").map((entry) => entry.id),
    ).toEqual(["c2", "c4"]);
  });

  it("keeps archived ones when they are included", () => {
    expect(
      filterDiscoverableChannels(channels, new Set(["c1"]), "", { includeArchived: true }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["c2", "c4", "c5"]);
  });

  it("keeps joined private archived channels but not unjoined private ones", () => {
    const privateArchived = channel("c6", "secret-old", { isPrivate: true, archived: true });
    const unjoined = channel("c7", "secret-other", { isPrivate: true, archived: true });
    const all = [...channels, privateArchived, unjoined];
    expect(filterJoinedChannels(all, new Set(["c6"]))).toEqual([]);
    expect(
      filterDiscoverableChannels(all, new Set(["c6"]), "secret", { includeArchived: true }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["c6"]);
  });

  it("keeps joined archived channels because the sidebar hides them", () => {
    expect(
      filterDiscoverableChannels(channels, new Set(["c1", "c5"]), "", {
        includeArchived: true,
      }).map((entry) => entry.id),
    ).toEqual(["c2", "c4", "c5"]);
  });

  it("keeps archived channels so they can be shown as unavailable", () => {
    const result = filterDiscoverableChannels(channels, new Set(), "old", {
      includeArchived: true,
    });
    expect(result.map((entry) => entry.id)).toEqual(["c5"]);
    expect(isChannelJoinable(result[0])).toBe(false);
  });
});

describe("sortChannels", () => {
  const ids = (list: ChannelRow[]) => list.map((entry) => entry.id);

  it("compares creation times across space-separated and ISO formats", () => {
    const mixed = [
      { ...channel("x", "x"), created_at: "2026-03-01 23:00:00.000" },
      { ...channel("y", "y"), created_at: "2026-03-01T00:00:00.000Z" },
    ];
    expect(ids(sortChannels(mixed, "created-desc"))).toEqual(["x", "y"]);
    expect(ids(sortChannels(mixed, "created-asc"))).toEqual(["y", "x"]);
  });
});

describe("buildLeaveDateMap", () => {
  it("keeps leave dates only for channels the user is no longer in", () => {
    const map = buildLeaveDateMap(
      [
        { user_id: "me", channel_id: "left", left_at: "2026-02-01 00:00:00.000" },
        { user_id: "me", channel_id: "rejoined", left_at: "2026-02-02 00:00:00.000" },
      ],
      new Set(["rejoined"]),
    );
    expect([...map.entries()]).toEqual([["left", "2026-02-01 00:00:00.000"]]);
  });
});

describe("compareByLeaveDate", () => {
  const a = channel("a", "alpha");

  const d = channel("d", "delta");
  const leaveDates = new Map([
    ["a", "2026-02-01 00:00:00.000"],
    ["b", "2026-03-01 12:00:00.000"],
    ["c", "2026-03-01 12:00:00.000"],
  ]);
  const names = (channels: ChannelRow[]) => channels.map((channel) => channel.channel_name);

  it("puts channels without a leave date last in both directions, ordered by name", () => {
    const e = channel("e", "echo");
    for (const direction of ["newest", "oldest"] as const) {
      const sorted = [e, d, a].sort(compareByLeaveDate(leaveDates, direction));
      expect(names(sorted)).toEqual(["alpha", "delta", "echo"]);
    }
  });
});
