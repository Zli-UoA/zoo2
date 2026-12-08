export type NotesReorderError = "orderConflict" | "forbidden" | "network" | "unknown";

export type NotesReorderState =
  | { readonly kind: "idle" }
  | { readonly kind: "preparing"; readonly requestId: number }
  | {
      readonly kind: "ready";
      readonly expectedIds: readonly string[];
      readonly draftIds: readonly string[];
      readonly error: NotesReorderError | null;
    }
  | {
      readonly kind: "saving";
      readonly expectedIds: readonly string[];
      readonly draftIds: readonly string[];
      readonly requestId: number;
    }
  | {
      readonly kind: "conflict";
      readonly expectedIds: readonly string[];
      readonly draftIds: readonly string[];
      readonly error: "orderConflict";
    };

export type NotesReorderAction =
  | { type: "START_PREPARE"; requestId: number }
  | { type: "PREPARE_SUCCEEDED"; requestId: number; noteIds: readonly string[] }
  | { type: "PREPARE_FAILED"; requestId: number }
  | { type: "MOVE_UP"; index: number }
  | { type: "MOVE_DOWN"; index: number }
  | { type: "MOVE_TO"; fromIndex: number; toIndex: number }
  | { type: "RESET_ORDER" }
  | { type: "SUBMIT_SAVE"; requestId: number }
  | { type: "SAVE_SUCCEEDED"; requestId: number }
  | { type: "SAVE_CONFLICT"; requestId: number }
  | { type: "SAVE_FAILED"; requestId: number; error: NotesReorderError }
  | { type: "CANCEL" }
  | { type: "ACCESS_LOST" };

export const INITIAL_NOTES_REORDER_STATE: NotesReorderState = { kind: "idle" };

type ReadyState = Extract<NotesReorderState, { kind: "ready" }>;

function idsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function isValidIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

function moveDraft(state: ReadyState, fromIndex: number, toIndex: number): NotesReorderState {
  const length = state.draftIds.length;
  if (!isValidIndex(fromIndex, length) || !isValidIndex(toIndex, length) || fromIndex === toIndex) {
    return state;
  }

  const draftIds = [...state.draftIds];
  const [moved] = draftIds.splice(fromIndex, 1);
  draftIds.splice(toIndex, 0, moved);
  return { ...state, draftIds, error: null };
}

export function isNotesReorderActive(state: NotesReorderState): boolean {
  return state.kind !== "idle";
}

export function isNotesReorderDirty(state: NotesReorderState): boolean {
  if (state.kind !== "ready" && state.kind !== "saving" && state.kind !== "conflict") {
    return false;
  }
  return !idsEqual(state.expectedIds, state.draftIds);
}

export function isNotesReorderSaving(state: NotesReorderState): boolean {
  return state.kind === "saving";
}

export function notesReorderReducer(
  state: NotesReorderState,
  action: NotesReorderAction,
): NotesReorderState {
  switch (action.type) {
    case "START_PREPARE":
      return { kind: "preparing", requestId: action.requestId };

    case "PREPARE_SUCCEEDED":
      if (state.kind !== "preparing" || state.requestId !== action.requestId) return state;
      return {
        kind: "ready",
        expectedIds: [...action.noteIds],
        draftIds: [...action.noteIds],
        error: null,
      };

    case "PREPARE_FAILED":
      if (state.kind !== "preparing" || state.requestId !== action.requestId) return state;
      return { kind: "idle" };

    case "MOVE_UP":
      if (state.kind !== "ready") return state;
      return moveDraft(state, action.index, action.index - 1);

    case "MOVE_DOWN":
      if (state.kind !== "ready") return state;
      return moveDraft(state, action.index, action.index + 1);

    case "MOVE_TO":
      if (state.kind !== "ready") return state;
      return moveDraft(state, action.fromIndex, action.toIndex);

    case "RESET_ORDER":
      if (state.kind !== "ready") return state;
      if (!isNotesReorderDirty(state) && state.error === null) return state;
      return { ...state, draftIds: [...state.expectedIds], error: null };

    case "SUBMIT_SAVE":
      if (state.kind !== "ready" || !isNotesReorderDirty(state)) return state;
      return {
        kind: "saving",
        expectedIds: state.expectedIds,
        draftIds: state.draftIds,
        requestId: action.requestId,
      };

    case "SAVE_SUCCEEDED":
      if (state.kind !== "saving" || state.requestId !== action.requestId) return state;
      return { kind: "idle" };

    case "SAVE_CONFLICT":
      if (state.kind !== "saving" || state.requestId !== action.requestId) return state;
      return {
        kind: "conflict",
        expectedIds: state.expectedIds,
        draftIds: state.draftIds,
        error: "orderConflict",
      };

    case "SAVE_FAILED":
      if (state.kind !== "saving" || state.requestId !== action.requestId) return state;
      return {
        kind: "ready",
        expectedIds: state.expectedIds,
        draftIds: state.draftIds,
        error: action.error,
      };

    case "CANCEL":
    case "ACCESS_LOST":
      return state.kind === "idle" ? state : { kind: "idle" };
  }
}
