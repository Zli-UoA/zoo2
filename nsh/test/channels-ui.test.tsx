import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { type StubRequest, baseRoutes, insert, shapeResponse } from "./harness";

test("groups channels into pinned, theme folders, and DMs with unread filtering and saved collapse state", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const network = baseRoutes({
    "GET https://zoo.test/api/workspace/theme-topics": {
      status: 200,
      body: {
        topics: [
          { prefix: "z-", name: "Zoo" },
          { prefix: "z-d", name: "Design" },
        ],
      },
    },
    "GET https://zoo.test/api/channel-read-states*": {
      status: 200,
      body: [
        {
          channel_id: "c1",
          has_unread: true,
          last_read_at: null,
          unread_count: 3,
          unread_count_truncated: false,
          first_unread_at: null,
        },
        {
          channel_id: "c2",
          has_unread: true,
          last_read_at: null,
          unread_count: 1,
          unread_count_truncated: false,
          first_unread_at: null,
        },
      ],
    },
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
      const url = new URL(request.url);
      if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
      if (url.pathname === "/api/shapes/channels") {
        return shapeResponse([
          insert("c1", {
            id: "c1",
            channel_name: "general",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c2", {
            id: "c2",
            channel_name: "z-design",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c3", {
            id: "c3",
            channel_name: "z-ops",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("c4", {
            id: "c4",
            channel_name: "announcements",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("dm1", {
            id: "dm1",
            channel_name: "dm:u1:u2",
            description: null,
            is_private: "t",
            is_dm: "t",
            encrypted: "f",
            deleted_at: null,
            archive_at: null,
          }),
          insert("old", {
            id: "old",
            channel_name: "old-channel",
            description: null,
            is_private: "f",
            is_dm: "f",
            encrypted: "f",
            deleted_at: null,
            archive_at: "2026-12-01 00:00:00.000",
          }),
        ]);
      }
      if (url.pathname === "/api/shapes/users") {
        return shapeResponse([
          insert("u1", {
            id: "u1",
            user_name: "alice",
            display_name: "Alice",
            avatar_url: null,
            is_bot: "f",
            is_guest: "f",
          }),
          insert("u2", {
            id: "u2",
            user_name: "bob",
            display_name: "Bob",
            avatar_url: null,
            is_bot: "f",
            is_guest: "f",
          }),
        ]);
      }
      if (url.pathname === "/api/shapes/channel_users") {
        return shapeResponse([
          insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
          insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          insert("c4:u1", { channel_id: "c4", user_id: "u1" }),
          insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
          insert("dm1:u2", { channel_id: "dm1", user_id: "u2" }),
          insert("old:u1", { channel_id: "old", user_id: "u1" }),
        ]);
      }
      if (url.pathname === "/api/shapes/user_pinned_channels") {
        return shapeResponse([insert("pin-c4", { channel_id: "c4", position: 0 })]);
      }
      if (
        url.pathname === "/api/shapes/notifications" ||
        url.pathname === "/api/shapes/channel_notification_settings" ||
        url.pathname === "/api/shapes/call_invites" ||
        url.pathname === "/api/shapes/messages"
      ) {
        return shapeResponse([]);
      }
      return { status: 404, body: { error: "unknown shape" } };
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network,
  });
  await app.waitFor("text:general");
  await app.waitFor("id:sidebar-folder-z-d");
  await app.waitFor("id:channel-unread-c1");
  expect(
    app.requests().some((request) => request.url.endsWith("/api/workspace/theme-topics")),
  ).toBe(true);
  expect(app.shows("id:sidebar-section-pinned")).toBe(true);
  expect(app.shows("id:sidebar-section-channels")).toBe(true);
  expect(app.shows("id:sidebar-section-dms")).toBe(true);
  expect(app.shows("id:channel-old")).toBe(false);
  expect(app.shows("id:channel-dm1")).toBe(true);

  const order = [
    "id:channel-c4",
    "id:channel-c1",
    "id:sidebar-folder-z-d",
    "id:channel-c2",
    "id:sidebar-folder-z-",
    "id:channel-c3",
    "id:sidebar-section-dms",
    "id:channel-dm1",
  ];
  let previousY = -Infinity;
  for (const selector of order) {
    const layout = app.layout(selector);
    expect(layout).not.toBeNull();
    expect(layout!.y).toBeGreaterThan(previousY);
    previousY = layout!.y;
  }

  await app.press("id:sidebar-filter-unread");
  await app.waitFor("id:channel-c3", { state: "gone" });
  expect(app.shows("id:channel-c1")).toBe(true);
  expect(app.shows("id:channel-c2")).toBe(true);
  expect(app.shows("id:channel-c4")).toBe(false);
  expect(app.shows("id:channel-dm1")).toBe(false);
  expect(app.shows("id:sidebar-folder-z-d")).toBe(true);
  expect(app.shows("id:sidebar-folder-z-")).toBe(false);
  expect(app.shows("id:sidebar-section-pinned")).toBe(false);
  expect(app.shows("id:sidebar-section-dms")).toBe(false);

  await app.press("id:sidebar-filter-all");
  await app.waitFor("id:channel-c3");
  await app.press("id:sidebar-folder-z-");
  await app.waitFor("id:channel-c3", { state: "gone" });
  expect(app.shows("id:channel-c2")).toBe(true);
  await app.waitUntil(() => {
    const raw = app.storage()["zoo.nsh.channelSidebar.v1"];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { folders?: Record<string, boolean> };
    return parsed.folders?.["z-"] === true;
  });

  await app.press("id:sidebar-section-dms");
  await app.waitFor("id:channel-dm1", { state: "gone" });
  await app.waitUntil(() => {
    const raw = app.storage()["zoo.nsh.channelSidebar.v1"];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { sections?: Record<string, boolean> };
    return parsed.sections?.dms === true;
  });

  const stored = Object.fromEntries(
    Object.entries(app.storage()).filter(
      ([key]) => !key.startsWith("zoo.nsh.cache.v2:") && key !== "zoo.nsh.cache.v1",
    ),
  );
  app.dispose();
  const reopened = await open("../App.tsx", {
    locale: "en-US",
    storage: stored,
    network,
  });
  await reopened.waitFor("text:general");
  await reopened.waitFor("id:sidebar-folder-z-d");
  await reopened.waitFor("id:sidebar-folder-z-");
  expect(reopened.shows("id:channel-c3")).toBe(false);
  expect(reopened.shows("id:channel-dm1")).toBe(false);
  expect(reopened.shows("id:channel-c2")).toBe(true);
});

test("browses, searches, sorts, and joins public channels", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const joinBodies: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "POST https://zoo.test/api/channels/*/join": (request: StubRequest) => {
        const channelId = decodeURIComponent(new URL(request.url).pathname.split("/")[3] ?? "");
        joinBodies.push(channelId);
        if (channelId === "c6") {
          return { status: 500, body: { error: "join denied" } };
        }
        return { status: 200, body: { data: {}, txid: "70" } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c1", {
              id: "c1",
              channel_name: "general",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 04:00:00.000",
            }),
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 01:00:00.000",
            }),
            insert("c3", {
              id: "c3",
              channel_name: "zeta",
              description: "Latest channel",
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 03:00:00.000",
            }),
            insert("c4", {
              id: "c4",
              channel_name: "archived-public",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: "2026-12-29 00:00:00.000",
              created_at: "2026-12-28 01:00:00.000",
            }),
            insert("c5", {
              id: "c5",
              channel_name: "secret-club",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-30 02:00:00.000",
            }),
            insert("c6", {
              id: "c6",
              channel_name: "alpha",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
              created_at: "2026-12-29 01:00:00.000",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u2", { channel_id: "c2", user_id: "u2" }),
            insert("c3:u2", { channel_id: "c3", user_id: "u2" }),
            insert("c3:u3", { channel_id: "c3", user_id: "u3" }),
            insert("c6:u2", { channel_id: "c6", user_id: "u2" }),
            insert("c6:u3", { channel_id: "c6", user_id: "u3" }),
            insert("c6:u4", { channel_id: "c6", user_id: "u4" }),
          ]);
        }
        if (
          url.pathname === "/api/shapes/notifications" ||
          url.pathname === "/api/shapes/user_pinned_channels" ||
          url.pathname === "/api/shapes/channel_notification_settings" ||
          url.pathname === "/api/shapes/call_invites" ||
          url.pathname === "/api/shapes/messages"
        ) {
          return shapeResponse([]);
        }
        return { status: 404, body: { error: "unknown shape" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-browse");
  await app.waitFor("text:Browse channels");
  await app.waitFor("id:channel-browser-row-c3");
  expect(app.shows("id:channel-browser-row-c2")).toBe(true);
  expect(app.shows("id:channel-browser-row-c6")).toBe(true);
  expect(app.shows("id:channel-browser-row-c4")).toBe(false);
  expect(app.shows("id:channel-browser-row-c5")).toBe(false);
  expect(app.shows("text:Latest channel")).toBe(true);
  expect(app.shows("text:2 members")).toBe(true);
  expect(app.shows("text:3 members")).toBe(true);
  expect(app.shows("text:1 member")).toBe(true);

  const createdOrder = [
    app.layout("id:channel-browser-row-c3")!.y,
    app.layout("id:channel-browser-row-c2")!.y,
    app.layout("id:channel-browser-row-c6")!.y,
  ];
  expect(createdOrder[0]).toBeLessThan(createdOrder[1]);
  expect(createdOrder[1]).toBeLessThan(createdOrder[2]);

  await app.press("id:channel-sort-members-desc");
  const memberOrder = [
    app.layout("id:channel-browser-row-c6")!.y,
    app.layout("id:channel-browser-row-c3")!.y,
    app.layout("id:channel-browser-row-c2")!.y,
  ];
  expect(memberOrder[0]).toBeLessThan(memberOrder[1]);
  expect(memberOrder[1]).toBeLessThan(memberOrder[2]);

  await app.type("id:channel-browser-search", "zet");
  await app.waitFor("id:channel-browser-row-c2", { state: "gone" });
  expect(app.shows("id:channel-browser-row-c3")).toBe(true);
  expect(app.shows("id:channel-browser-row-c6")).toBe(false);
  await app.press("id:channel-browser-clear");
  await app.waitFor("id:channel-browser-row-c2");
  expect(app.value("id:channel-browser-search")).toBe("");

  await app.press("id:channel-browser-archived");
  await app.waitFor("id:channel-browser-row-c4");
  expect(app.shows("text:Archived")).toBe(true);
  expect(app.shows("id:channel-browser-join-c4")).toBe(false);
  expect(app.shows("id:channel-browser-row-c5")).toBe(false);
  await app.press("id:channel-browser-archived");
  await app.waitFor("id:channel-browser-row-c4", { state: "gone" });

  await app.press("id:channel-browser-join-c3");
  await app.waitUntil(() => joinBodies.length === 1);
  expect(joinBodies[0]).toBe("c3");
  await app.waitFor("id:channel-browser-row-c3", { state: "gone" });
  expect(app.shows("id:channel-browser-row-c2")).toBe(true);

  await app.press("id:channel-browser-join-c6");
  await app.waitFor("id:channel-browser-error");
  expect(app.texts("id:channel-browser-error").join(" ")).toContain(
    "Couldn't join this channel.",
  );
  expect(app.texts("id:channel-browser-error").join(" ")).toContain("join denied");
  expect(app.shows("id:channel-browser-row-c6")).toBe(true);
  expect(app.enabled("id:channel-browser-join-c6")).toBe(true);
  expect(joinBodies).toEqual(["c3", "c6"]);

  await app.press("id:channel-browser-open-c2");
  await app.waitFor("id:channel-browser-search", { state: "gone" });
  await app.waitFor("text:random");
});

test("lists joined threads, loads more, and opens a thread from the sidebar", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const threadRequests: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/threads*": (request: StubRequest) => {
        threadRequests.push(request.url);
        const before = new URL(request.url).searchParams.get("before");
        if (!before) {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "m1",
                  channel_id: "c1",
                  content: "thread root",
                  thread_archive_at: null,
                  reply_count: 2,
                },
              ],
              next_cursor: "next-page",
            },
          };
        }
        if (before === "next-page") {
          return {
            status: 200,
            body: {
              items: [
                {
                  id: "m2",
                  channel_id: "c2",
                  content: "other root",
                  thread_archive_at: null,
                  reply_count: 1,
                },
              ],
              next_cursor: null,
            },
          };
        }
        return { status: 200, body: { items: [], next_cursor: null } };
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") return { status: 204, delay: 60000 };
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c1", {
              id: "c1",
              channel_name: "general",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "f",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          ]);
        }
        if (
          url.pathname === "/api/shapes/notifications" ||
          url.pathname === "/api/shapes/user_pinned_channels" ||
          url.pathname === "/api/shapes/channel_notification_settings" ||
          url.pathname === "/api/shapes/call_invites"
        ) {
          return shapeResponse([]);
        }
        if (url.pathname === "/api/shapes/messages") {
          const channelId = url.searchParams.get("channel_id");
          if (channelId === "c1") {
            return shapeResponse([
              insert("m1", {
                id: "m1",
                user_id: "u2",
                channel_id: "c1",
                content: "thread root",
                created_at: "2026-12-30 01:00:00.000",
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
              insert("r1", {
                id: "r1",
                user_id: "u2",
                channel_id: "c1",
                content: "thread reply",
                created_at: "2026-12-30 01:01:00.000",
                updated_at: null,
                deleted_at: null,
                parent_id: "m1",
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
          return shapeResponse([]);
        }
        return { status: 404, body: { error: "unknown shape" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-filter-threads");
  await app.waitFor("id:sidebar-thread-m1");
  expect(threadRequests.length).toBe(1);
  expect(threadRequests[0]).toContain("/api/threads");
  expect(threadRequests[0]).toContain("limit=100");
  expect(app.shows("id:sidebar-thread-m2")).toBe(false);

  await app.press("id:sidebar-threads-more");
  await app.waitFor("id:sidebar-thread-m2");
  expect(threadRequests.length).toBe(2);
  expect(threadRequests[1]).toContain("before=next-page");
  expect(app.shows("id:sidebar-threads-more")).toBe(false);

  await app.press("id:sidebar-thread-m1");
  await app.waitFor("id:thread-list");
  await app.waitFor("text:thread reply");
  expect(
    app.requests().some((request) => {
      const url = new URL(request.url);
      return (
        url.pathname === "/api/shapes/messages" &&
        url.searchParams.get("channel_id") === "c1" &&
        url.searchParams.get("live") !== "true"
      );
    }),
  ).toBe(true);
});

test("searches emoji in the composer and message reaction pickers", async () => {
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

  await app.type("id:composer", "hello ");
  await app.press("id:composer-emoji");
  await app.waitFor("label:Search emoji");
  expect(app.shows("text:Smileys & emotion")).toBe(true);
  await app.type("label:Search emoji", "grinning");
  await app.waitFor("id:emoji-pick-😀");
  await app.press("id:emoji-pick-😀");
  await app.waitFor("text:Choose emoji", { state: "gone" });
  expect(app.value("id:composer")).toBe("hello 😀");

  await app.press("id:message-m1 >> text:React");
  await app.press("id:message-reaction-more-m1");
  await app.waitFor("label:Search emoji");
  expect(app.shows("text:Smileys & emotion")).toBe(true);
  await app.type("label:Search emoji", "grinning");
  await app.waitFor("id:message-react-m1-emoji-😀");
  await app.press("id:message-react-m1-emoji-😀");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/messages/m1/reactions"),
      ),
  );
  const reactionPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/api/messages/m1/reactions"),
    );
  expect(JSON.parse(reactionPost!.body ?? "{}")).toMatchObject({ emoji: "😀" });
  await app.waitFor("label:😀 1");
});

test("aligns sidebar and conversation headers, avoids duplicate channel titles, and keeps the composer above the keyboard", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
  });
  await app.waitFor("text:general");
  const sidebarHeader = app.layout("id:sidebar-header");
  expect(sidebarHeader).not.toBeNull();
  await app.press("text:general");
  await app.waitFor("id:conversation-header");
  await app.waitFor("text:hello from shape");
  const conversationHeader = app.layout("id:conversation-header");
  expect(conversationHeader).not.toBeNull();
  expect(conversationHeader!.height).toBe(sidebarHeader!.height);
  expect(app.texts("id:conversation-header").join(" ")).toContain("general");
  expect(app.texts("id:topbar").join(" ")).not.toContain("general");
  expect(app.shows("text:Live")).toBe(false);
  expect(app.shows("text:Syncing…")).toBe(false);

  await app.setKeyboardHeight(300);
  const composer = app.layout("id:composer");
  expect(composer).not.toBeNull();
  expect(composer!.y + composer!.height).toBeLessThanOrEqual(844 - 300);
});

test("uses the Android back button to move back inside the app", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    platform: "android",
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  await app.back();
  await app.waitFor("id:sidebar-header");
  expect(app.shows("id:conversation-header")).toBe(false);
});

test("keeps input placeholders visible in dark mode and centers single-line fields", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    colorScheme: "dark",
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-browse");
  await app.waitFor("id:channel-browser-search");
  expect(app.shows("text:Search by channel name")).toBe(true);
  const searchLayout = app.layout("id:channel-browser-search");
  expect(searchLayout).not.toBeNull();
  expect(searchLayout!.height).toBe(44);
  const searchDark = app.viewStyle("id:channel-browser-search");
  expect(searchDark?.backgroundColor).toBeTruthy();
  await app.press("id:channel-browser-close");
  await app.waitFor("id:channel-browser-search", { state: "gone" });

  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:Write to #general…")).toBe(true);
  const darkBackground = app.viewStyle("id:composer")?.backgroundColor;
  expect(darkBackground).toBeTruthy();
  await app.setColorScheme("light");
  expect(app.shows("text:Write to #general…")).toBe(true);
  const lightBackground = app.viewStyle("id:composer")?.backgroundColor;
  expect(lightBackground).toBeTruthy();
  expect(lightBackground).not.toBe(darkBackground);
  await app.setColorScheme("dark");
  expect(app.viewStyle("id:composer")?.backgroundColor).toBe(darkBackground);
});

test("removes rows deleted with an Electric key that differs from the row id", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let channelRequests = 0;
  let releaseDelete: (() => void) | null = null;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": async (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channels") {
          channelRequests += 1;
          if (channelRequests === 1) {
            return shapeResponse([
              insert("public.channels:c1", {
                id: "c1",
                channel_name: "general",
                description: null,
                is_private: "f",
                is_dm: "f",
                encrypted: "f",
                deleted_at: null,
                archive_at: null,
              }),
              insert("public.channels:c2", {
                id: "c2",
                channel_name: "temporary",
                description: null,
                is_private: "f",
                is_dm: "f",
                encrypted: "f",
                deleted_at: null,
                archive_at: null,
              }),
            ]);
          }
          if (channelRequests === 2) {
            await deleteGate;
            return shapeResponse([
              { headers: { operation: "delete" }, key: "public.channels:c2" },
            ]);
          }
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          ]);
        }
        return baseRoutes()["GET https://zoo.test/api/shapes/*"](request);
      },
    }),
  });
  await app.waitFor("text:temporary");
  releaseDelete!();
  await app.waitUntil(() => !app.shows("id:channel-c2"));
  expect(app.shows("text:temporary")).toBe(false);
});


test("keeps the sidebar filter after opening a channel on a narrow screen", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const network = baseRoutes({
    "GET https://zoo.test/api/channel-read-states*": {
      status: 200,
      body: [
        {
          channel_id: "c1",
          has_unread: true,
          last_read_at: null,
          unread_count: 1,
          unread_count_truncated: false,
          first_unread_at: null,
        },
      ],
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network,
    width: 390,
    height: 844,
    platform: "android",
  });
  await app.waitFor("text:general");
  await app.press("id:sidebar-filter-unread");
  await app.waitFor("id:channel-c1");
  await app.waitUntil(() => app.accessibility("id:sidebar-filter-unread")?.selected === true);
  expect(app.shows("id:channel-c3")).toBe(false);

  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("id:sidebar-header")).toBe(false);

  await app.back();
  await app.waitFor("id:sidebar-header");
  expect(app.accessibility("id:sidebar-filter-unread")?.selected).toBe(true);
  expect(app.shows("id:channel-c1")).toBe(true);
  expect(app.shows("id:channel-c3")).toBe(false);
  await app.waitUntil(() => {
    const raw = app.storage()["zoo.nsh.channelSidebar.v1"];
    if (!raw) return false;
    return (JSON.parse(raw) as { filter?: string }).filter === "unread";
  });
});

test("restores the saved sidebar filter on restart", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const network = baseRoutes({
    "GET https://zoo.test/api/channel-read-states*": {
      status: 200,
      body: [
        {
          channel_id: "c1",
          has_unread: true,
          last_read_at: null,
          unread_count: 1,
          unread_count_truncated: false,
          first_unread_at: null,
        },
      ],
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.channelSidebar.v1": JSON.stringify({ filter: "unread" }),
    },
    network,
    width: 390,
    height: 844,
    platform: "android",
  });
  await app.waitFor("text:general");
  await app.waitUntil(
    () => app.accessibility("id:sidebar-filter-unread")?.selected === true,
  );
  expect(app.shows("id:channel-c1")).toBe(true);
  expect(app.shows("id:channel-c3")).toBe(false);
});
