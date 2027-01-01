import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, expectConfirmDialog, insert, shapeResponse } from "./harness";

test("shows the Home timeline, posts and deletes a post", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let posted = false;
  let edited = false;
  let deleted = false;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        expect(url.searchParams.get("timeline")).toBe("home");
        const posts: Record<string, unknown>[] = [
          {
            id: "p1",
            user_id: "u2",
            user_name: "bob",
            display_name: "Bob",
            content: "Home post from test",
            created_at: "2026-12-30 01:02:03.000",
            apub: true,
            visibility: "unlisted",
            remote: false,
            replies: 2,
            reposts: 1,
            likes: 3,
          },
        ];
        if (posted && !deleted) {
          posts.unshift({
            id: "p-new",
            user_id: "u1",
            user_name: "alice",
            display_name: "Alice",
            content: edited ? "edited post" : "new post",
            created_at: "2026-12-30 01:10:00.000",
            apub: true,
            visibility: "public",
            remote: false,
            replies: 0,
            reposts: 0,
            likes: 0,
          });
        }
        return { status: 200, body: posts };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        expect(body).toEqual({
          content: "new post",
          visibility: "public",
          apub: true,
        });
        posted = true;
        return { status: 201, body: { id: "p-new" } };
      },
      "PATCH https://zoo.test/api/home/p-new": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({ content: "edited post" });
        edited = true;
        return { status: 204, body: "" };
      },
      "DELETE https://zoo.test/api/home/p-new": () => {
        deleted = true;
        return { status: 204, body: "" };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Home post from test");
  expect(app.shows("text:Reply · 2")).toBe(true);
  expect(app.shows("text:Repost · 1")).toBe(true);
  expect(app.shows("text:Like · 3")).toBe(true);

  await app.type("id:home-composer", "new post");
  await app.press("text:Public");
  await app.press("id:home-post");
  await app.waitFor("text:new post");
  expect(posted).toBe(true);

  await app.press("id:home-edit-p-new");
  await app.waitFor("id:home-edit-input-p-new");
  await app.clear("id:home-edit-input-p-new");
  await app.type("id:home-edit-input-p-new", "edited post");
  await app.press("id:home-edit-save-p-new");
  await app.waitFor("text:edited post");
  expect(edited).toBe(true);
  expect(app.shows("id:home-edit-form-p-new")).toBe(false);
  expect(
    app.requests().some(
      (request) => request.method === "PATCH" && request.url.endsWith("/api/home/p-new"),
    ),
  ).toBe(true);

  const answerDeletePost = expectConfirmDialog(
    app,
    "Delete this post?",
    "Delete",
    "delete",
  );
  await app.press("id:home-post-p-new >> text:Delete");
  await answerDeletePost();
  await app.waitFor("id:home-post-p-new", { state: "gone" });
  expect(deleted).toBe(true);
  expect(
    app.requests().some(
      (request) => request.method === "DELETE" && request.url.endsWith("/api/home/p-new"),
    ),
  ).toBe(true);
});

test("likes, reposts and replies to Home posts", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let liked = false;
  let reposted = false;
  let replyPosted = false;
  const reactionBodies: { method: string; body: Record<string, unknown> }[] = [];
  const repostBodies: { method: string; body: Record<string, unknown> }[] = [];
  let replyBody: Record<string, unknown> | null = null;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": () => ({
        status: 200,
        body: [
          {
            id: "p1",
            user_id: "u2",
            user_name: "bob",
            display_name: "Bob",
            content: "Interactive Home post",
            created_at: "2026-12-30 01:02:03.000",
            apub: true,
            visibility: "public",
            remote: false,
            replies: replyPosted ? 3 : 2,
            reposts: reposted ? 2 : 1,
            reposted,
            likes: liked ? 4 : 3,
            liked,
            my_reaction: liked ? "❤️" : null,
            reactions: [
              { reaction: "❤️", count: liked ? 4 : 3, selected: liked },
            ],
          },
        ],
      }),
      "POST https://zoo.test/api/activitypub/reactions": (request: StubRequest) => {
        reactionBodies.push({
          method: "POST",
          body: JSON.parse(request.body ?? "{}"),
        });
        liked = true;
        return { status: 200, body: { ok: true } };
      },
      "DELETE https://zoo.test/api/activitypub/reactions": (request: StubRequest) => {
        reactionBodies.push({
          method: "DELETE",
          body: JSON.parse(request.body ?? "{}"),
        });
        liked = false;
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/activitypub/reposts": (request: StubRequest) => {
        repostBodies.push({
          method: "POST",
          body: JSON.parse(request.body ?? "{}"),
        });
        reposted = true;
        return { status: 200, body: { ok: true } };
      },
      "DELETE https://zoo.test/api/activitypub/reposts": (request: StubRequest) => {
        repostBodies.push({
          method: "DELETE",
          body: JSON.parse(request.body ?? "{}"),
        });
        reposted = false;
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/home": (request: StubRequest) => {
        replyBody = JSON.parse(request.body ?? "{}");
        replyPosted = true;
        return { status: 201, body: { id: "p-reply" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("text:Interactive Home post");
  await app.waitFor("id:home-like-p1 >> text:Like · 3");
  await app.waitFor("label:❤️ 3");

  await app.press("id:home-like-p1");
  await app.waitFor("id:home-like-p1 >> text:Liked · 4");
  await app.press("id:home-like-p1");
  await app.waitFor("id:home-like-p1 >> text:Like · 3");
  expect(reactionBodies).toEqual([
    { method: "POST", body: { post_id: "p1", reaction: "❤️" } },
    { method: "DELETE", body: { post_id: "p1", reaction: "❤️" } },
  ]);

  await app.press("id:home-repost-p1");
  await app.waitFor("id:home-repost-p1 >> text:Undo repost · 2");
  await app.press("id:home-repost-p1");
  await app.waitFor("id:home-repost-p1 >> text:Repost · 1");
  expect(repostBodies).toEqual([
    { method: "POST", body: { post_id: "p1" } },
    { method: "DELETE", body: { post_id: "p1" } },
  ]);

  await app.press("id:home-reply-p1");
  await app.waitFor("text:Replying to Bob");
  await app.type("id:home-composer", "my reply");
  await app.press("id:home-post");
  await app.waitFor("id:home-reply-p1 >> text:Reply · 3");
  expect(replyBody).toEqual({
    content: "my reply",
    visibility: "unlisted",
    apub: true,
    in_reply_to: "p1",
  });
});

test("shows unread state and a notification inbox", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const notificationShape = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    return shapeResponse([
      insert("n1", {
        id: "n1",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m1",
        notification_type: "mention",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:05:00.000",
        display_data: {
          message: { id: "m1", user_id: "u2", content: "hello from shape" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
        },
      }),
      insert("n2", {
        id: "n2",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m1",
        notification_type: "reaction",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:06:00.000",
        display_data: {
          message: { id: "m1", user_id: "u2", content: "" },
          channel: {
            id: "c1",
            channel_name: "general",
            is_dm: "f",
            is_private: "f",
            encrypted: "f",
          },
          actor: {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
          },
          reactions: [{ id: "r1", user_id: "u2", emoji: "👍" }],
        },
      }),
    ]);
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": notificationShape,
      "GET https://zoo.test/api/channel-read-states*": {
        status: 200,
        body: [
          {
            channel_id: "c1",
            has_unread: true,
            last_read_at: null,
            unread_count: 3,
            unread_count_truncated: false,
            first_unread_at: "2026-12-30 01:00:00.000",
          },
        ],
      },
    }),
  });
  await app.waitFor("text:general");
  expect(app.shows("text:3")).toBe(true);
  expect(app.shows("text:2")).toBe(true);
  await app.press("label:Notifications");
  await app.waitFor("text:Bob mentioned you in #general");
  expect(app.shows("text:Bob reacted to your message in #general")).toBe(true);
  expect(app.shows("text:👍")).toBe(true);

  await app.press("text:Mark all read");
  const readRequest = app
    .requests()
    .find((request) => request.url.endsWith("/api/notifications/read"));
  expect(readRequest).toBeDefined();
  const readBody = JSON.parse(readRequest!.body ?? "{}") as Record<string, unknown>;
  expect((readBody.ids as string[]).sort()).toEqual(["n1", "n2"]);

  await app.press("text:Bob mentioned you in #general");
  await app.waitFor("text:hello from shape");
  await app.waitFor("label:Notifications");
});
