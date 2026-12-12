import { expect, it } from "vite-plus/test";
import { sandboxedHtmlDocument } from "./html-frame";

it("puts the doctype and CSP before attachment markup", () => {
  const doc = sandboxedHtmlDocument(
    '<!DOCTYPE html><meta http-equiv="refresh" content="0;url=https://x.example"><p>x</p>',
  );
  expect(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
  expect(doc).toContain("default-src 'none'");
  expect(doc).toContain("img-src data:");
  const ours = doc.slice(0, doc.indexOf("<!DOCTYPE"));
  expect(ours).not.toMatch(/script-src|connect-src|https:|unsafe-eval/);
});
