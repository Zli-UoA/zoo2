import { describe, expect, it } from "vite-plus/test";

import {
  decideNotesNavigationBlock,
  shouldEnableNotesBeforeUnload,
  type NotesNavigationBlockDecision,
  type NotesNavigationBlockInput,
} from "./useNotesNavigationGuard";

describe("decideNotesNavigationBlock — 5-tier precedence truth table", () => {
  it("exhaustive 32-case truth table matches exact 5-tier precedence", () => {
    const booleans = [false, true] as const;

    for (const authSessionEnded of booleans) {
      for (const canRead of booleans) {
        for (const nextIsNotesInternal of booleans) {
          for (const saving of booleans) {
            for (const dirty of booleans) {
              const input: NotesNavigationBlockInput = {
                authSessionEnded,
                canRead,
                nextIsNotesInternal,
                saving,
                dirty,
              };

              let expected: NotesNavigationBlockDecision;
              if (authSessionEnded || !canRead) {
                expected = "allow";
              } else if (nextIsNotesInternal) {
                expected = "allow";
              } else if (saving) {
                expected = "blockSilent";
              } else if (dirty) {
                expected = "blockWithConfirm";
              } else {
                expected = "allow";
              }

              expect(decideNotesNavigationBlock(input)).toBe(expected);
            }
          }
        }
      }
    }
  });
});

describe("shouldEnableNotesBeforeUnload", () => {
  it("exhaustive 16-case truth table enables beforeunload only when readable, authenticated, and saving or dirty", () => {
    const booleans = [false, true] as const;

    for (const authSessionEnded of booleans) {
      for (const canRead of booleans) {
        for (const saving of booleans) {
          for (const dirty of booleans) {
            const expected = !authSessionEnded && canRead && (saving || dirty);
            expect(
              shouldEnableNotesBeforeUnload({ authSessionEnded, canRead, saving, dirty }),
            ).toBe(expected);
          }
        }
      }
    }
  });
});
