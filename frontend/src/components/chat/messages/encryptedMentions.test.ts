import { describe, expect, it } from "vite-plus/test";

import { decryptedMentionAllowlist, encryptedMentions, isAllowedMention } from "./mentions";

const users = [
  { id: "u-alice", user_name: "alice" },
  { id: "u-bob", user_name: "bob.smith" },
];

describe("encryptedMentions", () => {
  it("装飾された温かいメンションの宛先を保つ", () => {
    expect(
      encryptedMentions(
        "[資料](https://example.org/a(b))~~@@alice~~ https://example.org/(b[c])~~@@bob.smith~~",
        users,
      ),
    ).toEqual(encryptedMentions("@@alice", users));
    expect(
      encryptedMentions(
        "https://example.org/~~@@alice HTTP://a.co/(@@alice) ~~@@bob.smith~~",
        users,
      ),
    ).toEqual(encryptedMentions("@@bob.smith", users));
    expect(encryptedMentions("@@.", [{ id: "dot", user_name: "." }]).warm_user_ids).toEqual([
      "dot",
    ]);
    expect(encryptedMentions("**@@alice** ~~@@bob.smith~~ <b>@@here</b>", users)).toEqual(
      encryptedMentions("@@alice @@bob.smith", users),
    );
  });

  it("通常のメンションもある人は、順序にかかわらず温かい宛先から外す", () => {
    expect(encryptedMentions("(@@alice) @@bob.smith @bob.smith", users)).toEqual({
      user_ids: ["u-alice", "u-bob"],
      warm_user_ids: ["u-alice"],
      channel: false,
      here: false,
    });
    expect(encryptedMentions("@alice @@alice", users)).not.toHaveProperty("warm_user_ids");
    expect(encryptedMentions("@here @@alice", users)).not.toHaveProperty("warm_user_ids");
  });

  it("サーバーと同じ規則でユーザー、@channel、@here を拾う", () => {
    expect(encryptedMentions("hi @alice, see (@bob.smith) and @channel.", users)).toEqual({
      user_ids: ["u-alice", "u-bob"],
      channel: true,
      here: false,
    });
    expect(encryptedMentions("@HERE ok", users)).toEqual({
      user_ids: [],
      channel: false,
      here: true,
    });
  });

  it("境界のない @ や知らない名前は拾わない", () => {
    expect(
      encryptedMentions(
        "mail@alice.example @unknown @@alice１ @@here @@channel @@alice@remote @@@alice",
        users,
      ),
    ).toEqual({
      user_ids: [],
      channel: false,
      here: false,
    });
  });
});

describe("decryptedMentionAllowlist / isAllowedMention", () => {
  const userNames = new Map([
    ["u-alice", "alice"],
    ["u-bob", "bob.smith"],
  ]);

  it("復号した mentions のユーザーと @channel だけをメンションとして扱う", () => {
    const allowlist = decryptedMentionAllowlist(
      { user_ids: ["u-alice", "u-unknown"], channel: true, here: false },
      userNames,
    );
    expect([...allowlist.userNames]).toEqual(["alice"]);
    expect(isAllowedMention("@alice", allowlist)).toBe(true);
    expect(isAllowedMention("@@alice", allowlist)).toBe(true);
    expect(isAllowedMention("@@bob.smith", allowlist)).toBe(false);
    expect(isAllowedMention("@@CHANNEL", allowlist)).toBe(false);
    expect(isAllowedMention("@CHANNEL", allowlist)).toBe(true);
    // 本文に @name があっても、復号した mentions になければメンションにしない。
    expect(isAllowedMention("@bob.smith", allowlist)).toBe(false);
    expect(isAllowedMention("@here", allowlist)).toBe(false);
    expect(isAllowedMention("@unknown", allowlist)).toBe(false);
  });

  it("送信側と同じく、ユーザー名は語のまま、なければ末尾の句読点を外して引く", () => {
    const allowlist = decryptedMentionAllowlist(
      { user_ids: ["u-bob"], channel: false, here: true },
      userNames,
    );
    expect(isAllowedMention("@bob.smith", allowlist)).toBe(true);
    expect(isAllowedMention("@bob.smith.", allowlist)).toBe(true);
    expect(isAllowedMention("@here!", allowlist)).toBe(true);
  });
});
