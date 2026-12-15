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

it("shows ODS values that have no paragraph, from the typed value attribute", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell><text:p>Total</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="123"/><table:table-cell office:value-type="date" office:date-value="2026-12-14"/><table:table-cell office:value-type="boolean" office:boolean-value="true"/></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("Total\t123\t2026-12-14\ttrue");
});

it("respects an empty display paragraph instead of showing the raw ODS value", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell office:value-type="float" office:value="0"><text:p/></table:table-cell><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("\tx");
});

it("keeps the outer ODS row when a cell contains a nested table", async () => {
  const bytes = ods(
    "<table:table-row><table:table-cell><text:p>outer</text:p><table:table><table:table-row><table:table-cell><text:p>inner</text:p></table:table-cell></table:table-row></table:table></table:table-cell><table:table-cell><text:p>next</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>second</text:p></table:table-cell></table:table-row>",
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("outer\ninner\tnext\nsecond");
});

it("keeps typed values of cells without a paragraph inside a nested ODS table", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell><text:p>合計</text:p><table:table><table:table-row><table:table-cell office:value-type="float" office:value="123"/></table:table-row></table:table></table:table-cell></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("合計 123");
});

it("keeps both the outer and the inner typed values of a nested ODS table", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell office:value-type="string" office:string-value="合計"><table:table><table:table-row><table:table-cell office:value-type="float" office:value="123"/></table:table-row></table:table></table:table-cell></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("合計 123");
});

it("separates a typed value from the display paragraph that follows it in a nested ODS table", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell><table:table><table:table-row><table:table-cell office:value-type="float" office:value="12"/><table:table-cell><text:p>34</text:p></table:table-cell></table:table-row></table:table></table:table-cell></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("12 34");
});

it("ignores paragraphs outside any ODS cell", async () => {
  const bytes = ods(
    "<text:p>stray</text:p><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell></table:table-row>",
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("a");
});

it("keeps ODS cell comments out of the cell value", async () => {
  const bytes = ods(
    '<table:table-row><table:table-cell office:value-type="float" office:value="123"><text:p>123</text:p><office:annotation><text:p>要確認</text:p></office:annotation></table:table-cell><table:table-cell><office:annotation><text:p>comment only</text:p></office:annotation></table:table-cell><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row>',
  );
  const result = await parseDocument(bytes, "sheet.ods", "application/octet-stream");
  expect(result.sections[0].text).toBe("123\t\tx");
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

it("marks HTML attachments as HTML source without altering them", async () => {
  const html = '<h1>Hi</h1><script>alert(1)</script><img src="https://t.example/p.gif">';
  const bytes = new TextEncoder().encode(html);
  for (const [name, type] of [
    ["a.html", "text/html; charset=utf-8"],
    ["a.htm", "application/octet-stream"],
  ] as const) {
    const result = await parseDocument(bytes, name, type);
    expect(result.sections).toEqual([{ name, text: html, html }]);
  }
  const plain = await parseDocument(bytes, "a.txt", "text/plain");
  expect(plain.sections[0].html).toBeUndefined();
});

it("keeps mail HTML for the sandboxed frame and inlines cid images", async () => {
  const eml = [
    "From: a@example.test",
    "Subject: cid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/related; boundary="b"',
    "",
    "--b",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Hi</p><img src="cid:logo@x"><img src="cid:other">',
    "--b",
    "Content-Type: image/png",
    "Content-ID: <logo@x>",
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: inline; filename="logo.png"',
    "",
    "iVBORw0KGgo=",
    "--b--",
    "",
  ].join("\r\n");
  const mail = await parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822");
  expect(mail.sections[0].text).toBe("Hi");
  expect(mail.sections[0].html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  expect(mail.sections[0].html).toContain('src="cid:other"');
  const sample = await parseDocument(await fixture("sample.eml"), "sample.eml", "message/rfc822");
  expect(sample.sections[0].html).toContain("<p>Hello from email.</p>");
});

it("decodes HTML files by BOM, MIME charset, then meta charset", async () => {
  const sjis = Uint8Array.from([
    ...new TextEncoder().encode('<meta charset="Shift_JIS"><p>'),
    0x93,
    0xfa,
    0x96,
    0x7b, // 日本 in Shift_JIS
  ]);
  const meta = await parseDocument(sjis, "a.html", "text/html");
  expect(meta.sections[0].text).toContain("日本");
  expect(meta.sections[0].html).toBe(meta.sections[0].text);
  const mime = await parseDocument(
    Uint8Array.from([0x93, 0xfa]),
    "a.html",
    "text/html; charset=Shift_JIS",
  );
  expect(mime.sections[0].text).toBe("日");
  const bom = await parseDocument(
    Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("日本")]),
    "a.htm",
    "text/html; charset=Shift_JIS",
  );
  expect(bom.sections[0].text).toContain("日本");
});
it("does not inline cid images whose name is a blocked file type", async () => {
  const eml = [
    "From: a@example.test",
    "Subject: cid",
    "MIME-Version: 1.0",
    'Content-Type: multipart/related; boundary="b"',
    "",
    "--b",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<img src="cid:evil"><img src="cid:ok">',
    "--b",
    "Content-Type: image/png",
    "Content-ID: <evil>",
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: inline; filename="logo.png.exe"',
    "",
    "iVBORw0KGgo=",
    "--b",
    "Content-Type: image/png",
    "Content-ID: <ok>",
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: inline; filename="logo.png"',
    "",
    "iVBORw0KGgo=",
    "--b--",
    "",
  ].join("\r\n");
  const mail = await parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822");
  expect(mail.sections[0].html).toContain('src="cid:evil"');
  expect(mail.sections[0].html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  expect(mail.sections[0].html).not.toContain('src="cid:ok"');
});

it("replaces only image references with cid images and respects the size limit", async () => {
  const mail = (html: string, parts = 1) =>
    [
      "From: a@example.test",
      "MIME-Version: 1.0",
      'Content-Type: multipart/related; boundary="b"',
      "",
      "--b",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
      "--b",
      "Content-Type: image/png",
      "Content-ID: <logo>",
      "Content-Transfer-Encoding: base64",
      "",
      "A".repeat(parts),
      "--b--",
      "",
    ].join("\r\n");
  const parse = (eml: string) =>
    parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822");
  const text = await parse(
    mail('<p>see cid:logo</p><img src="cid:logo"><div style="background:url(cid:logo)">'),
  );
  const html = text.sections[0].html!;
  expect(html).toContain("<p>see cid:logo</p>");
  expect(html.match(/data:image\/png;base64,/g)).toHaveLength(2);
  // A large image referenced many times falls back to the text form.
  const many = '<img src="cid:logo">'.repeat(400);
  const big = await parse(mail(many, 160_000 * 4));
  expect(big.sections[0].html).toBeUndefined();
  expect(big.sections[0].text).toBe("");
});

it("ignores commented-out charset declarations and cid examples in visible text", async () => {
  const utf8 = new TextEncoder().encode(
    '<!-- <meta charset="Shift_JIS"> --><meta charset="utf-8"><p>日本</p>',
  );
  expect((await parseDocument(utf8, "a.html", "text/html")).sections[0].text).toContain("日本");
  const eml = [
    "From: a@example.test",
    "MIME-Version: 1.0",
    'Content-Type: multipart/related; boundary="b"',
    "",
    "--b",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>例: src="cid:logo" と url(cid:logo)</p><style>i{background:url(cid:logo)}</style><img src=cid:logo><b title="例: url(cid:logo)">x</b>',
    "--b",
    "Content-Type: image/png",
    "Content-ID: <logo>",
    "Content-Transfer-Encoding: base64",
    "",
    "iVBORw0KGgo=",
    "--b--",
    "",
  ].join("\r\n");
  const html = (await parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822"))
    .sections[0].html!;
  expect(html).toContain('<p>例: src="cid:logo" と url(cid:logo)</p>');
  expect(html).toContain('title="例: url(cid:logo)"');
  expect(html.match(/data:image\/png;base64,/g)).toHaveLength(2);
});

it("renders a text/plain mail body that is really an HTML document", async () => {
  const eml = [
    "From: a@example.com",
    "Subject: s",
    "Content-Type: text/plain; charset=utf-8",
    "",
    '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.0 Transitional//EN">',
    "<html><body><p><span>&#22825;&#23527;</span><br>b</p></body></html>",
  ].join("\r\n");
  const mail = await parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822");
  expect(mail.sections[0].html).toContain("<body>");
  expect(mail.sections[0].text).toBe("天寧\nb");
  const plain = await parseDocument(
    new TextEncoder().encode("Subject: s\r\nContent-Type: text/plain\r\n\r\nuse <html> tags"),
    "m.eml",
    "message/rfc822",
  );
  expect(plain.sections[0].html).toBeUndefined();
});

async function parseMailSection(body: string, type = "text/plain") {
  const mail = await parseDocument(
    new TextEncoder().encode(`Subject: s\r\nContent-Type: ${type}; charset=utf-8\r\n\r\n${body}`),
    "m.eml",
    "message/rfc822",
  );
  return mail.sections[0];
}

it.each([
  "<html> タグを追加してください",
  "<html> の直後に <body> を追加してください",
  "<html> <head> <body> の役割を説明してください。",
  "<html>",
  "<html> <body> <p>",
  "<html> <body> <br>",
  "<html><body><br></body></html>",
  '<html><body background="cid:missing"></body></html>',
  "<html></html>",
  "<!DOCTYPE html>",
  "<!DOCTYPE html><html>",
  "<!DOCTYPE html></html>",
  "<!DOCTYPE html> <head> の前に書くのが <html>、文末に書くのが </html>",
  "<!DOCTYPE html> <head> の役割を説明してください </html>",
  "<!DOCTYPE html> <head> の後に <body> と <br> を書いてください </html>",
  "<!DOCTYPE html> <head> <body> の役割を説明してください。",
  "<!DOCTYPE html><title>通知</title> の後に <p> タグを追加してください。",
  "<!doctype html><html><head><title>通知</title></head><body>例</body></html> の <title> を変更してください。",
  "<!doctype html><html><head><title>通知</title></head><body>例</body></html> の説明",
  "<!doctype html><title>通知</title><p>例</p></html> の <title> を変更してください。",
  "<html><p>例</p></html> 説明 <!-- 末尾 -->",
  '<html> 属性値に <p title="</html>"> と記載',
  "<html> コメント内に <!-- </html>",
  "<!-- example --> ここに <!doctype html><html><body>説明</body></html> を追加してください",
])("keeps plain-text mail containing markup intact (%s)", async (body) => {
  const section = await parseMailSection(body);
  expect(section.html).toBeUndefined();
  expect(section.text.trim()).toBe(body);
});

it.each(["", " "])(
  "preserves the source when isolated void tags make the body ambiguous",
  async (gap) => {
    const body = `<!DOCTYPE html>${gap}<body> の中では <br> で改行します。文書の終了タグは </html>`;
    const section = await parseMailSection(body);
    expect(section.source?.trim()).toBe(body);
    expect(section.showSourceFirst).toBe(true);
    expect(section.html?.trim()).toBe(body);
  },
);

it.each([
  "<html> に対応する終了タグは </html>",
  "<html> の中に<br>を書いてください",
  "<html><head></head> の後に <body> と </body> を書いてください。",
  "<html><head></head> の後で <strong> と </strong> を使ってください。",
  "<html><head></head> の後で<br>を使ってください。",
  "<html><head></head>の後に<body>と</body>を書いてください。",
  "<html><head></head>の後に<strong>と</strong>を書いてください。",
  "<html><head></head>の後に<strong>および</strong>を書いてください。",
  "<html><body>の中では<strong>と</strong>で強調したい文字を囲みます。",
  "<!doctype html><body>の中では<strong>と</strong>で強調したい文字を囲みます。",
  "<html><body>の中では<table>と</table>で表を作ってください。",
  "<html><body><table></table>\n上のタグをコピーして、表のひな形にしてください。",
  "<html><body><table><tr><td></td></tr></table>\n上の表に値を書いてください。",
  "<html><body><table><tr><td></tr></table>\n上の表に値を書いてください。",
  "<html><body><p></p>\n上のタグで文章を囲んでください。",
  "<html> <p>Example</p> is a paragraph element",
  '<html><body> の中では <br> と <img src="photo.png"> を使います。',
  '<!doctype html><head><title>受付通知</title></head><body> 受付票です。<img src="cid:missing">',
  "<!doctype html><head><title>記入例</title></head><body> 段落の先頭には <p> を書いてください。",
  "<!doctype html><head><title>記入例</title></head><body> 段落の最後には </p> を書いてください。",
])("shows the source first when markup is used in prose (%s)", async (body) => {
  const section = await parseMailSection(body);
  expect(section.source?.trim()).toBe(body);
  expect(section.showSourceFirst).toBe(true);
});

it.each([
  ["<!doctype html><title>通知</title><p>更新しました</p>", "通知更新しました"],
  ["<!doctype html><title>通知</title><p>更新しました</html><!-- end -->", "通知更新しました"],
  ["<html><head></head>受付番号は<strong>123</strong>", "受付番号は123"],
  ["<html><head></head>受付番号は<strong>123</strong>です。", "受付番号は123です。"],
  ["<html><head></head>受付番号は<strong>1</strong>です。", "受付番号は1です。"],
  ["<html><head></head>受付番号は<strong>１</strong>です。", "受付番号は１です。"],
  ["<html><head></head><body>受付番号は<strong>AB-123</strong>です。", "受付番号はAB-123です。"],
  ["<!doctype html><body>受付番号は<strong>AB-123</strong>です。", "受付番号はAB-123です。"],
  [
    "<html><body><table><tr><th>状態</th><td>受付済み</td></tr></table>詳細は追ってお知らせします。",
    "状態受付済み\n詳細は追ってお知らせします。",
  ],
  [
    "<html><body><table><tr><th>状態<td>受付済み</tr></table>詳細は追ってお知らせします。",
    "状態受付済み\n詳細は追ってお知らせします。",
  ],
  [
    "<html> <table><tr><th>状態<td>受付済み</tr></table>詳細は追ってお知らせします。",
    "状態受付済み\n詳細は追ってお知らせします。",
  ],
  ["<html><body><table><tr><td>受付済み</table>詳細", "受付済み詳細"],
  [
    "<html><body><p>受付済み</p>詳細は追ってお知らせします。",
    "受付済み\n詳細は追ってお知らせします。",
  ],
  [
    "<html><head><title>連絡</title></head><!-- mail --><body>受付番号は<strong>AB-123</strong>です。",
    "連絡受付番号はAB-123です。",
  ],
  [
    "<!doctype html><body>受付しました<br>結果は明日お知らせします</html>",
    "受付しました\n結果は明日お知らせします",
  ],
  ["<!doctype html><body>受付しました<br>結果は明日です", "受付しました\n結果は明日です"],
  [
    "<!doctype html><body>受付しました <br> 結果は明日です</html>",
    "受付しました \n 結果は明日です",
  ],
  [
    "<!doctype html><body>受付しました\n<br>\n結果は明日お知らせします</html>",
    "受付しました\n\n\n結果は明日お知らせします",
  ],
  ["<!doctype html><body>受付しました<hr>結果は明日</html>", "受付しました結果は明日"],
  ["<!doctype html><title>通知</title><p>更新しました", "通知更新しました"],
  [
    "<!doctype html><title>通知</title><p>受付しました<p>結果は明日お知らせします",
    "通知受付しました\n結果は明日お知らせします",
  ],
  [
    "<!doctype html><title>通知</title><p>受付しました<br>結果は明日",
    "通知受付しました\n結果は明日",
  ],
  ["<!doctype html><title>通知</title><body>更新しました", "通知更新しました"],
  [
    "<!doctype html><head><title>受付通知</title></head><body> 受付が完了しました。",
    "受付通知 受付が完了しました。",
  ],
  [
    "<!-- generated -->\n \t<!-- mail -->\n<!DOCTYPE html><html><body>通知</body></html><!-- end -->",
    "通知",
  ],
  ['<!doctype html><img src="cid:figure" alt="図">', ""],
  ['<html><body> <img src="photo.png" alt="図">', ""],
  ["<html>\n<p>受付済み</p>詳細は追ってお知らせします。", "受付済み\n詳細は追ってお知らせします。"],
  ['<html title="A > B"><body><p title="A > B">結果</p></body></html>', "結果"],
  [
    "<html>更新しました。<br>詳細は明日お知らせします。</html>",
    "更新しました。\n詳細は明日お知らせします。",
  ],
  [
    "<html>更新しました。<strong>詳細</strong>は明日お知らせします。</html>",
    "更新しました。詳細は明日お知らせします。",
  ],
  ["<html><body><!-- it's --><p>結果</p><!-- don't --></body></html>", "結果"],
  ['<html><body>前<br title="A > B">後</body></html>', "前\n後"],
])("detects HTML documents in plain-text mail (%s)", async (body, expected) => {
  const section = await parseMailSection(body);
  expect(section.html?.trim()).toBe(body);
  expect(section.source?.trim()).toBe(body);
  expect(section.showSourceFirst).toBe(false);
  expect(section.text).toBe(expected);
});

it("ignores comment delimiters in attributes and preserves the visible HTML mail text", async () => {
  const body = '<p title="<!--">結果</p><style title="A > B">i{color:red}</style><p>追記</p>';
  expect((await parseMailSection(body, "text/html")).text).toBe("結果\n追記");
});

it("adds one line break when each container ends with an implicitly closed paragraph", async () => {
  const body = "<div><p>受付</div><div><p>完了</div>";
  expect((await parseMailSection(body, "text/html")).text).toBe("受付\n完了");
});

it.each([
  ['<!doctype html> <body>受付しました <img src="cid:figure"> 結果は明日です</html>', 'src="'],
  [
    '<!doctype html><head><title>受付通知</title></head><body> 受付票です。<img src="cid:figure">',
    'src="',
  ],
  ['<html><body background="cid:figure"></body></html>', 'background="'],
  [
    '<html><body><table><tr><td width="600" height="300" background="cid:figure"></td></tr></table></body></html>',
    'background="',
  ],
  ['<html style="background-image:url(cid:figure);min-height:300px"></html>', "url("],
])("renders actual CID images by default in an inferred HTML body (%s)", async (body, prefix) => {
  const section = await parseMailWithCidImage(body);
  expect(section.html).toContain(`${prefix}data:image/png;base64,iVBORw0KGgo=`);
  expect(section.showSourceFirst).toBe(false);
  expect(section.source?.trim()).toBe(body);
});

it.each([
  '<html><head></head><body> タグ例は <p> です。<!-- <img src="cid:figure"> -->',
  "<html><head></head><body> タグ例は <p> です。<style>/* url(cid:figure) */</style>",
])("does not let a commented CID reference select rendered HTML (%s)", async (body) => {
  const section = await parseMailWithCidImage(body);
  expect(section.html?.trim()).toBe(body);
  expect(section.showSourceFirst).toBe(true);
});

it("inlines consecutive quoted CSS urls without treating their quotes as a string", async () => {
  const body = `<html><head><style>
    .header { background: url("cid:figure ") }
    .footer { background: url('cid:figure') }
    .caption::before { content: 'url("cid:figure")' }
  </style></head><body>お知らせ</body></html>`;
  const { html } = await parseMailWithCidImage(body);
  expect(html).toContain('url("data:image/png;base64,iVBORw0KGgo= ")');
  expect(html).toContain("url('data:image/png;base64,iVBORw0KGgo=')");
  expect(html).toContain(`content: 'url("cid:figure")'`);
});

it("skips an unclosed unquoted CSS url and still inlines the next valid url", async () => {
  const unfinished = `url(cid:figure${" ".repeat(8_000)};`;
  const body = `<html><style>.a { background: ${unfinished} } .b { background: url(cid:figure ) }</style></html>`;
  const { html } = await parseMailWithCidImage(body);
  expect(html).toContain(unfinished);
  expect(html).toContain("url(data:image/png;base64,iVBORw0KGgo= )");
});

async function parseMailWithCidImage(body: string) {
  const eml = [
    "Subject: s",
    'Content-Type: multipart/related; boundary="mail"',
    "",
    "--mail",
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "--mail",
    "Content-Type: image/png",
    "Content-ID: <figure>",
    "Content-Transfer-Encoding: base64",
    "",
    "iVBORw0KGgo=",
    "--mail--",
  ].join("\r\n");
  return (await parseDocument(new TextEncoder().encode(eml), "m.eml", "message/rfc822"))
    .sections[0];
}
