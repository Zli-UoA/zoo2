import { describe, expect, it } from "vite-plus/test";

import { messageTextSegments, type MessageTextSegment } from "./messageFormat";

function text(value: string): MessageTextSegment {
  return { kind: "text", value };
}

function link(value: string): MessageTextSegment {
  return { kind: "link", value };
}

describe("messageTextSegments", () => {
  it("ピリオドだけの名前は完全一致したときに限り強調する", () => {
    expect(messageTextSegments("@@.", (name) => name === ".")).toEqual([
      { kind: "mention", value: "@@." },
    ]);
    expect(messageTextSegments("@@.")).toEqual([text("@@.")]);
  });

  it("linkifies http and https, but not other schemes", () => {
    expect(messageTextSegments("http://example.com")).toEqual([link("http://example.com")]);
    expect(messageTextSegments("javascript:alert(1)")).toEqual([text("javascript:alert(1)")]);
    expect(messageTextSegments("foohttps://example.com")).toEqual([text("foohttps://example.com")]);
  });

  it("stops the URL at whitespace and angle brackets", () => {
    expect(messageTextSegments("https://example.com/a,b")).toEqual([
      link("https://example.com/a,b"),
    ]);
    expect(messageTextSegments("<https://example.com>")).toEqual([
      text("<"),
      link("https://example.com"),
      text(">"),
    ]);
  });

  it("requires a host part after the scheme", () => {
    expect(messageTextSegments("https://.")).toEqual([text("https://.")]);
    expect(messageTextSegments("https://?q")).toEqual([text("https://?q")]);
    expect(messageTextSegments("https:///path")).toEqual([text("https:///path")]);
    expect(messageTextSegments("https://)")).toEqual([text("https://)")]);
    expect(messageTextSegments("詳細: https://。")).toEqual([text("詳細: https://。")]);
    // ホスト部があるものは今までどおりリンクにする。
    expect(messageTextSegments("https://[::1]:3000/a")).toEqual([link("https://[::1]:3000/a")]);
    expect(messageTextSegments("https://localhost:3000/")).toEqual([
      link("https://localhost:3000/"),
    ]);
  });
});
