import { readFile } from "node:fs/promises";
import { expect, it } from "vite-plus/test";
import { zipSync, strToU8 } from "fflate";
import { parseDocument, PreviewLimitError } from "./parse";
import { MAX_EXPANDED_BYTES } from "./types";
const fixture = async (name: string) =>
  new Uint8Array(await readFile(new URL(`../../../.storybook/fixtures/${name}`, import.meta.url)));

it("decodes MIME headers and attachments without including HTML scripts or tracking images", async () => {
  const mail = await parseDocument(await fixture("sample.eml"), "sample.eml", "message/rfc822");
  expect(mail.headers?.find((h) => h.label === "subject")?.value).toBe("プレビュー確認");
  expect(mail.headers?.find((h) => h.label === "from")?.value).toContain("sender@example.test");
  expect(mail.sections[0].text).toContain("Hello from email.");
  expect(mail.sections[0].text).not.toMatch(/script|tracking|alert/);
  expect(mail.files[0].name).toBe("note.txt");
  expect(new TextDecoder().decode(mail.files[0].bytes)).toBe("添付ファイルの本文");
});
it("reads Outlook MSG", async () => {
  const mail = await parseDocument(
    await fixture("sample.msg"),
    "sample.msg",
    "application/vnd.ms-outlook",
  );
  expect(mail.headers?.find((h) => h.label === "subject")?.value).toBe("A memo.");
  // `.eml` と同じく Cc も取り出す（なければ空で、表示では省かれる）。
  expect(mail.headers?.some((h) => h.label === "cc")).toBe(true);
  expect(mail.sections[0].text).toContain("A memo.");
});
it.each([
  ["sample.docx", "Document preview"],
  ["sample.xlsx", "Item\t金額\nExample\t123"],
  ["sample.pptx", "Slide preview"],
  ["sample.odt", "OpenDocument preview"],
])("extracts text/cells from %s", async (name, expected) => {
  const document = await parseDocument(await fixture(name), name, "application/octet-stream");
  expect(document.sections[0].text).toContain(expected);
  expect(document.files).toHaveLength(0);
});
it("lists ZIP files and preserves bytes and inferred content types", async () => {
  const result = await parseDocument(await fixture("sample.zip"), "sample.zip", "application/zip");
  expect(result.files.map((f) => f.name)).toEqual(["readme.txt", "folder/data.csv"]);
  expect(result.files[1].type).toBe("text/csv");
  expect(new TextDecoder().decode(result.files[0].bytes)).toBe("Archive text");
});
it("rejects expanded archives, excessive entries, malformed documents and DTDs", async () => {
  await expect(
    parseDocument(
      zipSync({ large: new Uint8Array(MAX_EXPANDED_BYTES + 1) }),
      "large.zip",
      "application/zip",
    ),
  ).rejects.toBeInstanceOf(PreviewLimitError);
  const many = Object.fromEntries(
    Array.from({ length: 101 }, (_, i) => [String(i), strToU8("test")]),
  );
  await expect(parseDocument(zipSync(many), "many.zip", "application/zip")).rejects.toBeInstanceOf(
    PreviewLimitError,
  );
  await expect(
    parseDocument(strToU8("broken"), "bad.docx", "application/octet-stream"),
  ).rejects.toThrow();
  await expect(
    parseDocument(
      zipSync({
        "word/document.xml": strToU8(
          '<!DOCTYPE x [<!ENTITY a SYSTEM "https://external.test/">]><p>&a;</p>',
        ),
      }),
      "x.docx",
      "application/octet-stream",
    ),
  ).rejects.toThrow();
});
it("formats JSON, preserves invalid JSON and honors declared text encoding", async () => {
  expect(
    (await parseDocument(strToU8('{"a":1}'), "x.json", "application/json")).sections[0].text,
  ).toContain('  "a": 1');
  expect(
    (await parseDocument(strToU8("{broken"), "x.json", "application/json")).sections[0].text,
  ).toBe("{broken");
  expect(
    (await parseDocument(new Uint8Array([0x82, 0xa0]), "x.txt", "text/plain; charset=shift_jis"))
      .sections[0].text,
  ).toBe("あ");
});

it("lists ordinary ZIP entries without parsing Office-shaped XML", async () => {
  const entries = {
    "word/document.xml": strToU8(
      '<!DOCTYPE p [<!ENTITY x SYSTEM "https://external.test">]><p>&x;</p>',
    ),
    "xl/sharedStrings.xml": strToU8("<broken"),
    "ppt/slides/slide1.xml": strToU8("<broken"),
  };
  for (const mime of ["application/zip", "application/x-zip-compressed"]) {
    const result = await parseDocument(zipSync(entries), "folder.zip", mime);
    expect(result.files.map((file) => file.name)).toEqual(Object.keys(entries));
    expect(result.sections).toHaveLength(0);
  }
});

const ODS_CONTENT = `<?xml version="1.0"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Sheet1">
      <table:table-row>
        <table:table-cell><text:p>Item</text:p></table:table-cell>
        <table:table-cell table:number-columns-repeated="2"/>
        <table:table-cell><text:p>金額</text:p></table:table-cell>
      </table:table-row>
      <table:table-row>
        <table:table-cell><text:p>Example</text:p></table:table-cell>
        <table:table-cell><text:p>a</text:p><text:p>b</text:p></table:table-cell>
        <table:table-cell table:number-columns-repeated="1000000"/>
      </table:table-row>
      <table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>`;

it("reads ODS as rows and cells, and detects ODF from its mimetype without an extension", async () => {
  const bytes = zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.spreadsheet"),
    "content.xml": strToU8(ODS_CONTENT),
  });
  for (const [name, mime] of [
    ["sheet.ods", "application/octet-stream"],
    ["sheet", "application/vnd.oasis.opendocument.spreadsheet"],
  ]) {
    const result = await parseDocument(bytes, name, mime);
    expect(result.sections[0].text).toBe("Item\t\t\t金額\nExample\ta\nb");
  }
});

it("reads ODT without an extension when the MIME type says OpenDocument", async () => {
  const odt = zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.text"),
    "content.xml": strToU8(
      '<o xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><text:p>本文です</text:p></o>',
    ),
  });
  const result = await parseDocument(odt, "document", "application/vnd.oasis.opendocument.text");
  expect(result.sections[0].text).toBe("本文です");
});

const ODS_NS = `xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"`;
const ods = (rows: string) =>
  zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.spreadsheet"),
    "content.xml": strToU8(
      `<office:document-content ${ODS_NS}><office:body><office:spreadsheet><table:table>${rows}</table:table></office:spreadsheet></office:body></office:document-content>`,
    ),
  });

it("tells ODS apart by the MIME type when the archive has no mimetype entry or extension", async () => {
  const bytes = zipSync({
    "content.xml": strToU8(
      `<office:document-content ${ODS_NS}><office:body><office:spreadsheet><table:table><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    ),
  });
  const result = await parseDocument(
    bytes,
    "sheet",
    "application/vnd.oasis.opendocument.spreadsheet",
  );
  expect(result.sections[0].text).toBe("A\tB");
});

it("keeps ODS cell text written as CDATA", async () => {
  const bytes = ods(
    "<table:table-row><table:table-cell><text:p><![CDATA[a < b]]></text:p></table:table-cell></table:table-row>",
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("a < b");
});

it("refuses an ODS value beyond column 1024 instead of dropping it", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell table:number-columns-repeated="1024"/><table:table-cell><text:p>far</text:p></table:table-cell></table:table-row>',
  );
  await expect(
    parseDocument(bytes, "sheet.ods", "application/octet-stream"),
  ).rejects.toBeInstanceOf(PreviewLimitError);
});

it("checks the ODS output size before expanding repeated cells", async () => {
  const note = "x".repeat(100_000);
  const bytes = ods(
    `<table:table-row><table:table-cell table:number-columns-repeated="1000"><text:p>${note}</text:p></table:table-cell></table:table-row>`,
  );
  await expect(
    parseDocument(bytes, "sheet.ods", "application/octet-stream"),
  ).rejects.toBeInstanceOf(PreviewLimitError);
});

it("counts ODS output by the characters actually produced", async () => {
  // 49 文字のセルが 1 つだけの行を 10,000 行（本文 + 行間の改行で 499,999 文字）は、上限内で開ける。
  const row = `<table:table-row><table:table-cell><text:p>${"x".repeat(49)}</text:p></table:table-cell></table:table-row>`;
  const result = await parseDocument(
    ods(row.repeat(10_000)),
    "sheet.ods",
    "application/octet-stream",
  );
  expect(result.sections[0].text.length).toBe(499_999);
  // 空の列を挟んだタブも数える（各行 1,000 個のタブ + 1 文字の行を 500 行で、50 万文字を超える）。
  const sparse = `<table:table-row><table:table-cell table:number-columns-repeated="1000"/><table:table-cell><text:p>y</text:p></table:table-cell></table:table-row>`;
  await expect(
    parseDocument(ods(sparse.repeat(500)), "sheet.ods", "application/octet-stream"),
  ).rejects.toBeInstanceOf(PreviewLimitError);
});
