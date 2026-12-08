import type { NoteDetail, NoteValidationError } from "../../../lib/api/channelNotes";

export type NotesDraftError =
  | NoteValidationError
  | "capacityExceeded"
  | "conflict"
  | "notFound"
  | "forbidden"
  | "network"
  | "unknown";

export type ConflictLatestStatus =
  | "loading"
  | "ready"
  | "error"
  | "notFound"
  | "staleAfterAccessLoss";

export type NotesDraftState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "creating";
      readonly title: string;
      readonly content: string;
      readonly error: NotesDraftError | null;
    }
  | {
      readonly kind: "editing";
      readonly noteId: string;
      readonly baseVersion: number;
      readonly baselineTitle: string;
      readonly baselineContent: string;
      readonly title: string;
      readonly content: string;
      readonly error: NotesDraftError | null;
    }
  | {
      readonly kind: "saving";
      readonly origin: "creating" | "editing";
      readonly noteId: string | null;
      readonly baseVersion: number | null;
      readonly baselineTitle: string;
      readonly baselineContent: string;
      readonly title: string;
      readonly content: string;
      readonly requestId: number;
    }
  | {
      readonly kind: "conflict";
      readonly noteId: string;
      readonly baseVersion: number;
      readonly baselineTitle: string;
      readonly baselineContent: string;
      readonly title: string;
      readonly content: string;
      readonly latestStatus: ConflictLatestStatus;
      readonly latestNote: NoteDetail | null;
      readonly requestId: number;
      readonly error: NotesDraftError | null;
    }
  | {
      readonly kind: "deleteConfirm";
      readonly noteId: string;
      readonly pinnedVersion: number;
      readonly noteTitle: string;
      readonly submitting: boolean;
      readonly requestId: number | null;
      readonly error: NotesDraftError | null;
    }
  | {
      readonly kind: "restoring";
      readonly noteId: string;
      readonly requestId: number;
    }
  | {
      readonly kind: "restoreError";
      readonly noteId: string;
      readonly error: NotesDraftError;
    };

export type NotesDraftAction =
  | { type: "START_CREATE" }
  | { type: "START_EDIT"; note: NoteDetail }
  | { type: "SET_TITLE"; title: string }
  | { type: "SET_CONTENT"; content: string }
  | { type: "SET_ERROR"; error: NotesDraftError | null }
  | { type: "CANCEL" }
  | { type: "RESET" }
  | { type: "SUBMIT_SAVE"; requestId: number }
  | { type: "SAVE_SUCCEEDED"; requestId: number }
  | { type: "SAVE_FAILED"; requestId: number; error: NotesDraftError }
  | { type: "SAVE_CONFLICT"; requestId: number; fetchLatestRequestId: number }
  | { type: "CONFLICT_FETCH_STARTED"; requestId: number }
  | { type: "CONFLICT_FETCH_SUCCEEDED"; requestId: number; latestNote: NoteDetail }
  | { type: "CONFLICT_FETCH_NOT_FOUND"; requestId: number }
  | { type: "CONFLICT_FETCH_FAILED"; requestId: number; error: NotesDraftError }
  | { type: "CONFLICT_APPLY_LATEST" }
  | { type: "WRITE_ACCESS_LOST" }
  | { type: "OPEN_DELETE_CONFIRM"; noteId: string; version: number; title: string }
  | { type: "SUBMIT_DELETE"; requestId: number }
  | { type: "DELETE_SUCCEEDED"; requestId: number }
  | { type: "DELETE_FAILED"; requestId: number; error: NotesDraftError }
  | { type: "START_RESTORE"; noteId: string; requestId: number }
  | { type: "RESTORE_SUCCEEDED"; requestId: number }
  | { type: "RESTORE_FAILED"; requestId: number; error: NotesDraftError };

export const INITIAL_NOTES_DRAFT_STATE: NotesDraftState = { kind: "idle" };

type ConflictState = Extract<NotesDraftState, { kind: "conflict" }>;
type ConflictReadyState = ConflictState & {
  readonly latestStatus: "ready";
  readonly latestNote: NoteDetail;
};

export function isNotesDraftDirty(state: NotesDraftState): boolean {
  switch (state.kind) {
    case "creating":
      return state.title !== "" || state.content !== "";
    case "editing":
    case "saving":
      return state.title !== state.baselineTitle || state.content !== state.baselineContent;
    case "conflict":
      return true;
    default:
      return false;
  }
}

export function isNotesDraftSaving(state: NotesDraftState): boolean {
  return (
    state.kind === "saving" ||
    (state.kind === "deleteConfirm" && state.submitting) ||
    state.kind === "restoring"
  );
}

export function canSubmitConflictOverwrite(state: NotesDraftState): state is ConflictReadyState {
  return state.kind === "conflict" && state.latestStatus === "ready" && state.latestNote !== null;
}

export function notesDraftReducer(
  state: NotesDraftState,
  action: NotesDraftAction,
): NotesDraftState {
  switch (action.type) {
    case "START_CREATE":
      return { kind: "creating", title: "", content: "", error: null };

    case "START_EDIT":
      return {
        kind: "editing",
        noteId: action.note.id,
        baseVersion: action.note.version,
        baselineTitle: action.note.title,
        baselineContent: action.note.content,
        title: action.note.title,
        content: action.note.content,
        error: null,
      };

    case "SET_TITLE":
      if (state.kind !== "creating" && state.kind !== "editing" && state.kind !== "conflict") {
        return state;
      }
      if (state.title === action.title && state.error === null) return state;
      return { ...state, title: action.title, error: null };

    case "SET_CONTENT":
      if (state.kind !== "creating" && state.kind !== "editing" && state.kind !== "conflict") {
        return state;
      }
      if (state.content === action.content && state.error === null) return state;
      return { ...state, content: action.content, error: null };

    case "SET_ERROR":
      if (
        state.kind !== "creating" &&
        state.kind !== "editing" &&
        state.kind !== "conflict" &&
        state.kind !== "deleteConfirm"
      ) {
        return state;
      }
      if (state.error === action.error) return state;
      return { ...state, error: action.error };

    case "SUBMIT_SAVE":
      if (state.kind === "creating") {
        return {
          kind: "saving",
          origin: "creating",
          noteId: null,
          baseVersion: null,
          baselineTitle: "",
          baselineContent: "",
          title: state.title,
          content: state.content,
          requestId: action.requestId,
        };
      }
      if (state.kind === "editing") {
        return {
          kind: "saving",
          origin: "editing",
          noteId: state.noteId,
          baseVersion: state.baseVersion,
          baselineTitle: state.baselineTitle,
          baselineContent: state.baselineContent,
          title: state.title,
          content: state.content,
          requestId: action.requestId,
        };
      }
      if (!canSubmitConflictOverwrite(state)) return state;
      return {
        kind: "saving",
        origin: "editing",
        noteId: state.noteId,
        baseVersion: state.latestNote.version,
        baselineTitle: state.latestNote.title,
        baselineContent: state.latestNote.content,
        title: state.title,
        content: state.content,
        requestId: action.requestId,
      };

    case "SAVE_SUCCEEDED":
      if (state.kind !== "saving" || state.requestId !== action.requestId) return state;
      return { kind: "idle" };

    case "SAVE_FAILED":
      if (state.kind !== "saving" || state.requestId !== action.requestId) return state;
      if (state.origin === "creating") {
        return {
          kind: "creating",
          title: state.title,
          content: state.content,
          error: action.error,
        };
      }
      if (state.noteId === null || state.baseVersion === null) return state;
      return {
        kind: "editing",
        noteId: state.noteId,
        baseVersion: state.baseVersion,
        baselineTitle: state.baselineTitle,
        baselineContent: state.baselineContent,
        title: state.title,
        content: state.content,
        error: action.error,
      };

    case "SAVE_CONFLICT":
      if (
        state.kind !== "saving" ||
        state.origin !== "editing" ||
        state.requestId !== action.requestId ||
        state.noteId === null ||
        state.baseVersion === null
      ) {
        return state;
      }
      return {
        kind: "conflict",
        noteId: state.noteId,
        baseVersion: state.baseVersion,
        baselineTitle: state.baselineTitle,
        baselineContent: state.baselineContent,
        title: state.title,
        content: state.content,
        latestStatus: "loading",
        latestNote: null,
        requestId: action.fetchLatestRequestId,
        error: null,
      };

    case "CONFLICT_FETCH_STARTED":
      if (state.kind !== "conflict") return state;
      return {
        ...state,
        latestStatus: "loading",
        latestNote: null,
        requestId: action.requestId,
        error: null,
      };

    case "CONFLICT_FETCH_SUCCEEDED":
      if (
        state.kind !== "conflict" ||
        state.latestStatus !== "loading" ||
        state.requestId !== action.requestId
      ) {
        return state;
      }
      return {
        ...state,
        latestStatus: "ready",
        latestNote: action.latestNote,
        error: null,
      };

    case "CONFLICT_FETCH_NOT_FOUND":
      if (
        state.kind !== "conflict" ||
        state.latestStatus !== "loading" ||
        state.requestId !== action.requestId
      ) {
        return state;
      }
      return { ...state, latestStatus: "notFound", latestNote: null, error: null };

    case "CONFLICT_FETCH_FAILED":
      if (
        state.kind !== "conflict" ||
        state.latestStatus !== "loading" ||
        state.requestId !== action.requestId
      ) {
        return state;
      }
      return { ...state, latestStatus: "error", latestNote: null, error: action.error };

    case "CONFLICT_APPLY_LATEST":
      if (!canSubmitConflictOverwrite(state)) return state;
      return {
        kind: "editing",
        noteId: state.noteId,
        baseVersion: state.latestNote.version,
        baselineTitle: state.latestNote.title,
        baselineContent: state.latestNote.content,
        title: state.latestNote.title,
        content: state.latestNote.content,
        error: null,
      };

    case "WRITE_ACCESS_LOST":
      if (state.kind === "conflict") {
        return { ...state, latestStatus: "staleAfterAccessLoss", latestNote: null };
      }
      return state;

    case "OPEN_DELETE_CONFIRM":
      return {
        kind: "deleteConfirm",
        noteId: action.noteId,
        pinnedVersion: action.version,
        noteTitle: action.title,
        submitting: false,
        requestId: null,
        error: null,
      };

    case "SUBMIT_DELETE":
      if (state.kind !== "deleteConfirm" || state.submitting) return state;
      return { ...state, submitting: true, requestId: action.requestId, error: null };

    case "DELETE_SUCCEEDED":
      if (
        state.kind !== "deleteConfirm" ||
        !state.submitting ||
        state.requestId !== action.requestId
      ) {
        return state;
      }
      return { kind: "idle" };

    case "DELETE_FAILED":
      if (
        state.kind !== "deleteConfirm" ||
        !state.submitting ||
        state.requestId !== action.requestId
      ) {
        return state;
      }
      return { ...state, submitting: false, requestId: null, error: action.error };

    case "START_RESTORE":
      return { kind: "restoring", noteId: action.noteId, requestId: action.requestId };

    case "RESTORE_SUCCEEDED":
      if (state.kind !== "restoring" || state.requestId !== action.requestId) return state;
      return { kind: "idle" };

    case "RESTORE_FAILED":
      if (state.kind !== "restoring" || state.requestId !== action.requestId) return state;
      return { kind: "restoreError", noteId: state.noteId, error: action.error };

    case "CANCEL":
    case "RESET":
      return state.kind === "idle" ? state : { kind: "idle" };
  }
}
