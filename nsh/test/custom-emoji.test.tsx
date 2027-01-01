import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes } from "./harness";

test("manages custom emoji with image validation, permissions, and failures", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const initialEmoji = {
    name: "party",
    url: "/api/emoji-images/party-id",
    category: "Fun",
    aliases: ["celebrate"],
  };
  let emojis: { name: string; url: string; category: string; aliases: string[] }[] = [
    { ...initialEmoji },
  ];
  let failSaveStatus: number | null = null;
  let failDeleteStatus: number | null = null;
  let emojiSeq = 0;
  const uploadedBodies: Record<string, unknown>[] = [];
  const savedBodies: Record<string, unknown>[] = [];
  const deletedNames: string[] = [];
  const validPng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
  ]);
  const validPngBase64 = btoa(String.fromCharCode(...validPng));
  const authRoutes = baseRoutes({
    "GET https://zoo.test/api/emoji-service": {
      status: 200,
      body: { url: null },
    },
    "GET https://zoo.test/api/emojis": () => ({ status: 200, body: emojis }),
    "POST https://zoo.test/api/emojis/upload": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      uploadedBodies.push(body);
      emojiSeq += 1;
      const created = {
        name: String(body.name),
        url: `/api/emoji-images/upload-${emojiSeq}`,
        category: String(body.category ?? ""),
        aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
      };
      emojis = emojis.map((item) =>
        item.name === body.previous_name
          ? { ...item, ...created, aliases: created.aliases }
          : item,
      );
      if (!emojis.some((item) => item.name === created.name)) {
        emojis.push(created);
      }
      return { status: 200, body: created };
    },
    "POST https://zoo.test/api/emojis": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      savedBodies.push(body);
      if (failSaveStatus !== null) {
        return { status: failSaveStatus, body: { error: "emoji write failed" } };
      }
      const previous = String(body.previous_name ?? body.name);
      const updated = {
        name: String(body.name),
        url: String(body.url),
        category: String(body.category ?? ""),
        aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
      };
      emojis = emojis.map((item) =>
        item.name === previous ? { ...updated } : item,
      );
      return { status: 200, body: updated };
    },
    "DELETE https://zoo.test/api/emojis/*": (request: StubRequest) => {
      const name = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
      deletedNames.push(name);
      if (failDeleteStatus !== null) {
        return { status: failDeleteStatus, body: { error: "emoji delete failed" } };
      }
      emojis = emojis.filter((item) => item.name !== name);
      return { status: 200, body: { ok: true } };
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: authRoutes,
  });
  await app.waitFor("text:general");
  await app.press("label:Settings");
  await app.waitFor("id:settings-emojis");
  await app.press("id:settings-emojis");
  await app.waitFor("id:emoji-form");
  await app.waitFor("id:emoji-row-party");

  app.onPick(() => [
    { name: "bad.svg", type: "image/svg+xml", data: new Uint8Array([1, 2, 3]) },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:Choose a PNG, JPEG, GIF or WebP image up to 2 MiB.");

  app.onPick(() => [
    { name: "mismatch.png", type: "image/jpeg", data: validPng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:The image format doesn't match its type.");

  const hugePng = new Uint8Array(2 * 1024 * 1024 + 1);
  hugePng.set(validPng.subarray(0, 8));
  app.onPick(() => [
    { name: "huge.png", type: "image/png", data: hugePng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("text:The image must be 2 MiB or smaller.");

  app.onPick(() => [
    { name: "wave.png", type: "image/png", data: validPng },
  ]);
  await app.press("id:emoji-choose-image");
  await app.waitFor("id:emoji-selected-image");
  await app.waitFor("id:emoji-image-error", { state: "gone" });

  await app.type("id:emoji-form-name", "Bad Name!");
  await app.waitFor("id:emoji-name-error");
  expect(app.enabled("id:emoji-form-save")).toBe(false);
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "wave");
  await app.waitFor("id:emoji-name-error", { state: "gone" });

  await app.type("id:emoji-form-category", "x".repeat(101));
  await app.waitFor("id:emoji-category-error");
  await app.clear("id:emoji-form-category");
  await app.type("id:emoji-form-category", "Reactions");
  await app.waitFor("id:emoji-category-error", { state: "gone" });

  await app.type("id:emoji-form-aliases", "bad:alias");
  await app.waitFor("id:emoji-aliases-error");
  await app.clear("id:emoji-form-aliases");
  await app.type("id:emoji-form-aliases", "hi, hey");
  await app.waitFor("id:emoji-aliases-error", { state: "gone" });
  expect(app.enabled("id:emoji-form-save")).toBe(true);

  await app.press("id:emoji-form-save");
  await app.waitUntil(() => uploadedBodies.length === 1);
  expect(uploadedBodies[0]).toEqual({
    name: "wave",
    previous_name: null,
    category: "Reactions",
    aliases: ["hi", "hey"],
    content_type: "image/png",
    data: validPngBase64,
  });
  await app.waitFor("id:emoji-row-wave");
  expect(app.shows("text:Reactions · hi, hey")).toBe(true);

  await app.press("id:emoji-edit-party");
  await app.waitFor("id:emoji-row-party");
  expect(app.value("id:emoji-form-name")).toBe("party");
  expect(app.value("id:emoji-form-category")).toBe("Fun");
  expect(app.value("id:emoji-form-aliases")).toBe("celebrate");
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "party2");
  await app.clear("id:emoji-form-category");
  await app.type("id:emoji-form-category", "Favorites");
  await app.clear("id:emoji-form-aliases");
  await app.type("id:emoji-form-aliases", "celebrate, party2");
  await app.press("id:emoji-form-save");
  await app.waitUntil(() => savedBodies.length === 1);
  expect(savedBodies[0]).toEqual({
    name: "party2",
    previous_name: "party",
    category: "Favorites",
    aliases: ["celebrate", "party2"],
    url: "/api/emoji-images/party-id",
  });
  await app.waitFor("id:emoji-row-party2");
  await app.waitFor("id:emoji-row-party", { state: "gone" });

  await app.press("id:emoji-edit-party2");
  await app.clear("id:emoji-form-name");
  await app.type("id:emoji-form-name", "party3");
  failSaveStatus = 403;
  await app.press("id:emoji-form-save");
  await app.waitFor("text:You don't have permission to manage this emoji.");
  expect(app.value("id:emoji-form-name")).toBe("party3");
  failSaveStatus = 500;
  await app.press("id:emoji-form-save");
  await app.waitFor("text:Couldn't save this emoji. Check the name, category, aliases, and try again.");
  failSaveStatus = null;
  await app.press("id:emoji-form-save");
  await app.waitFor("id:emoji-row-party3");
  await app.waitFor("id:emoji-row-party2", { state: "gone" });

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete :wave:?");
    return "Delete";
  });
  failDeleteStatus = 503;
  await app.press("id:emoji-delete-wave");
  await app.waitFor("text:Custom emoji changes are paused right now. Try again later.");
  expect(app.shows("id:emoji-row-wave")).toBe(true);
  failDeleteStatus = null;
  await app.press("id:emoji-delete-wave");
  await app.waitFor("id:emoji-row-wave", { state: "gone" });
  expect(deletedNames).toEqual(["wave", "wave"]);
  expect(app.shows("id:emoji-row-party3")).toBe(true);

  await app.press("id:emoji-settings-close");
  await app.waitFor("id:emoji-form", { state: "gone" });
  await app.press("text:general");
  await app.waitFor("id:composer-emoji");
  await app.press("id:composer-emoji");
  await app.waitFor("id:emoji-pick-custom-party3");
  expect(app.shows("id:emoji-pick-custom-party3")).toBe(true);
});

test("links to the emoji service and syncs when the shared service is configured", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const syncBodies: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/emoji-service": {
        status: 200,
        body: { url: "https://emojis.example/manage" },
      },
      "POST https://zoo.test/api/emojis/sync": () => {
        syncBodies.push("");
        return { status: 200, body: { etag: "\"1\"" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Settings");
  await app.waitFor("id:settings-emojis");
  await app.press("id:settings-emojis");
  await app.waitFor("id:emoji-service-mode");
  await app.press("id:emoji-service-open");
  expect(app.openedUrls()).toEqual(["https://emojis.example/manage"]);
  await app.press("id:emoji-sync");
  await app.waitUntil(() => syncBodies.length === 1);
  expect(app.requests().some((request) => request.method === "POST" && request.url.endsWith("/api/emojis/sync"))).toBe(true);
});
