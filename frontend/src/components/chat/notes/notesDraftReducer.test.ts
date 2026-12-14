import { describe, expect, it } from "vite-plus/test";

import type { NoteDetail } from "../../../lib/api/channelNotes";
import {
  INITIAL_NOTES_DRAFT_STATE,
  canSubmitConflictOverwrite,
  isNotesDraftDirty,
  isNotesDraftSaving,
  notesDraftReducer,
  type NotesDraftAction,
  type NotesDraftState,
} from "./notesDraftReducer";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function makeNote(overrides: Partial<NoteDetail> = {}): NoteDetail {
  return {
    id: "note-1",
    channel_id: "ch-1",
    title: "Runbook",
    content: "initial body",
    position: 0,
    version: 3,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    ...overrides,
  };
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

describe("notesDraftReducer — create & edit lifecycle", () => {
  it("tracks dirty and saving states cleanly across create flow", () => {
    let state: NotesDraftState = deepFreeze(INITIAL_NOTES_DRAFT_STATE);
    expect(isNotesDraftDirty(state)).toBe(false);
    expect(isNotesDraftSaving(state)).toBe(false);

    state = deepFreeze(notesDraftReducer(state, { type: "START_CREATE" }));
    expect(state).toEqual({ kind: "creating", title: "", content: "", error: null });
    expect(isNotesDraftDirty(state)).toBe(false);

    state = deepFreeze(notesDraftReducer(state, { type: "SET_TITLE", title: "New Note" }));
    expect(isNotesDraftDirty(state)).toBe(true);

    // Reverting to empty returns clean
    state = deepFreeze(notesDraftReducer(state, { type: "SET_TITLE", title: "" }));
    expect(isNotesDraftDirty(state)).toBe(false);

    state = deepFreeze(notesDraftReducer(state, { type: "SET_CONTENT", content: "Body" }));
    expect(isNotesDraftDirty(state)).toBe(true);

    state = deepFreeze(notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 10 }));
    expect(state.kind).toBe("saving");
    expect(isNotesDraftSaving(state)).toBe(true);

    // Stale completion must return exact previous reference
    const stale = notesDraftReducer(state, { type: "SAVE_SUCCEEDED", requestId: 9 });
    expect(Object.is(stale, state)).toBe(true);

    // Failure returns to creating with draft preserved
    const failed = deepFreeze(
      notesDraftReducer(state, {
        type: "SAVE_FAILED",
        requestId: 10,
        error: "capacityExceeded",
      }),
    );
    expect(failed).toEqual({
      kind: "creating",
      title: "",
      content: "Body",
      error: "capacityExceeded",
    });

    // Editing clears previous error
    const edited = deepFreeze(notesDraftReducer(failed, { type: "SET_TITLE", title: "Fixed" }));
    expect(edited).toEqual({
      kind: "creating",
      title: "Fixed",
      content: "Body",
      error: null,
    });

    const saving2 = deepFreeze(notesDraftReducer(edited, { type: "SUBMIT_SAVE", requestId: 11 }));
    // SAVE_CONFLICT on creating origin is ignored (409 on create is capacity, not edit conflict)
    expect(
      Object.is(
        notesDraftReducer(saving2, {
          type: "SAVE_CONFLICT",
          requestId: 11,
          fetchLatestRequestId: 12,
        }),
        saving2,
      ),
    ).toBe(true);

    const done = notesDraftReducer(saving2, { type: "SAVE_SUCCEEDED", requestId: 11 });
    expect(done).toEqual({ kind: "idle" });
  });

  it("tracks dirty status accurately in edit flow and restores draft on save failure", () => {
    const note = makeNote();
    let state: NotesDraftState = deepFreeze(
      notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "START_EDIT", note }),
    );
    expect(isNotesDraftDirty(state)).toBe(false);

    state = deepFreeze(notesDraftReducer(state, { type: "SET_CONTENT", content: "updated body" }));
    expect(isNotesDraftDirty(state)).toBe(true);

    // Reverting to baseline makes it clean again
    const reverted = notesDraftReducer(state, { type: "SET_CONTENT", content: "initial body" });
    expect(isNotesDraftDirty(reverted)).toBe(false);

    const saving = deepFreeze(notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 20 }));
    expect(saving).toEqual({
      kind: "saving",
      origin: "editing",
      noteId: "note-1",
      baseVersion: 3,
      baselineTitle: "Runbook",
      baselineContent: "initial body",
      title: "Runbook",
      content: "updated body",
      requestId: 20,
    });

    const failed = notesDraftReducer(saving, {
      type: "SAVE_FAILED",
      requestId: 20,
      error: "network",
    });
    expect(failed).toEqual({
      kind: "editing",
      noteId: "note-1",
      baseVersion: 3,
      baselineTitle: "Runbook",
      baselineContent: "initial body",
      title: "Runbook",
      content: "updated body",
      error: "network",
    });
  });
});

describe("notesDraftReducer — 409 conflict & mid-flow write-access loss", () => {
  it("handles 409 conflict fetch, overwrite with latest version, and apply-latest", () => {
    const note = makeNote({ version: 3 });
    let state: NotesDraftState = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_EDIT",
      note,
    });
    state = notesDraftReducer(state, { type: "SET_CONTENT", content: "my edit" });
    state = notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 1 });
    state = deepFreeze(
      notesDraftReducer(state, {
        type: "SAVE_CONFLICT",
        requestId: 1,
        fetchLatestRequestId: 2,
      }),
    );

    expect(state.kind).toBe("conflict");
    expect(isNotesDraftDirty(state)).toBe(true);
    expect(canSubmitConflictOverwrite(state)).toBe(false);
    // Cannot overwrite while latest is still loading
    expect(Object.is(notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 3 }), state)).toBe(
      true,
    );

    // Stale fetch response returns exact previous state
    const latest = makeNote({ version: 5, title: "Server Title", content: "Server Body" });
    expect(
      Object.is(
        notesDraftReducer(state, {
          type: "CONFLICT_FETCH_SUCCEEDED",
          requestId: 999,
          latestNote: latest,
        }),
        state,
      ),
    ).toBe(true);

    const ready = deepFreeze(
      notesDraftReducer(state, {
        type: "CONFLICT_FETCH_SUCCEEDED",
        requestId: 2,
        latestNote: latest,
      }),
    );
    expect(canSubmitConflictOverwrite(ready)).toBe(true);

    // Path A: overwrite using latestNote.version (5), preserving user's local title/content
    const overwriting = notesDraftReducer(ready, { type: "SUBMIT_SAVE", requestId: 4 });
    expect(overwriting).toEqual({
      kind: "saving",
      origin: "editing",
      noteId: "note-1",
      baseVersion: 5,
      baselineTitle: "Server Title",
      baselineContent: "Server Body",
      title: "Runbook",
      content: "my edit",
      requestId: 4,
    });

    // Path B: apply latest switches back to clean editing on server version 5
    const applied = notesDraftReducer(ready, { type: "CONFLICT_APPLY_LATEST" });
    expect(applied).toEqual({
      kind: "editing",
      noteId: "note-1",
      baseVersion: 5,
      baselineTitle: "Server Title",
      baselineContent: "Server Body",
      title: "Server Title",
      content: "Server Body",
      error: null,
    });
    expect(isNotesDraftDirty(applied)).toBe(false);
  });

  it("invalidates conflict latestNote when write access is lost so overwrite requires a fresh re-fetch", () => {
    const note = makeNote({ version: 3 });
    let state: NotesDraftState = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_EDIT",
      note,
    });
    state = notesDraftReducer(state, { type: "SET_CONTENT", content: "local edit" });
    state = notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 1 });
    state = notesDraftReducer(state, {
      type: "SAVE_CONFLICT",
      requestId: 1,
      fetchLatestRequestId: 2,
    });
    state = notesDraftReducer(state, {
      type: "CONFLICT_FETCH_SUCCEEDED",
      requestId: 2,
      latestNote: makeNote({ version: 4, content: "server v4" }),
    });
    expect(canSubmitConflictOverwrite(state)).toBe(true);

    // Write access lost while resolving 409
    state = deepFreeze(notesDraftReducer(state, { type: "WRITE_ACCESS_LOST" }));
    expect(state.kind).toBe("conflict");
    if (state.kind === "conflict") {
      expect(state.latestStatus).toBe("staleAfterAccessLoss");
      expect(state.latestNote).toBeNull();
    }
    expect(canSubmitConflictOverwrite(state)).toBe(false);
    // Attempting overwrite without re-fetching is blocked (returns exact prev)
    expect(Object.is(notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 3 }), state)).toBe(
      true,
    );
    // Late conflict fetch completion with the pre-loss requestId must be ignored
    expect(
      Object.is(
        notesDraftReducer(state, {
          type: "CONFLICT_FETCH_SUCCEEDED",
          requestId: 2,
          latestNote: makeNote({ version: 5, content: "late server v5" }),
        }),
        state,
      ),
    ).toBe(true);

    // Re-fetching latest after access returns unlocks overwrite with fresh version 6
    state = notesDraftReducer(state, { type: "CONFLICT_FETCH_STARTED", requestId: 5 });
    state = notesDraftReducer(state, {
      type: "CONFLICT_FETCH_SUCCEEDED",
      requestId: 5,
      latestNote: makeNote({ version: 6, content: "server v6" }),
    });
    expect(canSubmitConflictOverwrite(state)).toBe(true);
    const saveAfterRefetch = notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 6 });
    expect(saveAfterRefetch.kind === "saving" && saveAfterRefetch.baseVersion).toBe(6);
  });

  it("handles 404 notFound and error during conflict latest fetch", () => {
    let state: NotesDraftState = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_EDIT",
      note: makeNote(),
    });
    state = notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: 1 });
    state = notesDraftReducer(state, {
      type: "SAVE_CONFLICT",
      requestId: 1,
      fetchLatestRequestId: 2,
    });

    const notFound = notesDraftReducer(state, { type: "CONFLICT_FETCH_NOT_FOUND", requestId: 2 });
    expect(notFound.kind === "conflict" && notFound.latestStatus).toBe("notFound");
    expect(canSubmitConflictOverwrite(notFound)).toBe(false);

    const errored = notesDraftReducer(state, {
      type: "CONFLICT_FETCH_FAILED",
      requestId: 2,
      error: "network",
    });
    expect(errored.kind === "conflict" && errored.latestStatus).toBe("error");
    expect(canSubmitConflictOverwrite(errored)).toBe(false);
  });
});

describe("notesDraftReducer — delete & restore", () => {
  it("pins version at delete-confirm open and gates delete completion by requestId", () => {
    let state: NotesDraftState = deepFreeze(
      notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
        type: "OPEN_DELETE_CONFIRM",
        noteId: "note-1",
        version: 7,
        title: "Runbook",
      }),
    );
    expect(state).toEqual({
      kind: "deleteConfirm",
      noteId: "note-1",
      pinnedVersion: 7,
      noteTitle: "Runbook",
      submitting: false,
      requestId: null,
      error: null,
    });
    expect(isNotesDraftSaving(state)).toBe(false);

    // Write access lost before submit keeps dialog open so UI disables confirm and shows error
    expect(Object.is(notesDraftReducer(state, { type: "WRITE_ACCESS_LOST" }), state)).toBe(true);

    state = deepFreeze(notesDraftReducer(state, { type: "SUBMIT_DELETE", requestId: 30 }));
    expect(isNotesDraftSaving(state)).toBe(true);
    // Double submit while submitting is a no-op
    expect(
      Object.is(notesDraftReducer(state, { type: "SUBMIT_DELETE", requestId: 31 }), state),
    ).toBe(true);

    // Stale completion returns exact state
    expect(
      Object.is(notesDraftReducer(state, { type: "DELETE_SUCCEEDED", requestId: 29 }), state),
    ).toBe(true);

    // Failed delete keeps pinnedVersion=7 and surfaces error
    const failed = notesDraftReducer(state, {
      type: "DELETE_FAILED",
      requestId: 30,
      error: "conflict",
    });
    expect(failed).toEqual({
      kind: "deleteConfirm",
      noteId: "note-1",
      pinnedVersion: 7,
      noteTitle: "Runbook",
      submitting: false,
      requestId: null,
      error: "conflict",
    });

    const succeeded = notesDraftReducer(state, { type: "DELETE_SUCCEEDED", requestId: 30 });
    expect(succeeded).toEqual({ kind: "idle" });
  });

  it("handles restore lifecycle with requestId gating", () => {
    const restoring = deepFreeze(
      notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
        type: "START_RESTORE",
        noteId: "note-9",
        requestId: 40,
      }),
    );
    expect(isNotesDraftSaving(restoring)).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(restoring, { type: "RESTORE_SUCCEEDED", requestId: 39 }),
        restoring,
      ),
    ).toBe(true);

    const failed = notesDraftReducer(restoring, {
      type: "RESTORE_FAILED",
      requestId: 40,
      error: "capacityExceeded",
    });
    expect(failed).toEqual({
      kind: "restoreError",
      noteId: "note-9",
      error: "capacityExceeded",
    });

    expect(notesDraftReducer(restoring, { type: "RESTORE_SUCCEEDED", requestId: 40 })).toEqual({
      kind: "idle",
    });
  });

  it("satisfies stale-requestId exact-reference invariance across seeded random sequences", () => {
    const rng = mulberry32(0xdeadbeef);
    let state: NotesDraftState = INITIAL_NOTES_DRAFT_STATE;
    let nextReq = 1;

    for (let step = 0; step < 100; step += 1) {
      const r = rng();
      if (state.kind === "idle") {
        state = notesDraftReducer(
          state,
          r < 0.5 ? { type: "START_CREATE" } : { type: "START_EDIT", note: makeNote() },
        );
      } else if (state.kind === "creating" || state.kind === "editing") {
        state = notesDraftReducer(state, { type: "SET_TITLE", title: `T-${step}` });
        state = notesDraftReducer(state, { type: "SUBMIT_SAVE", requestId: nextReq });
        const staleActions: NotesDraftAction[] = [
          { type: "SAVE_SUCCEEDED", requestId: nextReq - 1 },
          { type: "SAVE_FAILED", requestId: nextReq + 100, error: "network" },
          { type: "SAVE_CONFLICT", requestId: nextReq - 1, fetchLatestRequestId: nextReq + 1 },
        ];
        for (const stale of staleActions) {
          expect(Object.is(notesDraftReducer(state, stale), state)).toBe(true);
        }
        state = notesDraftReducer(state, { type: "SAVE_SUCCEEDED", requestId: nextReq });
        expect(state.kind).toBe("idle");
        nextReq += 2;
      }
    }
  });

  it("handles SET_TITLE/SET_CONTENT/SET_ERROR guards, conflict error branches, and CANCEL/RESET idempotency", () => {
    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "SET_TITLE", title: "X" }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "SET_CONTENT", content: "Y" }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "SET_ERROR", error: "network" }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "CANCEL" }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "WRITE_ACCESS_LOST" }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);

    let creating = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "START_CREATE" });
    expect(Object.is(notesDraftReducer(creating, { type: "SET_TITLE", title: "" }), creating)).toBe(
      true,
    );
    expect(
      Object.is(notesDraftReducer(creating, { type: "SET_CONTENT", content: "" }), creating),
    ).toBe(true);
    creating = notesDraftReducer(creating, { type: "SET_ERROR", error: "network" });
    expect(
      Object.is(notesDraftReducer(creating, { type: "SET_ERROR", error: "network" }), creating),
    ).toBe(true);
    expect(notesDraftReducer(creating, { type: "CANCEL" })).toEqual({ kind: "idle" });

    let s: NotesDraftState = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_EDIT",
      note: makeNote(),
    });
    s = notesDraftReducer(s, { type: "SUBMIT_SAVE", requestId: 1 });
    s = notesDraftReducer(s, { type: "SAVE_CONFLICT", requestId: 1, fetchLatestRequestId: 2 });

    expect(
      Object.is(
        notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
          type: "CONFLICT_FETCH_STARTED",
          requestId: 9,
        }),
        INITIAL_NOTES_DRAFT_STATE,
      ),
    ).toBe(true);
    expect(Object.is(notesDraftReducer(s, { type: "CONFLICT_APPLY_LATEST" }), s)).toBe(true);
    expect(
      Object.is(notesDraftReducer(s, { type: "CONFLICT_FETCH_NOT_FOUND", requestId: 99 }), s),
    ).toBe(true);
    expect(
      Object.is(
        notesDraftReducer(s, { type: "CONFLICT_FETCH_FAILED", requestId: 99, error: "network" }),
        s,
      ),
    ).toBe(true);

    const notFound = notesDraftReducer(s, { type: "CONFLICT_FETCH_NOT_FOUND", requestId: 2 });
    expect(notFound.kind === "conflict" && notFound.latestStatus).toBe("notFound");

    const failed = notesDraftReducer(s, {
      type: "CONFLICT_FETCH_FAILED",
      requestId: 2,
      error: "network",
    });
    expect(failed.kind === "conflict" && failed.latestStatus).toBe("error");
    expect(failed.kind === "conflict" && failed.error).toBe("network");

    const del = notesDraftReducer(
      notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
        type: "OPEN_DELETE_CONFIRM",
        noteId: "n1",
        version: 1,
        title: "T",
      }),
      { type: "SUBMIT_DELETE", requestId: 10 },
    );
    expect(
      Object.is(
        notesDraftReducer(del, { type: "DELETE_FAILED", requestId: 9, error: "network" }),
        del,
      ),
    ).toBe(true);
    expect(Object.is(notesDraftReducer(del, { type: "WRITE_ACCESS_LOST" }), del)).toBe(true);

    const restoring = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_RESTORE",
      noteId: "n1",
      requestId: 20,
    });
    expect(
      Object.is(
        notesDraftReducer(restoring, { type: "RESTORE_FAILED", requestId: 19, error: "network" }),
        restoring,
      ),
    ).toBe(true);
  });

  it("covers saving dirty checks, SET_TITLE/SET_CONTENT/SET_ERROR across editing, conflict, and deleteConfirm", () => {
    // Creating submit initializes empty baselineTitle/baselineContent -> dirty when only title or only content is non-empty, clean when both empty
    const createEmptySaving = notesDraftReducer(
      notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "START_CREATE" }),
      { type: "SUBMIT_SAVE", requestId: 1 },
    );
    expect(createEmptySaving.kind).toBe("saving");
    if (createEmptySaving.kind === "saving") {
      expect(createEmptySaving.baselineTitle).toBe("");
      expect(createEmptySaving.baselineContent).toBe("");
    }
    expect(isNotesDraftDirty(createEmptySaving)).toBe(false);

    const createTitleOnlySaving = notesDraftReducer(
      notesDraftReducer(notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, { type: "START_CREATE" }), {
        type: "SET_TITLE",
        title: "Only Title",
      }),
      { type: "SUBMIT_SAVE", requestId: 2 },
    );
    expect(isNotesDraftDirty(createTitleOnlySaving)).toBe(true);

    // Editing state: SET_TITLE, SET_CONTENT, SET_ERROR including clearing error even when value unchanged
    let editing = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "START_EDIT",
      note: makeNote({ title: "T", content: "C" }),
    });
    expect(Object.is(notesDraftReducer(editing, { type: "SET_TITLE", title: "T" }), editing)).toBe(
      true,
    );
    editing = notesDraftReducer(editing, { type: "SET_ERROR", error: "network" });
    expect(editing.kind === "editing" && editing.error).toBe("network");
    // Same error is a no-op; different error updates
    expect(
      Object.is(notesDraftReducer(editing, { type: "SET_ERROR", error: "network" }), editing),
    ).toBe(true);
    const sameTitleClearsError = notesDraftReducer(editing, { type: "SET_TITLE", title: "T" });
    expect(sameTitleClearsError.kind === "editing" && sameTitleClearsError.error).toBeNull();
    const sameContentClearsError = notesDraftReducer(editing, {
      type: "SET_CONTENT",
      content: "C",
    });
    expect(sameContentClearsError.kind === "editing" && sameContentClearsError.error).toBeNull();

    // Conflict state: SET_TITLE, SET_CONTENT, SET_ERROR, and canSubmitConflictOverwrite on non-conflict
    expect(canSubmitConflictOverwrite(INITIAL_NOTES_DRAFT_STATE)).toBe(false);
    let conflict = notesDraftReducer(
      notesDraftReducer(editing, { type: "SUBMIT_SAVE", requestId: 3 }),
      { type: "SAVE_CONFLICT", requestId: 3, fetchLatestRequestId: 4 },
    );
    conflict = notesDraftReducer(conflict, { type: "SET_TITLE", title: "Local T" });
    expect(conflict.kind === "conflict" && conflict.title).toBe("Local T");
    conflict = notesDraftReducer(conflict, { type: "SET_CONTENT", content: "Local C" });
    expect(conflict.kind === "conflict" && conflict.content).toBe("Local C");
    conflict = notesDraftReducer(conflict, { type: "SET_ERROR", error: "titleRequired" });
    expect(conflict.kind === "conflict" && conflict.error).toBe("titleRequired");

    // Delete confirm state: SET_ERROR works and clears
    const delConfirm = notesDraftReducer(INITIAL_NOTES_DRAFT_STATE, {
      type: "OPEN_DELETE_CONFIRM",
      noteId: "n1",
      version: 1,
      title: "T",
    });
    const delWithErr = notesDraftReducer(delConfirm, { type: "SET_ERROR", error: "forbidden" });
    expect(delWithErr.kind === "deleteConfirm" && delWithErr.error).toBe("forbidden");
    const delCleared = notesDraftReducer(delWithErr, { type: "SET_ERROR", error: null });
    expect(delCleared.kind === "deleteConfirm" && delCleared.error).toBeNull();
  });
});
