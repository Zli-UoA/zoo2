import { expect, open, test } from "nsh/test";
import {
  type StubRequest,
  baseRoutes,
  channelShape,
  expectConfirmDialog,
  insert,
  routesWithoutPostMessages,
  shapeResponse,
} from "./harness";

test("opens a thread, shows replies and sends a reply with parent_id", async () => {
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
  expect(app.shows("text:thread reply")).toBe(false);
  expect(app.shows("text:Replies · 1")).toBe(true);
  await app.press("text:Replies · 1");
  await app.waitFor("text:thread reply");
  expect(app.shows("text:Thread")).toBe(true);

  await app.type("id:composer", "thread answer");
  await app.press("text:Send");
  await app.waitFor("text:thread answer");
  const post = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(post).toBeDefined();
  const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(body.parent_id).toBe("m1");
  expect(body.channel_id).toBe("c1");
  expect(body.content).toBe("thread answer");
  await app.waitFor("text:Sending…", { state: "gone" });

  await app.press("text:Close");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:thread reply")).toBe(false);
});

test("does not offer plaintext sending in an encrypted channel", async () => {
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
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");
  expect(app.count("id:composer")).toBe(0);
});

test("edits, deletes and reacts to messages", async () => {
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

  await app.press("id:message-m2 >> text:Edit");
  await app.waitFor("text:Editing message");
  expect(app.value("id:composer")).toBe("older message");
  await app.clear("id:composer");
  await app.type("id:composer", "edited message");
  await app.press("text:Save");
  await app.waitFor("text:edited message");
  const editRequest = app
    .requests()
    .find((request) => request.method === "PATCH");
  expect(editRequest).toBeDefined();
  expect(editRequest!.url).toContain("/api/messages/m2");
  expect(JSON.parse(editRequest!.body ?? "{}").content).toBe("edited message");
  await app.waitFor("text:Editing message", { state: "gone" });
  await app.waitFor("id:edited-m2");
  expect(app.shows("label:Edited")).toBe(true);

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-m1 >> text:👍");
  await app.waitFor("label:👍 1");
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(reactionPost).toBeDefined();
  expect(JSON.parse(reactionPost!.body ?? "{}").emoji).toBe("👍");
  expect(typeof JSON.parse(reactionPost!.body ?? "{}").id).toBe("string");

  await app.press("label:👍 1");
  await app.waitFor("label:👍 1", { state: "gone" });
  const reactionDelete = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" &&
        request.url.includes("/api/messages/m1/reactions?emoji="),
    );
  expect(reactionDelete).toBeDefined();

  const answerDeleteMessage = expectConfirmDialog(
    app,
    "Delete this message?",
    "Delete",
    "delete",
  );
  await app.press("id:message-m2 >> text:Delete");
  await answerDeleteMessage();
  await app.waitFor("id:message-m2", { state: "gone" });
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" && request.url.endsWith("/api/messages/m2"),
    );
  expect(deleteRequest).toBeDefined();
});

test("uploads an attachment and sends its id with the message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          body: {
            data: {
              attachment_id: "att-1",
              upload_url: "https://upload.test/att-1",
              storage_key: `attachments/c1/${String(body.file_name)}`,
            },
            txid: null,
          },
        };
      },
      "PUT https://upload.test/att-1": { status: 200, body: "" },
      "GET https://zoo.test/api/attachments/att-1/url": {
        status: 200,
        body: {
          data: {
            id: "att-1",
            download_url: "https://files.test/att-1",
            file_name: "photo.png",
            file_size: 4,
            content_type: "image/png",
          },
        },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");

  app.onPick(() => [
    { name: "photo.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) },
  ]);
  await app.press("label:Attach files");
  await app.waitFor("text:photo.png");
  const presign = app
    .requests()
    .find((request) => request.url.endsWith("/api/attachments/presign"));
  expect(presign).toBeDefined();
  const presignBody = JSON.parse(presign!.body ?? "{}") as Record<string, unknown>;
  expect(presignBody.channel_id).toBe("c1");
  expect(presignBody.file_name).toBe("photo.png");
  expect(presignBody.file_size).toBe(4);
  const upload = app
    .requests()
    .find((request) => request.method === "PUT" && request.url === "https://upload.test/att-1");
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("image/png");

  await app.press("text:Send");
  await app.waitUntil(() =>
    app.requests().some((request) =>
      request.method === "POST" && request.url.endsWith("/api/messages"),
    ),
  );
  const post = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(body.attachment_ids).toEqual(["att-1"]);
  expect(body.content).toBe("");
  await app.waitUntil(() =>
    app.requests().some((request) => request.url.endsWith("/api/attachments/att-1/url")),
  );
  await app.waitFor("text:Sending…", { state: "gone" });
});

test("renders MFM spans and opens links", async () => {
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
            insert("m1", {
              id: "m1",
              user_id: "u2",
              channel_id: "c1",
              content: "hello **bold** :smile: [site](https://example.com) $[jelly jump]",
              created_at: "2026-12-30 01:02:03.000",
              updated_at: null,
              deleted_at: null,
              parent_id: null,
              display_data: {
                author: {
                  id: "u2",
                  user_name: "bob",
                  display_name: "Bob",
                  avatar_url: null,
                },
              },
            }),
          ]);
        }
        return channelShape(request);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("hello bold 😄 site <https://example.com>")),
  );
  await app.waitFor("text:jump");
  expect(app.shows("id:mfm-effect-jelly")).toBe(true);
  expect(app.texts().some((text) => text.includes("bold"))).toBe(true);
  await app.press("text:site");
  expect(app.openedUrls()).toEqual(["https://example.com"]);
});

test("searches messages and opens the result's channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/search*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("type") === "files") {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "att-9",
                  kind: "file",
                  channel_id: "c1",
                  channel_name: "general",
                  is_dm: false,
                  message_id: "m1",
                  author: { display_name: "Bob", user_name: "bob" },
                  file_name: "notes.pdf",
                  snippet: "notes.pdf",
                  created_at: "2026-12-30 01:02:03.000",
                },
              ],
              next_cursor: null,
              searched_until: "2026-12",
            },
          };
        }
        return {
          status: 200,
          body: {
            items: [
              {
                id: "m1",
                kind: "message",
                channel_id: "c1",
                channel_name: "general",
                is_dm: false,
                author: { display_name: "Bob", user_name: "bob" },
                snippet: "hello from shape",
                created_at: "2026-12-30 01:02:03.000",
              },
            ],
            next_cursor: "cursor-2",
            searched_until: "2026-12",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Search");
  await app.waitFor("id:search-input");
  await app.type("id:search-input", "hello");
  await app.press("id:search-run");
  await app.waitFor("text:hello from shape");
  const searchRequest = app
    .requests()
    .find((request) => request.url.includes("/api/search?"));
  expect(searchRequest).toBeDefined();
  expect(new URL(searchRequest!.url).searchParams.get("q")).toBe("hello");
  expect(new URL(searchRequest!.url).searchParams.get("type")).toBe("all");
  expect(app.shows("text:Load more")).toBe(true);

  await app.press("text:Files");
  await app.waitFor("text:notes.pdf");
  const fileRequest = app
    .requests()
    .filter((request) => request.url.includes("/api/search?"))
    .at(-1);
  expect(new URL(fileRequest!.url).searchParams.get("type")).toBe("files");

  await app.press("text:notes.pdf");
  await app.waitFor("text:hello from shape");
  expect(app.shows("id:search-results")).toBe(false);
});

test("creates a channel and starts a direct message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "c-new",
              channel_name: body.channel_name,
              description: body.description,
              is_private: body.is_private,
            },
            txid: "50",
          },
        };
      },
      "POST https://zoo.test/api/dms": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        expect(body.encrypted).toBe(false);
        return {
          status: 201,
          body: {
            data: {
              id: "dm-new",
              channel_name: "dm:u1:u2",
              description: null,
              is_private: true,
              encrypted: false,
            },
            txid: "51",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.type("id:create-channel-name", "design");
  await app.type("id:create-channel-description", "Design team");
  await app.press("text:Private channel");
  await app.press("id:create-channel-submit");
  await app.waitFor("text:design");
  const channelRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/channels"));
  expect(channelRequest).toBeDefined();
  expect(JSON.parse(channelRequest!.body ?? "{}")).toEqual({
    channel_name: "design",
    description: "Design team",
    is_private: true,
  });

  await app.press("label:Back");
  await app.waitFor("text:design");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.press("text:Direct message");
  await app.press("id:dm-user-u2");
  await app.press("id:create-dm-submit");
  await app.waitFor("text:Bob");
  const dmRequest = app.requests().find((request) => request.url.endsWith("/api/dms"));
  expect(dmRequest).toBeDefined();
  expect(JSON.parse(dmRequest!.body ?? "{}")).toEqual({
    target_user_ids: ["u2"],
    encrypted: false,
  });
});

test("creates an encrypted channel and an encrypted direct message", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "c-vault",
              channel_name: body.channel_name,
              description: body.description,
              is_private: body.is_private,
              encrypted: body.encrypted === true,
              membership_epoch: "1",
            },
            txid: "52",
          },
        };
      },
      "POST https://zoo.test/api/dms": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 201,
          body: {
            data: {
              id: "dm-secret",
              channel_name: "edm:u1:u2",
              description: null,
              is_private: true,
              encrypted: body.encrypted === true,
              membership_epoch: "1",
            },
            txid: "53",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.type("id:create-channel-name", "vault");
  await app.press("text:Private channel");
  await app.press("id:create-channel-encrypted");
  await app.press("id:create-channel-submit");
  await app.waitFor("text:vault");
  const channelRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/channels"));
  expect(channelRequest).toBeDefined();
  expect(JSON.parse(channelRequest!.body ?? "{}")).toEqual({
    channel_name: "vault",
    description: null,
    is_private: true,
    encrypted: true,
  });

  await app.press("label:Back");
  await app.waitFor("text:general");
  await app.press("label:New channel or DM");
  await app.waitFor("text:New conversation");
  await app.press("text:Direct message");
  await app.press("id:dm-user-u2");
  await app.press("id:create-dm-encrypted");
  const answerEncryptDm = expectConfirmDialog(
    app,
    "Encrypt this DM?",
    "Encrypt",
    "encrypt",
  );
  await app.press("id:create-dm-submit");
  await answerEncryptDm();
  await app.waitFor("text:Bob");
  const dmRequest = app.requests().find((request) => request.url.endsWith("/api/dms"));
  expect(dmRequest).toBeDefined();
  expect(JSON.parse(dmRequest!.body ?? "{}")).toEqual({
    target_user_ids: ["u2"],
    encrypted: true,
  });
});

test("pins and unpins a channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let pinned = false;
  let version = 1;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channel-pins": () => ({
        status: 200,
        body: {
          pins: pinned ? [{ channel_id: "c1", position: 0 }] : [],
          version,
        },
      }),
      "POST https://zoo.test/api/channel-pins": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          channel_id: "c1",
          expected_version: 1,
        });
        pinned = true;
        version = 2;
        return { status: 200, body: { data: { version: 2 }, txid: "60" } };
      },
      "DELETE https://zoo.test/api/channel-pins/*": (request: StubRequest) => {
        expect(request.url).toContain("/api/channel-pins/c1?expected_version=2");
        pinned = false;
        version = 3;
        return { status: 200, body: { data: { version: 3 }, txid: "61" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.press("text:Pin");
  await app.waitFor("text:Unpin");
  expect(pinned).toBe(true);
  await app.press("text:Unpin");
  await app.waitFor("text:Pin");
  expect(pinned).toBe(false);
});

test("changes the notification level for a channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patches: Record<string, unknown>[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/channel_notification_settings": () =>
        shapeResponse([
          insert("u1:c1", {
            user_id: "u1",
            channel_id: "c1",
            notification_level: "mentions",
          }),
        ]),
      "PATCH https://zoo.test/api/channels/c1/notification-settings": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patches.push(body);
        if (body.level === "mute") {
          return { status: 500, body: { error: "cannot change" } };
        }
        return {
          status: 200,
          body: { data: { level: body.level }, txid: "70" },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("id:channel-notify >> text:Mentions")).toBe(true);

  await app.press("id:channel-notify");
  await app.waitFor("text:Channel notification settings");
  await app.waitFor("text:Account · general");
  await app.press("text:All messages");
  await app.waitFor("id:channel-notify >> text:All");
  expect(patches).toEqual([{ level: "all" }]);

  await app.press("text:Mute");
  await app.waitFor("text:Could not update the notification setting. cannot change");
  expect(patches).toEqual([{ level: "all" }, { level: "mute" }]);
  expect(app.shows("id:channel-notify >> text:All")).toBe(true);
  await app.press("text:Close");
  await app.waitFor("text:Channel notification settings", { state: "gone" });
});

test("keeps parent posts when recent channel messages are replies and loads the thread separately", async () => {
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
  const root = {
    id: "root-1",
    user_id: "u2",
    channel_id: "c1",
    content: "older parent post",
    created_at: "2026-12-30 00:00:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: { author, reply_count: 3 },
  };
  const replies = [1, 2, 3].map((index) => ({
    id: `reply-${index}`,
    user_id: "u2",
    channel_id: "c1",
    content: `thread reply ${index}`,
    created_at: `2026-12-30 01:0${index}:00.000`,
    updated_at: null,
    deleted_at: null,
    parent_id: "root-1",
    display_data: { author },
  }));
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
        if (where.includes("parent_id IS NULL")) {
          return shapeResponse([insert("root-1", root)]);
        }
        if (where === "parent_id = $1") {
          return shapeResponse(replies.map((row) => insert(row.id, row)));
        }
        if (where === "id = $1") {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          const row = id === root.id ? root : replies.find((reply) => reply.id === id);
          return shapeResponse(row ? [insert(row.id, row)] : []);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:older parent post");
  expect(app.shows("text:thread reply 1")).toBe(false);
  expect(app.shows("text:Replies · 3")).toBe(true);
  await app.press("text:Replies · 3");
  await app.waitFor("text:thread reply 1");
  await app.waitFor("text:thread reply 3");
  const requests = app.requests().map((request) => new URL(request.url));
  const mainSnapshot = requests.find(
    (url) =>
      url.pathname === "/api/shapes/messages" &&
      url.searchParams.get("channel_id") === "c1" &&
      url.searchParams.has("subset__limit"),
  );
  expect(mainSnapshot?.searchParams.get("subset__where")).toBe(
    "deleted_at IS NULL AND parent_id IS NULL",
  );
  const threadSnapshot = requests.find(
    (url) =>
      url.pathname === "/api/shapes/messages" &&
      url.searchParams.get("subset__where") === "parent_id = $1",
  );
  expect(threadSnapshot).toBeDefined();
  expect(JSON.parse(threadSnapshot!.searchParams.get("subset__params") ?? "{}")["1"]).toBe(
    "root-1",
  );
  await app.press("text:Close");
  await app.waitFor("text:older parent post");
});

test("removes a held reply when the thread subset reports it deleted", async () => {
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
  const root = {
    id: "root-1",
    user_id: "u2",
    channel_id: "c1",
    content: "thread parent",
    created_at: "2026-12-30 00:00:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    display_data: { author, reply_count: 2 },
  };
  const replies = [1, 2].map((index) => ({
    id: `reply-${index}`,
    user_id: "u2",
    channel_id: "c1",
    content: `held reply ${index}`,
    created_at: `2026-12-30 01:0${index}:00.000`,
    updated_at: null,
    deleted_at: null,
    parent_id: "root-1",
    display_data: { author },
  }));
  let replyDeleted = false;
  let threadLoads = 0;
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
        if (where.includes("parent_id IS NULL")) {
          return shapeResponse([insert("root-1", root)]);
        }
        if (where === "parent_id = $1") {
          threadLoads += 1;
          return shapeResponse(
            replies.map((row) =>
              insert(
                row.id,
                replyDeleted && row.id === "reply-1"
                  ? { ...row, deleted_at: "2026-12-30 02:00:00.000" }
                  : row,
              ),
            ),
          );
        }
        if (where === "id = $1") {
          const id = JSON.parse(url.searchParams.get("subset__params") ?? "{}")["1"];
          return shapeResponse(id === root.id ? [insert(root.id, root)] : []);
        }
        return shapeResponse([]);
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:thread parent");
  await app.press("text:Replies · 2");
  await app.waitFor("text:held reply 1");
  await app.waitFor("text:held reply 2");
  await app.press("text:Close");
  await app.waitFor("text:thread parent");

  replyDeleted = true;
  await app.press("text:Replies · 2");
  await app.waitUntil(() => threadLoads >= 2);
  await app.wait(80);
  expect(app.shows("text:held reply 1")).toBe(false);
  expect(app.shows("text:held reply 2")).toBe(true);
});

test("stops uploading remaining picked files after switching accounts", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let presignCount = 0;
  const presignedNames: string[] = [];
  let putStarted = false;
  let releasePut: (() => void) | null = null;
  const putGate = new Promise<{ status: number; body: string }>((resolve) => {
    releasePut = () => resolve({ status: 200, body: "" });
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        if (request.headers["x-dev-user"] === "u2") {
          return { body: { id: "u2", user_name: "bob", display_name: "Bob" } };
        }
        return { body: { id: "u1", user_name: "alice", display_name: "Alice" } };
      },
      "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        presignCount += 1;
        presignedNames.push(String(body.file_name));
        return {
          status: 200,
          body: {
            data: {
              attachment_id: `att-${presignCount}`,
              upload_url: `https://upload.test/att-${presignCount}`,
              storage_key: `attachments/c1/${String(body.file_name)}`,
            },
            txid: null,
          },
        };
      },
      "PUT https://upload.test/att-1": () => {
        putStarted = true;
        return putGate;
      },
      "PUT https://upload.test/att-2": { status: 200, body: "" },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  app.onPick(() => [
    { name: "first.txt", type: "text/plain", data: new Uint8Array([1, 2, 3]) },
    { name: "second.txt", type: "text/plain", data: new Uint8Array([4, 5, 6]) },
  ]);
  await app.press("label:Attach files");
  await app.waitUntil(() => putStarted);
  await app.press("text:Settings");
  await app.waitFor("text:Sign out");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", "u2");
  await app.press("text:Sign in");
  await app.waitFor("text:general");
  releasePut!();
  await app.wait(300);
  expect(presignCount).toBe(1);
  expect(presignedNames).toEqual(["first.txt"]);
  expect(
    app
      .requests()
      .filter((request) => request.method === "PUT" && request.url.startsWith("https://upload.test/"))
      .length,
  ).toBe(1);
});

test("keeps channel and thread drafts separate on a wide layout", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    width: 1080,
    height: 800,
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.press("text:Replies · 1");
  await app.waitFor("text:thread reply");

  const channelInput = "id:conversation-composer >> id:composer";
  const threadInput = "id:thread-composer >> id:composer";
  await app.type(channelInput, "channel draft");
  await app.type(threadInput, "thread draft");
  expect(app.value(channelInput)).toBe("channel draft");
  expect(app.value(threadInput)).toBe("thread draft");

  await app.press("id:conversation-composer >> text:Send");
  await app.waitUntil(
    () =>
      app
        .requests()
        .filter(
          (request) =>
            request.method === "POST" && request.url.endsWith("/api/messages"),
        ).length === 1,
  );
  expect(app.value(channelInput)).toBe("");
  expect(app.value(threadInput)).toBe("thread draft");
  const channelPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    );
  const channelBody = JSON.parse(channelPost!.body ?? "{}") as Record<string, unknown>;
  expect(channelBody.content).toBe("channel draft");
  expect(channelBody.parent_id ?? null).toBe(null);

  await app.press("id:thread-composer >> text:Send");
  await app.waitUntil(
    () =>
      app
        .requests()
        .filter(
          (request) =>
            request.method === "POST" && request.url.endsWith("/api/messages"),
        ).length === 2,
  );
  expect(app.value(threadInput)).toBe("");
  const posts = app
    .requests()
    .filter(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    );
  const threadBody = JSON.parse(posts[1].body ?? "{}") as Record<string, unknown>;
  expect(threadBody.content).toBe("thread draft");
  expect(threadBody.parent_id).toBe("m1");
});

test("stops uploading attachments after switching channels on a wide layout", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let presignCount = 0;
  const presignedChannels: string[] = [];
  let putStarted = false;
  let releasePut: (() => void) | null = null;
  const putGate = new Promise<{ status: number; body: string }>((resolve) => {
    releasePut = () => resolve({ status: 200, body: "" });
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    width: 1080,
    height: 800,
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
            insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
        presignCount += 1;
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        presignedChannels.push(String(body.channel_id));
        return {
          status: 200,
          body: {
            data: {
              attachment_id: `att-${presignCount}`,
              upload_url: `https://upload.test/att-${presignCount}`,
              storage_key: `attachments/${String(body.channel_id)}/${String(body.file_name)}`,
            },
            txid: null,
          },
        };
      },
      "PUT https://upload.test/att-1": () => {
        putStarted = true;
        return putGate;
      },
      "PUT https://upload.test/att-2": { status: 200, body: "" },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  app.onPick(() => [
    { name: "first.txt", type: "text/plain", data: new Uint8Array([1, 2, 3]) },
    { name: "second.txt", type: "text/plain", data: new Uint8Array([4, 5, 6]) },
  ]);
  await app.press("id:conversation-composer >> label:Attach files");
  await app.waitUntil(() => putStarted);
  await app.press("text:random");
  await app.waitFor("text:random message");
  releasePut!();
  await app.wait(300);
  expect(presignCount).toBe(1);
  expect(presignedChannels).toEqual(["c1"]);
  expect(app.shows("text:first.txt")).toBe(false);
  expect(app.shows("text:second.txt")).toBe(false);
  expect(
    app
      .requests()
      .filter(
        (request) =>
          request.method === "PUT" && request.url.startsWith("https://upload.test/"),
      ).length,
  ).toBe(1);
});

test("does not restore a removed attachment after switching channels", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let postCount = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    width: 1080,
    height: 800,
    storage: { "zoo.nsh.auth": auth },
    network: routesWithoutPostMessages({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
            insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          body: {
            data: {
              attachment_id: "att-removed",
              upload_url: "https://upload.test/att-removed",
              storage_key: `attachments/c1/${String(body.file_name)}`,
            },
            txid: null,
          },
        };
      },
      "PUT https://upload.test/att-removed": { status: 200, body: "" },
      "POST https://zoo.test/api/messages": () => {
        postCount += 1;
        return { status: 500, body: { error: "server exploded" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  app.onPick(() => [
    { name: "removed.txt", type: "text/plain", data: new Uint8Array([1, 2, 3]) },
  ]);
  await app.press("id:conversation-composer >> label:Attach files");
  await app.waitFor("text:removed.txt");
  await app.type("id:conversation-composer >> id:composer", "failed with file");
  await app.press("id:conversation-composer >> text:Send");
  await app.waitUntil(() => postCount === 1);
  await app.waitFor("text:server exploded");
  await app.waitUntil(
    () => app.value("id:conversation-composer >> id:composer") === "failed with file",
  );
  await app.waitFor("text:removed.txt");

  await app.press("id:conversation-composer >> label:Remove attachment");
  await app.waitFor("text:removed.txt", { state: "gone" });
  await app.press("text:random");
  await app.waitFor("text:random message");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:removed.txt")).toBe(false);
  expect(app.value("id:conversation-composer >> id:composer")).toBe("failed with file");

  await app.press("id:conversation-composer >> text:Send");
  await app.waitUntil(() => postCount === 2);
  const posts = app
    .requests()
    .filter(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    );
  const body = JSON.parse(posts[1].body ?? "{}") as Record<string, unknown>;
  expect(body.attachment_ids).toBeUndefined();
  expect(body.content).toBe("failed with file");
});
