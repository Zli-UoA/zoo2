import { describe, expect, it } from "vite-plus/test";

import { stripNotesSearch, validateChannelSearch, type ChannelSearch } from "./channelSearch";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("validateChannelSearch", () => {
  it("preserves string message and thread while normalizing omitted notes params", () => {
    expect(validateChannelSearch({ message: "msg-1", thread: "th-1" })).toEqual({
      message: "msg-1",
      thread: "th-1",
      notes: undefined,
      note: undefined,
    });
  });

  it("drops non-string message and thread values", () => {
    expect(validateChannelSearch({ message: 123, thread: null })).toEqual({
      message: undefined,
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
  });

  it("accepts notes='active' with any non-empty note string", () => {
    expect(validateChannelSearch({ notes: "active", note: "note-1" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: "active",
      note: "note-1",
    });

    expect(validateChannelSearch({ notes: "active", note: "note with spaces & 日本語" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: "active",
      note: "note with spaces & 日本語",
    });
  });

  it("opens the note list for legacy notes='deleted' links and drops the deleted note id", () => {
    expect(validateChannelSearch({ notes: "deleted", note: "note-1" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: "active",
      note: undefined,
    });
  });

  it("accepts notes='active' when note is absent or empty string", () => {
    expect(validateChannelSearch({ notes: "active" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: "active",
      note: undefined,
    });

    expect(validateChannelSearch({ notes: "active", note: "" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: "active",
      note: undefined,
    });
  });

  it("rejects invalid notes values and drops note even when note is a valid string", () => {
    for (const badNotes of ["", "ACTIVE", "Deleted", "all", "trash", "true", 1, true, null, []]) {
      expect(validateChannelSearch({ notes: badNotes, note: "note-1" })).toEqual({
        message: undefined,
        thread: undefined,
        notes: undefined,
        note: undefined,
      });
    }
  });

  it("drops note when notes is absent", () => {
    expect(validateChannelSearch({ note: "orphan-note" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
  });

  it("drops non-string note even when notes is valid", () => {
    for (const badNote of [123, false, null, {}, ["note-1"]]) {
      expect(validateChannelSearch({ notes: "active", note: badNote })).toEqual({
        message: undefined,
        thread: undefined,
        notes: "active",
        note: undefined,
      });
    }
  });

  it("is pure and does not mutate the input record", () => {
    const input = Object.freeze({
      message: "m1",
      thread: "t1",
      notes: "active",
      note: "n1",
      extra: "ignored",
    });
    const result = validateChannelSearch(input);
    expect(result).toEqual({
      message: "m1",
      thread: "t1",
      notes: "active",
      note: "n1",
    });
    expect("extra" in result).toBe(false);
  });

  it("satisfies idempotence and invariant properties across seeded random inputs", () => {
    const rng = mulberry32(0x5eed1234);
    const pool: unknown[] = [
      undefined,
      null,
      "",
      "active",
      "deleted",
      "ACTIVE",
      "other",
      "note-123",
      " ",
      0,
      42,
      true,
      ["active"],
      { notes: "active" },
    ];
    const pick = () => pool[Math.floor(rng() * pool.length)];

    for (let i = 0; i < 200; i += 1) {
      const raw = {
        message: pick(),
        thread: pick(),
        notes: pick(),
        note: pick(),
      };
      const first = validateChannelSearch(raw);
      const second = validateChannelSearch(first as Record<string, unknown>);
      expect(second).toEqual(first);
      if (first.notes === undefined) {
        expect(first.note).toBeUndefined();
      } else {
        expect(first.notes).toBe("active");
        if (first.note !== undefined) {
          expect(typeof first.note).toBe("string");
          expect(first.note.length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("stripNotesSearch", () => {
  it("removes notes and note while preserving message and thread", () => {
    const prev: ChannelSearch = Object.freeze({
      message: "m-1",
      thread: "t-1",
      notes: "active",
      note: "n-1",
    });
    expect(stripNotesSearch(prev)).toEqual({
      message: "m-1",
      thread: "t-1",
      notes: undefined,
      note: undefined,
    });
  });

  it("allows overriding message or thread while stripping notes params", () => {
    const prev: ChannelSearch = Object.freeze({
      message: "m-1",
      thread: "t-1",
      notes: "active",
      note: "n-2",
    });
    expect(stripNotesSearch(prev, { message: "m-2", thread: undefined })).toEqual({
      message: "m-2",
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
  });

  it("preserves unspecified fields when overrides only sets one key", () => {
    const prev: ChannelSearch = Object.freeze({
      message: "m-1",
      thread: "t-1",
      notes: "active",
      note: "n-1",
    });
    expect(stripNotesSearch(prev, { thread: "t-2" })).toEqual({
      message: "m-1",
      thread: "t-2",
      notes: undefined,
      note: undefined,
    });
  });
});
