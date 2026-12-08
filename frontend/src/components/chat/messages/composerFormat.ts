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

const WRAPPERS: Partial<Record<ComposerFormat, readonly [string, string]>> = {
  bold: ["**", "**"],
  italic: ["*", "*"],
  strike: ["~~", "~~"],
  inlineCode: ["`", "`"],
};

function wrap(
  value: string,
  start: number,
  end: number,
  [open, close]: readonly [string, string],
): FormatResult {
  const selected = value.slice(start, end);
  // Toggle off: the selection itself carries the markers.
  if (
    selected.length >= open.length + close.length &&
    selected.startsWith(open) &&
    selected.endsWith(close)
  ) {
    const inner = selected.slice(open.length, selected.length - close.length);
    return {
      value: value.slice(0, start) + inner + value.slice(end),
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }
  // Toggle off: the markers sit just outside the selection.
  if (
    start >= open.length &&
    value.slice(start - open.length, start) === open &&
    value.slice(end, end + close.length) === close
  ) {
    return {
      value: value.slice(0, start - open.length) + selected + value.slice(end + close.length),
      selectionStart: start - open.length,
      selectionEnd: end - open.length,
    };
  }
  return {
    value: value.slice(0, start) + open + selected + close + value.slice(end),
    selectionStart: start + open.length,
    selectionEnd: end + open.length,
  };
}

function quote(value: string, start: number, end: number): FormatResult {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const nextBreak = value.indexOf("\n", end);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split("\n");
  const allQuoted = lines.every((line) => line.startsWith("> "));
  const next = lines.map((line) => (allQuoted ? line.slice(2) : `> ${line}`)).join("\n");
  return {
    value: value.slice(0, lineStart) + next + value.slice(lineEnd),
    selectionStart: lineStart,
    selectionEnd: lineStart + next.length,
  };
}

function codeBlock(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  const before = start > 0 && value[start - 1] !== "\n" ? "\n" : "";
  const after = end < value.length && value[end] !== "\n" ? "\n" : "";
  const open = `${before}\`\`\`\n`;
  const close = `\n\`\`\`${after}`;
  return {
    value: value.slice(0, start) + open + selected + close + value.slice(end),
    selectionStart: start + open.length,
    selectionEnd: end + open.length,
  };
}

function link(value: string, start: number, end: number): FormatResult {
  const selected = value.slice(start, end);
  const label = selected || "";
  const urlStart = start + label.length + 3;
  const url = "https://";
  return {
    value: `${value.slice(0, start)}[${label}](${url})${value.slice(end)}`,
    selectionStart: urlStart,
    selectionEnd: urlStart + url.length,
  };
}

/** Apply an MFM format to the selection; wrapping formats toggle off when already applied. */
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
    default:
      return wrap(value, start, end, WRAPPERS[format]!);
  }
}
