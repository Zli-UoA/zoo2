import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("imports a Zeee page, handles account linking, and stops sync", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let connected = false;
  let imported = false;
  let listCursorSeen = "";
  let searchQuerySeen = "";
  let importBody: Record<string, unknown> | null = null;
  let unlinkBody: Record<string, unknown> | null = null;
  let oauthStarted = 0;
  const notes = [
    {
      id: "n1",
      channel_id: "c1",
      title: "Runbook",
      content: "Existing note",
      position: 0,
      version: 1,
      created_user_id: "u1",
      created_at: "2026-12-30T01:00:00.000",
      updated_at: "2026-12-30T01:00:00.000",
      order_token: "tok",
    },
  ];
  const summary = (note: (typeof notes)[number]) => ({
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
      "GET https://zoo.test/api/users/me": () => ({
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: connected,
          ...(connected ? { zeee_revision: "rev-1" } : {}),
        },
      }),
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: notes.map(summary), txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/notes/n-zeee": () => ({
        status: 200,
        body: {
          data: {
            id: "n-zeee",
            channel_id: "c1",
            title: "Imported Title",
            content: "Imported body",
            position: 1,
            version: 1,
            created_user_id: "u1",
            created_at: "2026-12-30T02:00:00.000",
            updated_at: "2026-12-30T02:00:00.000",
            zeee: { page_id: "p1", failed: false },
          },
          txid: null,
        },
      }),
      "POST https://zoo.test/api/channels/c1/zeee-oauth": () => {
        oauthStarted += 1;
        return {
          status: 200,
          body: { data: { authorize_url: "https://auth.example.test/oauth2/authorize?state=abc" } },
        };
      },
      "GET https://zoo.test/api/channels/c1/zeee-notes*": (request: StubRequest) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get("cursor") ?? "";
        if (cursor) listCursorSeen = cursor;
        else searchQuerySeen = url.searchParams.get("query") ?? "";
        if (!connected) {
          return {
            status: 403,
            body: {
              error: "Sign in to Zeee with the same AuthZ account",
              code: "ZEEE_ACCOUNT_REQUIRED",
              connected: false,
            },
          };
        }
        if (cursor === "next") {
          return {
            status: 200,
            body: {
              data: {
                pages: [{ id: "p3", title: "Third page", author: "Dana", linked: false }],
                cursor: null,
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            data: {
              pages: [
                { id: "p1", title: "First page", author: "Bob", linked: false },
                { id: "p2", title: "Already synced page", author: "Carol", linked: true },
              ],
              cursor: "next",
            },
          },
        };
      },
      "POST https://zoo.test/api/channels/c1/zeee-notes": (request: StubRequest) => {
        importBody = JSON.parse(request.body ?? "{}");
        imported = true;
        return {
          status: 201,
          body: {
            data: {
              id: "n-zeee",
              channel_id: "c1",
              title: "Imported Title",
              content: "Imported body",
              position: 1,
              version: 1,
              created_user_id: "u1",
              created_at: "2026-12-30T02:00:00.000",
              updated_at: "2026-12-30T02:00:00.000",
              zeee: { page_id: "p1", failed: false },
            },
            txid: "90",
          },
        };
      },
      "DELETE https://zoo.test/api/channels/c1/notes/n-zeee/zeee": (request: StubRequest) => {
        unlinkBody = JSON.parse(request.body ?? "{}");
        return {
          status: 200,
          body: {
            data: {
              id: "n-zeee",
              channel_id: "c1",
              title: "Imported Title",
              content: "Imported body",
              position: 1,
              version: 2,
              created_user_id: "u1",
              created_at: "2026-12-30T02:00:00.000",
              updated_at: "2026-12-30T02:05:00.000",
            },
            txid: "91",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("text:Runbook");
  await app.waitFor("id:note-zeee-import");
  await app.press("id:note-zeee-import");
  await app.waitFor("text:Sign in to Zeee with your Zoo account and authorize ongoing access in AuthZ.");
  await app.waitFor("id:zeee-connect");
  await app.press("id:zeee-connect");
  await app.waitUntil(() =>
    app.openedUrls().includes("https://auth.example.test/oauth2/authorize?state=abc"),
  );
  expect(oauthStarted).toBe(1);

  connected = true;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitFor("id:zeee-page-p1");
  expect(app.texts().some((text) => text.includes("Already synced"))).toBe(true);
  expect(app.enabled("id:zeee-page-p2")).toBe(false);
  expect(searchQuerySeen).toBe("");

  await app.press("id:zeee-load-more");
  await app.waitFor("id:zeee-page-p3");
  expect(listCursorSeen).toBe("next");

  await app.press("id:zeee-page-p1");
  await app.press("id:zeee-start");
  await app.waitFor("text:Imported body");
  expect(importBody).toEqual({ page_id: "p1" });
  expect(imported).toBe(true);
  await app.waitFor("id:note-zeee-link");
  expect(app.shows("id:note-edit")).toBe(false);
  await app.press("id:note-zeee-open");
  expect(app.openedUrls()).toContain("https://zeee.zli.works/pages/p1");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Stop sync");
    return "Stop sync";
  });
  await app.press("id:note-zeee-unlink");
  await app.waitFor("id:note-edit");
  expect(unlinkBody).toEqual({ version: 1 });
  expect(app.shows("id:note-zeee-link")).toBe(false);
});

test("reorders channel notes and reloads after a 409 order conflict", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let order = ["n1", "n2", "n3"];
  const titles: Record<string, string> = {
    n1: "Alpha",
    n2: "Bravo",
    n3: "Charlie",
  };
  const patchBodies: Record<string, unknown>[] = [];
  let patchCount = 0;
  let reorderListRequests = 0;
  const summary = (id: string, position: number) => ({
    id,
    channel_id: "c1",
    title: titles[id],
    position,
    version: 1,
    created_user_id: "u1",
    created_at: "2026-12-30T01:00:00.000",
    updated_at: "2026-12-30T01:00:00.000",
    order_token: "tok",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/channels/c1/notes*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("limit") === "200") reorderListRequests += 1;
        return {
          status: 200,
          body: {
            data: order.map((id, index) => summary(id, index)),
            txid: null,
          },
        };
      },
      "PATCH https://zoo.test/api/channels/c1/notes/order": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patchBodies.push(body);
        patchCount += 1;
        if (patchCount === 1) {
          order = ["n3", "n1", "n2"];
          return { status: 409, body: { error: "Note order changed" } };
        }
        order = body.note_ids as string[];
        return { status: 200, body: { data: { updated: true }, txid: "93" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("id:note-row-n1");
  await app.press("id:note-reorder");
  await app.waitFor("id:note-reorder-save");
  expect(app.enabled("id:note-reorder-save")).toBe(false);
  expect(reorderListRequests).toBe(1);

  await app.press("id:note-move-down-n1");
  expect(app.enabled("id:note-reorder-save")).toBe(true);
  await app.press("id:note-reorder-save");
  await app.waitFor("text:The note order changed elsewhere. Reload the latest order.");
  expect(patchBodies[0]).toEqual({
    expected_note_ids: ["n1", "n2", "n3"],
    note_ids: ["n2", "n1", "n3"],
  });

  await app.press("id:note-reorder-reload");
  await app.waitFor("text:The note order changed elsewhere. Reload the latest order.", {
    state: "gone",
  });
  await app.waitFor("id:note-move-down-n3");
  expect(reorderListRequests).toBe(2);
  expect(app.enabled("id:note-reorder-save")).toBe(false);

  await app.press("id:note-move-down-n3");
  expect(app.enabled("id:note-reorder-save")).toBe(true);
  await app.press("id:note-reorder-reset");
  await app.waitFor("id:note-reorder-reset");
  expect(app.enabled("id:note-reorder-save")).toBe(false);
  await app.press("id:note-move-down-n3");
  await app.press("id:note-reorder-save");
  await app.waitFor("id:note-new");
  expect(patchBodies[1]).toEqual({
    expected_note_ids: ["n3", "n1", "n2"],
    note_ids: ["n1", "n3", "n2"],
  });
  await app.waitFor("id:note-row-n1");
  const first = app.layout("id:note-row-n1");
  const second = app.layout("id:note-row-n3");
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first!.y).toBeLessThan(second!.y);
});

test("disconnects a Zeee account with its revision and shows the revocation warning", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let connected = true;
  let deletedUrl = "";
  let deleteCount = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": () => ({
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: connected,
          ...(connected ? { zeee_revision: "rev-123" } : {}),
        },
      }),
      "GET https://zoo.test/api/channels/c1/notes": () => ({
        status: 200,
        body: { data: [], txid: null },
      }),
      "GET https://zoo.test/api/channels/c1/zeee-notes*": () => ({
        status: 200,
        body: {
          data: {
            pages: [{ id: "p1", title: "Page", author: "Bob", linked: false }],
            cursor: null,
          },
        },
      }),
      "DELETE https://zoo.test/api/zeee/oauth*": (request: StubRequest) => {
        deletedUrl = request.url;
        deleteCount += 1;
        connected = false;
        return {
          status: 200,
          body: { data: { connected: false, revocation_confirmed: false, already_disconnected: false } },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.press("id:channel-notes");
  await app.waitFor("text:No notes yet.");
  await app.press("id:note-zeee-import");
  await app.waitFor("id:zeee-page-p1");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Disconnect account");
    return "Disconnect account";
  });
  await app.press("id:zeee-disconnect");
  await app.waitFor("text:Zoo disconnected this account but could not confirm revocation. Check your connected services in AuthZ.");
  expect(deleteCount).toBe(1);
  expect(deletedUrl).toContain("/api/zeee/oauth?expected_revision=rev-123");
});

test("shows a paused Zeee sync in a private channel without the import button", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        status: 200,
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          zeee_enabled: true,
          zeee_connected: true,
          zeee_revision: "rev-1",
        },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c2", {
              id: "c2",
              channel_name: "random",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c2:u1", { channel_id: "c2", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c2/notes": () => ({
        status: 200,
        body: {
          data: [
            {
              id: "n-sync",
              channel_id: "c2",
              title: "Synced note",
              position: 0,
              version: 4,
              created_user_id: "u1",
              created_at: "2026-12-30T01:00:00.000",
              updated_at: "2026-12-30T01:00:00.000",
              order_token: "tok",
            },
          ],
          txid: null,
        },
      }),
      "GET https://zoo.test/api/channels/c2/notes/n-sync": () => ({
        status: 200,
        body: {
          data: {
            id: "n-sync",
            channel_id: "c2",
            title: "Synced note",
            content: "Last copy",
            position: 0,
            version: 4,
            created_user_id: "u1",
            created_at: "2026-12-30T01:00:00.000",
            updated_at: "2026-12-30T01:00:00.000",
            zeee: { page_id: "ps", failed: true },
          },
          txid: null,
        },
      }),
    }),
  });
  await app.waitFor("text:random");
  await app.press("text:random");
  await app.press("id:channel-notes");
  await app.waitFor("text:Synced note");
  expect(app.shows("id:note-zeee-import")).toBe(false);
  await app.press("id:note-row-n-sync");
  await app.waitFor("id:note-zeee-link");
  await app.waitFor("text:Last copy");
  expect(
    app.shows("text:Sync is paused in private channels. The last copy is shown."),
  ).toBe(true);
  expect(app.shows("id:note-zeee-open")).toBe(false);
  expect(app.shows("id:note-zeee-unlink")).toBe(true);
  expect(app.shows("id:note-edit")).toBe(false);
});
