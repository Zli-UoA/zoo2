import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ReactionEmoji } from "./ReactionEmoji";

describe("ReactionEmoji", () => {
  it("reserves a joined wide custom image before it loads", () => {
    const html = renderToStaticMarkup(
      createElement(ReactionEmoji, {
        emoji: ":wide:",
        catalog: null,
        emojis: { wide: { url: "/wide.png", width: 120, height: 20 } },
      }),
    );
    expect(html).toContain("--emoji-height:20px");
    expect(html).toContain("--emoji-width:120px");
    expect(html).toContain("w-(--emoji-width)");
    expect(html).toContain('alt=":wide:"');
  });
});
