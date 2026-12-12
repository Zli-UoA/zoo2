import { expect, it } from "vite-plus/test";
import { sandboxedHtmlDocument } from "./html-frame";

it("puts the doctype and CSP before attachment markup", () => {
  const doc = sandboxedHtmlDocument("<!DOCTYPE html><p>x</p>");
  expect(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
  const ours = doc.slice(0, doc.indexOf("<html"));
  expect(ours).toContain("default-src 'none'");
  expect(ours).toContain("img-src data:");
  expect(ours).not.toMatch(/script-src|connect-src|https:|unsafe-eval/);
  expect(doc).toContain("<p>x</p>");
});
it("removes links, refresh, base and scripts so the frame cannot navigate itself", () => {
  const doc = sandboxedHtmlDocument(
    '<meta http-equiv="refresh" content="0;url=https://x.example"><base href="https://x.example/">' +
      '<a href="https://x.example" target="_top" ping="https://p.example">go</a>' +
      '<map><area href="https://x.example"></map><svg><a xlink:href="https://x.example"><text>s</text></a></svg>' +
      '<form action="https://x.example"><button formaction="https://y.example">b</button></form>' +
      '<template shadowrootmode="open"><a href="https://x.example">t</a><p>shadow text</p></template>' +
      "<script>alert(1)</script><p>keep</p>",
  );
  expect(doc).not.toMatch(/href|refresh|<base|<script|ping=|action=/i);
  expect(doc).toContain("go</a>");
  expect(doc).toContain("<p>keep</p>");
  expect(doc).toContain("<p>shadow text</p>");
  expect(doc).not.toContain("template");
  expect(doc).not.toContain("shadowroot");
});
it("keeps nested declarative shadow DOM text and plain text that mentions its attributes", () => {
  const doc = sandboxedHtmlDocument(
    '<p title="shadowrootmode">shadowrootmode を指定します</p>' +
      '<template shadowrootmode="open"><b>outer</b><template shadowrootmode="open"><i>inner</i><a href="https://x.example">l</a></template></template>' +
      "<svg><template><text>svg</text></template></svg><template><u>inert</u></template>",
  );
  expect(doc).toContain('<p title="shadowrootmode">shadowrootmode を指定します</p>');
  expect(doc).toContain("<b>outer</b><i>inner</i>");
  expect(doc).not.toMatch(/href|shadowrootmode="open"/);
  expect(doc).toContain("<text>svg</text>");
  expect(doc).toContain("<template><u>inert</u></template>");
});
it("keeps the page background and language set on <html> and <body>", () => {
  const doc = sandboxedHtmlDocument(
    '<!doctype html><html lang="ja" dir="rtl"><body style="background:#000;color:#fff" class="m"><p>x</p></body></html>',
  );
  expect(doc).toContain('lang="ja"');
  expect(doc).toContain('dir="rtl"');
  expect(doc).toContain('style="background:#000;color:#fff"');
  expect(doc).toContain('class="m"');
  expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<html"));
});
it("skips root attributes with names the DOM cannot set instead of failing", () => {
  const doc = sandboxedHtmlDocument('<html =x lang="ja"><body =y style="color:red"><p>x</p>');
  expect(doc).toContain('style="color:red"');
  expect(doc).toContain('lang="ja"');
  expect(doc).toContain("<p>x</p>");
});
