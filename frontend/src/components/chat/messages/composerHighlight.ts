/**
 * 入力欄の即時装飾。基本の書式（太字・斜体・取り消し線・コード・コードブロック・引用・リンク）だけを、
 * 記号を残したまま装飾する。MFM 固有の記法（`$[関数]`、メンション、ショートコードなど）は装飾しない。
 * 文字列は変えない（連結すると入力と一致する）。何を書式とみなすかは `mfm-js` の解釈に合わせる。
 */
export const HIGHLIGHT = {
  bold: 1,
  italic: 2,
  strike: 4,
  code: 8,
  link: 16,
  quote: 32,
  block: 64,
  /** 記号（`**`、`` ` ``、`> ` など）。薄く表示する。 */
  marker: 128,
} as const;

export interface HighlightSegment {
  text: string;
  flags: number;
}

interface Rule {
  regex: RegExp;
  /** 開き記号・閉じ記号の長さと、内側に付ける装飾。 */
  open: number;
  close: number;
  style: number;
}

// 先に並べたものを優先する。いずれも `mfm-js` が実際に解釈する形に合わせる。
const RULES: readonly Rule[] = [
  // インラインコードは 1 行内。中は装飾しない。
  { regex: /`([^`\n]+)`/y, open: 1, close: 1, style: HIGHLIGHT.code },
  { regex: /\*\*(?=\S)([\s\S]+?)\*\*/y, open: 2, close: 2, style: HIGHLIGHT.bold },
  { regex: /<i>([\s\S]+?)<\/i>/y, open: 3, close: 4, style: HIGHLIGHT.italic },
  { regex: /<s>([\s\S]+?)<\/s>/y, open: 3, close: 4, style: HIGHLIGHT.strike },
  // `~~` は 1 行内。
  { regex: /~~([^~\n]+?)~~/y, open: 2, close: 2, style: HIGHLIGHT.strike },
  // `*x*` は ASCII の英数字と空白だけ（日本語には効かない）。
  { regex: /\*([A-Za-z0-9 \t　]+?)\*(?!\*)/y, open: 1, close: 1, style: HIGHLIGHT.italic },
];

// `<plain>…</plain>` の中は、記号も含めて文字として表示される（MFM）。装飾しない。
const PLAIN = /<plain>[\s\S]*?<\/plain>/y;

const LINK = /\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/y;

function paint(flags: Uint8Array, start: number, end: number, value: number) {
  for (let i = start; i < end; i++) flags[i] = (flags[i] ?? 0) | value;
}

/** `text[from, to)` を走査して、`flags` に装飾を足す。 */
function scanInline(text: string, flags: Uint8Array, from: number, to: number, inherited: number) {
  const slice = text.slice(0, to);
  let i = from;
  while (i < to) {
    let matched = false;
    // 記号で始まる位置だけを調べる。
    const ch = slice[i];
    if (ch === "<") {
      PLAIN.lastIndex = i;
      const plain = PLAIN.exec(slice);
      if (plain) {
        i += plain[0].length;
        continue;
      }
    }
    if (ch === "`" || ch === "*" || ch === "<" || ch === "~") {
      for (const rule of RULES) {
        rule.regex.lastIndex = i;
        const m = rule.regex.exec(slice);
        if (!m) continue;
        const end = i + m[0].length;
        paint(flags, i, i + rule.open, HIGHLIGHT.marker | inherited | rule.style);
        paint(flags, end - rule.close, end, HIGHLIGHT.marker | inherited | rule.style);
        paint(flags, i + rule.open, end - rule.close, inherited | rule.style);
        // コードの中は装飾しない。
        if (rule.style !== HIGHLIGHT.code) {
          scanInline(text, flags, i + rule.open, end - rule.close, inherited | rule.style);
        }
        i = end;
        matched = true;
        break;
      }
    } else if (ch === "[") {
      LINK.lastIndex = i;
      const m = LINK.exec(slice);
      if (m) {
        const end = i + m[0].length;
        const labelEnd = i + 1 + m[1]!.length;
        paint(flags, i, i + 1, HIGHLIGHT.marker | inherited | HIGHLIGHT.link);
        paint(flags, i + 1, labelEnd, inherited | HIGHLIGHT.link);
        scanInline(text, flags, i + 1, labelEnd, inherited | HIGHLIGHT.link);
        paint(flags, labelEnd, end, HIGHLIGHT.marker | inherited | HIGHLIGHT.link);
        i = end;
        matched = true;
      }
    }
    if (!matched) i++;
  }
}

/** コードブロックの範囲 `[start, end)`（開始フェンスの行頭から、閉じフェンスの行末まで）。 */
function codeBlocks(text: string): { start: number; end: number; open: number; close: number }[] {
  const blocks: { start: number; end: number; open: number; close: number }[] = [];
  const lines = text.split("\n");
  let offset = 0;
  let open: { start: number; openEnd: number } | null = null;
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    if (!open) {
      if (line.startsWith("```")) open = { start: lineStart, openEnd: lineEnd };
    } else if (line.trimEnd() === "```") {
      blocks.push({ start: open.start, end: lineEnd, open: open.openEnd, close: lineStart });
      open = null;
    }
    offset = lineEnd + 1;
  }
  return blocks;
}

/** 入力を、同じ装飾が続く区間に分ける。連結すると入力と一致する。 */
export function highlightComposerText(text: string): HighlightSegment[] {
  if (text.length === 0) return [];
  const flags = new Uint8Array(text.length);
  const inBlock = new Uint8Array(text.length);
  for (const block of codeBlocks(text)) {
    paint(flags, block.start, block.end, HIGHLIGHT.block);
    paint(flags, block.start, block.open, HIGHLIGHT.marker);
    paint(flags, block.close, block.end, HIGHLIGHT.marker);
    inBlock.fill(1, block.start, block.end);
  }
  // コードブロックの外だけを、行を通して走査する。
  let i = 0;
  while (i < text.length) {
    if (inBlock[i]) {
      i++;
      continue;
    }
    let end = i;
    while (end < text.length && !inBlock[end]) end++;
    scanInline(text, flags, i, end, 0);
    i = end;
  }
  // 引用: 行頭の `> `。
  let lineStart = 0;
  for (const line of text.split("\n")) {
    if (!inBlock[lineStart] && line.startsWith("> ")) {
      paint(flags, lineStart, lineStart + 2, HIGHLIGHT.marker | HIGHLIGHT.quote);
      paint(flags, lineStart + 2, lineStart + line.length, HIGHLIGHT.quote);
    }
    lineStart += line.length + 1;
  }
  const segments: HighlightSegment[] = [];
  let start = 0;
  for (let k = 1; k <= text.length; k++) {
    if (k === text.length || flags[k] !== flags[start]) {
      segments.push({ text: text.slice(start, k), flags: flags[start]! });
      start = k;
    }
  }
  return segments;
}
