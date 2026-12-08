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
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  // A selection that ends right after a line break does not reach the next line.
  const lastChar = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextBreak = value.indexOf("\n", lastChar);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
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

function codeBlock(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  // Toggle off: the fences are inside the selection, or right around it.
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
  const before = start > 0 && value[start - 1] !== "\n" ? "\n" : "";
  const after = end < value.length && value[end] !== "\n" ? "\n" : "";
  const open = `${before}${FENCE_OPEN}`;
  const close = `${FENCE_CLOSE}${after}`;
  return {
    value: replaceRange(value, start, end, open + selected + close),
    selectionStart: start + open.length,
    selectionEnd: end + open.length,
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
