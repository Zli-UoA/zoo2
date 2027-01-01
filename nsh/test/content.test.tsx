import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes } from "./harness";

test("renders custom emoji images and server shortcodes in MFM", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emojis": {
        status: 200,
        body: [
          {
            name: "party",
            url: "/api/emoji-images/party.png",
            aliases: ["party_alt"],
            category: "",
            width: 2,
            height: 1,
          },
        ],
      },
      "GET https://zoo.test/api/emoji-shortcodes": {
        status: 200,
        body: { shortcodes: { smile: "😄" } },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:message-m-emoji");
  await app.waitFor("id:emoji-image-party_alt");
  await app.waitFor("id:emoji-image-embedded_hi");
  expect(app.shows("label::party_alt:")).toBe(true);
  expect(app.shows("id:emoji-image-missing")).toBe(false);
  expect(app.texts().some((text) => text.includes(":missing:"))).toBe(true);
  expect(app.texts().some((text) => text.includes("😄"))).toBe(true);
});

test("hides a sensitive image until tapped and can hide it again", async () => {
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
  await app.waitFor("id:message-m-sensitive");
  await app.waitFor("id:sensitive-cover");
  expect(app.shows("text:Sensitive image")).toBe(true);
  expect(app.shows("id:attachment-image-att-sensitive")).toBe(false);

  await app.press("id:sensitive-cover");
  await app.waitFor("id:attachment-image-att-sensitive");
  expect(app.shows("id:sensitive-cover")).toBe(false);
  await app.press("id:sensitive-hide");
  await app.waitFor("id:sensitive-cover");
  expect(app.shows("id:attachment-image-att-sensitive")).toBe(false);
});

test("translates a message when the Labs feature is enabled", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let calls = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/translate": (request: StubRequest) => {
        calls += 1;
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          message_id: "m1",
          target_lang: "en",
        });
        return {
          status: 200,
          body: {
            data: { translated_text: "Hello translated", target_lang: "en" },
            txid: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:Message translation");
  await app.press("id:labs-translation");
  await app.waitFor("id:labs-translation");
  expect(app.accessibility("id:labs-translation")?.checked).toBe("true");
  await app.press("text:Close");
  await app.waitFor("text:Message translation", { state: "gone" });
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("id:translate-m1");

  await app.press("id:translate-m1");
  await app.waitFor("text:Hello translated");
  await app.waitFor("text:Translated by PLaMo 3 Translate");
  expect(calls).toBe(1);
  expect(app.shows("text:Show original")).toBe(true);

  await app.press("id:translate-m1");
  await app.waitFor("id:translation-m1", { state: "gone" });
  expect(app.shows("text:Show translation")).toBe(true);
  await app.press("id:translate-m1");
  await app.waitFor("id:translation-m1");
  expect(calls).toBe(1);
});

test("translates a plaintext composer draft and restores it with undo", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const bodies: unknown[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.labs.translation": "true",
    },
    network: baseRoutes({
      "POST https://zoo.test/api/translate": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        bodies.push(body);
        const text = body.target_lang === "ja" ? "こんにちは" : "Hello draft";
        return {
          status: 200,
          body: {
            data: { translated_text: text, target_lang: body.target_lang },
            txid: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:composer");
  await app.waitFor("id:composer-translate");
  expect(app.enabled("id:composer-translate")).toBe(false);
  await app.type("id:composer", "draft text");
  expect(app.enabled("id:composer-translate")).toBe(true);

  await app.press("id:composer-translate");
  await app.waitFor("id:composer-translate-sheet");
  await app.press("id:composer-translate-option-en");
  await app.waitUntil(() => app.value("id:composer") === "Hello draft");
  expect(bodies[0]).toEqual({
    channel_id: "c1",
    text: "draft text",
    target_lang: "en",
  });
  await app.waitFor("id:composer-translate-undo");
  await app.press("id:composer-translate-undo");
  await app.waitUntil(() => app.value("id:composer") === "draft text");
  await app.waitFor("id:composer-translate-undo", { state: "gone" });

  await app.press("id:composer-translate");
  await app.waitFor("id:composer-translate-sheet");
  await app.press("id:composer-translate-option-ja-polite");
  await app.waitUntil(() => app.value("id:composer") === "こんにちは");
  expect(bodies[1]).toEqual({
    channel_id: "c1",
    text: "draft text",
    target_lang: "ja",
    form: "polite",
  });
});

test("inserts standard and custom emoji from the composer picker", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emojis": {
        status: 200,
        body: [
          {
            name: "party",
            url: "/api/emoji-images/party.png",
            aliases: [],
            category: "",
            width: 1,
            height: 1,
          },
        ],
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.type("id:composer", "hi");
  await app.press("id:composer-emoji");
  await app.waitFor("text:Choose emoji");
  await app.press("id:emoji-pick-custom-party");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hi:party:");
  await app.press("id:composer-emoji");
  await app.press("id:emoji-pick-😀");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hi:party:😀");
});

test("shows a link preview card through Summaly and the media proxy", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let summalyRequests = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/summaly-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://summaly.test/url",
      },
      "GET https://zoo.test/media-proxy-endpoint": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "https://media.test/proxy",
      },
      "GET https://summaly.test/url*": (request: StubRequest) => {
        summalyRequests += 1;
        const url = new URL(request.url);
        expect(url.searchParams.get("url")).toBe("https://example.com/article");
        expect(request.headers["authorization"]).toBeUndefined();
        return {
          status: 200,
          body: {
            title: "Example title",
            description: "Example description",
            sitename: "Example Site",
            thumbnail: "https://img.test/thumb.png",
            icon: "https://img.test/icon.png",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:Example title");
  await app.waitFor("text:Example description");
  expect(app.shows("text:Example Site")).toBe(true);
  expect(app.shows("id:link-preview-image")).toBe(true);
  expect(summalyRequests).toBe(1);
});

test("creates, reads, edits and deletes channel notes", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let notes = [
    {
      id: "n1",
      channel_id: "c1",
      title: "Runbook",
      content: "Body with **bold** $[clickable.ev=note Press]",
      position: 0,
      version: 1,
      created_user_id: "u1",
      created_at: "2026-12-30T01:00:00.000",
      updated_at: "2026-12-30T01:00:00.000",
      order_token: "tok",
    },
  ];
  let patchBody: Record<string, unknown> | null = null;
  let deleteBody: Record<string, unknown> | null = null;
  let createBody: Record<string, unknown> | null = null;
  const summary = (note: typeof notes[number]) => ({
    id: note.id,
    channel_id: note.channel_id,
    title: note.title,
    position: note.position,
    version: note.version,
    created_user_id: note.created_user_id,
    created_at: note.created_at,
    updated_at: note.updated_at,
    order_token: note.order_token,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: notes.map(summary), txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/notes/n1": () => ({
        status: 200,
        body: { data: notes[0], txid: null },
      }),
      "PATCH https://zoo.test/api/channels/c1/notes/n1": (request: StubRequest) => {
        patchBody = JSON.parse(request.body ?? "{}");
        notes[0] = {
          ...notes[0],
          title: String(patchBody!.title),
          content: String(patchBody!.content),
          version: 2,
        };
        return { status: 200, body: { data: notes[0], txid: "80" } };
      },
      "DELETE https://zoo.test/api/channels/c1/notes/n1": (request: StubRequest) => {
        deleteBody = JSON.parse(request.body ?? "{}");
        notes = [];
        return { status: 200, body: { data: { deleted: true }, txid: "81" } };
      },
      "POST https://zoo.test/api/channels/c1/notes": (request: StubRequest) => {
        createBody = JSON.parse(request.body ?? "{}");
        const note = {
          id: "n2",
          channel_id: "c1",
          title: String(createBody!.title),
          content: String(createBody!.content),
          position: 0,
          version: 1,
          created_user_id: "u1",
          created_at: "2026-12-30T02:00:00.000",
          updated_at: "2026-12-30T02:00:00.000",
          order_token: "tok2",
        };
        notes = [note];
        return { status: 201, body: { data: note, txid: "82" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.press("id:channel-notes");
  await app.waitFor("text:Runbook");
  await app.press("id:note-row-n1");
  await app.waitFor("id:note-edit");
  expect(app.texts().some((text) => text.includes("bold"))).toBe(true);
  expect(app.shows("id:mfm-clickable-note")).toBe(false);
  expect(app.texts().some((text) => text.includes("Press"))).toBe(true);

  await app.press("id:note-edit");
  await app.waitFor("id:note-title-input");
  await app.clear("id:note-title-input");
  await app.type("id:note-title-input", "Runbook updated");
  await app.clear("id:note-content-input");
  await app.type("id:note-content-input", "Updated body");
  await app.press("id:note-save");
  await app.waitFor("text:Updated body");
  expect(patchBody).toEqual({
    title: "Runbook updated",
    content: "Updated body",
    version: 1,
  });

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this note?");
    return "Delete";
  });
  await app.press("id:note-delete");
  await app.waitFor("text:No notes yet.");
  expect(deleteBody).toEqual({ version: 2, permanent: true });

  await app.press("id:note-new");
  await app.waitFor("id:note-title-input");
  await app.type("id:note-title-input", "Second note");
  await app.type("id:note-content-input", "Hello note body");
  await app.press("id:note-save");
  await app.waitFor("text:Hello note body");
  expect(createBody).toEqual({ title: "Second note", content: "Hello note body" });
});
