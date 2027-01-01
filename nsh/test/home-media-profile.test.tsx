import { expect, open, test } from "nsh/test";
import { e2eeStorageKeys } from "../src/e2ee";
import { encryptedAttachmentRoutes, encryptedAttachmentShapes, setupEncryptedAttachmentWorld } from "./encryptedAttachments";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("quotes a Home post, shows the quote card, and opens post detail with replies", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let quotePosted = false;
  let quoteBody: Record<string, unknown> | null = null;
  const rootPost = {
    id: "p1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "original post",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 1,
    reposts: 0,
    likes: 0,
  };
  const replyPost = {
    id: "p1-reply",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "thread reply",
    created_at: "2026-12-30 01:05:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    parent_id: "p1",
    tree_depth: 1,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/home/p1/thread") {
          return { status: 200, body: [rootPost, replyPost] };
        }
        const posts: Record<string, unknown>[] = [];
        if (quotePosted) {
          posts.push({
            id: "p-quote",
            user_id: "u1",
            user_name: "alice",
            display_name: "Alice",
            content: "my comment\n\nRE: <https://zoo.test/api/activitypub/notes/p1>",
            created_at: "2026-12-30 01:10:00.000",
            apub: true,
            visibility: "unlisted",
            remote: false,
            replies: 0,
            reposts: 0,
            likes: 0,
            quote: {
              uri: "https://zoo.test/api/activitypub/notes/p1",
              local: true,
              post: rootPost,
            },
          });
        }
        posts.push(rootPost);
        return { status: 200, body: posts };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        quoteBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        quotePosted = true;
        return { status: 201, body: { id: "p-quote" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:original post");
  await app.press("id:home-quote-p1");
  await app.waitFor("id:home-quote-preview");
  expect(app.shows("text:Quoting Bob")).toBe(true);
  await app.type("id:home-composer", "my comment");
  await app.press("id:home-post");
  await app.waitFor("text:my comment");
  await app.waitFor("id:home-quote-card-p-quote");
  expect(quoteBody).not.toBeNull();
  expect(quoteBody!.quote_post_id).toBe("p1");
  expect(quoteBody!.content).toBe("my comment");
  expect(app.shows("text:https://zoo.test/api/activitypub/notes/p1")).toBe(false);

  await app.press("id:home-quote-open-p-quote");
  await app.waitFor("id:home-detail-list");
  await app.waitFor("text:thread reply");
  expect(app.shows("text:original post")).toBe(true);
  await app.press("id:home-detail-back");
  await app.waitFor("text:my comment");
  expect(app.shows("id:home-detail-list")).toBe(false);
});

test("shows one Home link preview and excludes the quoted post URL", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const previewed: string[] = [];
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
              id: "p-preview",
              user_id: "u2",
              user_name: "bob",
              display_name: "Bob",
              content:
                "Read https://quoted.example/notes/1 then https://example.com/article and https://second.example/page",
              created_at: "2026-12-30 01:00:00.000",
              apub: true,
              visibility: "public",
              remote: false,
              replies: 0,
              reposts: 0,
              likes: 0,
              quote: {
                uri: "https://quoted.example/notes/1",
                local: false,
                post: null,
              },
            },
          ],
        };
      },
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
        const url = new URL(request.url);
        previewed.push(url.searchParams.get("url") ?? "");
        return {
          status: 200,
          body: {
            title: "Example title",
            description: "Example description",
            sitename: "Example Site",
            thumbnail: null,
            icon: null,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Example title");
  expect(previewed).toEqual(["https://example.com/article"]);
  expect(app.count("id:link-preview")).toBe(1);
  expect(app.shows("text:This quoted post is unavailable")).toBe(true);
});

test("attaches, describes and marks Home images sensitive and renders post images", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let uploadCount = 0;
  let postBody: Record<string, unknown> | null = null;
  let posted = false;
  const uploadBodies: Record<string, unknown>[] = [];
  const deletedImages: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return {
          status: 200,
          body: posted
            ? [
                {
                  id: "p-img",
                  user_id: "u1",
                  user_name: "alice",
                  display_name: "Alice",
                  content: "with photos",
                  created_at: "2026-12-30 01:10:00.000",
                  apub: true,
                  visibility: "unlisted",
                  remote: false,
                  replies: 0,
                  reposts: 0,
                  likes: 0,
                  media: [
                    {
                      url: "/api/home/images/home-img-1",
                      name: "a.png",
                      media_type: "image/png",
                      width: 640,
                      height: 480,
                      blurhash: "hash",
                      is_sensitive: true,
                      description: "first caption",
                    },
                  ],
                },
              ]
            : [],
        };
      },
      "POST https://zoo.test/api/home/images": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        uploadBodies.push(body);
        uploadCount += 1;
        return {
          status: 200,
          body: {
            id: `home-img-${uploadCount}`,
            width: 640,
            height: 480,
            blurhash: "hash",
          },
        };
      },
      "DELETE https://zoo.test/api/home/images/*": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/").pop() ?? "";
        deletedImages.push(id);
        return { status: 204, body: "" };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        postBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        posted = true;
        return { status: 201, body: { id: "p-img" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:No posts yet.");
  app.onPick(() => [
    { name: "a.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) },
    { name: "b.png", type: "image/png", data: new Uint8Array([5, 6, 7, 8]) },
  ]);
  await app.press("id:home-add-images");
  await app.waitFor("id:home-pending-image-img-2");
  expect(app.picks().some((pick) => pick.kind === "images")).toBe(true);
  expect(uploadBodies.length).toBe(2);
  expect(uploadBodies[0]).toEqual({
    name: "a.png",
    content_type: "image/png",
    data: "AQIDBA==",
  });

  await app.type("id:home-image-description-img-1", "first caption");
  await app.press("id:home-image-sensitive-img-1");
  await app.press("id:home-image-remove-img-2");
  await app.waitFor("id:home-pending-image-img-2", { state: "gone" });
  await app.waitUntil(() => deletedImages.includes("home-img-2"));

  await app.type("id:home-composer", "with photos");
  await app.press("id:home-post");
  await app.waitFor("text:with photos");
  expect(postBody).not.toBeNull();
  expect(postBody!.image_ids).toEqual(["home-img-1"]);
  expect(postBody!.image_descriptions).toEqual({ "home-img-1": "first caption" });
  expect(postBody!.sensitive_image_ids).toEqual(["home-img-1"]);
  await app.waitFor("id:home-image-p-img-0");
  expect(app.shows("id:home-sensitive-cover-p-img-0")).toBe(true);
  expect(app.shows("id:home-image-view-p-img-0")).toBe(false);
  await app.press("id:home-sensitive-cover-p-img-0");
  await app.waitFor("id:home-image-view-p-img-0");
  await app.waitFor("text:first caption");
});

test("plays plain video and audio inline and previews PDFs in the app", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const pdfRequests: string[] = [];
  const mediaMessage = insert("m-media", {
    id: "m-media",
    user_id: "u2",
    channel_id: "c1",
    content: "",
    created_at: "2026-12-30 01:05:00.000",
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
      attachments: [
        {
          id: "att-video",
          file_name: "clip.mp4",
          file_size: 100,
          content_type: "video/mp4",
        },
        {
          id: "att-audio",
          file_name: "voice.mp3",
          file_size: 100,
          content_type: "audio/mpeg",
        },
        {
          id: "att-pdf",
          file_name: "report.pdf",
          file_size: 8,
          content_type: "application/pdf",
        },
        {
          id: "att-big-pdf",
          file_name: "big.pdf",
          file_size: 12 * 1024 * 1024 + 1,
          content_type: "application/pdf",
        },
        {
          id: "att-secret-video",
          file_name: "secret.mp4",
          file_size: 100,
          content_type: "video/mp4",
          is_sensitive: true,
        },
      ],
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([mediaMessage]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://files.test/att-pdf": (request: StubRequest) => {
        pdfRequests.push(request.url);
        return {
          status: 200,
          headers: { "content-type": "application/pdf" },
          body: "%PDF-1.4\nbody",
        };
      },
      "GET https://files.test/att-big-pdf": (request: StubRequest) => {
        pdfRequests.push(request.url);
        return { status: 200, body: "%PDF-1.4\nbody" };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:message-m-media");

  await app.waitFor("id:attachment-video-att-video");
  expect(app.shows("id:attachment-video-att-video-video")).toBe(false);
  await app.press("id:attachment-video-att-video-play");
  await app.waitFor("id:attachment-video-att-video-video");
  expect(app.layout("id:attachment-video-att-video-video")).not.toBeNull();

  await app.waitFor("id:attachment-audio-att-audio");
  expect(app.audio().some((call) => call.command === "resume")).toBe(false);
  await app.press("id:attachment-audio-att-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some(
      (call) =>
        call.command === "resume" &&
        call.src === "https://files.test/att-audio",
    ),
  );
  await app.waitFor("label:Pause audio");
  await app.press("id:attachment-audio-att-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "pause"),
  );
  await app.waitFor("label:Play audio");

  await app.waitFor("id:sensitive-cover");
  await app.press("id:sensitive-cover");
  await app.waitFor("id:attachment-video-att-secret-video");
  expect(app.shows("id:attachment-video-att-secret-video-video")).toBe(false);
  await app.press("id:sensitive-hide");
  await app.waitFor("id:sensitive-cover");

  expect(pdfRequests).toEqual([]);
  await app.waitFor("id:attachment-pdf-preview-att-pdf");
  await app.press("id:attachment-pdf-preview-att-pdf");
  await app.waitFor("id:plain-pdf-webview");
  expect(pdfRequests).toEqual(["https://files.test/att-pdf"]);
  await app.press("id:plain-attachment-close");
  await app.waitFor("id:plain-pdf-webview", { state: "gone" });

  await app.press("id:attachment-pdf-preview-att-big-pdf");
  await app.waitFor("text:This attachment is too large to open.");
  expect(pdfRequests).toEqual(["https://files.test/att-pdf"]);
  await app.press("id:plain-attachment-close");
});

test("previews encrypted video, audio and PDF attachments after opening them", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const encryptAscii = (plaintext: Uint8Array) => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const candidate = world.b.encryptAttachment(plaintext);
      let ascii = true;
      for (const byte of candidate.ciphertext) {
        if (byte >= 128) {
          ascii = false;
          break;
        }
      }
      if (ascii) return candidate;
    }
    return null;
  };
  const plaintext = utf8.encode("media");
  const encrypted = encryptAscii(plaintext);
  expect(encrypted).not.toBeNull();
  const file = JSON.parse(encrypted!.file) as Record<string, unknown>;
  const videoId = "5c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e90";
  const audioId = "6c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e91";
  const pdfId = "7c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e92";
  const bigPdfId = "8c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e93";
  const info = (id: string, name: string, mimetype: string) => ({
    attachment_id: id,
    name,
    mimetype,
    size: plaintext.byteLength,
    file,
  });
  const encryptedMessage = JSON.parse(
    world.b.megolmEncrypt(
      world.channelId,
      JSON.stringify({
        message_id: "m-media-encrypted",
        parent_id: null,
        revision: 0,
        body: "media files",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
        attachments: [
          info(videoId, "clip.mp4", "video/mp4"),
          info(audioId, "voice.mp3", "audio/mpeg"),
          info(pdfId, "report.pdf", "application/pdf"),
          { ...info(bigPdfId, "big.pdf", "application/pdf"), size: 12 * 1024 * 1024 + 1 },
        ],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const serverAttachment = (id: string) => ({
    id,
    file_name: "encrypted.bin",
    content_type: "application/octet-stream",
    is_sensitive: false,
  });
  const rows = [
    {
      id: "m-media-encrypted",
      user_id: world.userB,
      channel_id: world.channelId,
      content: "",
      created_at: "2026-12-30 01:07:00.000",
      updated_at: null,
      deleted_at: null,
      parent_id: null,
      message_kind: "message",
      epoch: String(encryptedMessage.epoch),
      revision: 0,
      ciphertext: encryptedMessage.ciphertext,
      display_data: {
        author: {
          id: world.userB,
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
        },
        attachments: [
          serverAttachment(videoId),
          serverAttachment(audioId),
          serverAttachment(pdfId),
          serverAttachment(bigPdfId),
        ],
      },
    },
  ];
  const ciphertextBody = String.fromCharCode(...encrypted!.ciphertext);
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: world.a.stateJson(),
      [storageKeys.keyKey]: world.a.storageKey(),
    },
    network: {
      ...encryptedAttachmentRoutes(world, encryptedAttachmentShapes(world, rows)),
      "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
        const id = new URL(request.url).pathname.split("/")[3] ?? "";
        return {
          status: 200,
          body: { data: { download_url: `https://files.test/${id}` } },
        };
      },
      "GET https://files.test/*": (request: StubRequest) => {
        return { status: 200, body: ciphertextBody };
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:media files");
  await app.waitFor(`id:encrypted-attachment-file-${videoId}`);
  expect(
    app.requests().some((request) => request.url.startsWith("https://files.test/")),
  ).toBe(false);

  await app.press(`id:encrypted-attachment-file-${videoId}`);
  await app.waitFor("id:encrypted-attachment-video-play");
  await app.press("id:encrypted-attachment-video-play");
  await app.waitFor("id:encrypted-attachment-video-video");
  await app.press("text:Close");
  await app.waitFor("id:encrypted-attachment-video", { state: "gone" });

  await app.press(`id:encrypted-attachment-file-${audioId}`);
  await app.waitFor("id:encrypted-attachment-audio");
  await app.press("id:encrypted-attachment-audio-toggle");
  await app.waitUntil(() =>
    app.audio().some(
      (call) => call.command === "resume" && call.src.startsWith("blob:"),
    ),
  );
  await app.press("text:Close");
  await app.waitFor("id:encrypted-attachment-audio", { state: "gone" });

  await app.press(`id:encrypted-attachment-file-${pdfId}`);
  await app.waitFor("id:encrypted-pdf-webview");
  expect(
    app.requests().some((request) => request.url.startsWith("https://files.test/")),
  ).toBe(true);
  expect(JSON.stringify(app.storage())).not.toContain("media");
  await app.press("text:Close");
  await app.waitFor("id:encrypted-pdf-webview", { state: "gone" });

  const downloads = () =>
    app.requests().filter((request) =>
      request.url.startsWith("https://files.test/"),
    ).length;
  const beforeLargePdf = downloads();
  await app.press(`id:encrypted-attachment-file-${bigPdfId}`);
  await app.waitFor("text:This attachment is too large to open.");
  expect(downloads()).toBe(beforeLargePdf);
  expect(app.shows("id:encrypted-attachment-viewer-retry")).toBe(false);
  await app.press("text:Close");
});

test("opens a profile from a Home author and searches local users with more posts", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const homeRequests: string[] = [];
  const accountRequests: string[] = [];
  const localAccount = {
    id: "u2",
    user_name: "bob",
    display_name: "Bob",
    summary: "local bio",
    avatar_url: null,
    remote: false,
    emojis: [],
    url: "https://zoo.test/api/activitypub/users/u2",
  };
  const timelinePost = {
    id: "tl1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "timeline post",
    created_at: "2026-12-30 01:10:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const bobPostOne = {
    id: "bob-p2",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "Bob post one",
    created_at: "2026-12-30 01:05:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const bobPostTwo = {
    id: "bob-p1",
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content: "Bob post two",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        const timeline = url.searchParams.get("timeline") ?? "";
        const author = url.searchParams.get("author") ?? "";
        const before = url.searchParams.get("before") ?? "";
        homeRequests.push(`${timeline}:${author}:${before}`);
        if (author === "u2") {
          if (before === "bob-p2") return { status: 200, body: [bobPostTwo] };
          if (before === "bob-p1") return { status: 200, body: [] };
          return { status: 200, body: [bobPostOne] };
        }
        return { status: 200, body: [timelinePost] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": (request: StubRequest) => {
        const actor = new URL(request.url).searchParams.get("actor") ?? "";
        accountRequests.push(actor);
        if (actor === "u2") return { status: 200, body: localAccount };
        return { status: 404, body: { error: "missing" } };
      },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query === "bob") {
          return {
            status: 200,
            body: [
              {
                id: "u2",
                user_name: "bob",
                display_name: "Bob",
                created_at: "2025-05-01T12:00:00Z",
                avatar_url: null,
                remote: false,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: {
          enabled: true,
          actor: "https://zoo.test/api/activitypub/users/u1",
          delivery: { pending: 0, failed: 0 },
        },
      },
      "GET https://zoo.test/api/activitypub/follows": { status: 200, body: [] },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:timeline post");

  await app.press("id:home-author-name-tl1");
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:local bio");
  await app.waitFor("text:Bob post one");
  expect(app.shows("text:@bob")).toBe(true);
  expect(accountRequests).toEqual(["u2"]);
  expect(homeRequests).toContain("social:u2:");
  expect(app.shows("text:Bob post two")).toBe(false);

  await app.press("id:profile-load-more");
  await app.waitFor("text:Bob post two");
  expect(homeRequests).toContain("social:u2:bob-p2");
  await app.press("id:profile-load-more");
  await app.waitFor("id:profile-load-more", { state: "gone" });
  expect(homeRequests).toContain("social:u2:bob-p1");

  await app.press("id:profile-back");
  await app.waitFor("text:timeline post");
  await app.waitFor("id:profile-account-card", { state: "gone" });

  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "bob");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-user-0");
  expect(app.shows("text:Bob")).toBe(true);
  expect(app.shows("text:@bob")).toBe(true);
  expect(app.shows("id:apub-search-follow-0")).toBe(false);

  await app.clear("id:apub-search-input");
  await app.type("id:apub-search-input", "nobody");
  await app.press("id:apub-search-submit");
  await app.waitFor("text:No users found");

  await app.clear("id:apub-search-input");
  await app.type("id:apub-search-input", "bob");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-open-0");
  await app.press("id:apub-search-open-0");
  await app.waitFor("id:apub-search-input", { state: "gone" });
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:local bio");
});

test("searches remote accounts and follows and unfollows from search and profile", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const actor = "https://remote.test/users/carol";
  const avatarId = "c".repeat(64);
  const emojiImageId = "b".repeat(64);
  let following: boolean | null = null;
  let failAction: "POST" | "DELETE" | null = null;
  const followCalls: { method: string; body: Record<string, unknown> }[] = [];
  const emojis = [
    {
      name: ":cat:",
      url: "https://remote.test/cat.png",
      image_id: emojiImageId,
      width: 32,
      height: 32,
    },
  ];
  const accountResponse = () => ({
    id: actor,
    user_name: "carol",
    display_name: "Carol :cat:",
    summary: "remote bio",
    avatar: { image_id: avatarId },
    emojis,
    remote: true,
    url: actor,
    following,
  });
  const remotePost = {
    id: "https://remote.test/notes/1",
    user_id: actor,
    user_name: "carol@remote.test",
    display_name: "Carol",
    content: "remote hello",
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    remote: true,
    avatar_url: null,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
  const followRows = () =>
    following === null
      ? []
      : [
          {
            actor_id: actor,
            activity_id: "act-1",
            accepted: following === true,
            direction: "outgoing",
            user_name: "carol",
            display_name: "Carol",
          },
        ];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        if (url.searchParams.get("author") === actor) {
          return { status: 200, body: [remotePost] };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: { enabled: true, actor: "https://zoo.test/api/activitypub/users/u1" },
      },
      "GET https://zoo.test/api/activitypub/follows": () => ({
        status: 200,
        body: followRows(),
      }),
      "POST https://zoo.test/api/activitypub/follows": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        followCalls.push({ method: "POST", body });
        if (failAction === "POST") {
          return { status: 500, body: { error: "server exploded" } };
        }
        following = false;
        return { status: 200, body: { actor_id: actor } };
      },
      "DELETE https://zoo.test/api/activitypub/follows": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        followCalls.push({ method: "DELETE", body });
        if (failAction === "DELETE") {
          return { status: 500, body: { error: "server exploded" } };
        }
        following = null;
        return { status: 204, body: "" };
      },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query.includes("carol")) {
          return {
            status: 200,
            body: [
              {
                id: actor,
                user_name: "carol",
                display_name: "Carol :cat:",
                emojis,
                avatar: { image_id: avatarId },
                remote: true,
                url: actor,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": () => ({
        status: 200,
        body: accountResponse(),
      }),
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:home-people");
  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "@carol@remote.test");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-user-0");
  expect(app.shows("text:@carol@remote.test")).toBe(true);
  await app.waitUntil(() => app.enabled("id:apub-search-follow-0"));

  failAction = "POST";
  await app.press("id:apub-search-follow-0");
  await app.waitFor("id:apub-follow-error");
  expect(app.shows("id:apub-search-status-0")).toBe(false);
  expect(app.shows("text:Follow")).toBe(true);
  failAction = null;

  await app.waitUntil(() => app.enabled("id:apub-search-follow-0"));
  await app.press("id:apub-search-follow-0");
  await app.waitUntil(() => followCalls.length === 2);
  expect(followCalls[1]).toEqual({ method: "POST", body: { actor } });
  await app.waitFor("text:Awaiting acceptance");

  await app.press("id:apub-search-open-0");
  await app.waitFor("id:apub-search-input", { state: "gone" });
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:remote bio");
  await app.waitFor("text:remote hello");
  expect(app.shows("text:@carol@remote.test")).toBe(true);
  expect(app.shows("id:apub-emoji-image-cat")).toBe(true);
  expect(app.shows("id:profile-original")).toBe(true);
  await app.waitFor("id:profile-follow-status");
  expect(app.shows("text:Awaiting acceptance")).toBe(true);

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  await app.press("id:profile-follow");
  await app.waitUntil(() => followCalls.length === 3);
  expect(followCalls[2]).toEqual({ method: "DELETE", body: { actor } });
  await app.waitFor("id:profile-follow-status", { state: "gone" });
  expect(app.shows("text:Follow")).toBe(true);

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  failAction = "POST";
  await app.press("id:profile-follow");
  await app.waitFor("text:Couldn't update the follow. Try again.");
  expect(app.shows("id:profile-follow-status")).toBe(false);
  failAction = null;

  await app.waitUntil(() => app.enabled("id:profile-follow"));
  await app.press("id:profile-follow");
  await app.waitFor("id:profile-follow-status");
  expect(app.shows("text:Awaiting acceptance")).toBe(true);
  expect(followCalls.filter((call) => call.method === "POST").length).toBe(4);
  expect(followCalls.filter((call) => call.method === "DELETE").length).toBe(1);

  await app.press("id:profile-back");
  await app.waitFor("id:profile-account-card", { state: "gone" });
  await app.waitFor("id:home-people");
});
