import { parse } from "mfm-js";
import { describe, expect, it } from "vite-plus/test";

import { applyComposerFormat, type ComposerFormat } from "./composerFormat";

function run(value: string, start: number, end: number, format: ComposerFormat) {
  const r = applyComposerFormat(value, start, end, format);
  return { ...r, selected: r.value.slice(r.selectionStart, r.selectionEnd) };
}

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
    expect(applyComposerFormat("**x**", 0, 5, "bold")).toEqual({
      value: "x",
      selectionStart: 0,
      selectionEnd: 1,
    });
  });

  it("toggles off when the markers surround the selection", () => {
    expect(applyComposerFormat("a <i>b</i> c", 5, 6, "italic")).toEqual({
      value: "a b c",
      selectionStart: 2,
      selectionEnd: 3,
    });
  });

  describe("italic", () => {
    it("uses the tag form, which also works around Japanese text", () => {
      expect(run("重要", 0, 2, "italic").value).toBe("<i>重要</i>");
    });

    it("keeps bold markers apart from the italic ones", () => {
      const r = run("**text**", 2, 6, "italic");
      expect(r.value).toBe("**<i>text</i>**");
      expect(r.selected).toBe("text");
      expect(run(r.value, r.selectionStart, r.selectionEnd, "italic").value).toBe("**text**");
    });
  });

  describe("strike", () => {
    it("uses ~~ for one line and <s> across lines", () => {
      expect(run("a", 0, 1, "strike").value).toBe("~~a~~");
      expect(run("A\nB", 0, 3, "strike").value).toBe("<s>A\nB</s>");
    });

    it("toggles either form off", () => {
      expect(run("<s>A\nB</s>", 3, 6, "strike").value).toBe("A\nB");
      expect(run("~~a~~", 0, 5, "strike").value).toBe("a");
    });
  });

  describe("inlineCode", () => {
    it("inserts an empty pair with the caret between them when nothing is selected", () => {
      const r = run("ab", 1, 1, "inlineCode");
      expect(r.value).toBe("a``b");
      expect(r.selectionStart).toBe(2);
      expect(r.selectionEnd).toBe(2);
    });

    it("takes the empty pair off again when pressed a second time at the caret", () => {
      const made = run("ab", 1, 1, "inlineCode");
      const back = run(made.value, made.selectionStart, made.selectionEnd, "inlineCode");
      expect(back.value).toBe("ab");
      expect(back.selectionStart).toBe(1);
    });

    it("wraps each non-empty line, because inline code cannot cross a line break", () => {
      expect(run("A\n\nB", 0, 4, "inlineCode").value).toBe("`A`\n\n`B`");
    });

    it("toggles every wrapped line off", () => {
      expect(run("`A`\n`B`", 0, 7, "inlineCode").value).toBe("A\nB");
      expect(run("x `y` z", 3, 4, "inlineCode").value).toBe("x y z");
    });
  });

  describe("quote", () => {
    it("quotes every selected line and toggles back", () => {
      const quoted = applyComposerFormat("a\nb\nc", 0, 3, "quote");
      expect(quoted.value).toBe("> a\n> b\nc");
      expect(
        applyComposerFormat(quoted.value, quoted.selectionStart, quoted.selectionEnd, "quote")
          .value,
      ).toBe("a\nb\nc");
    });

    it("does not touch the line before a caret at the start", () => {
      expect(run("\na", 0, 0, "quote").value).toBe("> \na");
    });

    it("leaves out the next line when the selection ends right after a line break", () => {
      expect(run("a\nb", 0, 2, "quote").value).toBe("> a\nb");
    });
  });

  describe("codeBlock", () => {
    it("wraps the whole line, so no line break of its own is added", () => {
      const r = run("a b c", 2, 3, "codeBlock");
      expect(r.value).toBe("```\na b c\n```");
      expect(r.selected).toBe("a b c");
    });

    it("keeps the caret where it was when nothing is selected, so typing does not replace the line", () => {
      const made = run("abc", 1, 1, "codeBlock");
      expect(made.value).toBe("```\nabc\n```");
      expect(made.selectionStart).toBe(5);
      expect(made.selectionEnd).toBe(5);
      const back = run(made.value, made.selectionStart, made.selectionEnd, "codeBlock");
      expect(back.value).toBe("abc");
      expect(back.selectionStart).toBe(1);
    });

    it("takes a block made over a trailing blank line off again", () => {
      const made = run("A\n\nB", 0, 3, "codeBlock");
      const back = run(made.value, made.selectionStart, made.selectionEnd, "codeBlock");
      expect(back.value).toBe("A\n\nB");
    });

    it("takes a block made in the middle of a line off again without leftover line breaks", () => {
      const made = run("abc", 1, 2, "codeBlock");
      expect(run(made.value, made.selectionStart, made.selectionEnd, "codeBlock").value).toBe(
        "abc",
      );
      const inText = run("x\nabc\ny", 3, 4, "codeBlock");
      expect(inText.value).toBe("x\n```\nabc\n```\ny");
      expect(run(inText.value, inText.selectionStart, inText.selectionEnd, "codeBlock").value).toBe(
        "x\nabc\ny",
      );
    });

    it("toggles off whether the selection includes the fences or not", () => {
      const made = run("a", 0, 1, "codeBlock");
      expect(made.value).toBe("```\na\n```");
      expect(run(made.value, made.selectionStart, made.selectionEnd, "codeBlock").value).toBe("a");
      expect(run(made.value, 0, made.value.length, "codeBlock").value).toBe("a");
    });
  });

  describe("link", () => {
    it("takes a link just made off again with the same button", () => {
      const made = run("docs", 0, 4, "link");
      expect(made.selected).toBe("https://");
      const back = run(made.value, made.selectionStart, made.selectionEnd, "link");
      expect(back.value).toBe("docs");
      expect(back.selected).toBe("docs");
    });

    it("selects the url placeholder", () => {
      const r = run("see docs", 4, 8, "link");
      expect(r.value).toBe("see [docs](https://)");
      expect(r.selected).toBe("https://");
    });

    it("removes the link around a selected label or the whole link", () => {
      expect(run("[docs](https://a.b)", 1, 5, "link").value).toBe("docs");
      expect(run("[docs](https://a.b)", 0, 19, "link").value).toBe("docs");
    });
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
    const { value } = applyComposerFormat("重要", 0, 2, format);
    const withUrl = format === "link" ? value.replace("https://)", "https://a.b)") : value;
    expect(parse(withUrl).map((n) => n.type)).toContain(type);
  });

  it.each<ComposerFormat>(["bold", "italic", "strike", "inlineCode", "quote"])(
    "%s over two lines still parses as the format",
    (format) => {
      const { value } = applyComposerFormat("A\nB", 0, 3, format);
      const types = parse(value).map((n) => n.type);
      expect(types).toContain(format);
      expect(types).not.toEqual(["text"]);
    },
  );
});
