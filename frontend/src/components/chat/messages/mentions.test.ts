import { expect, it } from "vite-plus/test";
import { insertMention, mentionOptions, mentionQuery, mentionTokens } from "./mentions";

it("太字の内側で温かい宛先を補完する", () => {
  const url = "https://example.org/~~@@al";
  expect(mentionQuery(url, url.length)).toBeNull();
  const link = "[資料](https://example.org/a(b))~~@@al";
  expect(mentionQuery(link, link.length)?.query).toBe("al");
  const path = "https://example.org/a(b[c])~~@@al";
  expect(mentionQuery(path, path.length)).toBeNull();
  const value = "**@@al**";
  expect(insertMention(value, mentionQuery(value, 6)!, "alice")).toEqual({
    value: "**@@alice **",
    caret: 10,
  });
});

it.each(["@", "@@"])("名前の途中の補完でも入力した %s を保ち、元の名前を残さない", (prefix) => {
  const first = `担当は ${prefix}alice です`;
  const caret = `担当は ${prefix}al`.length;
  const mixed = `担当は ${prefix}alice１です`;
  expect(insertMention(mixed, mentionQuery(mixed, caret)!, "alice1").value).toBe(
    `担当は ${prefix}alice1 です`,
  );
  expect(mentionQuery(`${prefix}alice１＠other`, prefix.length + 2)).toBeNull();
  const next = insertMention(first, mentionQuery(first, caret)!, "bob");
  expect(next).toEqual({ value: `担当は ${prefix}bob です`, caret: `担当は ${prefix}bob `.length });
});

it.each(["@", "@@"])("名前の途中のピリオドだけを置換し、%s の文末の句点は残す", (prefix) => {
  const before = `Thanks ${prefix}al`;
  for (const [suffix, punctuation] of [
    [".", "."],
    ["ice.smith...", "..."],
  ] as const) {
    const value = before + suffix;
    expect(insertMention(value, mentionQuery(value, before.length)!, "bob")).toEqual({
      value: `Thanks ${prefix}bob ${punctuation}`,
      caret: `Thanks ${prefix}bob `.length,
    });
  }
});

it("補完は正規化した名前を検索するが、未確定の全角接尾辞では他の利用者に通知しない", () => {
  const value = "@@alice１";
  const query = mentionQuery(value, value.length)!;
  expect(query.query).toBe("alice1");
  expect(insertMention(value, query, "alice1").value).toBe("@@alice1 ");
  expect([...mentionTokens(value)]).toEqual([]);
});

it("二つの @ の間や連合先アカウントの途中で補完しない", () => {
  expect(mentionQuery("@@alice", 1)).toBeNull();
  expect(mentionQuery("@@alice@other", 4)).toBeNull();
  const users = ["here.", "CHANNEL", "alice", "other", "bot"].map((name) => ({
    id: name,
    user_name: name,
    display_name: name,
    created_at: "",
    updated_at: null,
    is_bot: name === "bot",
  }));
  expect(
    mentionOptions(users, new Set(["here.", "CHANNEL", "alice", "bot"]), "", true).map(
      (item) => item.name,
    ),
  ).toEqual(["alice"]);
});

it("メールや連合先、全員宛ての文字列は温かいメンションとして扱わない", () => {
  for (const text of ["@@here.", "@@CHANNEL", "mail@@alice", "@@@alice", "@@alice@example.org"]) {
    expect([...mentionTokens(text)]).toEqual([]);
  }
  expect([...mentionTokens("（@@aliceです")]).toMatchObject([{ warm: true, raw: "alice" }]);
});
