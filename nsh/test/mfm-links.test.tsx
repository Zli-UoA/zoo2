import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("uses Kitchen combinations in message text and reactions with image fallback", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("id:composer");

  await app.press("id:composer-emoji");
  await app.waitFor("id:emoji-picker-tab-kitchen");
  await app.press("id:emoji-picker-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.waitFor("id:kitchen-preview-image");
  expect(app.shows("id:kitchen-preview-image")).toBe(true);

  await app.press("id:kitchen-slot-right");
  await app.type("id:kitchen-search", "smiley");
  await app.waitFor("id:kitchen-emoji-1f603");
  await app.press("id:kitchen-emoji-1f603");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  expect(app.value("id:composer")).toBe(":kitchen_1f600_1f603:");

  await app.press("label:Send");
  const sendRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        new URL(request.url).pathname === "/api/messages",
    );
  expect(sendRequest).toBeDefined();
  expect(JSON.parse(sendRequest!.body ?? "{}").content).toBe(
    ":kitchen_1f600_1f603:",
  );
  await app.waitFor("id:kitchen-inline-kitchen_1f600_1f603-image");
  expect(app.shows("text::kitchen_1f600_1f603:")).toBe(false);

  await app.failImages("https://www.gstatic.com/android/keyboard/emojikitchen/*");
  await app.waitFor("id:kitchen-inline-kitchen_1f600_1f603-image", { state: "gone" });
  await app.waitFor("text:😀 + 😃");
  expect(app.shows("text::kitchen_1f600_1f603:")).toBe(false);

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-reaction-more-m1");
  await app.waitFor("id:message-react-m1-tab-kitchen");
  await app.press("id:message-react-m1-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.waitFor("id:kitchen-preview-fallback");
  await app.press("id:kitchen-slot-right");
  await app.type("id:kitchen-search", "smiley");
  await app.press("id:kitchen-emoji-1f603");
  await app.waitFor("id:kitchen-preview-notice");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  await app.waitUntil(() => app.shows("label:kitchen:1f600_1f603 1"));
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(reactionPost).toBeDefined();
  expect(JSON.parse(reactionPost!.body ?? "{}").emoji).toBe(
    "kitchen:1f600_1f603",
  );
  await app.waitFor("id:kitchen-reaction");
  expect(app.texts("id:kitchen-reaction")).toContain("😀");

  await app.press("label:kitchen:1f600_1f603 1");
  await app.waitFor("label:kitchen:1f600_1f603 1", { state: "gone" });

  await app.press("label:Home");
  await app.waitFor("id:home-composer");
  await app.press("id:home-composer-emoji");
  await app.press("id:emoji-picker-tab-kitchen");
  await app.waitFor("id:kitchen-slot-left");
  await app.press("id:kitchen-add");
  await app.waitFor("id:kitchen-add", { state: "gone" });
  expect(app.value("id:home-composer")).toBe(":kitchen_1f431_1f600:");
});

test("renders MFM math, ruby and AuthZ account emojis from the shared directory", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-accounts": {
        status: 200,
        body: {
          accounts: [
            {
              username: "alice",
              display_name: "AuthZ Name",
              avatar_url: "https://emoji.test/alice.png",
            },
            { username: "bob", display_name: "", avatar_url: null },
          ],
        },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-math", {
              id: "m-math",
              user_id: "u2",
              channel_id: "c1",
              content:
                "before \\(x^2\\) after $[ruby **漢字** かんじ] :@alice: @alice @@alice :@bob: @bob :@unknown: :@channel:",
              created_at: "2026-12-30 01:04:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-block", {
              id: "m-block",
              user_id: "u2",
              channel_id: "c1",
              content: "\\[\\frac{a}{b}\\]",
              created_at: "2026-12-30 01:04:01.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-invalid", {
              id: "m-invalid",
              user_id: "u2",
              channel_id: "c1",
              content: "\\(\\frac{a}\\)",
              created_at: "2026-12-30 01:04:02.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-code", {
              id: "m-code",
              user_id: "u2",
              channel_id: "c1",
              content:
                "`:@alice: \\(x^2\\) $[ruby 漢字 かんじ]` <plain>:@alice: @alice</plain>",
              created_at: "2026-12-30 01:04:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:account-emoji-alice");
  await app.waitFor("id:account-mention-alice");
  await app.waitFor("id:account-emoji-bob");
  await app.waitFor("id:account-mention-bob");
  // One shared directory request resolves every message and mention.
  expect(
    app.requests().filter((request) => request.url.endsWith("/api/emoji-accounts")).length,
  ).toBe(1);
  expect(app.shows("label::@alice:")).toBe(true);
  expect(app.texts().some((text) => text.includes("AuthZ Name"))).toBe(true);
  expect(app.texts().some((text) => text.includes("@@AuthZ Name"))).toBe(true);
  expect(app.texts().some((text) => text.includes(":@unknown:"))).toBe(true);
  // Code and plain blocks keep account codes and math literal.
  expect(app.texts().some((text) => text.includes(":@alice: @alice"))).toBe(true);
  expect(app.count("id:account-emoji-alice")).toBe(1);

  // Native NSH TextView typesets inline and block math; invalid TeX falls back to text.
  expect(app.count("id:mfm-math-inline")).toBe(2);
  expect(app.count("id:mfm-math-block")).toBe(1);
  expect(app.texts("id:message-m-math").join("")).not.toContain("x^2");
  await app.waitUntil(() => app.texts().some((text) => text.includes("\\frac{a}")));
  expect(app.texts().some((text) => text.includes("\\frac{a}{b}"))).toBe(false);

  // Ruby keeps its reading above the base and grows within the paragraph line.
  await app.waitFor("id:mfm-ruby");
  expect(app.texts("id:mfm-ruby-base")).toEqual(["漢字"]);
  expect(app.texts("id:mfm-ruby-reading")).toEqual(["かんじ"]);
  expect(app.spanStyle("id:mfm-ruby-base >> text:漢字").fontWeight).toBe(700);
  const rubyLine = app.layout("id:mfm-ruby");
  const rubyBase = app.layout("id:mfm-ruby-base");
  const rubyReading = app.layout("id:mfm-ruby-reading");
  expect(rubyLine).not.toBeNull();
  expect(rubyLine!.height).toBeLessThanOrEqual(26);
  expect(rubyReading!.y).toBeLessThan(rubyBase!.y);

  // Avatar fallback follows AuthZ profile and survives image failures.
  await app.failImages("https://emoji.test/*");
  await app.waitUntil(() => app.texts("id:account-emoji-alice").includes("A"));
  expect(app.texts("id:account-emoji-bob")).toEqual(["b"]);
});

test("refreshes the shared account directory after 60 seconds and drops stale profiles on failure", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let directoryCalls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    clock: {},
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-accounts": () => {
        directoryCalls += 1;
        if (directoryCalls === 1) {
          return {
            status: 200,
            body: {
              accounts: [
                {
                  username: "alice",
                  display_name: "First Name",
                  avatar_url: "https://emoji.test/alice.png",
                },
              ],
            },
          };
        }
        if (directoryCalls === 2) {
          return { status: 503, body: { error: "unavailable" } };
        }
        return {
          status: 200,
          body: {
            accounts: [
              {
                username: "alice",
                display_name: "Updated Name",
                avatar_url: null,
              },
            ],
          },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-dir", {
              id: "m-dir",
              user_id: "u2",
              channel_id: "c1",
              content: ":@alice: @alice",
              created_at: "2026-12-30 01:04:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:account-emoji-alice");
  expect(app.texts().some((text) => text.includes("First Name"))).toBe(true);
  expect(directoryCalls).toBe(1);

  await app.clock!.fastForward(60_000);
  await app.waitUntil(() => directoryCalls === 2);
  await app.waitUntil(() => !app.shows("id:account-emoji-alice"));
  expect(app.texts().some((text) => text.includes(":@alice:"))).toBe(true);
  expect(app.texts().some((text) => text.includes("First Name"))).toBe(false);

  await app.clock!.fastForward(60_000);
  await app.waitUntil(() => directoryCalls === 3);
  await app.waitFor("id:account-emoji-alice");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Updated Name")));
});

test("renders MFM headings and highlighted code blocks", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-heading", {
              id: "m-heading",
              user_id: "u2",
              channel_id: "c1",
              content: "# Title #\n## **Sub**\n> # 引用は見出しにしない",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
            insert("m-code", {
              id: "m-code",
              user_id: "u2",
              channel_id: "c1",
              content: "```rust\nfn main() {\n    let x = 1;\n}\n```",
              created_at: "2026-12-30 01:05:01.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:mfm-heading-1");
  await app.waitFor("id:mfm-heading-2");
  expect(app.texts("id:mfm-heading-1")).toEqual(["Title"]);
  expect(app.texts("id:mfm-heading-2")).toEqual(["Sub"]);
  expect(app.spanStyle("id:mfm-heading-1 >> text:Title").fontSize).toBe(28);
  expect(app.spanStyle("id:mfm-heading-1 >> text:Title").fontWeight).toBe(700);
  expect(app.spanStyle("id:mfm-heading-2 >> text:Sub").fontSize).toBe(24);
  const headingNode = app.accessibility("id:mfm-heading-1");
  expect(headingNode?.role).toBe("header");
  expect(headingNode?.level).toBe(1);
  expect(app.texts().some((text) => text.includes("# Title"))).toBe(false);
  expect(app.texts().some((text) => text.includes("# 引用は見出しにしない"))).toBe(true);

  await app.waitFor("id:mfm-code-block");
  const codeTexts = app.texts("id:mfm-code-block");
  expect(codeTexts.join("\n")).toContain("fn main() {");
  expect(codeTexts.join("\n")).toContain("let x = 1;");
  expect(codeTexts.join("\n")).not.toContain("```");
  expect(JSON.stringify(app.layoutTree())).toContain('"type":"scroll"');
  const keywordStyle = app.spanStyle("id:mfm-code-block >> text:fn");
  const functionStyle = app.spanStyle("id:mfm-code-block >> text:main");
  const numberStyle = app.spanStyle("id:mfm-code-block >> text:1");
  expect(keywordStyle.fontFamily).toBe("monospace");
  expect(keywordStyle.color).not.toBe(functionStyle.color);
  expect(numberStyle.color).not.toBe(functionStyle.color);
});

test("renders MFM function effects with native NSH views and animations", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-effects", {
              id: "m-effects",
              user_id: "u2",
              channel_id: "c1",
              content:
                "$[x2 big] $[fg.color=00f blue] $[bg.color=ff0 yellow] $[border.width=2,style=dashed,color=f00,radius=4 boxed] $[font.monospace mono] $[clickable.ev=test pressable] $[unknown raw]\n$[jelly.speed=2s hi] $[spin.x,left,speed=2s star] $[rainbow color] $[sparkle shine] $[blur hidden]\n$[flip.v flipped] $[position.x=1,y=-1 moved] $[rotate.deg=45 rotated] $[scale.x=2,y=0.5 scaled] $[x4 $[x4 nested]] `$[jelly code]` <plain>$[jelly plain]</plain>",
              created_at: "2026-12-30 01:05:02.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitUntil(() => app.texts().some((text) => text.includes("big")));
  expect(app.spanStyle("text:big").fontSize).toBe(32);
  expect(app.spanStyle("text:blue").color).toBe("#0000ffff");
  expect(app.spanStyle("text:yellow").backgroundColor).toBe("#ffff00ff");
  await app.waitFor("id:mfm-effect-border");
  const border = app.viewStyle("id:mfm-effect-border");
  expect(border?.borderWidths).toEqual([2, 2, 2, 2]);
  expect(border?.borderColors).toEqual(["#ff0000ff", "#ff0000ff", "#ff0000ff", "#ff0000ff"]);
  expect(border?.cornerRadii).toEqual([4, 4, 4, 4]);
  expect(app.spanStyle("text:mono").fontFamily).toBe("monospace");
  expect(app.texts().some((text) => text.includes("$[unknown raw]"))).toBe(true);
  expect(app.texts().some((text) => text.includes("pressable"))).toBe(true);
  expect(app.texts().some((text) => text.includes("$[jelly code]"))).toBe(true);
  expect(app.texts().some((text) => text.includes("$[jelly plain]"))).toBe(true);

  expect(app.shows("id:mfm-effect-jelly")).toBe(true);
  expect(app.shows("id:mfm-effect-spin")).toBe(true);
  expect(app.shows("id:mfm-effect-rainbow")).toBe(true);
  expect(app.shows("id:mfm-effect-sparkle")).toBe(true);
  expect(app.shows("id:mfm-effect-blur")).toBe(true);
  expect(app.shows("id:mfm-effect-flip")).toBe(true);
  expect(app.shows("id:mfm-effect-position")).toBe(true);
  expect(app.shows("id:mfm-effect-rotate")).toBe(true);
  expect(app.shows("id:mfm-effect-scale")).toBe(true);
  expect(app.spanStyle("text:nested").fontSize).toBe(16 * 8);
});

test("renders MFM center, unixtime and clickable host events", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    host: { handlers: { "mfm.click": () => undefined } },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert("m-mfm-extra", {
              id: "m-mfm-extra",
              user_id: "u2",
              channel_id: "c1",
              content:
                "<center>Centered line</center>\nNormal line\n$[clickable.ev=ping Press me]\n$[unixtime 0] $[unixtime invalid]",
              created_at: "2026-12-30 01:05:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: null,
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:mfm-center");
  expect(app.texts("id:mfm-center").join("")).toContain("Centered line");
  const outer = app.layout("id:mfm-center")!;
  const inner = app.layout("id:mfm-center-text")!;
  expect(outer).not.toBeNull();
  expect(inner).not.toBeNull();
  expect(inner.x).toBeGreaterThan(outer.x);

  await app.waitFor("id:mfm-clickable-ping");
  expect(app.accessibility("id:mfm-clickable-ping")?.role).toBe("button");
  await app.press("id:mfm-clickable-ping");
  expect(app.host.posts()).toContainEqual({
    name: "mfm.click",
    data: { event: "ping" },
  });

  await app.waitFor("id:mfm-unixtime");
  expect(app.count("id:mfm-unixtime")).toBe(1);
  const label = app.texts("id:mfm-unixtime-label")[0] ?? "";
  expect(label.length).toBeGreaterThan(10);
  expect(label).not.toBe("1970-01-01 00:00");
  expect(app.viewStyle("id:mfm-unixtime")?.borderWidths).toEqual([1, 1, 1, 1]);
  const accessible = app.accessibility("id:mfm-unixtime");
  expect(accessible?.role).toBe("timer");
  expect(accessible?.label).toBe(label);
  expect(accessible?.description).toBe("1970-01-01T00:00:00.000Z");
  expect(app.texts().some((text) => text.includes("invalid"))).toBe(true);
});

test("embeds channel links from shared data and navigates inside the app without Summaly", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const c2Target = {
    id: "tgt",
    user_id: "u1",
    channel_id: "c2",
    content: "**target body** text",
    card: null,
    components: null,
    app_blocks: null,
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: null,
    ciphertext: null,
    epoch: null,
    revision: 1,
    forwarded_message_ids: [],
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "src",
    user_id: "u2",
    channel_id: "c1",
    content:
      "Channel https://zoo.test/channels/c2 and message https://zoo.test/channels/c2?message=tgt and [label](https://zoo.test/channels/c2?message=tgt)",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  let summalyRequests = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": () => {
        summalyRequests += 1;
        return { status: 200, headers: { "content-type": "text/plain" }, body: "" };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        const channelId = url.searchParams.get("channel_id");
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          const row = id === "tgt" ? c2Target : null;
          return shapeResponse(row ? [insert(id, row)] : []);
        }
        if (
          url.searchParams.get("log") === "changes_only" &&
          !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")
        ) {
          return shapeResponse([]);
        }
        if (channelId === "c1") return shapeResponse([insert("src", source)]);
        if (channelId === "c2") return shapeResponse([insert("tgt", c2Target)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-channel");
  await app.waitFor("id:channel-link-card-c2-tgt");
  expect(app.shows("text:Alice: #random")).toBe(true);
  expect(app.shows("text:label")).toBe(true);
  expect(app.shows("text:target body text")).toBe(true);
  expect(summalyRequests).toBe(0);
  const subsetRequests = app
    .requests()
    .filter(
      (request) =>
        request.url.includes("/api/shapes/messages") &&
        request.url.includes("subset__where=id+%3D+%241"),
    );
  expect(subsetRequests.length).toBe(1);

  // 本文中の URL を置き換えた短い表示からも、同じアプリ内で移動する。
  await app.press("text:Alice: #random");
  await app.waitFor("id:message-tgt");
  await app.press("text:‹");
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-tgt");
  await app.press("id:channel-link-card-c2-tgt");
  await app.waitFor("id:message-tgt");
  expect(app.shows("id:message-highlight-tgt")).toBe(true);
  expect(
    app
      .requests()
      .some(
        (request) =>
          request.url.includes("/api/shapes/messages") &&
          request.url.includes("channel_id=c2") &&
          !request.url.includes("subset__where=id+%3D+%241"),
      ),
  ).toBe(true);
});

test("renders channel link states, unavailable destinations, encrypted and app message cards", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const base = {
    user_id: "u2",
    channel_id: "c2",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const encryptedTarget = {
    ...base,
    id: "sec",
    channel_id: "c3",
    content: "secret plaintext",
    ciphertext: { ciphertext: "abc" },
    display_data: null,
  };
  const appTarget = {
    ...base,
    id: "app",
    content: "",
    components: JSON.stringify({ flags: 32768, components: [{ type: 1 }] }),
  };
  const attachmentTarget = {
    ...base,
    id: "att",
    content: "",
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
      attachments: [{ id: "a1", file_name: "file.txt" }],
    },
  };
  const forwardedTarget = {
    ...base,
    id: "fwd",
    content: "",
    forwarded_message_ids: ["origin"],
  };
  const sources = [
    {
      ...base,
      id: "s-enc",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c3?message=sec",
    },
    {
      ...base,
      id: "s-app",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=app",
    },
    {
      ...base,
      id: "s-att",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=att",
    },
    {
      ...base,
      id: "s-fwd",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=fwd",
    },
    {
      ...base,
      id: "s-missing",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/c2?message=missing",
    },
    {
      ...base,
      id: "s-ghost",
      user_id: "u1",
      channel_id: "c1",
      content: "See https://zoo.test/channels/ghost",
    },
  ];
  const targetById: Record<string, unknown> = {
    sec: encryptedTarget,
    app: appTarget,
    att: attachmentTarget,
    fwd: forwardedTarget,
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          const row = targetById[id];
          return shapeResponse(row ? [insert(id, row as Record<string, unknown>)] : []);
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse(sources.map((row) => insert(row.id, row)));
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:This message is encrypted");
  await app.waitFor("text:App message");
  await app.waitFor("text:1 attachment");
  await app.waitFor("text:Forwarded a message");
  await app.waitFor("text:Message not found");
  await app.waitFor("text:Unable to display this channel");
  // 暗号化チャンネルの平文を、カードの本文として出さない。
  expect(app.shows("text:secret plaintext")).toBe(false);
  // 見られないチャンネルの名前を出さない。
  expect(app.shows("text:ghost")).toBe(false);
  // 行き先がないカードは押せる要素にしない（存在・削除・権限の理由を区別せず案内だけを出す）。
  expect(app.shows("id:channel-link-card-c2-missing")).toBe(true);
  expect(app.shows("text:random message")).toBe(false);
});

test("opens channel link threads and replies in the active channel without extra message requests", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const base = {
    user_id: "u2",
    channel_id: "c1",
    created_at: "2026-12-30 01:02:03.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const rows = [
    {
      ...base,
      id: "thread-src",
      content: "Open https://zoo.test/channels/c1?thread=m1 and reply https://zoo.test/channels/c1?message=r1",
    },
    { ...base, id: "m1", content: "thread root" },
    { ...base, id: "r1", content: "thread reply", parent_id: "m1" },
  ];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("channel_id") === "c1" && (!url.searchParams.has("subset__where") || (url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL"))) {
          return shapeResponse(rows.map((row) => insert(row.id, row)));
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c1-m1");
  await app.waitFor("id:channel-link-card-c1-r1");
  await app.press("id:channel-link-card-c1-m1");
  await app.waitFor("id:message-m1-thread");
  await app.waitFor("text:thread reply");
  expect(app.shows("id:thread-list")).toBe(true);
  expect(
    app.requests().some((request) => request.url.includes("subset__where=id+%3D+%241")),
  ).toBe(false);
  await app.press("text:Close");
  await app.waitFor("id:channel-link-card-c1-r1");
  await app.press("id:channel-link-card-c1-r1");
  await app.waitFor("id:message-r1-thread");
  await app.waitFor("text:thread reply");
  expect(
    app.requests().some((request) => request.url.includes("subset__where=id+%3D+%241")),
  ).toBe(false);
});

test("channel note links are excluded from cards and Summaly", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const summalyUrls: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://summaly.test/url",
      },
      "GET https://summaly.test/url*": (request: StubRequest) => {
        const url = new URL(request.url);
        summalyUrls.push(url.searchParams.get("url") ?? "");
        return {
          status: 200,
          body: { title: "Example", description: "", sitename: "Example", thumbnail: null },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("note-link", {
              id: "note-link",
              user_id: "u2",
              channel_id: "c1",
              content:
                "Note https://zoo.test/channels/c2?notes=active and web https://example.com/article and own https://zoo.test/api/health",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Example");
  expect(app.shows("id:channel-link-card-c2-channel")).toBe(false);
  expect(summalyUrls).toEqual(["https://example.com/article"]);
});

test("shows link loading timeout and recovers when the linked message arrives", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    clock: {},
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          return {
            status: 200,
            headers: {
              "content-type": "application/json",
              "electric-handle": "handle-1",
              "electric-offset": "0_0",
            },
            body: shapeResponse([
              insert("slow", {
                id: "slow",
                user_id: "u1",
                channel_id: "c2",
                content: "arrived later",
                created_at: "2026-12-30 01:04:00.000",
                updated_at: null,
                deleted_at: null,
                parent_id: null,
                display_data: {
                  author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
                },
              }),
            ]).body,
            delay: 15_000,
          };
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("slow-src", {
              id: "slow-src",
              user_id: "u2",
              channel_id: "c1",
              content: "Slow https://zoo.test/channels/c2?message=slow",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-slow");
  expect(app.shows("text:Couldn't load the linked item")).toBe(false);
  await app.clock!.runFor(10_000);
  await app.waitFor("text:Couldn't load the linked item");
  await app.clock!.runFor(6_000);
  await app.waitFor("text:arrived later");
});

test("a permanent link fetch error is shown without waiting for the timeout", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let subsetRequests = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          subsetRequests += 1;
          return { status: 403, body: { error: "not allowed" } };
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c1") {
          return shapeResponse([
            insert("denied-src", {
              id: "denied-src",
              user_id: "u2",
              channel_id: "c1",
              content: "Denied https://zoo.test/channels/c2?message=denied",
              created_at: "2026-12-30 01:05:00.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
              },
            }),
          ]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Couldn't load the linked item");
  expect(subsetRequests).toBe(1);
});

test("opens a channel link card from Home in the channels pane", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const target = {
    id: "home-target",
    user_id: "u1",
    channel_id: "c2",
    content: "from home link",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            {
              id: "p-link",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content: "Open https://zoo.test/channels/c2?message=home-target",
              created_at: "2026-12-30 01:00:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
            },
          ],
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "home-target" ? [insert(id, target)] : []);
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (url.searchParams.get("channel_id") === "c2") {
          return shapeResponse([insert("home-target", target)]);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:channel-link-card-c2-home-target");
  await app.press("id:channel-link-card-c2-home-target");
  await app.waitFor("id:message-home-target");
  expect(app.shows("id:channel-link-card-c2-home-target")).toBe(false);
});

test("shows a valid BlurHash on sensitive image covers and falls back for invalid metadata", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const blurhash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
  const base = {
    user_id: "u2",
    channel_id: "c1",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const message = (id: string, attachment: Record<string, unknown>) => ({
    ...base,
    id,
    content: "",
    display_data: {
      ...base.display_data,
      attachments: [attachment],
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([
            insert(
              "m-blur",
              message("m-blur", {
                id: "att-blur",
                file_name: "blurred.png",
                file_size: 100,
                content_type: "image/png",
                width: 640,
                height: 480,
                blurhash,
                is_sensitive: true,
              }),
            ),
            insert(
              "m-bad",
              message("m-bad", {
                id: "att-bad",
                file_name: "fallback.png",
                file_size: 100,
                content_type: "image/png",
                width: 400,
                height: 400,
                blurhash: "hash",
                is_sensitive: true,
              }),
            ),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            {
              id: "p-blur",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content: "with a hidden photo",
              created_at: "2026-12-30 01:10:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
              media: [
                {
                  url: "/api/home/images/p-blur-1",
                  name: "blurred.png",
                  media_type: "image/png",
                  width: 640,
                  height: 480,
                  blurhash,
                  is_sensitive: true,
                  description: "hidden photo",
                },
              ],
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:attachment-blurhash-att-blur");
  expect(app.shows("id:attachment-blurhash-att-bad")).toBe(false);
  expect(app.shows("id:attachment-image-att-blur")).toBe(false);
  await app.press("id:message-m-blur >> id:sensitive-cover");
  await app.waitFor("id:attachment-image-att-blur");
  expect(app.shows("id:attachment-blurhash-att-blur")).toBe(false);
  await app.press("id:message-m-blur >> id:sensitive-hide");
  await app.waitFor("id:attachment-blurhash-att-blur");

  await app.press("label:Home");
  await app.waitFor("id:home-blurhash-p-blur-0");
  expect(app.shows("id:home-image-view-p-blur-0")).toBe(false);
  await app.press("id:home-sensitive-cover-p-blur-0");
  await app.waitFor("id:home-image-view-p-blur-0");
  await app.press("id:home-sensitive-hide-p-blur-0");
  await app.waitFor("id:home-blurhash-p-blur-0");
});

test("updates and deletes a hidden-channel link card from its changes-only subscription", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const targetRow = {
    id: "live-target",
    user_id: "u1",
    channel_id: "c2",
    content: "**first** version",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "live-source",
    user_id: "u2",
    channel_id: "c1",
    content: "Watch https://zoo.test/channels/c2?message=live-target",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const waiters: ((response: Record<string, unknown>) => void)[] = [];
  const queued: unknown[][] = [];
  const deliverLive = (changes: unknown[]) => {
    const response = shapeResponse(changes);
    const waiter = waiters.shift();
    if (waiter) waiter(response);
    else queued.push(changes);
  };
  const liveResponse = () => {
    const changes = queued.shift();
    if (changes) return shapeResponse(changes);
    return new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        const channelId = url.searchParams.get("channel_id");
        if (channelId === "c2" && url.searchParams.get("live") === "true") {
          return liveResponse();
        }
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "live-target" ? [insert("key-live", targetRow)] : []);
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (channelId === "c1") return shapeResponse([insert("live-source", source)]);
        if (channelId === "c2") return shapeResponse([insert("live-target", targetRow)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c2-live-target");
  await app.waitFor("text:first version");

  deliverLive([
    {
      headers: { operation: "update" },
      key: "key-live",
      value: {
        content: "**second** version",
        updated_at: "2026-12-30 01:06:00.000",
        revision: 2,
      },
    },
  ]);
  await app.waitFor("text:second version");
  expect(app.shows("text:first version")).toBe(false);

  deliverLive([{ headers: { operation: "delete" }, key: "key-live" }]);
  await app.waitFor("text:Message not found");
  expect(app.shows("text:second version")).toBe(false);
  expect(
    app
      .requests()
      .filter(
        (request) =>
          request.url.includes("/api/shapes/messages") &&
          request.url.includes("channel_id=c2") &&
          request.url.includes("log=changes_only") &&
          !request.url.includes("subset__where") &&
          !request.url.includes("live=true"),
      ).length,
  ).toBe(1);
});

test("a fatal hidden-channel subscription error hides the cached link card", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const targetRow = {
    id: "fatal-target",
    user_id: "u1",
    channel_id: "c2",
    content: "shown before error",
    created_at: "2026-12-30 01:04:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null },
    },
  };
  const source = {
    id: "fatal-source",
    user_id: "u2",
    channel_id: "c1",
    content: "Watch https://zoo.test/channels/c2?message=fatal-target",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: {
      author: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
  };
  const waiters: ((response: { status: number; body: unknown }) => void)[] = [];
  const queued: { status: number; body: unknown }[] = [];
  const deliverLive = (response: { status: number; body: unknown }) => {
    const waiter = waiters.shift();
    if (waiter) waiter(response);
    else queued.push(response);
  };
  const liveResponse = () => {
    const response = queued.shift();
    if (response) return response;
    return new Promise<{ status: number; body: unknown }>((resolve) => waiters.push(resolve));
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        const channelId = url.searchParams.get("channel_id");
        if (channelId === "c2" && url.searchParams.get("live") === "true") {
          return liveResponse();
        }
        if (url.searchParams.has("subset__where") && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "fatal-target" ? [insert("key-fatal", targetRow)] : []);
        }
        if (url.searchParams.get("log") === "changes_only" && !(url.searchParams.get("subset__where") ?? "").includes("deleted_at IS NULL")) return shapeResponse([]);
        if (channelId === "c1") return shapeResponse([insert("fatal-source", source)]);
        if (channelId === "c2") return shapeResponse([insert("fatal-target", targetRow)]);
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:shown before error");
  deliverLive({ status: 403, body: { error: "not allowed" } });
  await app.waitFor("text:Couldn't load the linked item");
  expect(app.shows("text:shown before error")).toBe(false);
  expect(app.shows("id:channel-link-card-c2-fatal-target")).toBe(true);
});

test("fetches out-of-range linked messages in the active channel by id and distinguishes missing ones", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const author = {
    id: "u2",
    user_name: "bob",
    display_name: "Bob",
    avatar_url: null,
  };
  const source = {
    id: "in-range",
    user_id: "u2",
    channel_id: "c1",
    content:
      "Old https://zoo.test/channels/c1?message=old-msg and missing https://zoo.test/channels/c1?message=gone-msg",
    created_at: "2026-12-30 01:05:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: { author },
  };
  const oldTarget = {
    id: "old-msg",
    user_id: "u2",
    channel_id: "c1",
    content: "out of range target",
    created_at: "2026-12-20 01:00:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: { author },
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/shapes/messages") return channelShape(request);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.searchParams.get("channel_id") !== "c1") return shapeResponse([]);
        const where = url.searchParams.get("subset__where") ?? "";
        if (where.includes("deleted_at IS NULL")) {
          return shapeResponse([insert("in-range", source)]);
        }
        if (where === "id = $1") {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === "old-msg" ? [insert("old-msg", oldTarget)] : []);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-link-card-c1-old-msg");
  await app.waitFor("text:out of range target");
  await app.waitFor("text:Message not found");
  expect(app.shows("id:channel-link-card-c1-gone-msg")).toBe(true);
  expect(app.shows("id:message-old-msg")).toBe(false);
  const requests = app.requests().map((request) => new URL(request.url));
  const idLookups = requests.filter(
    (url) =>
      url.pathname === "/api/shapes/messages" &&
      url.searchParams.get("channel_id") === "c1" &&
      url.searchParams.get("subset__where") === "id = $1",
  );
  expect(
    idLookups
      .map((url) => JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"])
      .sort(),
  ).toEqual(["gone-msg", "old-msg"]);
  expect(
    requests.filter(
      (url) =>
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("live") === "true",
    ).length,
  ).toBe(1);

  // 範囲外の親投稿のカードを押すと、その行を一覧に表示して移動・強調する。
  await app.press("id:channel-link-card-c1-old-msg");
  await app.waitFor("id:message-old-msg");
  await app.waitFor("id:message-highlight-old-msg");
});
