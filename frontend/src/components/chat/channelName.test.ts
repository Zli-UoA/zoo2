import { describe, expect, it } from "vite-plus/test";

import { validateChannelName } from "./channelName";

describe("channel name validation", () => {
  it.each(["開発-team_123", "équipe"])("accepts %s", (name) => {
    expect(validateChannelName(name)).toBeNull();
  });

  it.each(["", " 　"])("rejects blank name %j", (name) => {
    expect(validateChannelName(name)).toBe("empty");
  });

  it("counts code points like the backend", () => {
    expect(validateChannelName("𠮷".repeat(80))).toBeNull();
    expect(validateChannelName("𠮷".repeat(81))).toBe("tooLong");
  });

  it.each(["all", "channel", "everyone", "here", "general"])("rejects reserved name %s", (name) => {
    expect(validateChannelName(name)).toBe("reserved");
  });

  it("keeps reserved names case-sensitive", () => {
    expect(validateChannelName("General")).toBeNull();
    expect(validateChannelName("ALL")).toBeNull();
  });

  it.each(["名前 です", "emoji😀", "a/b"])("rejects unsupported characters in %s", (name) => {
    expect(validateChannelName(name)).toBe("invalidCharacters");
  });
});
