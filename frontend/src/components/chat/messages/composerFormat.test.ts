import { parse } from "mfm-js";
import { describe, expect, it } from "vite-plus/test";

import { applyComposerFormat, type ComposerFormat } from "./composerFormat";

describe("applyComposerFormat", () => {
  it("wraps the selection", () => {
    expect(applyComposerFormat("hello world", 6, 11, "bold")).toEqual({
      value: "hello **world**",
      selectionStart: 8,
      selectionEnd: 13,
    });
  });

  it("puts the caret between markers when nothing is selected", () => {
    const r = applyComposerFormat("ab", 1, 1, "strike");
    expect(r.value).toBe("a~~~~b");
    expect(r.selectionStart).toBe(3);
    expect(r.selectionEnd).toBe(3);
  });

  it("toggles off when the selection includes the markers", () => {
    const r = applyComposerFormat("**x**", 0, 5, "bold");
    expect(r).toEqual({ value: "x", selectionStart: 0, selectionEnd: 1 });
  });

  it("toggles off when the markers surround the selection", () => {
    const r = applyComposerFormat("a *b* c", 3, 4, "italic");
    expect(r).toEqual({ value: "a b c", selectionStart: 2, selectionEnd: 3 });
  });

  it("quotes every selected line and toggles back", () => {
    const quoted = applyComposerFormat("a\nb\nc", 0, 3, "quote");
    expect(quoted.value).toBe("> a\n> b\nc");
    const back = applyComposerFormat(
      quoted.value,
      quoted.selectionStart,
      quoted.selectionEnd,
      "quote",
    );
    expect(back.value).toBe("a\nb\nc");
  });

  it("starts a code block on its own lines", () => {
    const r = applyComposerFormat("x y z", 2, 3, "codeBlock");
    expect(r.value).toBe("x \n```\ny\n```\n z");
    expect(r.value.slice(r.selectionStart, r.selectionEnd)).toBe("y");
  });

  it("selects the url placeholder of a link", () => {
    const r = applyComposerFormat("see docs", 4, 8, "link");
    expect(r.value).toBe("see [docs](https://)");
    expect(r.value.slice(r.selectionStart, r.selectionEnd)).toBe("https://");
  });

  it.each<[ComposerFormat, string]>([
    ["bold", "bold"],
    ["italic", "italic"],
    ["strike", "strike"],
    ["inlineCode", "inlineCode"],
    ["quote", "quote"],
    ["codeBlock", "blockCode"],
    ["link", "link"],
  ])("%s produces MFM that parses as %s", (format, type) => {
    const { value } = applyComposerFormat("text", 0, 4, format);
    const withUrl = format === "link" ? value.replace("https://)", "https://a.b)") : value;
    expect(parse(withUrl).map((n) => n.type)).toContain(type);
  });
});
