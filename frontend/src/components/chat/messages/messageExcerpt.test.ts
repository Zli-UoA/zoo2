import { describe, expect, it } from "vite-plus/test";

import { EXCERPT_MAX_LENGTH, messageExcerpt } from "./messageExcerpt";

describe("messageExcerpt", () => {
  it("リンクは、文字だけを残す（リンクの中にリンクを作らない）", () => {
    expect(messageExcerpt("[ドキュメント](https://example.com/docs)を確認")).toBe(
      "ドキュメントを確認",
    );
  });

  it("長い本文は、上限の文字数で切って省略記号を付ける", () => {
    const long = "あ".repeat(EXCERPT_MAX_LENGTH + 50);
    const excerpt = messageExcerpt(long);
    expect(Array.from(excerpt)).toHaveLength(EXCERPT_MAX_LENGTH + 1);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("上限ちょうどの本文は切らない", () => {
    const exact = "あ".repeat(EXCERPT_MAX_LENGTH);
    expect(messageExcerpt(exact)).toBe(exact);
  });

  it("サロゲートペアの途中で切らない", () => {
    const excerpt = messageExcerpt("😀".repeat(10), 3);
    expect(excerpt).toBe("😀😀😀…");
  });

  it("HTML はタグとして解釈せず、文字のまま残す", () => {
    expect(messageExcerpt("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
  });
});
