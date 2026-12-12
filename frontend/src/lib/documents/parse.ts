import PostalMime, { type Address } from "postal-mime";
import MsgReader from "@kenjiuno/msgreader";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { resolveAttachmentContentType } from "../attachments";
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
function section(name: string, value: string) {
  if (value.length > MAX_PREVIEW_TEXT) throw new PreviewLimitError();
  return { name, text: value };
}
/** Convert HTML mail to inert text. Never render mail HTML or load remote resources. */
function htmlText(value: string) {
  return value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(?:br|\/p|\/div|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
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
    if (node.local === "table") {
      rows = [];
      lastContentRow = 0;
      tableHasContent = false;
    } else if (node.local === "table-row") {
      cells = [];
      column = 0;
    } else if (node.local === "table-cell" || node.local === "covered-table-cell") {
      cell = "";
      paragraphs = 0;
      const attribute = Object.values(node.attributes).find(
        (a) => a.local === "number-columns-repeated",
      );
      repeat = Math.max(1, Number(attribute?.value) || 1);
    } else if (node.local === "p") {
      if (depth++ === 0 && paragraphs++ > 0) {
        cell += "\n";
        add(1);
      }
    }
  });
  const append = (content: string) => {
    if (depth === 0) return;
    cell += content;
    add(content.length);
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", (node) => {
    if (node.local === "p") depth = Math.max(0, depth - 1);
    else if (node.local === "table-cell" || node.local === "covered-table-cell") {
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
    return {
      headers: [
        { label: "subject", value: mail.subject ?? "" },
        { label: "from", value: mail.from ? address(mail.from) : "" },
        { label: "to", value: mail.to?.map(address).join(", ") ?? "" },
        { label: "cc", value: mail.cc?.map(address).join(", ") ?? "" },
        { label: "date", value: mail.date ?? "" },
      ],
      sections: [section(name, mail.text ?? htmlText(mail.html ?? ""))],
      files: validateFiles(
        mail.attachments.map((file, index) => ({
          name: file.filename ?? `attachment-${index + 1}`,
          type: file.mimeType,
          bytes:
            typeof file.content === "string"
              ? new TextEncoder().encode(file.content)
              : new Uint8Array(file.content),
        })),
      ),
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
      sections: [section(name, mail.body ?? htmlText(mail.bodyHtml ?? ""))],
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
  let value = text(bytes, contentType);
  if (mime === "application/json" || ext === "json") {
    try {
      value = JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      /* Invalid JSON remains readable as text. */
    }
  }
  return { ...empty, sections: [section(name, value)] };
}
