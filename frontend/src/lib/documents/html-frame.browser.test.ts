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
