import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_NOTES_REORDER_STATE,
  isNotesReorderActive,
  isNotesReorderDirty,
  isNotesReorderSaving,
  notesReorderReducer,
  type NotesReorderState,
} from "./notesReorderReducer";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("notesReorderReducer", () => {
  it("handles preparing -> ready -> move -> save lifecycle with requestId gating", () => {
    let state: NotesReorderState = deepFreeze(INITIAL_NOTES_REORDER_STATE);
    expect(isNotesReorderActive(state)).toBe(false);
    expect(isNotesReorderDirty(state)).toBe(false);
    expect(isNotesReorderSaving(state)).toBe(false);

    // CANCEL when already idle returns exact prev
    expect(Object.is(notesReorderReducer(state, { type: "CANCEL" }), state)).toBe(true);

    state = deepFreeze(notesReorderReducer(state, { type: "START_PREPARE", requestId: 1 }));
    expect(state).toEqual({ kind: "preparing", requestId: 1 });
    expect(isNotesReorderActive(state)).toBe(true);

    // Stale prepare completion returns exact previous state
    expect(
      Object.is(
        notesReorderReducer(state, {
          type: "PREPARE_SUCCEEDED",
          requestId: 99,
          noteIds: ["a", "b"],
        }),
        state,
      ),
    ).toBe(true);

    // Prepare failure returns to idle
    expect(notesReorderReducer(state, { type: "PREPARE_FAILED", requestId: 1 })).toEqual({
      kind: "idle",
    });

    state = deepFreeze(
      notesReorderReducer(state, {
        type: "PREPARE_SUCCEEDED",
        requestId: 1,
        noteIds: ["a", "b", "c"],
      }),
    );
    expect(state).toEqual({
      kind: "ready",
      expectedIds: ["a", "b", "c"],
      draftIds: ["a", "b", "c"],
      error: null,
    });
    expect(isNotesReorderDirty(state)).toBe(false);

    // Submitting save when not dirty returns exact prev
    expect(
      Object.is(notesReorderReducer(state, { type: "SUBMIT_SAVE", requestId: 2 }), state),
    ).toBe(true);

    // Out-of-bounds moves return exact prev
    expect(Object.is(notesReorderReducer(state, { type: "MOVE_UP", index: 0 }), state)).toBe(true);
    expect(Object.is(notesReorderReducer(state, { type: "MOVE_UP", index: -1 }), state)).toBe(true);
    expect(Object.is(notesReorderReducer(state, { type: "MOVE_DOWN", index: 2 }), state)).toBe(
      true,
    );
    expect(
      Object.is(notesReorderReducer(state, { type: "MOVE_TO", fromIndex: 1, toIndex: 1 }), state),
    ).toBe(true);
    expect(
      Object.is(notesReorderReducer(state, { type: "MOVE_TO", fromIndex: 0, toIndex: 5 }), state),
    ).toBe(true);

    // Move 'b' up -> ["b", "a", "c"]
    state = deepFreeze(notesReorderReducer(state, { type: "MOVE_UP", index: 1 }));
    expect(state.kind === "ready" && state.draftIds).toEqual(["b", "a", "c"]);
    expect(isNotesReorderDirty(state)).toBe(true);

    // Move 'b' back down -> ["a", "b", "c"] (clean again!)
    const back = notesReorderReducer(state, { type: "MOVE_DOWN", index: 0 });
    expect(back.kind === "ready" && back.draftIds).toEqual(["a", "b", "c"]);
    expect(isNotesReorderDirty(back)).toBe(false);

    // Save flow
    const saving = deepFreeze(notesReorderReducer(state, { type: "SUBMIT_SAVE", requestId: 2 }));
    expect(isNotesReorderSaving(saving)).toBe(true);
    expect(isNotesReorderDirty(saving)).toBe(true);

    // Stale save completion returns exact prev
    expect(
      Object.is(notesReorderReducer(saving, { type: "SAVE_SUCCEEDED", requestId: 1 }), saving),
    ).toBe(true);

    // 503 / network failure preserves draftIds for retry
    const failed = deepFreeze(
      notesReorderReducer(saving, { type: "SAVE_FAILED", requestId: 2, error: "network" }),
    );
    expect(failed).toEqual({
      kind: "ready",
      expectedIds: ["a", "b", "c"],
      draftIds: ["b", "a", "c"],
      error: "network",
    });

    // 409 conflict enters conflict state without auto-reapplying
    const conflict = deepFreeze(
      notesReorderReducer(saving, { type: "SAVE_CONFLICT", requestId: 2 }),
    );
    expect(conflict).toEqual({
      kind: "conflict",
      expectedIds: ["a", "b", "c"],
      draftIds: ["b", "a", "c"],
      error: "orderConflict",
    });
    // Reload from conflict starts fresh prepare
    const reloading = notesReorderReducer(conflict, { type: "START_PREPARE", requestId: 3 });
    expect(reloading).toEqual({ kind: "preparing", requestId: 3 });

    // ACCESS_LOST exits to idle
    expect(notesReorderReducer(conflict, { type: "ACCESS_LOST" })).toEqual({ kind: "idle" });

    // Successful save returns idle
    expect(notesReorderReducer(saving, { type: "SAVE_SUCCEEDED", requestId: 2 })).toEqual({
      kind: "idle",
    });
  });

  it("supports RESET_ORDER and preserves permutation bijection and move-inverse across seeded random moves", () => {
    const initial = ["n0", "n1", "n2", "n3", "n4", "n5", "n6"];
    let state: NotesReorderState = notesReorderReducer(
      notesReorderReducer(INITIAL_NOTES_REORDER_STATE, { type: "START_PREPARE", requestId: 1 }),
      { type: "PREPARE_SUCCEEDED", requestId: 1, noteIds: initial },
    );
    const rng = mulberry32(0xabcdef01);

    for (let i = 0; i < 150; i += 1) {
      const from = Math.floor(rng() * initial.length);
      const to = Math.floor(rng() * initial.length);
      const next = notesReorderReducer(state, { type: "MOVE_TO", fromIndex: from, toIndex: to });
      expect(next.kind).toBe("ready");
      if (next.kind === "ready") {
        // Permutation bijection: exact same multiset of IDs
        expect([...next.draftIds].sort()).toEqual([...initial].sort());
        // Inverse move restores exact previous order
        const undone = notesReorderReducer(next, { type: "MOVE_TO", fromIndex: to, toIndex: from });
        if (undone.kind === "ready" && state.kind === "ready") {
          expect(undone.draftIds).toEqual(state.draftIds);
        }
      }
      state = next;
    }

    const reset = notesReorderReducer(state, { type: "RESET_ORDER" });
    expect(reset.kind === "ready" && reset.draftIds).toEqual(initial);
    expect(isNotesReorderDirty(reset)).toBe(false);
    // Repeated RESET_ORDER when clean returns exact prev
    expect(Object.is(notesReorderReducer(reset, { type: "RESET_ORDER" }), reset)).toBe(true);
  });

  it("gates PREPARE_FAILED, SAVE_CONFLICT, SAVE_FAILED by kind/requestId and clears error on RESET_ORDER", () => {
    // PREPARE_FAILED ignored when idle or stale requestId
    expect(
      Object.is(
        notesReorderReducer(INITIAL_NOTES_REORDER_STATE, { type: "PREPARE_FAILED", requestId: 1 }),
        INITIAL_NOTES_REORDER_STATE,
      ),
    ).toBe(true);
    const preparing = deepFreeze(
      notesReorderReducer(INITIAL_NOTES_REORDER_STATE, { type: "START_PREPARE", requestId: 10 }),
    );
    expect(
      Object.is(
        notesReorderReducer(preparing, { type: "PREPARE_FAILED", requestId: 9 }),
        preparing,
      ),
    ).toBe(true);

    // Prepare -> move -> save -> verify stale SAVE_CONFLICT / SAVE_FAILED ignored
    const ready = deepFreeze(
      notesReorderReducer(preparing, {
        type: "PREPARE_SUCCEEDED",
        requestId: 10,
        noteIds: ["a", "b"],
      }),
    );
    expect(
      Object.is(notesReorderReducer(ready, { type: "SAVE_CONFLICT", requestId: 20 }), ready),
    ).toBe(true);
    expect(
      Object.is(
        notesReorderReducer(ready, { type: "SAVE_FAILED", requestId: 20, error: "network" }),
        ready,
      ),
    ).toBe(true);

    const moved = deepFreeze(notesReorderReducer(ready, { type: "MOVE_UP", index: 1 }));
    const saving = deepFreeze(notesReorderReducer(moved, { type: "SUBMIT_SAVE", requestId: 20 }));
    expect(
      Object.is(notesReorderReducer(saving, { type: "SAVE_CONFLICT", requestId: 19 }), saving),
    ).toBe(true);
    expect(
      Object.is(
        notesReorderReducer(saving, { type: "SAVE_FAILED", requestId: 19, error: "network" }),
        saving,
      ),
    ).toBe(true);

    // Conflict state is considered dirty
    const conflict = notesReorderReducer(saving, { type: "SAVE_CONFLICT", requestId: 20 });
    expect(isNotesReorderDirty(conflict)).toBe(true);

    // RESET_ORDER on ready state with error (even after moving back to clean order via failed save on clean? No, test error cleared on clean state)
    const readyWithError: NotesReorderState = {
      kind: "ready",
      expectedIds: ["a", "b"],
      draftIds: ["a", "b"],
      error: "network",
    };
    const cleared = notesReorderReducer(readyWithError, { type: "RESET_ORDER" });
    expect(cleared).toEqual({
      kind: "ready",
      expectedIds: ["a", "b"],
      draftIds: ["a", "b"],
      error: null,
    });
  });
});
