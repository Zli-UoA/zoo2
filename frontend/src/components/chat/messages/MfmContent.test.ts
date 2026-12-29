import { createElement } from "react";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { MfmChannelsProvider } from "./MfmChannels";
import { MfmAccountsProvider } from "./MfmAccounts";
import { MfmContent, type MfmContentProps } from "./MfmContent";

const render = (content: string, options: Omit<MfmContentProps, "content"> = {}) =>
  renderToStaticMarkup(
    createElement(LocaleProvider, { children: createElement(MfmContent, { content, ...options }) }),
  );

describe("MfmContent", () => {
  it("resolves account icons and mention labels only from the AuthZ directory", () => {
    const html = renderToStaticMarkup(
      createElement(LocaleProvider, {
        children: createElement(MfmAccountsProvider, {
          accounts: [{ username: "alice", display_name: "AuthZ Name", avatar_url: null }],
          children: createElement(MfmContent, {
            content:
              ":@alice: @alice @@alice :@unknown: @unknown `:@alice: @alice` <plain>:@alice:</plain>",
          }),
        }),
      }),
    );
    expect(html).toContain('aria-label=":@alice:"');
    expect(html).toContain("AuthZ Name");
    expect(html).toContain('class="sr-only">@alice</span>');
    expect(html).toContain('class="sr-only">@@alice</span>');
    expect(html).toContain(":@unknown:");
    expect(html).toContain("@unknown");
    expect(html).toContain("<code");
    expect(html).toContain(":@alice: @alice</code>");
    expect(html.endsWith(":@alice:")).toBe(true);
  });

  it("末尾のピリオドを含む名前と、句読点を外した別の名前を区別する", () => {
    const dotted = (allowed?: string) =>
      renderToStaticMarkup(
        createElement(LocaleProvider, {
          children: createElement(MfmAccountsProvider, {
            accounts: [
              { username: "alice", display_name: "Base", avatar_url: null },
              { username: "alice.", display_name: "Dot", avatar_url: null },
            ],
            children: createElement(MfmContent, {
              content: "**@@alice.** @alice.",
              mentions: allowed
                ? { userNames: new Set([allowed]), channel: false, here: false }
                : undefined,
            }),
          }),
        }),
      );
    expect(dotted()).toContain('title="@@alice."');
    expect(dotted("alice.")).toContain('title="@alice."');
    expect(dotted("alice")).not.toContain("bg-brand-muted");
  });

  it("温かい宛先でも復号した一覧と本文の両方にある個人だけを強調する", () => {
    const html = render("**@@alice** @@bob @@alice１ @@channel @@alice.smith", {
      mentions: { userNames: new Set(["alice", "alice.smith"]), channel: true, here: false },
    });
    expect(html.match(/bg-brand-muted/g)).toHaveLength(2);
    expect(html).toContain("@@alice</span>");
    expect(html).toContain("@@alice.smith</span>");
    expect(html).toContain("@@alice１");
    expect(render("@@alice", { remoteHost: "other.example" })).toContain(
      "https://other.example/@alice",
    );
  });

  it("bounds durations and ignores CSS-like arguments", () => {
    expect(render("$[bounce.speed=0.01s 🐱]")).toContain("animation-duration:0.5s");
    expect(render("$[spin.speed=999999s 🌟]")).toContain("animation-duration:86400s");
    expect(render("$[jelly.speed=evil 🎉]")).toContain("animation-duration:1s");
    expect(render("$[fg.color=red;position:fixed hello]")).not.toContain('style="position:fixed');
  });
  it.each([
    ["rainbow", "mfm-rainbow"],
    ["sparkle", "mfm-sparkles"],
    ["flip.h,v", "scale(-1, -1)"],
    ["flip.v", "scale(1, -1)"],
    ["x3", "font-size:3em"],
    ["scale.x=2,y=0.5", "scale(2, 0.5)"],
    ["position.x=-1,y=2", "translate(-1em, 2em)"],
    ["fg.color=123abc", "color:#123abc"],
    ["bg.color=1234", "background-color:#1234"],
    ["border.width=2,style=dotted,color=f00,radius=4", "border-style:dotted"],
    ["font.serif", "font-family:serif"],
    ["rotate.deg=-45", "rotate(-45deg)"],
  ])("renders function %s", (fn, expected) => {
    const html = render(`$[${fn} hello]`);
    expect(html).toContain(expected);
    expect(html).not.toContain("$[");
  });
  it("bounds cumulative enlargement, transforms and borders", () => {
    expect(render("$[x4 $[x4 hi]]")).toContain("font-size:2em");
    expect(render("$[scale.x=999,y=-999 hi]")).toContain("scale(5, -5)");
    expect(render("$[position.x=999 hi]")).toContain("translate(2em, 0em)");
    const border = render("$[border.width=999,style=evil,radius=-2,noclip hi]");
    expect(border).toContain("border-width:100px");
    expect(border).toContain("border-style:solid");
    expect(border).toContain("border-radius:0");
    expect(border).not.toContain("overflow:clip");
  });

  it("preserves unknown functions, plain and code content", () => {
    expect(render("$[unknown 🐱] :unregistered_custom:")).toContain(
      "$[unknown 🐱] :unregistered_custom:",
    );
    expect(render("<plain>$[jelly 🎉] https://example.com</plain>")).toBe(
      "$[jelly 🎉] https://example.com",
    );
    expect(render("`$[jelly 🎉]`")).toContain("<code");
    expect(render("`$[jelly 🎉]`")).not.toContain("mfm-effect");
    expect(render("$[constructor hello]")).toBe("$[constructor hello]");
  });

  it("does not render a javascript: URL as a custom emoji image", () => {
    expect(render(":party:", { emojiUrls: { party: "javascript:alert(1)" } })).not.toContain(
      "<img",
    );
  });
  it("renders math, highlights code and escapes unknown languages", () => {
    expect(render("\\(x^2\\)")).toContain('class="katex"');
    expect(render("\\[x^2\\]")).toContain("katex-display");
    expect(render("```js\nconst x = 1;\n```")).toContain("hljs-keyword");
    expect(render("```unknownlang\n<script>\n```")).toContain("&lt;script&gt;");
  });
  it("暗号化メッセージでは、復号した mentions にある @name だけをメンションとして表示する", () => {
    const html = render("@alice @bob **@channel** @here @carol@example.com", {
      mentions: { userNames: new Set(["alice"]), channel: true, here: false },
    });
    // メンションの表示（bg-brand-muted）は alice と channel の 2 つだけ。
    expect(html.match(/bg-brand-muted/g)).toHaveLength(2);
    expect(html).toContain("@alice</span>");
    expect(html).toContain("@channel</span>");
    expect(html).toContain(" @bob ");
    expect(html).toContain(" @here ");
    // 外部のアカウントはメンションにもリンクにもしない。
    expect(html).not.toContain("<a ");
    expect(html).toContain("@carol@example.com");
    // mentions を渡さない（平文のメッセージ）ときは、今までどおり本文の @name をすべて表示する。
    expect(render("@alice @bob").match(/bg-brand-muted/g)).toHaveLength(2);
  });

  it("links only exact existing channel names, including inside decorations", () => {
    const channels = [
      { id: "channel-1", channel_name: "開発", deleted_at: null },
      { id: "channel-2", channel_name: "deleted", deleted_at: "2026-10-25" },
    ];
    const html = renderToStaticMarkup(
      createElement(RouterContextProvider, {
        router: createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() }),
        children: createElement(MfmChannelsProvider, {
          channels,
          children: createElement(MfmContent, {
            content: "$[jelly #開発] #未登録 #deleted #開発中",
          }),
        }),
      }),
    );
    expect(html).toContain('href="/channels/channel-1"');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain("#未登録 #deleted #開発中");
    expect(html).not.toContain("google.com");
    expect(html).not.toContain('target="_blank"');
  });
  it("escapes HTML, denies unsafe links and KaTeX trusted commands", () => {
    const html = render("<script>alert(1)</script> [click](javascript:alert(1))");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
    expect(render("[docs](https://example.com)")).toContain('rel="noopener noreferrer"');
    expect(render("[https://inner.example](https://example.com)").match(/<a /g)).toHaveLength(1);
    expect(render("\\(\\href{javascript:alert(1)}{x}\\)")).not.toContain('href="javascript:');
    expect(render("\\(\\htmlStyle{position:fixed}{x}\\)")).not.toContain('style="position:fixed');
  });
});

it("bounds mixed nested transforms and font enlargement, including axis swaps and negatives", () => {
  const html = render(
    "$[scale.x=5,y=-5 $[rotate.deg=90 $[scale.x=5,y=5 $[x4 $[scale.x=5,y=5 ■]]]]]",
  );
  const scales = [...html.matchAll(/transform:scale\(([-\d.]+), ([-\d.]+)\)/g)];
  const fonts = [...html.matchAll(/font-size:([\d.]+)em/g)];
  const total =
    scales.reduce(
      (value, match) => value * Math.max(Math.abs(Number(match[1])), Math.abs(Number(match[2]))),
      1,
    ) * fonts.reduce((value, match) => value * Number(match[1]), 1);
  expect(scales).toHaveLength(3);
  expect(total).toBeLessThanOrEqual(8);
  expect(html).toContain("scale(5, -5)");
  expect(render("$[position.x=50,y=-50 hi]")).toContain("translate(2em, -2em)");
});
