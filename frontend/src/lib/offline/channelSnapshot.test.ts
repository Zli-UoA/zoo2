// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ChannelRow } from "../electric/types";
import {
  CHANNEL_SNAPSHOT_LIMIT,
  applyChannelSnapshotRows,
  buildChannelSnapshotRows,
  channelSnapshotCollectionId,
  channelSnapshotKey,
  channelSnapshotTopicsKey,
  clearChannelSnapshotCaches,
  diffChannelSnapshotRows,
  getChannelSnapshotCollection,
  isChannelSnapshotStorageValid,
  mirrorChannelSnapshot,
  normalizeChannelSnapshotRows,
  readChannelSnapshotRows,
  readChannelSnapshotTopics,
  resolveChannelSnapshotUserId,
  validateChannelSnapshotRow,
  writeChannelSnapshotTopics,
  type ChannelSnapshotCollection,
} from "./channelSnapshot";

const GENERAL = "11111111-1111-4111-8111-111111111111";
const RANDOM = "22222222-2222-4222-8222-222222222222";
const DEV = "33333333-3333-4333-8333-333333333333";

function channel(id: string, channelName: string, overrides: Partial<ChannelRow> = {}): ChannelRow {
  return {
    id,
    channel_name: channelName,
    description: null,
    created_user_id: "user-other",
    is_private: false,
    is_dm: false,
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
    ...overrides,
  } as ChannelRow;
}

function seedRaw(userId: string, entries: Record<string, unknown>): void {
  const raw: Record<string, unknown> = {};
  for (const [key, data] of Object.entries(entries)) {
    raw[`s:${key}`] = { versionKey: `v-${key}`, data };
  }
  window.localStorage.setItem(channelSnapshotKey(userId), JSON.stringify(raw));
}

function loadRows(collection: ChannelSnapshotCollection) {
  const subscription = collection.subscribeChanges(() => {}, { includeInitialState: true });
  const rows = normalizeChannelSnapshotRows([...collection.values()]);
  subscription.unsubscribe();
  return rows;
}

beforeEach(() => {
  clearChannelSnapshotCaches();
  window.localStorage.clear();
});

describe("channel snapshot keys", () => {
  it("uses a versioned per-user key and collection id", () => {
    expect(channelSnapshotKey("alice")).toBe("zoo.channel-snapshot.v2:alice");
    expect(channelSnapshotCollectionId("alice")).toBe("zoo.channel-snapshot.v2:alice");
    expect(channelSnapshotKey("bob")).not.toBe(channelSnapshotKey("alice"));
    expect(channelSnapshotCollectionId("bob")).not.toBe(channelSnapshotCollectionId("alice"));
  });

  it("clears every snapshot key and the in-memory collections on logout", async () => {
    const alice = getChannelSnapshotCollection("alice")!;
    await mirrorChannelSnapshot("alice", [{ channel_id: GENERAL, channel_name: "general" }]);
    await mirrorChannelSnapshot("bob", [{ channel_id: RANDOM, channel_name: "random" }]);
    window.localStorage.setItem("zoo.channel-pins.v1:alice", "keep-other-namespace");
    window.localStorage.setItem("unrelated", "keep");

    clearChannelSnapshotCaches();

    expect(window.localStorage.getItem(channelSnapshotKey("alice"))).toBeNull();
    expect(window.localStorage.getItem(channelSnapshotKey("bob"))).toBeNull();
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
    const fresh = getChannelSnapshotCollection("alice")!;
    expect(fresh).not.toBe(alice);
    expect(loadRows(fresh)).toEqual([]);
  });
});

describe("buildChannelSnapshotRows", () => {
  it("keeps only joined, unarchived, non-DM, undeleted channels", () => {
    const rows = buildChannelSnapshotRows(
      [
        channel(GENERAL, "general"),
        channel(RANDOM, "random", { is_private: true }),
        channel(DEV, "dev", { archive_at: "2026-01-02 00:00:00.000" }),
        channel("dm-1", "dm:user-alice:user-bob", { is_dm: true }),
        channel("gone-1", "gone", { deleted_at: "2026-01-02 00:00:00.000" }),
        channel("other-1", "not-joined"),
      ],
      new Set([GENERAL, RANDOM, DEV, "dm-1", "gone-1"]),
    );
    expect(rows).toEqual([
      { channel_id: GENERAL, channel_name: "general" },
      { channel_id: RANDOM, channel_name: "random", is_private: true },
    ]);
  });

  it("keeps the NSFW flag so the placeholder row can show the label", () => {
    const rows = buildChannelSnapshotRows(
      [channel(GENERAL, "general", { is_nsfw: true }), channel(RANDOM, "random")],
      new Set([GENERAL, RANDOM]),
    );
    expect(rows).toEqual([
      { channel_id: GENERAL, channel_name: "general", is_nsfw: true },
      { channel_id: RANDOM, channel_name: "random" },
    ]);
  });

  it("keeps private and encrypted flags so placeholder rows match the real icons", () => {
    const rows = buildChannelSnapshotRows(
      [
        channel(GENERAL, "general", { is_private: true }),
        channel(RANDOM, "random", { encrypted: true }),
      ],
      new Set([GENERAL, RANDOM]),
    );
    expect(rows).toEqual([
      { channel_id: GENERAL, channel_name: "general", is_private: true },
      { channel_id: RANDOM, channel_name: "random", encrypted: true },
    ]);
  });

  it("deduplicates channels and stops at the limit", () => {
    const many = Array.from({ length: CHANNEL_SNAPSHOT_LIMIT + 5 }, (_, index) =>
      channel(`channel-${index}`, `channel-${index}`),
    );
    const rows = buildChannelSnapshotRows([...many, many[0]!], new Set(many.map((row) => row.id)));
    expect(rows).toHaveLength(CHANNEL_SNAPSHOT_LIMIT);
    expect(rows[0]).toEqual({ channel_id: "channel-0", channel_name: "channel-0" });
  });
});

describe("snapshot row validation", () => {
  it("rejects rows that cannot be displayed", () => {
    expect(validateChannelSnapshotRow({ channel_id: GENERAL, channel_name: "general" })).toEqual({
      channel_id: GENERAL,
      channel_name: "general",
    });
    // NSFW は true のときだけ残し、古い控え（未設定）は false として扱う。
    expect(
      validateChannelSnapshotRow({ channel_id: GENERAL, channel_name: "general", is_nsfw: true }),
    ).toEqual({ channel_id: GENERAL, channel_name: "general", is_nsfw: true });
    expect(
      validateChannelSnapshotRow({ channel_id: GENERAL, channel_name: "general", is_nsfw: "yes" }),
    ).toEqual({ channel_id: GENERAL, channel_name: "general" });
    expect(
      validateChannelSnapshotRow({
        channel_id: GENERAL,
        channel_name: "general",
        is_private: true,
        encrypted: true,
      }),
    ).toEqual({ channel_id: GENERAL, channel_name: "general", is_private: true, encrypted: true });
    expect(validateChannelSnapshotRow({ channel_id: GENERAL })).toBeNull();
    expect(validateChannelSnapshotRow({ channel_id: "", channel_name: "general" })).toBeNull();
    expect(validateChannelSnapshotRow({ channel_id: GENERAL, channel_name: 42 })).toBeNull();
    expect(validateChannelSnapshotRow(null)).toBeNull();
    expect(validateChannelSnapshotRow("general")).toBeNull();
  });

  it("normalizes display rows by dropping invalid ones, deduping and sorting by name", () => {
    expect(
      normalizeChannelSnapshotRows([
        { channel_id: RANDOM, channel_name: "random" },
        { channel_id: GENERAL, channel_name: "general" },
        { channel_id: GENERAL, channel_name: "duplicate" },
        { channel_id: DEV },
        null,
      ]),
    ).toEqual([
      { channel_id: GENERAL, channel_name: "general" },
      { channel_id: RANDOM, channel_name: "random" },
    ]);
  });
});

describe("diffChannelSnapshotRows", () => {
  it("computes inserts, updates and deletes", () => {
    const diff = diffChannelSnapshotRows(
      [
        { channel_id: GENERAL, channel_name: "general" },
        { channel_id: RANDOM, channel_name: "old-random" },
        { channel_id: "stale", channel_name: "stale" },
        { channel_id: DEV },
      ],
      [
        { channel_id: GENERAL, channel_name: "general" },
        { channel_id: RANDOM, channel_name: "random" },
        { channel_id: DEV, channel_name: "dev" },
        { channel_id: "new-1", channel_name: "new" },
      ],
    );
    expect(diff.inserts).toEqual([{ channel_id: "new-1", channel_name: "new" }]);
    expect(diff.updates).toEqual([
      { channel_id: RANDOM, channel_name: "random" },
      { channel_id: DEV, channel_name: "dev" },
    ]);
    expect(diff.deletes).toEqual(["stale"]);
  });

  it("updates a row when only the NSFW flag changes", () => {
    const diff = diffChannelSnapshotRows(
      [{ channel_id: GENERAL, channel_name: "general" }],
      [{ channel_id: GENERAL, channel_name: "general", is_nsfw: true }],
    );
    expect(diff.updates).toEqual([{ channel_id: GENERAL, channel_name: "general", is_nsfw: true }]);
    // 非公開・暗号化の印が変わったときも行を更新する。
    expect(
      diffChannelSnapshotRows(
        [{ channel_id: GENERAL, channel_name: "general" }],
        [{ channel_id: GENERAL, channel_name: "general", is_private: true, encrypted: true }],
      ).updates,
    ).toEqual([
      { channel_id: GENERAL, channel_name: "general", is_private: true, encrypted: true },
    ]);
    expect(
      diffChannelSnapshotRows(
        [{ channel_id: GENERAL, channel_name: "general", is_nsfw: true }],
        [{ channel_id: GENERAL, channel_name: "general", is_nsfw: true }],
      ),
    ).toEqual({ inserts: [], updates: [], deletes: [] });
  });

  it("is empty when the snapshot already matches", () => {
    const rows = [{ channel_id: GENERAL, channel_name: "general" }];
    expect(diffChannelSnapshotRows(rows, rows)).toEqual({
      inserts: [],
      updates: [],
      deletes: [],
    });
  });
});

describe("channel snapshot storage", () => {
  it("only treats shapes the collection library cannot load as broken", () => {
    expect(isChannelSnapshotStorageValid(null)).toBe(true);
    expect(isChannelSnapshotStorageValid("{broken")).toBe(false);
    expect(isChannelSnapshotStorageValid("[]")).toBe(false);
    expect(
      isChannelSnapshotStorageValid(
        JSON.stringify({
          [`s:${GENERAL}`]: {
            versionKey: "v1",
            data: { channel_id: GENERAL, channel_name: "general" },
          },
        }),
      ),
    ).toBe(true);
    // 名前が壊れた行はライブラリ自体は読める。表示側で落とす。
    expect(
      isChannelSnapshotStorageValid(
        JSON.stringify({ [`s:${GENERAL}`]: { versionKey: "v1", data: { channel_id: GENERAL } } }),
      ),
    ).toBe(true);
    expect(
      isChannelSnapshotStorageValid(
        JSON.stringify({
          [`s:${GENERAL}`]: {
            versionKey: "v1",
            data: { channel_id: RANDOM, channel_name: "random" },
          },
        }),
      ),
    ).toBe(false);
  });

  it("does not show legacy v1 rows whose NSFW flag is unknown", () => {
    const legacyKey = "zoo.channel-snapshot.v1:alice";
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({
        [`s:${GENERAL}`]: {
          versionKey: "v1",
          data: { channel_id: GENERAL, channel_name: "general" },
        },
      }),
    );
    expect(readChannelSnapshotRows("alice")).toEqual([]);
    expect(window.localStorage.getItem(legacyKey)).toBeNull();
  });

  it("falls back to an empty snapshot when the stored JSON is broken", () => {
    window.localStorage.setItem(channelSnapshotKey("alice"), "{broken");
    const collection = getChannelSnapshotCollection("alice")!;
    expect(loadRows(collection)).toEqual([]);
  });

  it("shows valid rows and ignores invalid ones from the same snapshot", () => {
    seedRaw("alice", {
      [GENERAL]: { channel_id: GENERAL, channel_name: "general" },
      [RANDOM]: { channel_id: RANDOM },
      [DEV]: { channel_id: DEV, channel_name: "dev" },
    });
    const collection = getChannelSnapshotCollection("alice")!;
    expect(loadRows(collection)).toEqual([
      { channel_id: DEV, channel_name: "dev" },
      { channel_id: GENERAL, channel_name: "general" },
    ]);
  });

  it("mirrors into localStorage in one transaction and rewrites nothing when unchanged", async () => {
    const changed = await mirrorChannelSnapshot("alice", [
      { channel_id: GENERAL, channel_name: "general" },
      { channel_id: RANDOM, channel_name: "random" },
    ]);
    expect(changed).toBe(true);
    const rawAfterInsert = window.localStorage.getItem(channelSnapshotKey("alice"));
    expect(rawAfterInsert).toContain(`"s:${GENERAL}"`);

    const unchanged = await mirrorChannelSnapshot("alice", [
      { channel_id: GENERAL, channel_name: "general" },
      { channel_id: RANDOM, channel_name: "random" },
    ]);
    expect(unchanged).toBe(false);
    expect(window.localStorage.getItem(channelSnapshotKey("alice"))).toBe(rawAfterInsert);

    const updated = await mirrorChannelSnapshot("alice", [
      { channel_id: GENERAL, channel_name: "general-updated" },
      { channel_id: DEV, channel_name: "dev" },
    ]);
    expect(updated).toBe(true);
    const collection = getChannelSnapshotCollection("alice")!;
    expect(loadRows(collection)).toEqual([
      { channel_id: DEV, channel_name: "dev" },
      { channel_id: GENERAL, channel_name: "general-updated" },
    ]);
  });

  it("deletes stale stored rows that are no longer joined on the next mirror", async () => {
    seedRaw("alice", {
      [GENERAL]: { channel_id: GENERAL, channel_name: "general" },
      [RANDOM]: { channel_id: RANDOM, channel_name: "random" },
    });
    const collection = getChannelSnapshotCollection("alice")!;
    await applyChannelSnapshotRows(collection, [{ channel_id: GENERAL, channel_name: "general" }]);
    expect(loadRows(collection)).toEqual([{ channel_id: GENERAL, channel_name: "general" }]);
    expect(window.localStorage.getItem(channelSnapshotKey("alice"))).not.toContain(RANDOM);
  });
});

describe("readChannelSnapshotRows", () => {
  it("reads saved rows synchronously, dropping invalid ones and sorting by name", () => {
    seedRaw("alice", {
      [GENERAL]: { channel_id: GENERAL, channel_name: "general" },
      [RANDOM]: { channel_id: RANDOM },
      [DEV]: { channel_id: DEV, channel_name: "dev" },
    });
    expect(readChannelSnapshotRows("alice")).toEqual([
      { channel_id: DEV, channel_name: "dev" },
      { channel_id: GENERAL, channel_name: "general" },
    ]);
  });

  it("returns an empty list when nothing is saved or the user id is empty", () => {
    expect(readChannelSnapshotRows("alice")).toEqual([]);
    expect(readChannelSnapshotRows("")).toEqual([]);
  });

  it("returns an empty list when the stored snapshot is broken", () => {
    window.localStorage.setItem(channelSnapshotKey("alice"), "{broken");
    expect(readChannelSnapshotRows("alice")).toEqual([]);
  });
});

describe("resolveChannelSnapshotUserId", () => {
  it("shows the snapshot only for a restored or verified current user", () => {
    expect(
      resolveChannelSnapshotUserId({ currentUserId: "alice", isLoading: true, isRestored: true }),
    ).toBe("alice");
    expect(resolveChannelSnapshotUserId({ currentUserId: "alice", isLoading: false })).toBe(
      "alice",
    );
    expect(resolveChannelSnapshotUserId({ currentUserId: null, isLoading: true })).toBeNull();
    // 検証中に別ユーザーへ切り替わっても、解決前は新しい控えを出さない。
    expect(resolveChannelSnapshotUserId({ currentUserId: "bob", isLoading: true })).toBeNull();
  });
});

describe("channel snapshot topics", () => {
  const API = "https://api.example.test";
  it("round-trips the theme topics per workspace and user and clears them on logout", () => {
    writeChannelSnapshotTopics(API, "alice", [{ prefix: "dev-", name: "開発" }]);
    expect(readChannelSnapshotTopics(API, "alice")).toEqual([{ prefix: "dev-", name: "開発" }]);
    // 接続先が違えば別の控えとして扱う。
    expect(readChannelSnapshotTopics("https://other.example.test", "alice")).toBeNull();
    expect(readChannelSnapshotTopics(API, "bob")).toBeNull();
    expect(window.localStorage.getItem(channelSnapshotTopicsKey(API, "alice"))).toContain("dev-");

    clearChannelSnapshotCaches();

    expect(readChannelSnapshotTopics(API, "alice")).toBeNull();
    expect(window.localStorage.getItem(channelSnapshotTopicsKey(API, "alice"))).toBeNull();
  });

  it("returns null for broken or empty-user topics", () => {
    window.localStorage.setItem(channelSnapshotTopicsKey(API, "alice"), "{broken");
    expect(readChannelSnapshotTopics(API, "alice")).toBeNull();
    window.localStorage.setItem(
      channelSnapshotTopicsKey(API, "alice"),
      JSON.stringify([{ prefix: 1 }]),
    );
    expect(readChannelSnapshotTopics(API, "alice")).toBeNull();
    expect(readChannelSnapshotTopics(API, "")).toBeNull();
  });
});

// このテストで実ストレージへの書き込みを止める（`blocked`）ため、ファイルの最後に置く。
describe("channel snapshot storage quota", () => {
  it("still removes the stored snapshot on logout after a quota failure", async () => {
    await mirrorChannelSnapshot("alice", [{ channel_id: GENERAL, channel_name: "general" }]);
    expect(window.localStorage.getItem(channelSnapshotKey("alice"))).toContain(GENERAL);

    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      await mirrorChannelSnapshot("alice", [
        { channel_id: GENERAL, channel_name: "general-updated" },
      ]);
    } finally {
      setItem.mockRestore();
    }

    clearChannelSnapshotCaches();

    expect(window.localStorage.getItem(channelSnapshotKey("alice"))).toBeNull();
  });
});
