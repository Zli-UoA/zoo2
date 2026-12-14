import PostalMime, { type Address } from "postal-mime";
import MsgReader from "@kenjiuno/msgreader";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { isBlockedAttachment, resolveAttachmentContentType } from "../attachments";
import {
  MAX_EXPANDED_BYTES,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_FILES,
  MAX_PREVIEW_TEXT,
  type DocumentPreviewData,
  type PreviewFile,
} from "./types";

import { PreviewLimitError } from "./fetch";
export { PreviewLimitError } from "./fetch";

function text(bytes: Uint8Array, type = "") {
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(type)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}
/** Decode an HTML file as browsers do: BOM, then the MIME charset, then `<meta>` in the first 1 KiB. */
function htmlFileText(bytes: Uint8Array, type: string) {
  const decode = (label: string) => {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      return undefined;
    }
  };
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode("utf-8")!;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode("utf-16le")!;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode("utf-16be")!;
  const declared = /charset\s*=\s*["']?([^\s;"']+)/i.exec(type)?.[1];
  if (declared) {
    const value = decode(declared);
    if (value !== undefined) return value;
  }
  const head = new TextDecoder("latin1")
    .decode(bytes.subarray(0, 1024))
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const meta = /<meta\b[^>]*?charset\s*=\s*["']?\s*([^\s"';>/]+)/i.exec(head)?.[1];
  return (meta && decode(meta)) || decode("utf-8")!;
}
function section(name: string, value: string) {
  if (value.length > MAX_PREVIEW_TEXT) throw new PreviewLimitError();
  return { name, text: value };
}
// Match a whole tag before looking for another token, so delimiters inside its
// quoted attributes are consumed with the tag.
const HTML_TAG_END = String.raw`(?:[^<>"']|"[^"]*"|'[^']*')*>`;
const HTML_MARKUP = new RegExp(
  String.raw`<!--[\s\S]*?(?:-->|$)|<(script|style)(?=[\t\n\f\r />])` +
    HTML_TAG_END +
    String.raw`[\s\S]*?(?:</\1[\t\n\f\r ]*>|$)|<(\/?[a-z][^\t\n\f\r /<>"']*|!doctype[\t\n\f\r ]+html)(?=[\t\n\f\r />])` +
    HTML_TAG_END +
    "|<[!?]" +
    HTML_TAG_END,
  "gi",
);
const HTML_STYLE_ELEMENT = new RegExp(
  String.raw`^(<style(?=[\t\n\f\r />])` +
    HTML_TAG_END +
    String.raw`)([\s\S]*?)(</style[\t\n\f\r ]*>|$)$`,
  "i",
);

/** Convert HTML mail to inert text. Never render mail HTML or load remote resources. */
function htmlText(value: string) {
  let paragraphOpen = false;
  return value
    .replace(HTML_MARKUP, (_, _rawTextTag: string | undefined, name: string | undefined) => {
      const tag = name?.toLowerCase() ?? "";
      if (tag === "p") {
        const separator = paragraphOpen ? "\n" : "";
        paragraphOpen = true;
        return separator;
      }
      if (tag === "br") return "\n";
      if (/^\/(?:p|div|tr|h[1-6])$/.test(tag)) {
        paragraphOpen = false;
        return "\n";
      }
      return "";
    })
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, entity: string) => {
      const named: Record<string, string> = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: " ",
      };
      if (!entity.startsWith("#")) return named[entity.toLowerCase()] ?? "";
      const code =
        entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .trim();
}
/** HTML of a mail body, or undefined when absent or too large (the text form is shown then). */
function mailHtml(html: string | undefined) {
  return html && html.length <= MAX_PREVIEW_TEXT ? html : undefined;
}
/**
 * Some senders put an HTML document in the text/plain part. When a mail has no HTML part and its
 * text is a whole HTML document, treat that text as the HTML body and derive the text form from it.
 */
function htmlDocumentKind(
  text: string,
): "plain" | "html" | "ambiguous" | "ambiguous-with-body" | "cid-only" {
  const body = text.trim();
  const tokens = body.matchAll(HTML_MARKUP);
  let prefixEnd = 0;
  let first = tokens.next().value;
  while (first?.[0].startsWith("<!--") && body.slice(prefixEnd, first.index).trim() === "") {
    prefixEnd = first.index + first[0].length;
    first = tokens.next().value;
  }
  if (!first || body.slice(prefixEnd, first.index).trim() !== "") return "plain";

  const root = first[2]?.toLowerCase();
  const hasDoctype = /^!doctype\s+html$/i.test(root ?? "");
  if (root !== "html" && !hasDoctype) return "plain";

  const openedTags = new Map<string, number>();
  const leadingBlockStarts = new Set<number>();
  const inlineExampleBlockStarts = new Set<number>();
  let canOpenHtml = hasDoctype;
  let hasExplicitHtmlStart = root === "html";
  let previousEnd = first.index + first[0].length;
  let lastTextEnd = previousEnd;
  let precedingTagsOnly = true;
  let hasLeadingElement = false;
  let hasDocumentEnd = false;
  let hasPairedElement = false;
  let hasOptionalEndTag = false;
  let hasLeadingBody = false;
  let hasLeadingHead = false;
  let headClosed = false;
  let canOpenBodyAfterHead = false;
  const startsWithInlineSpace = (index: number) => /^[^\S\r\n]+[^\s<]/.test(body.slice(index));
  let bodyStartsWithInlineSpace = hasExplicitHtmlStart && startsWithInlineSpace(previousEnd);
  let hasBodyMarkup = false;
  let hasStrongBodyMarkup = false;
  let hasImageContent = false;
  let hasCidMarkup = root === "html" && /\bcid:/i.test(first[0]);
  let leadingTableHasCells = false;
  let inLeadingTableCell = false;
  let htmlClosed = false;
  for (const token of tokens) {
    const gap = body.slice(previousEnd, token.index);
    const gapIsWhitespace = gap.trim() === "";
    if (!gapIsWhitespace) lastTextEnd = token.index;
    leadingTableHasCells ||= inLeadingTableCell && !gapIsWhitespace;
    precedingTagsOnly &&= gapIsWhitespace;
    previousEnd = token.index + token[0].length;
    const isComment = token[0].startsWith("<!--");
    if (htmlClosed && (!isComment || !gapIsWhitespace)) return "plain";
    if (isComment) {
      hasDocumentEnd &&= gapIsWhitespace;
      canOpenBodyAfterHead &&= gapIsWhitespace;
      continue;
    }

    const tag = token[2]?.toLowerCase() ?? "";
    // Let CID expansion verify the attribute or style and match the image
    // against attachments. The element itself need not be an image or body.
    hasCidMarkup ||=
      (/^[a-z]/.test(tag) || token[1]?.toLowerCase() === "style") && /\bcid:/i.test(token[0]);
    hasBodyMarkup ||=
      hasLeadingBody &&
      tag !== "/body" &&
      tag !== "/html" &&
      (Boolean(token[1]) || /^\/?[a-z]/.test(tag));
    if (/^\/?(?:table|tr|thead|tbody|tfoot|td|th)$/.test(tag)) inLeadingTableCell = false;
    const opensBodyAfterHead = canOpenBodyAfterHead && gapIsWhitespace && tag === "body";
    canOpenBodyAfterHead = false;
    if (tag === "html") {
      if (!canOpenHtml || !precedingTagsOnly) return "plain";
      hasExplicitHtmlStart = true;
      bodyStartsWithInlineSpace = startsWithInlineSpace(previousEnd);
    }
    canOpenHtml = false;
    if (tag.startsWith("/")) {
      // A doctype can introduce a document with an implicit opening <html> tag.
      htmlClosed = tag === "/html";
      if (htmlClosed) {
        hasDocumentEnd =
          (hasPairedElement && (hasExplicitHtmlStart || hasLeadingElement)) ||
          hasDocumentEnd ||
          hasStrongBodyMarkup ||
          (hasExplicitHtmlStart && hasLeadingElement);
      } else {
        const start = openedTags.get(tag.slice(1));
        const hasMatchingStart = start !== undefined;
        hasDocumentEnd = hasLeadingElement && hasMatchingStart;
        hasPairedElement ||= hasMatchingStart;
        // A populated leading block remains evidence when it is followed by
        // text and the body or html end tags are omitted.
        if (start !== undefined && leadingBlockStarts.has(start)) {
          hasBodyMarkup = true;
          hasStrongBodyMarkup ||=
            tag === "/table"
              ? leadingTableHasCells
              : !inlineExampleBlockStarts.has(start) && start < lastTextEnd;
        }
        if ((headClosed || hasLeadingBody) && start !== undefined && tag !== "/head") {
          hasBodyMarkup = true;
          // A lone inline pair around prose can be a mention of the tags.
          // Numeric values and structured identifiers provide additional evidence.
          const isFormattedValue =
            token.index - start <= 128 &&
            /^(?:[+−-]|[a-z]+-)?\p{N}+(?:[.,]\p{N}+)*$/iu.test(
              body.slice(start, token.index).trim(),
            );
          hasStrongBodyMarkup ||=
            (hasLeadingBody && headClosed) ||
            (tag !== "/body" && !bodyStartsWithInlineSpace && isFormattedValue);
        }
        if (!headClosed && tag === "/head" && hasLeadingHead) {
          headClosed = true;
          canOpenBodyAfterHead = true;
          bodyStartsWithInlineSpace = startsWithInlineSpace(previousEnd);
        }
      }
    } else {
      if (tag) openedTags.set(tag, previousEnd);
      if (tag === "table") leadingTableHasCells = false;
      if (tag === "td" || tag === "th") {
        const table = openedTags.get("table");
        const row = openedTags.get("tr");
        inLeadingTableCell =
          table !== undefined && leadingBlockStarts.has(table) && row !== undefined && table <= row;
      }
      if (
        precedingTagsOnly &&
        /^(?:article|blockquote|div|dl|h[1-6]|ol|p|pre|section|table|ul)$/.test(tag)
      ) {
        leadingBlockStarts.add(previousEnd);
        if (!hasDoctype && !hasLeadingBody && /^[^\S\r\n]+$/.test(gap)) {
          inlineExampleBlockStarts.add(previousEnd);
        }
      }
      const imageWithAttributes =
        tag === "img" && /^<img[\t\n\f\r ]+[^\t\n\f\r />]/i.test(token[0]);
      hasImageContent ||= imageWithAttributes;
      if ((hasLeadingBody || hasExplicitHtmlStart) && /^(?:br|hr|img|input)$/.test(tag)) {
        // Tags mentioned in prose can include attributes. An image-only
        // document is recognized separately below.
        hasBodyMarkup = true;
        hasStrongBodyMarkup ||= !bodyStartsWithInlineSpace;
      }
      hasLeadingHead ||= precedingTagsOnly && tag === "head";
      if (!hasLeadingBody && (opensBodyAfterHead || (precedingTagsOnly && tag === "body"))) {
        hasLeadingBody = true;
        bodyStartsWithInlineSpace = startsWithInlineSpace(previousEnd);
      }
      hasLeadingElement ||= precedingTagsOnly && !/^(?:html|head)$/.test(tag) && /^[a-z]/.test(tag);
      // A doctype and an earlier matching end tag establish the document structure
      // even when the last element's closing tag is omitted.
      hasOptionalEndTag ||=
        hasDoctype &&
        hasLeadingElement &&
        hasPairedElement &&
        gapIsWhitespace &&
        !(tag === "body" && bodyStartsWithInlineSpace) &&
        /^(?:body|p|li|dt|dd|td|th)$/.test(tag);
      // An image-only document can end with a void element and omit its wrapper end tags.
      hasDocumentEnd = precedingTagsOnly && imageWithAttributes;
    }
  }
  const endsWithMarkup = body.slice(previousEnd).trim() === "";
  const hasText = !precedingTagsOnly || !endsWithMarkup;
  if (!hasText && !hasImageContent) return hasCidMarkup ? "cid-only" : "plain";
  const ambiguousKind = headClosed && hasLeadingBody ? "ambiguous-with-body" : "ambiguous";
  if (htmlClosed) {
    if (!endsWithMarkup) return "plain";
    if (hasDocumentEnd) return "html";
    return hasExplicitHtmlStart || hasBodyMarkup ? ambiguousKind : "plain";
  }
  if (hasDoctype && headClosed && hasLeadingBody && !hasBodyMarkup) return "html";
  if (hasOptionalEndTag || hasStrongBodyMarkup || (hasDocumentEnd && endsWithMarkup)) return "html";
  return hasBodyMarkup ? ambiguousKind : "plain";
}
function mailBody(text: string | undefined, html: string | undefined) {
  if (!html && text) {
    const kind = htmlDocumentKind(text);
    const source = mailHtml(text);
    if (kind !== "plain" && (kind !== "cid-only" || source)) {
      return {
        text: htmlText(text),
        html: text,
        source,
        showSourceFirst: kind !== "html",
        preferHtmlWithCidImage: kind === "ambiguous-with-body" || kind === "cid-only",
        requireCidImage: kind === "cid-only",
      };
    }
  }
  return { text: text ?? htmlText(html ?? ""), html };
}
function mailSection(
  name: string,
  body: ReturnType<typeof mailBody>,
  expanded: string | undefined,
) {
  const hasCidImage = Boolean(expanded && expanded !== body.html);
  const html = body.requireCidImage && !hasCidImage ? undefined : expanded;
  return {
    ...section(name, html ? body.text : (body.source ?? body.text)),
    html,
    source: html ? body.source : undefined,
    showSourceFirst: body.showSourceFirst && !(body.preferHtmlWithCidImage && hasCidImage),
  };
}
const INLINE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
/**
 * Point `cid:` references in `src`/`background` attributes and CSS `url()` at the mail's own raster
 * images as `data:` URLs (the frame fetches nothing else). Text such as "cid:logo" is left alone.
 * Returns undefined when the expanded HTML would exceed the expanded-size limit, so that the
 * caller shows the text form instead of copying large images once per reference.
 */
function inlineCidImages(
  html: string,
  files: { name: string; cid?: string; type: string; bytes: Uint8Array }[],
): string | undefined {
  const images = new Map<string, string>();
  for (const file of files)
    if (
      file.cid &&
      INLINE_IMAGE_TYPES.includes(file.type.toLowerCase()) &&
      !isBlockedAttachment({ name: file.name, type: file.type })
    )
      images.set(
        file.cid.replace(/^<|>$/g, "").toLowerCase(),
        `data:${file.type.toLowerCase()};base64,${base64(file.bytes)}`,
      );
  if (!images.size) return html;
  let length = html.length;
  let exceeded = false;
  const lookup = (id: string) => {
    let key = id;
    try {
      key = decodeURIComponent(id);
    } catch {
      /* Keep the raw id. */
    }
    const url = images.get(key.toLowerCase());
    if (url) {
      length += url.length - id.length - 4;
      if (length > MAX_EXPANDED_BYTES) exceeded = true;
    }
    return url;
  };
  const replaceRef = (match: string, prefix: string, id: string) => {
    if (exceeded) return match;
    const url = lookup(id);
    return url ? `${prefix}${url}` : match;
  };
  // Skip comments and quoted CSS strings that are outside url().
  const cssUrl =
    /\/\*[\s\S]*?(?:\*\/|$)|(\burl\(\s*)(?:(["'])(\s*)cid:([^"')\s]+)(\s*\2)|cid:([^"')\s]+))(\s*\))|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi;
  const inCss = (css: string) =>
    css.replace(
      cssUrl,
      (
        match,
        prefix?: string,
        quote?: string,
        leadingSpace?: string,
        quotedId?: string,
        closeQuote?: string,
        unquotedId?: string,
        closeParen?: string,
      ) => {
        const id = quotedId ?? unquotedId;
        if (!prefix || !id || !closeParen || exceeded) return match;
        const url = lookup(id);
        if (!url) return match;
        return `${prefix}${quote ?? ""}${leadingSpace ?? ""}${url}${closeQuote ?? ""}${closeParen}`;
      },
    );
  const attribute = (_: string, space: string, name: string, eq: string, raw: string) => {
    const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
    const value = quote ? raw.slice(1, -1) : raw;
    const key = name.toLowerCase();
    const next =
      key === "src" || key === "background"
        ? value.replace(/^(\s*)cid:(\S+)\s*$/i, replaceRef)
        : key === "style"
          ? inCss(value)
          : value;
    return `${space}${name}${eq}${quote}${next}${quote}`;
  };
  const inTag = (tag: string) =>
    tag.replace(/(\s)([^\s"'<>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g, attribute);
  const result = html.replace(
    HTML_MARKUP,
    (markup, rawTag: string | undefined, tag: string | undefined) => {
      if (rawTag?.toLowerCase() === "style") {
        return markup.replace(
          HTML_STYLE_ELEMENT,
          (_, open: string, css: string, close: string) => inTag(open) + inCss(css) + close,
        );
      }
      return tag && /^[a-z]/i.test(tag) ? inTag(markup) : markup;
    },
  );
  return exceeded ? undefined : result;
}
function address(value: Address): string {
  return value.group
    ? `${value.name}: ${value.group.map(address).join(", ")}`
    : [value.name, value.address].filter(Boolean).join(" ");
}
function validateFiles(files: PreviewFile[]) {
  if (
    files.length > MAX_PREVIEW_FILES ||
    files.reduce((total, file) => total + file.bytes.byteLength, 0) > MAX_EXPANDED_BYTES
  )
    throw new PreviewLimitError();
  return files;
}
function archive(bytes: Uint8Array) {
  let count = 0,
    total = 0;
  const entries = unzipSync(bytes, {
    filter: (entry) => {
      if (++count > MAX_PREVIEW_FILES || (total += entry.originalSize) > MAX_EXPANDED_BYTES)
        throw new PreviewLimitError();
      return !entry.name.endsWith("/");
    },
  });
  return entries;
}
function xmlChunks(xml: Uint8Array, tag: string): string[] {
  const values: string[] = [];
  const parser = new SaxesParser({ xmlns: true });
  let capture = 0,
    current = "";
  parser.on("doctype", () => {
    throw new Error("DTD is not supported");
  });
  parser.on("opentag", (node) => {
    if (node.local === tag) {
      if (!capture) current = "";
      capture++;
    }
  });
  parser.on("text", (value) => {
    if (capture) current += value;
  });
  parser.on("cdata", (value) => {
    if (capture) current += value;
  });
  parser.on("closetag", (node) => {
    if (node.local === tag && --capture === 0) values.push(current);
  });
  parser.write(text(xml)).close();
  return values;
}
function sheetText(xml: Uint8Array, shared: string[]) {
  const parser = new SaxesParser({ xmlns: true });
  const rows: string[] = [];
  let cells: string[] = [],
    value = "",
    capture = false,
    sharedCell = false;
  parser.on("doctype", () => {
    throw new Error("DTD is not supported");
  });
  parser.on("opentag", (node) => {
    if (node.local === "c") {
      const ref = Object.values(node.attributes).find((a) => a.local === "r")?.value;
      const letters = ref?.match(/^[A-Z]+/i)?.[0];
      if (letters) {
        const column =
          letters
            .toUpperCase()
            .split("")
            .reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1;
        if (column > 1024) throw new PreviewLimitError();
        while (cells.length < column) cells.push("");
      }
      value = "";
      sharedCell = Object.values(node.attributes).some((a) => a.local === "t" && a.value === "s");
    }
    if (node.local === "v" || node.local === "t") capture = true;
  });
  parser.on("text", (content) => {
    if (capture) value += content;
  });
  parser.on("closetag", (node) => {
    if (node.local === "v" || node.local === "t") capture = false;
    if (node.local === "c") cells.push(sharedCell ? (shared[Number(value)] ?? value) : value);
    if (node.local === "row") {
      rows.push(cells.join("\t"));
      cells = [];
    }
  });
  parser.write(text(xml)).close();
  return rows.join("\n");
}
/** 表示用の段落を持たない ODS のセルの値（型に応じた `office:value` など）。 */
function odsValueAttribute(node: {
  attributes: Record<string, { local: string; uri: string; value: string }>;
}) {
  return (
    ["value", "date-value", "time-value", "boolean-value", "string-value"]
      .map(
        (local) =>
          Object.values(node.attributes).find(
            (a) => a.local === local && a.uri.endsWith(":office:1.0"),
          )?.value ?? "",
      )
      .find(Boolean) ?? ""
  );
}
/** OpenDocument の表計算（`.ods`）。行（`table-row`）とセル（`table-cell`）の単位で、タブ区切りにする。 */
function odsText(xml: Uint8Array) {
  const parser = new SaxesParser({ xmlns: true });
  const tables: string[] = [];
  let rows: string[] = [];
  let cells: string[] = [];
  let cell = "";
  let repeat = 1;
  let paragraphs = 0;
  let depth = 0; // セルの中の段落（`p`）の入れ子。
  let tableDepth = 0; // 表の入れ子。セルの中の表は、外側の行・セルの状態を壊さないよう、値を外側のセルへ平らに入れる。
  let inCell = false; // セルの中だけを出力する（セルの外のテキストボックスなどの段落は数えない）。
  let annotation = 0; // セルのコメント（`office:annotation`）の入れ子。コメントはセルの値に含めない。
  const nested: { value: string; paragraph: boolean }[] = []; // セルの中の表のセル。
  let ownParagraph = false; // セル自身（内側の表のセルではなく）の表示段落があるか。
  let valueAttribute = ""; // 段落を持たないセルの値（`office:value` など）。
  let column = 0; // 行の中の次の列の位置（空のセルの繰り返しも数える）。
  // 出力する文字数（本文・タブ・改行の実際の個数）。繰り返しを広げる前に上限を確かめる。
  let total = 0;
  let lastContentRow = 0; // 表の中で、最後に値のあった行の位置。
  let contentTables = 0; // 値のある表の数（表の間の空行 2 つを数える）。
  let tableHasContent = false;
  const add = (length: number) => {
    total += length;
    if (total > MAX_PREVIEW_TEXT) throw new PreviewLimitError();
  };
  parser.on("doctype", () => {
    throw new Error("DTD is not supported");
  });
  parser.on("opentag", (node) => {
    if (node.local === "table" && tableDepth++ > 0) return;
    if (tableDepth > 1 && ["table-row", "table-cell", "covered-table-cell"].includes(node.local)) {
      if (node.local !== "table-row")
        nested.push({ value: odsValueAttribute(node), paragraph: false });
      return;
    }
    if (node.local === "table") {
      rows = [];
      lastContentRow = 0;
      tableHasContent = false;
    } else if (node.local === "table-row") {
      cells = [];
      column = 0;
    } else if (node.local === "table-cell" || node.local === "covered-table-cell") {
      inCell = true;
      cell = "";
      paragraphs = 0;
      ownParagraph = false;
      valueAttribute = odsValueAttribute(node);
      const attribute = Object.values(node.attributes).find(
        (a) => a.local === "number-columns-repeated",
      );
      repeat = Math.max(1, Number(attribute?.value) || 1);
    } else if (node.local === "annotation") {
      annotation++;
    } else if (node.local === "p" && annotation === 0 && inCell) {
      const innermost = nested[nested.length - 1];
      if (innermost) innermost.paragraph = true;
      else ownParagraph = true;
      if (depth++ === 0) {
        if (paragraphs++ > 0) {
          cell += "\n";
          add(1);
        } else if (cell !== "") {
          // 内側の表の、段落のないセルの値のあとに続く段落とは、空白で区切る。
          cell += " ";
          add(1);
        }
      }
    }
  });
  const append = (content: string) => {
    if (depth === 0 || annotation > 0 || !inCell) return;
    cell += content;
    add(content.length);
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", (node) => {
    if (tableDepth > 1 && ["table-row", "table-cell", "covered-table-cell"].includes(node.local)) {
      const done = node.local === "table-row" ? undefined : nested.pop();
      if (done && !done.paragraph && done.value) {
        // 段落のない内側のセルは、属性の値を外側のセルへ足す。
        if (cell !== "") {
          cell += " ";
          add(1);
        }
        cell += done.value;
        add(done.value.length);
      }
      return;
    }
    if (node.local === "annotation") annotation = Math.max(0, annotation - 1);
    else if (node.local === "p") {
      if (annotation === 0 && inCell) depth = Math.max(0, depth - 1);
    } else if (node.local === "table-cell" || node.local === "covered-table-cell") {
      inCell = false;
      if (!ownParagraph && valueAttribute) {
        // 表示用の段落がないセルは、型に応じた値の属性を使う。内側の表から集めた値は、そのあとに続ける。
        add(valueAttribute.length + (cell === "" ? 0 : 1));
        cell = cell === "" ? valueAttribute : `${valueAttribute} ${cell}`;
      }
      if (cell === "") {
        // 空のセルの大量の繰り返し（行末まで）は、広げずに位置だけ進める。
        column = Math.min(column + repeat, 1025);
      } else {
        // 値のあるセルが列の上限を超えるときは、黙って捨てずに表示を断る。
        if (column + repeat > 1024) throw new PreviewLimitError();
        // 値は繰り返しの数だけ出力されるので、広げる前に上限を確かめる（`cell` の 1 回分は追記時に数えた）。
        // 区切りのタブは、値のあるセルまでの空列の分も含めて、行のタブの増える分だけ数える。
        add(cell.length * (repeat - 1) + (column + repeat - 1 - Math.max(cells.length - 1, 0)));
        while (cells.length < column) cells.push("");
        for (let i = 0; i < repeat; i++) cells.push(cell);
        column += repeat;
      }
    } else if (node.local === "table-row") {
      // 値のある行の前には、前の値のある行からの行数だけ改行が入る（末尾の空行は出力しない）。
      if (cells.length) {
        add(rows.length - lastContentRow);
        lastContentRow = rows.length;
        tableHasContent = true;
      }
      rows.push(cells.join("\t"));
    } else if (node.local === "table") {
      if (--tableDepth > 0) return;
      while (rows.length && rows[rows.length - 1] === "") rows.pop();
      if (tableHasContent && contentTables++ > 0) add(2);
      tables.push(rows.join("\n"));
    }
  });
  parser.write(text(xml)).close();
  return tables.filter(Boolean).join("\n\n");
}
function odfKind(entries: Record<string, Uint8Array>, ext: string | undefined, mime: string) {
  // 拡張子がなくても、ODF は `mimetype` ファイルに種類を持つ。それもなければ添付の MIME タイプを使う。
  const declared = entries.mimetype ? text(entries.mimetype).trim() : mime;
  if (declared.endsWith("spreadsheet")) return "ods";
  if (declared.endsWith("presentation")) return "odp";
  if (declared.endsWith("text")) return "odt";
  return ["odt", "ods", "odp"].includes(ext ?? "") ? ext : undefined;
}
export async function parseDocument(
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  contentType: string,
): Promise<DocumentPreviewData> {
  if (bytes.byteLength > MAX_PREVIEW_BYTES) throw new PreviewLimitError();
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const ext = name.split(".").pop()?.toLowerCase();
  const empty = { sections: [], files: [] };
  if (mime === "message/rfc822" || ext === "eml") {
    const mail = await PostalMime.parse(bytes, { maxRfc822NestingDepth: 4 });
    const files = mail.attachments.map((file, index) => ({
      name: file.filename ?? `attachment-${index + 1}`,
      type: file.mimeType,
      cid: file.contentId,
      bytes:
        typeof file.content === "string"
          ? new TextEncoder().encode(file.content)
          : new Uint8Array(file.content),
    }));
    const body = mailBody(mail.text, mail.html);
    const html = mailHtml(body.html);
    return {
      headers: [
        { label: "subject", value: mail.subject ?? "" },
        { label: "from", value: mail.from ? address(mail.from) : "" },
        { label: "to", value: mail.to?.map(address).join(", ") ?? "" },
        { label: "cc", value: mail.cc?.map(address).join(", ") ?? "" },
        { label: "date", value: mail.date ?? "" },
      ],
      sections: [mailSection(name, body, html && inlineCidImages(html, files))],
      files: validateFiles(files),
    };
  }
  if (mime === "application/vnd.ms-outlook" || ext === "msg") {
    // The package is CommonJS; Node and browser bundles expose different default wrappers.
    const Reader =
      typeof MsgReader === "function"
        ? MsgReader
        : (MsgReader as unknown as { default: typeof MsgReader }).default;
    const reader = new Reader(bytes.buffer);
    const mail = reader.getFileData();
    if (mail.error) throw new Error(mail.error);
    const body = mailBody(mail.body, mail.bodyHtml);
    return {
      headers: [
        { label: "subject", value: mail.subject ?? "" },
        { label: "from", value: [mail.senderName, mail.senderEmail].filter(Boolean).join(" ") },
        {
          label: "to",
          value:
            mail.recipients
              ?.filter((r) => r.recipType !== "cc" && r.recipType !== "bcc")
              .map((r) => r.email ?? r.name ?? "")
              .join(", ") ?? "",
        },
        {
          label: "cc",
          value:
            mail.recipients
              ?.filter((r) => r.recipType === "cc")
              .map((r) => r.email ?? r.name ?? "")
              .join(", ") ?? "",
        },
        { label: "date", value: mail.creationTime ?? "" },
      ],
      sections: [mailSection(name, body, mailHtml(body.html))],
      files: validateFiles(
        (mail.attachments ?? []).map((file) => {
          const attachment = reader.getAttachment(file);
          return {
            name: attachment.fileName,
            type:
              file.attachMimeTag ??
              resolveAttachmentContentType({ name: attachment.fileName, type: "" }) ??
              "application/octet-stream",
            bytes: new Uint8Array(attachment.content),
          };
        }),
      ),
    };
  }
  if (
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    ["zip", "docx", "xlsx", "pptx", "odt", "ods", "odp"].includes(ext ?? "") ||
    mime.includes("officedocument") ||
    mime.includes("opendocument")
  ) {
    const entries = archive(bytes);
    const office =
      mime.includes("officedocument") ||
      mime.includes("opendocument") ||
      ["docx", "xlsx", "pptx", "odt", "ods", "odp"].includes(ext ?? "");
    if (!office) {
      return {
        ...empty,
        files: validateFiles(
          Object.entries(entries).map(([path, data]) => ({
            name: path,
            type:
              resolveAttachmentContentType({ name: path, type: "" }) ?? "application/octet-stream",
            bytes: new Uint8Array(data),
          })),
        ),
      };
    }
    const sections: DocumentPreviewData["sections"] = [];
    const shared = entries["xl/sharedStrings.xml"]
      ? xmlChunks(entries["xl/sharedStrings.xml"], "si")
      : [];
    for (const path of Object.keys(entries).sort((a, b) =>
      a.localeCompare(b, "en", { numeric: true }),
    )) {
      if (path === "word/document.xml")
        sections.push(section(name, xmlChunks(entries[path], "p").join("\n")));
      if (/^ppt\/slides\/slide\d+\.xml$/.test(path))
        sections.push(section(path, xmlChunks(entries[path], "p").join("\n")));
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(path))
        sections.push(section(path, sheetText(entries[path], shared)));
      if (path === "content.xml") {
        const kind = odfKind(entries, ext, mime);
        if (kind === "ods") sections.push(section(name, odsText(entries[path])));
        else if (kind) sections.push(section(name, xmlChunks(entries[path], "p").join("\n")));
      }
    }
    if (!sections.length) throw new Error("Missing document contents");
    if (sections.reduce((n, item) => n + item.text.length, 0) > MAX_PREVIEW_TEXT)
      throw new PreviewLimitError();
    return { sections, files: [] };
  }
  const isHtml = mime === "text/html" || ext === "html" || ext === "htm";
  let value = isHtml ? htmlFileText(bytes, contentType) : text(bytes, contentType);
  if (mime === "application/json" || ext === "json") {
    try {
      value = JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      /* Invalid JSON remains readable as text. */
    }
  }
  if (mime === "text/html" || ext === "html" || ext === "htm")
    return { ...empty, sections: [{ ...section(name, value), html: value }] };
  return { ...empty, sections: [section(name, value)] };
}
