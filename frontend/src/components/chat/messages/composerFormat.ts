export type ComposerFormat =
  | "bold"
  | "italic"
  | "strike"
  | "link"
  | "quote"
  | "inlineCode"
  | "codeBlock";

export interface FormatResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

type Pair = readonly [open: string, close: string];

/**
 * Pairs that toggle off, and the pair used to apply. `mfm-js` reads `*x*` only around ASCII
 * letters and digits, and `~~` only within one line, so italic uses `<i>` and a multi-line strike `<s>`.
 */
const WRAPPERS: Partial<
  Record<ComposerFormat, { apply: (multiline: boolean) => Pair; pairs: readonly Pair[] }>
> = {
  bold: { apply: () => ["**", "**"], pairs: [["**", "**"]] },
  italic: { apply: () => ["<i>", "</i>"], pairs: [["<i>", "</i>"]] },
  strike: {
    apply: (multiline) => (multiline ? ["<s>", "</s>"] : ["~~", "~~"]),
    pairs: [
      ["~~", "~~"],
      ["<s>", "</s>"],
    ],
  },
};

function replaceRange(value: string, start: number, end: number, text: string) {
  return value.slice(0, start) + text + value.slice(end);
}

/** Remove a pair that is inside the selection, or just outside it. */
function unwrap(
  value: string,
  start: number,
  end: number,
  pairs: readonly Pair[],
): FormatResult | null {
  const selected = value.slice(start, end);
  for (const [open, close] of pairs) {
    if (
      selected.length >= open.length + close.length &&
      selected.startsWith(open) &&
      selected.endsWith(close)
    ) {
      const inner = selected.slice(open.length, selected.length - close.length);
      return {
        value: replaceRange(value, start, end, inner),
        selectionStart: start,
        selectionEnd: start + inner.length,
      };
    }
    if (
      start >= open.length &&
      value.slice(start - open.length, start) === open &&
      value.slice(end, end + close.length) === close
    ) {
      return {
        value: replaceRange(value, start - open.length, end + close.length, selected),
        selectionStart: start - open.length,
        selectionEnd: end - open.length,
      };
    }
  }
  return null;
}

function wrap(value: string, start: number, end: number, format: ComposerFormat): FormatResult {
  const { apply, pairs } = WRAPPERS[format]!;
  const removed = unwrap(value, start, end, pairs);
  if (removed) return removed;
  const selected = value.slice(start, end);
  const [open, close] = apply(selected.includes("\n"));
  return {
    value: replaceRange(value, start, end, open + selected + close),
    selectionStart: start + open.length,
    selectionEnd: end + open.length,
  };
}

/** Inline code cannot cross a line break in MFM, so each non-empty line gets its own pair. */
function inlineCode(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  if (selected.length === 0) {
    // Nothing selected: take off a pair around the caret, else leave an empty pair to type into.
    const outside = unwrap(value, start, end, [["`", "`"]]);
    if (outside) return outside;
    return {
      value: replaceRange(value, start, end, "``"),
      selectionStart: start + 1,
      selectionEnd: start + 1,
    };
  }
  const lines = selected.split("\n");
  const filled = lines.filter((line) => line.length > 0);
  const wrapped = filled.length > 0 && filled.every((l) => l.length >= 2 && /^`.*`$/.test(l));
  if (wrapped) {
    const next = lines.map((l) => (l.length > 0 ? l.slice(1, -1) : l)).join("\n");
    return {
      value: replaceRange(value, start, end, next),
      selectionStart: start,
      selectionEnd: start + next.length,
    };
  }
  if (lines.length === 1) {
    const outside = unwrap(value, start, end, [["`", "`"]]);
    if (outside) return outside;
  }
  const next = lines.map((l) => (l.length > 0 ? `\`${l}\`` : l)).join("\n");
  const single = lines.length === 1;
  return {
    value: replaceRange(value, start, end, next),
    selectionStart: single ? start + 1 : start,
    selectionEnd: single ? end + 1 : start + next.length,
  };
}

function quote(value: string, start: number, end: number): FormatResult {
  const [lineStart, lineEnd] = lineRange(value, start, end);
  const lines = value.slice(lineStart, lineEnd).split("\n");
  const allQuoted = lines.every((line) => line.startsWith("> "));
  const next = lines.map((line) => (allQuoted ? line.slice(2) : `> ${line}`)).join("\n");
  return {
    value: replaceRange(value, lineStart, lineEnd, next),
    selectionStart: lineStart,
    selectionEnd: lineStart + next.length,
  };
}

const FENCE_OPEN = "```\n";
const FENCE_CLOSE = "\n```";

/** Start of the first and end of the last line the selection touches. */
function lineRange(value: string, start: number, end: number): [number, number] {
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  // A selection that ends right after a line break does not reach the next line.
  const lastChar = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextBreak = value.indexOf("\n", lastChar);
  return [lineStart, nextBreak === -1 ? value.length : nextBreak];
}

/**
 * A fenced block must sit on its own lines, so it always wraps whole lines. Applying adds no line
 * break of its own, which lets the same button take the fences off again without leaving any behind.
 */
function codeBlock(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  // Toggle off: the selection carries the fences.
  if (
    selected.length >= FENCE_OPEN.length + FENCE_CLOSE.length &&
    selected.startsWith(FENCE_OPEN) &&
    selected.endsWith(FENCE_CLOSE)
  ) {
    const inner = selected.slice(FENCE_OPEN.length, selected.length - FENCE_CLOSE.length);
    return {
      value: replaceRange(value, start, end, inner),
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }
  // Toggle off: the fences sit right around the selection (the case where it ends with a blank line).
  if (
    value.slice(Math.max(0, start - FENCE_OPEN.length), start) === FENCE_OPEN &&
    value.slice(end, end + FENCE_CLOSE.length) === FENCE_CLOSE
  ) {
    const from = start - FENCE_OPEN.length;
    return {
      value: replaceRange(value, from, end + FENCE_CLOSE.length, selected),
      selectionStart: from,
      selectionEnd: from + selected.length,
    };
  }
  const [lineStart, lineEnd] = lineRange(value, start, end);
  // Toggle off: the fences sit on the lines just around the selected lines.
  if (
    value.slice(Math.max(0, lineStart - FENCE_OPEN.length), lineStart) === FENCE_OPEN &&
    value.slice(lineEnd, lineEnd + FENCE_CLOSE.length) === FENCE_CLOSE
  ) {
    const from = lineStart - FENCE_OPEN.length;
    const inner = value.slice(lineStart, lineEnd);
    // With only a caret, keep it where it was instead of selecting the whole line.
    const caret = start === end ? from + (start - lineStart) : null;
    return {
      value: replaceRange(value, from, lineEnd + FENCE_CLOSE.length, inner),
      selectionStart: caret ?? from,
      selectionEnd: caret ?? from + inner.length,
    };
  }
  const inner = value.slice(lineStart, lineEnd);
  const innerStart = lineStart + FENCE_OPEN.length;
  // With only a caret, keep it where it was so the next keystroke does not replace the line.
  const caret = start === end ? innerStart + (start - lineStart) : null;
  return {
    value: replaceRange(value, lineStart, lineEnd, FENCE_OPEN + inner + FENCE_CLOSE),
    selectionStart: caret ?? innerStart,
    selectionEnd: caret ?? innerStart + inner.length,
  };
}

const LINK = /^\[([^\]]*)\]\([^)\s]*\)$/;

function link(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  // Toggle off: the whole link is selected, or only its label.
  const whole = LINK.exec(selected);
  if (whole) {
    const label = whole[1]!;
    return {
      value: replaceRange(value, start, end, label),
      selectionStart: start,
      selectionEnd: start + label.length,
    };
  }
  // Toggle off: only the url is selected (right after the link was made).
  if (value.slice(Math.max(0, start - 2), start) === "](" && value[end] === ")") {
    const open = value.lastIndexOf("[", start - 2);
    const label = open === -1 ? "" : value.slice(open + 1, start - 2);
    if (open !== -1 && !/[\]\n]/.test(label) && !/\s/.test(selected)) {
      return {
        value: replaceRange(value, open, end + 1, label),
        selectionStart: open,
        selectionEnd: open + label.length,
      };
    }
  }
  const tail = /^\]\([^)\s]*\)/.exec(value.slice(end));
  if (start > 0 && value[start - 1] === "[" && tail) {
    return {
      value: replaceRange(value, start - 1, end + tail[0].length, selected),
      selectionStart: start - 1,
      selectionEnd: start - 1 + selected.length,
    };
  }
  const url = "https://";
  const urlStart = start + selected.length + 3;
  return {
    value: `${value.slice(0, start)}[${selected}](${url})${value.slice(end)}`,
    selectionStart: urlStart,
    selectionEnd: urlStart + url.length,
  };
}

/** Apply an MFM format to the selection; every format toggles off when it is already applied. */
export function applyComposerFormat(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  format: ComposerFormat,
): FormatResult {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd, value.length));
  const end = Math.min(value.length, Math.max(selectionStart, selectionEnd));
  switch (format) {
    case "quote":
      return quote(value, start, end);
    case "codeBlock":
      return codeBlock(value, start, end);
    case "link":
      return link(value, start, end);
    case "inlineCode":
      return inlineCode(value, start, end);
    default:
      return wrap(value, start, end, format);
  }
}
