import { parse } from "mfm-js";
import { describe, expect, it } from "vite-plus/test";

import { HIGHLIGHT as H, highlightComposerText, type HighlightSegment } from "./composerHighlight";

const M = H.marker;
function seg(text: string, flags = 0): HighlightSegment {
  return { text, flags };
}

describe("highlightComposerText", () => {
  it("returns nothing for empty text and keeps plain text as one segment", () => {
    expect(highlightComposerText("")).toEqual([]);
    expect(highlightComposerText("hello")).toEqual([seg("hello")]);
  });

  it("styles the inside of a pair and dims the markers", () => {
    expect(highlightComposerText("a **b** c")).toEqual([
      seg("a "),
      seg("**", M | H.bold),
      seg("b", H.bold),
      seg("**", M | H.bold),
      seg(" c"),
    ]);
  });

  it("does not style an unclosed marker", () => {
    expect(highlightComposerText("a **b")).toEqual([seg("a **b")]);
    expect(highlightComposerText("`a")).toEqual([seg("`a")]);
  });

  it("styles italic with the tag form, and with * only around ASCII", () => {
    expect(highlightComposerText("<i>重要</i>")).toEqual([
      seg("<i>", M | H.italic),
      seg("重要", H.italic),
      seg("</i>", M | H.italic),
    ]);
    expect(highlightComposerText("*abc*")[1]).toEqual(seg("abc", H.italic));
    expect(highlightComposerText("*重要*")).toEqual([seg("*重要*")]);
  });

  it("styles the <b> tag as bold", () => {
    expect(highlightComposerText("<b>重要</b>")).toEqual([
      seg("<b>", M | H.bold),
      seg("重要", H.bold),
      seg("</b>", M | H.bold),
    ]);
  });

  it("stays fast on long text full of unclosed openers", () => {
    const cases = [
      "[".repeat(50_000),
      "[a](http://".repeat(5_000),
      "<i>".repeat(20_000),
      "<plain>".repeat(10_000),
      "<b>a ".repeat(10_000),
      "**a ".repeat(10_000),
      "[".repeat(50_000) + "]",
      "[0],".repeat(20_000),
      "`<plain>\n".repeat(5_000) + "</plain>",
    ];
    for (const text of cases) {
      const started = performance.now();
      const joined = highlightComposerText(text)
        .map((s) => s.text)
        .join("");
      expect(joined).toBe(text);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  it("nests formats", () => {
    expect(highlightComposerText("**<i>x</i>**").map((s) => s.flags)).toEqual([
      M | H.bold,
      M | H.bold | H.italic,
      H.bold | H.italic,
      M | H.bold | H.italic,
      M | H.bold,
    ]);
  });

  it("keeps ~~ and inline code to one line, but <s> and ** may span lines", () => {
    expect(highlightComposerText("~~a\nb~~")).toEqual([seg("~~a\nb~~")]);
    expect(highlightComposerText("`a\nb`")).toEqual([seg("`a\nb`")]);
    expect(highlightComposerText("<s>a\nb</s>")[1]).toEqual(seg("a\nb", H.strike));
    expect(highlightComposerText("**a\nb**")[1]).toEqual(seg("a\nb", H.bold));
  });

  it("does not style inside inline code", () => {
    expect(highlightComposerText("`**a**`")).toEqual([
      seg("`", M | H.code),
      seg("**a**", H.code),
      seg("`", M | H.code),
    ]);
  });

  it("styles a link label and dims the rest of the link", () => {
    expect(highlightComposerText("[docs](https://a.b)")).toEqual([
      seg("[", M | H.link),
      seg("docs", H.link),
      seg("](https://a.b)", M | H.link),
    ]);
    // 空の url の入力途中は、まだリンクではない。
    expect(highlightComposerText("[docs](https://)")).toEqual([seg("[docs](https://)")]);
  });

  it("styles quote lines", () => {
    expect(highlightComposerText("> a\nb")).toEqual([
      seg("> ", M | H.quote),
      seg("a", H.quote),
      seg("\nb"),
    ]);
  });

  it("styles a closed fenced block as a whole and leaves its inside alone", () => {
    expect(highlightComposerText("```js\n**a**\n```")).toEqual([
      seg("```js", M | H.block),
      seg("\n**a**\n", H.block),
      seg("```", M | H.block),
    ]);
    expect(highlightComposerText("```\na")).toEqual([seg("```\na")]);
  });

  it("leaves the inside of a closed <plain> alone, markers included", () => {
    expect(highlightComposerText("<plain>**重要**</plain>")).toEqual([
      seg("<plain>**重要**</plain>"),
    ]);
    expect(highlightComposerText("<plain>`x`</plain> **b**").map((s) => s.flags)).toEqual([
      0,
      M | H.bold,
      H.bold,
      M | H.bold,
    ]);
    // 閉じていない <plain> は、まだ記法ではない。
    expect(highlightComposerText("<plain>**a**")[2]).toEqual(seg("a", H.bold));
  });

  it("leaves quotes and fences alone inside a multi-line <plain>", () => {
    for (const text of ["<plain>\n> 引用の例\n</plain>", "<plain>\n```\na\n```\n</plain>"]) {
      expect(highlightComposerText(text)).toEqual([seg(text)]);
    }
    // フェンスが先に始まれば、中の <plain> はただの文字。
    expect(highlightComposerText("```\n<plain>x</plain>\n```").map((s) => s.flags)).toEqual([
      M | H.block,
      H.block,
      M | H.block,
    ]);
  });

  it("does not style MFM-only syntax", () => {
    for (const text of ["$[spin x]", "@user", "#tag", ":smile:", "<center>a</center>"]) {
      expect(highlightComposerText(text)).toEqual([seg(text)]);
    }
  });

  it("always concatenates back to the input", () => {
    const text = "a **b** `c` <i>d</i>\n> q [l](https://x.y)\n```\nz\n```\n~~s~~ *e*";
    expect(
      highlightComposerText(text)
        .map((s) => s.text)
        .join(""),
    ).toBe(text);
  });

  it.each([
    ["**a**", "bold"],
    ["<i>a</i>", "italic"],
    ["*a*", "italic"],
    ["~~a~~", "strike"],
    ["<s>a</s>", "strike"],
    ["`a`", "inlineCode"],
    ["> a", "quote"],
    ["[a](https://x.y)", "link"],
    ["```\na\n```", "blockCode"],
  ])("styles %s only when mfm-js reads it as %s", (text, type) => {
    expect(parse(text).map((n) => n.type)).toContain(type);
    expect(highlightComposerText(text).some((s) => s.flags !== 0)).toBe(true);
  });

  it("keeps inline code that wraps a <plain> example", () => {
    expect(highlightComposerText("`<plain>x</plain>`")).toEqual([
      seg("`", M | H.code),
      seg("<plain>x</plain>", H.code),
      seg("`", M | H.code),
    ]);
    const text = "`x <plain>`\n> q\n</plain>";
    expect(parse(text).map((n) => n.type)).toEqual(["inlineCode", "quote", "text"]);
    const segs = highlightComposerText(text);
    expect(segs[0]).toEqual(seg("`", M | H.code));
    expect(segs.some((x) => x.flags & H.quote)).toBe(true);
  });

  it("does not count backticks inside an earlier <plain> when judging inline code", () => {
    const text = "<plain>`</plain> <plain>`x`\n> 引用の例\n</plain>";
    expect(highlightComposerText(text).some((x) => x.flags & H.quote)).toBe(false);
  });

  it("judges inline code before skipping a one-line <plain> that starts inside it", () => {
    const text = "`<plain>` の使用例：<plain>通常の文字</plain>、<plain>`x`\n> 引用の例\n</plain>";
    expect(highlightComposerText(text).some((x) => x.flags & H.quote)).toBe(false);
  });

  it("styles a link with a very long url", () => {
    const text = `[a](https://x.y/${"a".repeat(3000)})`;
    const segs = highlightComposerText(text);
    expect(segs.every((x) => x.flags & H.link)).toBe(true);
  });

  it.each(["*重要*", "~~a\nb~~", "`a\nb`", "```\na"])(
    "leaves %j plain, matching mfm-js",
    (text) => {
      const types = parse(text).map((n) => n.type);
      expect(types).not.toContain("italic");
      expect(types).not.toContain("strike");
      expect(types).not.toContain("inlineCode");
      expect(types).not.toContain("blockCode");
      expect(highlightComposerText(text).every((s) => s.flags === 0)).toBe(true);
    },
  );
});
