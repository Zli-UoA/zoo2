import { expect, it } from "vite-plus/test";

import { insertMention, mentionQuery, warmMentionAtCaret } from "./mentions";

it("宛先の途中で通常と温かいメンションを選び直すと、元の名前や印を残さない", () => {
  const first = "担当は @alice🔕 です";
  const caret = "担当は @al".length;
  const ordinary = insertMention(first, mentionQuery(first, caret)!, "bob");
  expect(ordinary).toEqual({ value: "担当は @bob です", caret: "担当は @bob ".length });
  const warm = insertMention(ordinary.value, mentionQuery(ordinary.value, caret)!, "alice", true);
  expect(warm).toEqual({ value: first, caret: "担当は @alice🔕 ".length });
});

it("ホーム・転送欄ではローカルの個人宛てだけに印を付ける", () => {
  for (const text of [
    "@here.",
    "@CHANNEL",
    "mail@alice",
    "@alice🔕",
    "@alice@example.org",
    "@ａｌｉｃｅ",
  ]) {
    expect(warmMentionAtCaret(text, text.length)).toBeNull();
  }
  expect(warmMentionAtCaret("@alice@example.org", 6)).toBeNull();
  expect(warmMentionAtCaret("@alice ", 7)).toEqual({ value: "@alice🔕 ", caret: 9 });
});
