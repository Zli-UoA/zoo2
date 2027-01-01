import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse, unreadBadgeShown } from "./harness";

test("shows ActivityPub notifications, approves and rejects follows, pages older items, and opens a post", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let readAll = false;
  const readIds = new Set<string>();
  const responded = new Map<string, boolean>();
  const channelReadBodies: Record<string, unknown>[] = [];
  const apubReadBodies: Record<string, unknown>[] = [];
  const respondCalls: Record<string, unknown>[] = [];
  let failRespond = false;
  let beforeRequests = 0;
  const actor = (id: string) => `https://remote.test/users/${id}`;
  const headItems = () => {
    const items = [
      {
        id: "ap-req-1",
        actor_id: actor("dave"),
        display_name: "Dave",
        actor_emojis: [],
        avatar: null,
        kind: "follow_request",
        activity_id: "follow-1",
        post_id: null,
        target_post_id: null,
        content: null,
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:10:00.000",
        pending: true,
        reaction: null,
        emoji: null,
      },
      {
        id: "ap-req-2",
        actor_id: actor("erin"),
        display_name: "Erin",
        actor_emojis: [],
        avatar: null,
        kind: "follow_request",
        activity_id: "follow-2",
        post_id: null,
        target_post_id: null,
        content: null,
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:08:00.000",
        pending: true,
        reaction: null,
        emoji: null,
      },
      {
        id: "ap-mirror",
        actor_id: "local:u2",
        display_name: "Bob",
        actor_emojis: [],
        avatar: null,
        kind: "like",
        activity_id: "like-1",
        post_id: "post-local-1",
        target_post_id: "post-local-1",
        content: "",
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:05:00.000",
        pending: false,
        reaction: "👍",
        emoji: null,
      },
      {
        id: "ap-reply",
        actor_id: actor("carol"),
        display_name: "Carol",
        actor_emojis: [],
        avatar: null,
        kind: "reply",
        activity_id: "reply-1",
        post_id: "reply-local-1",
        target_post_id: "reply-local-1",
        content: "reply from carol",
        content_emojis: [],
        is_read: false,
        created_at: "2026-12-30 01:03:00.000",
        pending: false,
        reaction: null,
        emoji: null,
      },
    ];
    return items.map((item) => {
      const decision = responded.get(item.activity_id);
      const read = readAll || readIds.has(item.id);
      return {
        ...item,
        pending: decision === undefined ? item.pending : false,
        is_read: item.is_read || read || decision !== undefined,
      };
    });
  };
  const olderItem = () => ({
    id: "ap-old",
    actor_id: actor("frank"),
    display_name: "Frank",
    actor_emojis: [],
    avatar: null,
    kind: "repost",
    activity_id: "repost-1",
    post_id: "https://remote.test/notes/old",
    target_post_id: "https://remote.test/notes/old",
    content: null,
    content_emojis: [],
    is_read: true,
    created_at: "2026-12-30 00:50:00.000",
    pending: false,
    reaction: null,
    emoji: null,
  });
  const apubUnread = (items: Record<string, unknown>[]) =>
    items.filter((item) => item.is_read !== true).length;
  const notificationShape = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/shapes/notifications") return channelShape(request);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    return shapeResponse([
      insert("n-mirror", {
        id: "n-mirror",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "post-local-1",
        notification_type: "reaction",
        in_app_only: "t",
        is_read: "f",
        created_at: "2026-12-30 01:05:00.000",
        display_data: {
          message: { id: "post-local-1", user_id: "u2", content: "" },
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
      insert("n-old", {
        id: "n-old",
        user_id: "u1",
        actor_id: "u2",
        channel_id: "c1",
        message_id: "m-old",
        notification_type: "mention",
        in_app_only: "t",
        is_read: "t",
        created_at: "2026-12-30 00:40:00.000",
        display_data: {
          message: { id: "m-old", user_id: "u2", content: "old channel post" },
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
    ]);
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": notificationShape,
      "POST https://zoo.test/api/notifications/read": (request: StubRequest) => {
        channelReadBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/activitypub/notifications*": (request: StubRequest) => {
        const url = new URL(request.url);
        const before = url.searchParams.get("before");
        if (before !== null) {
          beforeRequests += 1;
          return {
            status: 200,
            body: { items: [olderItem()], unread_count: apubUnread(headItems()), next_cursor: null },
          };
        }
        const items = headItems();
        return {
          status: 200,
          body: {
            items,
            unread_count: apubUnread(items),
            next_cursor: "ap-page-2",
          },
        };
      },
      "POST https://zoo.test/api/activitypub/notifications/read": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        apubReadBodies.push(body);
        if (Array.isArray(body.ids)) {
          for (const id of body.ids) readIds.add(String(id));
        } else {
          readAll = true;
        }
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/activitypub/follows/respond": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        respondCalls.push(body);
        if (failRespond) return { status: 500, body: { error: "server exploded" } };
        responded.set(String(body.activity_id), body.accept === true);
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/home/reply-local-1/thread") {
          return {
            status: 200,
            body: [
              {
                id: "reply-local-1",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                content: "reply post body",
                created_at: "2026-12-30 01:02:00.000",
                apub: true,
                visibility: "public",
                remote: false,
                replies: 0,
                reposts: 0,
                likes: 0,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitUntil(() => unreadBadgeShown(app));
  await app.press("label:Notifications");
  await app.waitFor("text:requested to follow you");
  await app.waitFor("text:Bob reacted to your message in #general");
  expect(app.shows("id:notification-n-mirror")).toBe(true);
  expect(app.shows("id:apub-notification-ap-mirror")).toBe(false);
  expect(app.shows("text:Bob mentioned you in #general")).toBe(false);

  await app.press("text:Mark all read");
  await app.waitUntil(
    () => channelReadBodies.length === 1 && apubReadBodies.length === 1,
  );
  expect((channelReadBodies[0].ids as string[]).sort()).toEqual(["n-mirror"]);
  expect(apubReadBodies[0]).toEqual({});

  await app.press("id:apub-notifications-more");
  await app.waitUntil(() => beforeRequests === 1);
  await app.waitFor("text:reposted your post");
  await app.waitFor("text:Bob mentioned you in #general");
  await app.waitFor("id:apub-notifications-more", { state: "gone" });

  await app.press("id:apub-notification-approve-ap-req-1");
  await app.waitUntil(() => respondCalls.length === 1);
  expect(respondCalls[0]).toEqual({
    actor: actor("dave"),
    activity_id: "follow-1",
    accept: true,
  });
  await app.waitFor("id:apub-notification-approve-ap-req-1", { state: "gone" });

  failRespond = true;
  await app.press("id:apub-notification-reject-ap-req-2");
  await app.waitFor("id:apub-notification-error-ap-req-2");
  expect(app.shows("id:apub-notification-reject-ap-req-2")).toBe(true);
  failRespond = false;
  await app.press("id:apub-notification-reject-ap-req-2");
  await app.waitFor("id:apub-notification-reject-ap-req-2", { state: "gone" });
  expect(respondCalls[2]).toEqual({
    actor: actor("erin"),
    activity_id: "follow-2",
    accept: false,
  });
  expect(app.shows("id:apub-notifications-more")).toBe(false);

  await app.press("id:apub-notification-open-ap-reply");
  await app.waitFor("text:reply post body");
  await app.waitUntil(() =>
    apubReadBodies.some(
      (body) => Array.isArray(body.ids) && (body.ids as string[]).includes("ap-reply"),
    ),
  );
  expect(app.shows("id:home-detail-list")).toBe(true);
});

test("edits the ActivityPub profile with validation, retries, and updates the public profile", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let savedProfile = {
    display_name: "",
    default_display_name: "Alice",
    summary: "old bio",
    federation_enabled: true,
  };
  let failPut = false;
  const putBodies: Record<string, unknown>[] = [];
  const profileForAccount = () => ({
    id: "u1",
    user_name: "alice",
    display_name:
      savedProfile.display_name.trim() || savedProfile.default_display_name,
    summary: savedProfile.summary,
    avatar_url: null,
    remote: false,
    emojis: [],
    url: "https://zoo.test/api/activitypub/users/u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/status": {
        status: 200,
        body: { enabled: true, actor: "https://zoo.test/api/activitypub/users/u1" },
      },
      "GET https://zoo.test/api/activitypub/follows": { status: 200, body: [] },
      "GET https://zoo.test/api/activitypub/search*": (request: StubRequest) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        if (query === "alice") {
          return {
            status: 200,
            body: [
              {
                id: "u1",
                user_name: "alice",
                display_name: profileForAccount().display_name,
                created_at: "2025-05-01T12:00:00Z",
                avatar_url: null,
                remote: false,
              },
            ],
          };
        }
        return { status: 200, body: [] };
      },
      "GET https://zoo.test/api/activitypub/accounts*": () => ({
        status: 200,
        body: profileForAccount(),
      }),
      "GET https://zoo.test/api/activitypub/profile": () => ({
        status: 200,
        body: savedProfile,
      }),
      "PUT https://zoo.test/api/activitypub/profile": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        putBodies.push(body);
        if (failPut) return { status: 500, body: { error: "server exploded" } };
        savedProfile = {
          display_name: String(body.display_name).trim(),
          default_display_name: "Alice",
          summary: String(body.summary),
          federation_enabled: true,
        };
        return { status: 200, body: savedProfile };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("label:Home");
  await app.waitFor("id:home-people");
  await app.press("id:home-people");
  await app.waitFor("id:apub-search-input");
  await app.type("id:apub-search-input", "alice");
  await app.press("id:apub-search-submit");
  await app.waitFor("id:apub-search-open-0");
  await app.press("id:apub-search-open-0");
  await app.waitFor("id:profile-account-card");
  await app.waitFor("text:old bio");
  expect(app.shows("text:Alice")).toBe(true);
  await app.waitFor("id:profile-edit");
  await app.press("id:profile-edit");
  await app.waitFor("id:apub-profile-form");
  expect(app.value("id:apub-profile-display-name")).toBe("");
  expect(app.value("id:apub-profile-summary")).toBe("old bio");

  await app.type("id:apub-profile-display-name", "a".repeat(101));
  await app.waitFor("id:apub-profile-display-name-error");
  expect(app.texts("id:apub-profile-display-name-error")[0]).toBe(
    "ActivityPub display name must be 100 characters or fewer.",
  );
  expect(app.enabled("id:apub-profile-save")).toBe(false);
  await app.clear("id:apub-profile-display-name");
  await app.type("id:apub-profile-display-name", "Alice AP");
  await app.waitFor("id:apub-profile-display-name-error", { state: "gone" });

  await app.clear("id:apub-profile-summary");
  await app.type("id:apub-profile-summary", "b".repeat(1001));
  await app.waitFor("id:apub-profile-summary-error");
  expect(app.texts("id:apub-profile-summary-error")[0]).toBe(
    "Bio must be 1000 characters or fewer.",
  );
  expect(app.enabled("id:apub-profile-save")).toBe(false);
  await app.clear("id:apub-profile-summary");
  await app.type("id:apub-profile-summary", "Hello from AP");
  await app.waitFor("id:apub-profile-summary-error", { state: "gone" });
  expect(app.enabled("id:apub-profile-save")).toBe(true);

  failPut = true;
  await app.press("id:apub-profile-save");
  await app.waitFor("id:apub-profile-save-error");
  expect(app.shows("id:apub-profile-saved")).toBe(false);
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.value("id:apub-profile-summary")).toBe("Hello from AP");
  failPut = false;

  await app.press("id:apub-profile-save");
  await app.waitFor("id:apub-profile-saved");
  const savedBody = putBodies[putBodies.length - 1];
  expect(savedBody).toEqual({
    display_name: "Alice AP",
    summary: "Hello from AP",
  });
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.value("id:apub-profile-summary")).toBe("Hello from AP");

  await app.clear("id:apub-profile-display-name");
  await app.type("id:apub-profile-display-name", "Temporary");
  await app.press("id:apub-profile-cancel");
  expect(app.value("id:apub-profile-display-name")).toBe("Alice AP");
  expect(app.shows("id:apub-profile-saved")).toBe(false);

  await app.press("id:settings-close");
  await app.waitFor("id:apub-profile-form", { state: "gone" });
  await app.waitFor("text:Alice AP");
  await app.waitFor("text:Hello from AP");
  expect(app.shows("text:old bio")).toBe(false);
});
