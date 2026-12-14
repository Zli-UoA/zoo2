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
  /** 開き記号。この記号で始まる位置だけ、正規表現を試す。 */
  opener: string;
  regex: RegExp;
  /** 開き記号・閉じ記号の長さと、内側に付ける装飾。 */
  open: number;
  close: number;
  style: number;
  /** 閉じ記号が文字列に 1 つもなくなったら、以降の開き記号は調べない（長文の再走査を避ける）。 */
  closer?: string;
}

// 先に並べたものを優先する。いずれも `mfm-js` が実際に解釈する形に合わせる。
const RULES: readonly Rule[] = [
  // インラインコードは 1 行内。中は装飾しない。
  { opener: "`", regex: /`([^`\n]+)`/y, open: 1, close: 1, style: HIGHLIGHT.code },
  {
    opener: "**",
    regex: /\*\*(?=\S)([\s\S]+?)\*\*/y,
    open: 2,
    close: 2,
    style: HIGHLIGHT.bold,
    closer: "**",
  },
  {
    opener: "<b>",
    regex: /<b>([\s\S]+?)<\/b>/y,
    open: 3,
    close: 4,
    style: HIGHLIGHT.bold,
    closer: "</b>",
  },
  {
    opener: "<i>",
    regex: /<i>([\s\S]+?)<\/i>/y,
    open: 3,
    close: 4,
    style: HIGHLIGHT.italic,
    closer: "</i>",
  },
  {
    opener: "<s>",
    regex: /<s>([\s\S]+?)<\/s>/y,
    open: 3,
    close: 4,
    style: HIGHLIGHT.strike,
    closer: "</s>",
  },
  // `~~` は 1 行内。
  { opener: "~~", regex: /~~([^~\n]+?)~~/y, open: 2, close: 2, style: HIGHLIGHT.strike },
  // `*x*` は ASCII の英数字と空白だけ（日本語には効かない）。
  {
    opener: "*",
    regex: /\*([A-Za-z0-9 \t\u3000]+?)\*(?!\*)/y,
    open: 1,
    close: 1,
    style: HIGHLIGHT.italic,
  },
];

// `<plain>…</plain>` の中は、記号も含めて文字として表示される（MFM）。装飾しない。
const PLAIN = /<plain>[\s\S]*?<\/plain>/y;

function paint(flags: Uint8Array, start: number, end: number, value: number) {
  for (let i = start; i < end; i++) flags[i] = (flags[i] ?? 0) | value;
}

/**
 * `text[from, to)` を走査して、`flags` に装飾を足す。
 * 下書き全体を毎回解析するので、閉じ記号のない開き記号が大量にあっても二乗にならないよう、
 * 閉じ記号がもうないと分かった種類は、以降の開き記号を調べない。
 */
function scanInline(text: string, flags: Uint8Array, from: number, to: number, inherited: number) {
  const gone = new Set<string>();
  // この位置より前の行末までに `]` がないと分かっている。
  let noBracketBefore = -1;
  let lineEnd = -1;
  let nextClose = -1;
  let nextOpen = -1;
  // この位置より前から始まる url は、`)` の前に空白か終わりがあるので成立しない。
  let noUrlBefore = -1;
  let i = from;
  while (i < to) {
    let matched = false;
    // 記号で始まる位置だけを調べる。
    const ch = text[i];
    if (ch === "<" && !gone.has("</plain>") && text.startsWith("<plain>", i)) {
      PLAIN.lastIndex = i;
      const plain = PLAIN.exec(text);
      if (plain && i + plain[0].length <= to) {
        i += plain[0].length;
        continue;
      }
      const c = text.indexOf("</plain>", i + 7);
      if (c === -1 || c >= to) gone.add("</plain>");
    }
    if (ch === "`" || ch === "*" || ch === "<" || ch === "~") {
      for (const rule of RULES) {
        if (!text.startsWith(rule.opener, i)) continue;
        if (rule.closer && gone.has(rule.closer)) continue;
        rule.regex.lastIndex = i;
        const m = rule.regex.exec(text);
        const end = m ? i + m[0].length : -1;
        if (!m || end > to) {
          if (rule.closer) {
            const c = text.indexOf(rule.closer, i + rule.opener.length);
            if (c === -1 || c >= to) gone.add(rule.closer);
          }
          continue;
        }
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
    } else if (ch === "[" && i >= noBracketBefore) {
      // 行末・次の `]`・次の `[` の位置は、位置が進んだときだけ探し直す（長文でも線形に保つ）。
      if (lineEnd < i) {
        const n = text.indexOf("\n", i);
        lineEnd = n === -1 ? Number.POSITIVE_INFINITY : n;
      }
      if (nextClose < i + 1) {
        const n = text.indexOf("]", i + 1);
        nextClose = n === -1 ? Number.POSITIVE_INFINITY : n;
      }
      if (nextOpen < i + 1) {
        const n = text.indexOf("[", i + 1);
        nextOpen = n === -1 ? Number.POSITIVE_INFINITY : n;
      }
      const close = nextClose;
      if (close === Number.POSITIVE_INFINITY || close > lineEnd) {
        // この行の残りに `]` はない。同じ行の次の `[` は調べない。
        noBracketBefore = lineEnd;
      } else if (nextOpen > close && text[close + 1] === "(") {
        // ラベルに `[` は含められない。url は `http(s)://` に続く 1 文字以上で、`)` か空白で終わる。
        const urlStart = close + 2;
        const scheme = text.startsWith("https://", urlStart)
          ? 8
          : text.startsWith("http://", urlStart)
            ? 7
            : 0;
        if (scheme && urlStart + scheme >= noUrlBefore) {
          let e = urlStart + scheme;
          while (e < text.length && text[e] !== ")" && !/\s/.test(text[e]!)) e++;
          if (e < text.length && text[e] === ")") {
            if (e > urlStart + scheme && e + 1 <= to) {
              const end = e + 1;
              paint(flags, i, i + 1, HIGHLIGHT.marker | inherited | HIGHLIGHT.link);
              paint(flags, i + 1, close, inherited | HIGHLIGHT.link);
              scanInline(text, flags, i + 1, close, inherited | HIGHLIGHT.link);
              paint(flags, close, end, HIGHLIGHT.marker | inherited | HIGHLIGHT.link);
              i = end;
              matched = true;
            }
          } else {
            // 空白か文字列の終わりまで `)` がない。そこまでの url は同じく成立しない。
            noUrlBefore = e;
          }
        }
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

/**
 * 先に範囲を確定する `<plain>…</plain>`。改行をまたぐものだけ（引用・フェンスの判定に効くため）。
 * 1 行で閉じるものは `scanInline` が先に始まる記号の順で扱う。インラインコードの中で始まるものは除く。
 * 閉じ記号がなければそこで打ち切る（走査を線形に保つ）。
 */
function plainRanges(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const inf = Number.POSITIVE_INFINITY;
  let from = 0;
  let close = -1;
  let newline = -1;
  let tick = -1;
  // 行頭からここまでに数えたバッククォートの数。
  let scanned = 0;
  let ticks = 0;
  for (;;) {
    const start = text.indexOf("<plain>", from);
    if (start === -1) break;
    if (close < start + 7) {
      const c = text.indexOf("</plain>", start + 7);
      if (c === -1) break;
      close = c;
    }
    if (newline < start + 7) {
      const n = text.indexOf("\n", start + 7);
      newline = n === -1 ? inf : n;
    }
    // 読み終えた <plain> の中のバッククォートは数えない。
    for (; scanned < start; scanned++) {
      const c = text[scanned];
      if (c === "\n") ticks = 0;
      else if (c === "`") ticks++;
    }
    if (tick < start + 7) {
      const t = text.indexOf("`", start + 7);
      tick = t === -1 ? inf : t;
    }
    // インラインコードの中で始まるものは、1 行で閉じるものも含めて、読み飛ばさない。
    if (ticks % 2 === 1 && tick < newline) {
      from = start + 7;
      continue;
    }
    if (newline > close) {
      from = close + 8;
      scanned = Math.max(scanned, close + 8);
      continue;
    }
    ranges.push({ start, end: close + 8 });
    from = close + 8;
    scanned = close + 8;
    ticks = 0;
  }
  return ranges;
}

/** 入力を、同じ装飾が続く区間に分ける。連結すると入力と一致する。 */
export function highlightComposerText(text: string): HighlightSegment[] {
  if (text.length === 0) return [];
  const flags = new Uint8Array(text.length);
  const inBlock = new Uint8Array(text.length);
  // コードブロックと閉じた <plain> は、先に始まる方が後の方を飲み込む（MFM の解析順）。
  const ranges = [
    ...codeBlocks(text).map((block) => ({ ...block, block: true })),
    ...plainRanges(text).map((range) => ({
      ...range,
      open: range.start,
      close: range.end,
      block: false,
    })),
  ].sort((a, b) => a.start - b.start);
  let taken = 0;
  for (const range of ranges) {
    if (range.start < taken) continue;
    taken = range.end;
    inBlock.fill(1, range.start, range.end);
    // <plain> の中は、引用もフェンスも記号も文字として表示される。何も装飾しない。
    if (!range.block) continue;
    paint(flags, range.start, range.end, HIGHLIGHT.block);
    paint(flags, range.start, range.open, HIGHLIGHT.marker);
    paint(flags, range.close, range.end, HIGHLIGHT.marker);
  }
  // コードブロックと <plain> の外だけを、行を通して走査する。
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
