import { expect, test } from "nsh/test";
import {
  NOTE_CONTENT_MAX_CHARS,
  NOTE_TITLE_MAX_CHARS,
  noteAfterCursor,
  trimRustWhitespace,
  validateNoteInput,
} from "./notes";

test("note input validation trims Rust whitespace and enforces the server limits", () => {
  expect(trimRustWhitespace("\u3000 Runbook\u00a0")).toBe("Runbook");
  expect(validateNoteInput({ title: " Runbook ", content: "body" })).toEqual({
    ok: true,
    trimmedTitle: "Runbook",
  });
  expect(validateNoteInput({ title: "\u3000 ", content: "" })).toEqual({
    ok: false,
    error: "titleRequired",
  });
  expect(
    validateNoteInput({ title: "a".repeat(NOTE_TITLE_MAX_CHARS + 1), content: "" }),
  ).toEqual({ ok: false, error: "titleTooLong" });
  expect(
    validateNoteInput({ title: "ok", content: "a".repeat(NOTE_CONTENT_MAX_CHARS + 1) }),
  ).toEqual({ ok: false, error: "contentTooLong" });
  expect(validateNoteInput({ title: "ok", content: "bad\0value" })).toEqual({
    ok: false,
    error: "nulNotAllowed",
  });
  expect(
    noteAfterCursor({ order_token: "tok", position: 3, id: "n1" }),
  ).toBe("tok 3 n1");
});
