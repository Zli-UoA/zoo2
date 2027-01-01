import { expect, open, test } from "nsh/test";


export interface StubRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | null;
}

export function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.signature`;
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function expectConfirmDialog(
  app: Awaited<ReturnType<typeof open>>,
  title: string,
  actionLabel: string,
  actionId: string,
) {
  let answered = false;
  app.onDialog((dialog) => {
    expect(dialog.title).toBe(title);
    answered = true;
    return actionLabel;
  });
  return async () => {
    await app.waitUntil(
      () => answered || app.shows("id:confirm-dialog"),
    );
    if (app.shows("id:confirm-dialog")) {
      expect(app.texts("id:confirm-dialog-title")).toEqual([title]);
      await app.press(`id:confirm-action-${actionId}`);
      answered = true;
    }
    expect(answered).toBe(true);
  };
}

export function shapeResponse(messages: unknown[], upToDate = true) {
  return {
    status: 200,
    headers: {
      "content-type": "application/json",
      "electric-handle": "handle-1",
      "electric-offset": "0_0",
      ...(upToDate ? { "electric-up-to-date": "" } : {}),
    },
    body: messages,
  };
}

export function insert(key: string, value: Record<string, unknown>) {
  return { headers: { operation: "insert" }, key, value };
}

export function channelShape(request: StubRequest) {
  const url = new URL(request.url);
  if (url.searchParams.get("live") === "true") {
    // Keep the long-poll open like the real Electric proxy does.
    return { status: 204, delay: 60000 };
  }
  if (url.pathname === "/api/shapes/channels") {
    return shapeResponse([
      insert("c1", {
        id: "c1",
        channel_name: "general",
        description: "General chat",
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
      insert("c3", {
        id: "c3",
        channel_name: "secret-room",
        description: null,
        is_private: "t",
        is_dm: "f",
        encrypted: "t",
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
    const userId = request.headers["x-dev-user"] ?? "u1";
    return shapeResponse([
      insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
      insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
      insert("dm1:u1", { channel_id: "dm1", user_id: "u1" }),
      insert("dm1:u2", { channel_id: "dm1", user_id: "u2" }),
      // E2EE のテストは u1 ではない開発ユーザー ID を使うため、general に参加済みにする。
      ...(userId === "u1"
        ? []
        : [insert(`c1:${userId}`, { channel_id: "c1", user_id: userId })]),
    ]);
  }
  if (url.pathname === "/api/shapes/notifications") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/user_pinned_channels") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/channel_notification_settings") {
    return shapeResponse([]);
  }
  if (url.pathname === "/api/shapes/call_invites") {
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
          content: "hello from shape",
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
            reply_count: 1,
          },
        }),
        insert("r1", {
          id: "r1",
          user_id: "u2",
          channel_id: "c1",
          content: "thread reply",
          created_at: "2026-12-30 01:02:30.000",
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
        insert("m2", {
          id: "m2",
          user_id: "u1",
          channel_id: "c1",
          content: "older message",
          created_at: "2026-12-30 01:00:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: null,
        }),
        insert("m-emoji", {
          id: "m-emoji",
          user_id: "u2",
          channel_id: "c1",
          content: ":party_alt: :embedded_hi: :smile: :missing:",
          created_at: "2026-12-30 01:02:40.000",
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
            emojis: {
              embedded_hi: {
                url: "/api/emoji-images/embedded.png",
                width: 1,
                height: 1,
              },
            },
            reactions: [
              {
                id: "re-emoji",
                message_id: "m-emoji",
                user_id: "u2",
                emoji: ":party_alt:",
                display_name: "Bob",
              },
            ],
          },
        }),
        insert("m-link", {
          id: "m-link",
          user_id: "u2",
          channel_id: "c1",
          content: "Read https://example.com/article",
          created_at: "2026-12-30 01:02:50.000",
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
        insert("m-sensitive", {
          id: "m-sensitive",
          user_id: "u2",
          channel_id: "c1",
          content: "",
          created_at: "2026-12-30 01:03:00.000",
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
                id: "att-sensitive",
                file_name: "secret.png",
                file_size: 1234,
                content_type: "image/png",
                width: 400,
                height: 300,
                is_sensitive: true,
              },
            ],
          },
        }),
      ]);
    }
    if (channelId === "c2") {
      return shapeResponse([
        insert("m3", {
          id: "m3",
          user_id: "u1",
          channel_id: "c2",
          content: "random message",
          created_at: "2026-12-30 01:05:00.000",
          updated_at: null,
          deleted_at: null,
          parent_id: null,
          display_data: null,
        }),
      ]);
    }
    return shapeResponse([]);
  }
  return { status: 404, body: { error: "unknown shape" } };
}

export function routesWithoutPostMessages(extra: Record<string, unknown> = {}) {
  const { ["POST https://zoo.test/api/messages*"]: _removed, ...rest } = baseRoutes();
  return { ...rest, ...extra } as ReturnType<typeof baseRoutes>;
}

export function baseRoutes(extra: Record<string, unknown> = {}) {
  return {
    "GET https://zoo.test/api/users/me": {
      body: { id: "u1", user_name: "alice", display_name: "Alice" },
    },
    "GET https://zoo.test/api/shapes/*": (request: StubRequest) => channelShape(request),
    "GET https://zoo.test/api/attachments/att-sensitive/url": {
      status: 200,
      body: { data: { download_url: "https://files.test/secret.png" } },
    },
    "POST https://zoo.test/api/channels/*/read-state": { status: 200, body: {} },
    "GET https://zoo.test/api/channel-read-states*": { status: 200, body: [] },
    "GET https://zoo.test/api/workspace/theme-topics": {
      status: 200,
      body: { topics: [] },
    },
    "GET https://zoo.test/api/emojis": { status: 200, body: [] },
    "GET https://zoo.test/api/emoji-shortcodes": { status: 200, body: { shortcodes: {} } },
    "GET https://zoo.test/api/emoji-accounts": { status: 200, body: { accounts: [] } },
    "GET https://zoo.test/summaly-endpoint": {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "",
    },
    "GET https://zoo.test/media-proxy-endpoint": {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "",
    },
    "POST https://zoo.test/api/notifications/read": { status: 200, body: {} },
    "GET https://zoo.test/api/activitypub/notifications*": {
      status: 200,
      body: { items: [], unread_count: 0, next_cursor: null },
    },
    "POST https://zoo.test/api/activitypub/notifications/read": {
      status: 200,
      body: { ok: true },
    },
    "GET https://zoo.test/api/activitypub/profile": {
      status: 200,
      body: {
        display_name: "",
        default_display_name: "Alice",
        summary: "",
        federation_enabled: false,
      },
    },
    "PUT https://zoo.test/api/activitypub/profile": {
      status: 200,
      body: {
        display_name: "",
        default_display_name: "Alice",
        summary: "",
        federation_enabled: false,
      },
    },
    "GET https://zoo.test/api/emoji-service": {
      status: 200,
      body: { url: null },
    },
    "POST https://zoo.test/api/messages*": (request: StubRequest) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/api/messages") {
        return { status: 200, body: { data: {}, txid: "47" } };
      }
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      if (String(body.content).includes("boom")) {
        return { status: 500, body: { error: "server exploded" } };
      }
      return {
        status: 200,
        body: {
          data: {
            id: body.id,
            channel_id: body.channel_id,
            content: body.content,
          },
          txid: "42",
        },
      };
    },
    "PATCH https://zoo.test/api/messages/*": (request: StubRequest) => ({
      status: 200,
      body: { data: JSON.parse(request.body ?? "{}"), txid: "45" },
    }),
    "DELETE https://zoo.test/api/messages/*": { status: 200, body: { data: {}, txid: "46" } },
    ...extra,
  };
}

export function unreadBadgeShown(app: Awaited<ReturnType<typeof open>>): boolean {
  return app.shows("text:4");
}
