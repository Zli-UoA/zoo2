import type { ChannelNoteSummary } from "./types";

export const NOTE_TITLE_MAX_CHARS = 200;
export const NOTE_CONTENT_MAX_CHARS = 100_000;
export const MAX_ACTIVE_NOTES_PER_CHANNEL = 500;
export const NOTES_PAGE_LIMIT = 200;

const RUST_WHITESPACE_CODE_POINTS = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029,
  0x202f, 0x205f, 0x3000,
]);

/** Trims the same Unicode White_Space code points as Rust's `str::trim`. */
export function trimRustWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && RUST_WHITESPACE_CODE_POINTS.has(value.charCodeAt(start))) start += 1;
  while (end > start && RUST_WHITESPACE_CODE_POINTS.has(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

export function countCodePoints(value: string): number {
  return Array.from(value).length;
}

export type NoteValidationError =
  | "titleRequired"
  | "titleTooLong"
  | "contentTooLong"
  | "nulNotAllowed";

export type NoteValidationResult =
  | { ok: true; trimmedTitle: string }
  | { ok: false; error: NoteValidationError };

export function validateNoteInput(input: {
  title: string;
  content: string;
}): NoteValidationResult {
  const trimmedTitle = trimRustWhitespace(input.title);
  if (trimmedTitle.length === 0) return { ok: false, error: "titleRequired" };
  if (countCodePoints(trimmedTitle) > NOTE_TITLE_MAX_CHARS) {
    return { ok: false, error: "titleTooLong" };
  }
  if (input.title.includes("\0") || input.content.includes("\0")) {
    return { ok: false, error: "nulNotAllowed" };
  }
  if (countCodePoints(input.content) > NOTE_CONTENT_MAX_CHARS) {
    return { ok: false, error: "contentTooLong" };
  }
  return { ok: true, trimmedTitle };
}

/** The `after` value for the next active-notes page, using the last item as the cursor. */
export function noteAfterCursor(
  item: Pick<ChannelNoteSummary, "order_token" | "position" | "id">,
): string {
  return `${item.order_token} ${item.position} ${item.id}`;
}
