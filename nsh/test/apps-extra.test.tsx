import { expect, open, test } from "nsh/test";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("administrators manage shared SIP lines with members and phones", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let lines: Record<string, unknown>[] = [
    {
      id: "shared-1",
      name: "Front desk",
      shared: true,
      owner_user_id: null,
      websocket_path: "/sip/ws",
      sip_domain: "pbx.example",
      username: "front",
      phone_number: "0310000000",
      member_ids: ["u2"],
      phones: [{ id: "phone-s1", name: "Lobby", extension: "100" }],
      can_manage: true,
      can_connect: false,
    },
  ];
  const createBodies: unknown[] = [];
  const updateBodies: unknown[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: {
          id: "u1",
          user_name: "alice",
          display_name: "Alice",
          is_admin: true,
        },
      },
      "GET https://zoo.test/api/sip/lines": () => ({
        status: 200,
        body: { enabled: true, lines },
      }),
      "POST https://zoo.test/api/sip/lines": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createBodies.push(body);
        lines = [
          ...lines,
          {
            ...body,
            id: "shared-new",
            owner_user_id: null,
            can_manage: true,
            can_connect: false,
            phones: [{ name: "Gate", extension: "200", id: "phone-n1" }],
          },
        ];
        return { status: 200, body: { data: { id: "shared-new" }, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/shared-1": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        updateBodies.push(body);
        lines = lines.map((line) =>
          line.id === "shared-1" ? { ...line, ...body } : line,
        );
        return { status: 200, body: { data: { id: "shared-1" }, txid: null } };
      },
      "DELETE https://zoo.test/api/sip/lines/shared-new": () => {
        lines = lines.filter((line) => line.id !== "shared-new");
        return { status: 200, body: { data: {}, txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-shared-sip");
  await app.press("id:admin-menu-shared-sip");
  await app.waitFor("id:sip-refresh");
  await app.waitFor("id:sip-line-shared-1");
  const sharedText = app.texts("id:sip-line-shared-1").join(" ");
  expect(sharedText).toContain("Front desk");
  expect(sharedText).toContain("Shared");
  expect(sharedText).toContain("Workspace (instance)");
  expect(sharedText).toContain("home-shared-1");
  expect(sharedText).toContain("Lobby · 100");
  expect(sharedText).toContain("phone-phone-s1");
  expect(app.shows("id:sip-call-panel")).toBe(false);

  await app.press("id:sip-add-line");
  await app.waitFor("id:sip-form");
  await app.press("id:sip-form-save");
  await app.waitFor("id:sip-form-error");
  await app.type("id:sip-form-name", "Gate line");
  await app.type("id:sip-form-sip-domain", "pbx.example");
  await app.type("id:sip-form-username", "gate");
  await app.type("id:sip-form-password", "shared-secret");
  await app.press("id:sip-member-u2");
  await app.press("id:sip-member-u1");
  await app.press("id:sip-phone-add");
  await app.waitFor("id:sip-phone-name-0");
  await app.type("id:sip-phone-name-0", "Gate");
  await app.type("id:sip-phone-extension-0", "200");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => createBodies.length === 1);
  const created = createBodies[0] as Record<string, unknown>;
  expect(created).toMatchObject({
    name: "Gate line",
    shared: true,
    websocket_path: "/sip/ws",
    sip_domain: "pbx.example",
    username: "gate",
    password: "shared-secret",
    phone_number: "",
    phones: [{ name: "Gate", extension: "200" }],
  });
  expect([...(created.member_ids as string[])].sort()).toEqual(["u1", "u2"]);
  await app.waitFor("id:sip-line-shared-new");

  await app.press("id:sip-edit-shared-1");
  await app.waitFor("id:sip-form");
  expect(app.value("id:sip-form-name")).toBe("Front desk");
  expect(app.accessibility("id:sip-member-u2")?.checked).toBe("true");
  expect(app.accessibility("id:sip-member-u1")?.checked).toBe("false");
  await app.clear("id:sip-form-name");
  await app.type("id:sip-form-name", "Reception");
  await app.press("id:sip-member-u1");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => updateBodies.length === 1);
  const updated = updateBodies[0] as Record<string, unknown>;
  expect(updated).toMatchObject({
    name: "Reception",
    shared: true,
    password: "",
    phones: [{ id: "phone-s1", name: "Lobby", extension: "100" }],
  });
  expect([...(updated.member_ids as string[])].sort()).toEqual(["u1", "u2"]);
  await app.waitUntil(() =>
    app.texts("id:sip-line-shared-1").join(" ").includes("Reception"),
  );

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this line?");
    return "Delete";
  });
  await app.press("id:sip-delete-shared-new");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/sip/lines/shared-new"),
      ),
  );
  await app.waitFor("id:sip-line-shared-new", { state: "gone" });
});

test("manages app collaborators with candidate filtering, errors, and removal", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "collab-app",
    name: "Collab bot",
    description: "Needs collaborators",
    icon_url: null,
    bot_user_id: "bot-collab",
    owner_id: "u1",
    status: "installed",
    revision: 1,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "owner",
    system_key: null,
  };
  const detail = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "collab_bot",
    installation: {
      revision: 1,
      active: true,
      transport: "websocket",
      event_url: null,
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  let collaborators: Record<string, unknown>[] = [
    { user_id: "u3", added_by: "u1", created_at: "2026-12-29T10:00:00Z" },
  ];
  const puts: string[] = [];
  const deletes: string[] = [];
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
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
          is_deactivated: "f",
        }),
        insert("u2", {
          id: "u2",
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u3", {
          id: "u3",
          user_name: "carol",
          display_name: "Carol",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u4", {
          id: "u4",
          user_name: "dave",
          display_name: "Dave",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "t",
        }),
        insert("u5", {
          id: "u5",
          user_name: "erin",
          display_name: "Erin",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("bot1", {
          id: "bot1",
          user_name: "helper_bot",
          display_name: "Helper Bot",
          avatar_url: null,
          is_bot: "t",
          is_guest: "f",
          is_deactivated: "f",
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/collab-app": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/collab-app/collaborators": () => ({
        status: 200,
        body: collaborators,
      }),
      "PUT https://zoo.test/api/apps/collab-app/collaborators/u2": () => {
        puts.push("u2");
        collaborators = [
          ...collaborators,
          {
            user_id: "u2",
            added_by: "u1",
            created_at: "2026-12-30T10:00:00Z",
          },
        ];
        return { status: 200, body: { ok: true } };
      },
      "PUT https://zoo.test/api/apps/collab-app/collaborators/u5": () => {
        puts.push("u5");
        return {
          status: 400,
          body: { error: "An app can have at most 20 collaborators" },
        };
      },
      "DELETE https://zoo.test/api/apps/collab-app/collaborators/u3": () => {
        deletes.push("u3");
        collaborators = collaborators.filter((entry) => entry.user_id !== "u3");
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-collab-app");
  await app.press("id:admin-app-row-collab-app");
  await app.waitFor("id:apps-tab-collaborators");
  expect(app.shows("id:apps-tab-webhooks")).toBe(false);
  await app.press("id:apps-tab-collaborators");
  await app.waitFor("id:app-collaborators");
  await app.waitFor("id:app-collaborator-u3");
  expect(app.texts("id:app-collaborator-developer").join(" ")).toBe(
    "Developer: Alice (@alice)",
  );
  const initial = app.texts("id:app-collaborator-u3").join(" ");
  expect(initial).toContain("Carol (@carol)");
  expect(initial).toContain("Added by Alice (@alice)");
  expect(app.texts("id:app-collaborator-action-u3").join(" ")).toBe("Remove");
  expect(app.shows("id:app-collaborators-add")).toBe(true);
  expect(app.shows("id:app-collaborator-u4")).toBe(false);
  expect(app.shows("id:app-collaborator-bot1")).toBe(false);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove Carol (@carol)?");
    expect(dialog.message ?? "").toContain("collaborator access");
    return "Remove";
  });
  await app.press("id:app-collaborator-action-u3");
  await app.waitUntil(() => deletes.length === 1);
  await app.waitFor("id:app-collaborator-u3", { state: "gone" });
  await app.waitFor("id:app-collaborators-empty");

  await app.type("id:app-collaborator-search", "dave");
  await app.waitFor("id:app-collaborator-no-match");
  await app.clear("id:app-collaborator-search");
  await app.type("id:app-collaborator-search", "bo");
  await app.waitFor("id:app-collaborator-candidate-u2");
  expect(app.shows("id:app-collaborator-candidate-bot1")).toBe(false);
  await app.press("id:app-collaborator-add-u2");
  await app.waitUntil(() => puts.length === 1);
  expect(app.value("id:app-collaborator-search")).toBe("");
  await app.waitFor("id:app-collaborator-u2");
  expect(app.texts("id:app-collaborator-u2").join(" ")).toContain("Bob (@bob)");

  await app.type("id:app-collaborator-search", "erin");
  await app.waitFor("id:app-collaborator-candidate-u5");
  await app.press("id:app-collaborator-add-u5");
  await app.waitUntil(() => puts.length === 2);
  await app.waitFor("id:app-collaborators-error");
  expect(app.texts("id:app-collaborators-error").join(" ")).toContain(
    "An app can have at most 20 collaborators",
  );
});

test("lets a collaborator leave an app and returns to the app list", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "shared-app",
    name: "Shared app",
    description: "",
    icon_url: null,
    bot_user_id: "bot-shared",
    owner_id: "u2",
    status: "draft",
    revision: 1,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "collaborator",
    system_key: null,
  };
  const detail = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "shared_bot",
    installation: null,
  };
  let removed = 0;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/shared-app": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/shared-app/collaborators": {
        status: 200,
        body: [
          { user_id: "u1", added_by: "u2", created_at: "2026-12-29T10:00:00Z" },
        ],
      },
      "DELETE https://zoo.test/api/apps/shared-app/collaborators/u1": () => {
        removed += 1;
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-shared-app");
  await app.press("id:admin-app-row-shared-app");
  await app.waitFor("id:apps-tab-collaborators");
  expect(app.shows("id:apps-tab-edit")).toBe(true);
  await app.press("id:apps-tab-collaborators");
  await app.waitFor("id:app-collaborator-u1");
  expect(app.shows("id:app-collaborators-add")).toBe(false);
  expect(app.texts("id:app-collaborator-u1").join(" ")).toContain(
    "Alice (@alice)",
  );
  expect(app.texts("id:app-collaborator-action-u1").join(" ")).toBe("Leave");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Leave this app?");
    return "Leave";
  });
  await app.press("id:app-collaborator-action-u1");
  await app.waitUntil(() => removed === 1);
  await app.waitFor("id:admin-app-info", { state: "gone" });
  await app.waitFor("id:admin-apps-refresh");
});

test("shows app history, verifies the approved URL, and revokes consent", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const appRow = {
    id: "hist",
    name: "Deploy bot",
    description: "Deploys releases",
    icon_url: null,
    bot_user_id: "bot-hist",
    owner_id: "u1",
    status: "draft",
    revision: 3,
    manifest: {
      scopes: ["messages:read", "dm:write"],
      events: ["message.created"],
      transport: "http",
      event_url: "https://new.example/events",
      dm_enabled: true,
    },
    can_manage: true,
    role: "owner",
    system_key: null,
  };
  let detail: Record<string, unknown> = {
    ...appRow,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "deploy_bot",
    installation: {
      revision: 2,
      active: true,
      transport: "http",
      event_url: "https://approved.example/events",
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  let verifyCalls = 0;
  let consentCalls = 0;
  let postsLoadMoreUrl: URL | null = null;
  const initialPosts = Array.from({ length: 100 }, (_, index) => ({
    id: `p${index + 1}`,
    actor_id: "u1",
    action: "unjoined.post",
    target_user_id: null,
    created_at:
      index === 99 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
  }));
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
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
          is_deactivated: "f",
        }),
        insert("u2", {
          id: "u2",
          user_name: "bob",
          display_name: "Bob",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
        insert("u3", {
          id: "u3",
          user_name: "carol",
          display_name: "Carol",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
          is_deactivated: "f",
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: [appRow] },
      "GET https://zoo.test/api/apps/hist": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/hist/actions/verify-endpoint": () => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return { status: 500, body: {} };
        }
        detail = {
          ...detail,
          installation: {
            ...(detail.installation as Record<string, unknown>),
            endpoint_verified_at: "2026-12-30T12:00:00Z",
          },
        };
        return {
          status: 200,
          body: { verified_at: "2026-12-30T12:00:00Z" },
        };
      },
      "DELETE https://zoo.test/api/apps/hist/authorization": () => {
        consentCalls += 1;
        if (consentCalls === 1) {
          return { status: 500, body: { error: "Consent revoke failed" } };
        }
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/apps/hist/records/versions": {
        status: 200,
        body: [
          {
            revision: 3,
            manifest: {
              scopes: ["messages:read", "dm:write"],
              events: ["message.created"],
              transport: "http",
              event_url: "https://new.example/events",
              dm_enabled: true,
            },
            created_at: "2026-12-30T00:02:00Z",
          },
          {
            revision: 2,
            manifest: {
              scopes: ["messages:read"],
              events: ["message.created"],
              transport: "http",
              event_url: "https://approved.example/events",
            },
            created_at: "2026-12-29T00:00:00Z",
          },
          {
            revision: 1,
            manifest: { scopes: [], events: [] },
            created_at: "2026-12-28T00:00:00Z",
          },
        ],
      },
      "GET https://zoo.test/api/apps/hist/records/audit*": (
        request: StubRequest,
      ) => {
        const url = new URL(request.url);
        if (url.searchParams.get("category") === "posts") {
          if (url.searchParams.get("before_at")) {
            postsLoadMoreUrl = url;
            return {
              status: 200,
              body: [
                {
                  id: "p101",
                  actor_id: "u1",
                  action: "unjoined.post",
                  target_user_id: null,
                  created_at: "2025-12-31T00:00:00Z",
                },
                {
                  id: "p102",
                  actor_id: "u2",
                  action: "unjoined.delete",
                  target_user_id: null,
                  created_at: "2025-12-30T00:00:00Z",
                },
              ],
            };
          }
          return { status: 200, body: initialPosts };
        }
        return {
          status: 200,
          body: [
            {
              id: "a1",
              actor_id: "u1",
              action: "app.updated",
              created_at: "2026-12-30T00:02:00Z",
            },
            {
              id: "a2",
              actor_id: "u2",
              action: "collaborator.added",
              target_user_id: "u3",
              created_at: "2026-12-29T00:00:00Z",
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-hist");
  await app.press("id:admin-app-row-hist");
  await app.waitFor("id:admin-app-verify");
  expect(app.texts("id:admin-app-verify-url").join(" ")).toBe(
    "https://approved.example/events",
  );
  expect(app.texts("id:admin-app-verify-verified-at").join(" ")).toBe(
    "Not verified",
  );
  expect(app.texts("id:admin-app-verify-pending").join(" ")).toContain(
    "https://new.example/events",
  );
  await app.press("id:admin-app-verify-button");
  await app.waitUntil(() => verifyCalls === 1);
  await app.waitFor("id:admin-app-verify-error");
  expect(app.texts("id:admin-app-verify-error").join(" ")).toContain(
    "Verification failed",
  );
  await app.press("id:admin-app-verify-button");
  await app.waitUntil(() => verifyCalls === 2);
  await app.waitFor("id:admin-app-verify-error", { state: "gone" });
  await app.waitUntil(
    () => app.texts("id:admin-app-verify-verified-at").join(" ") !== "Not verified",
  );

  await app.press("id:admin-app-revoke-consent");
  await app.waitUntil(() => consentCalls === 1);
  await app.waitFor("id:admin-app-consent-error");
  expect(app.texts("id:admin-app-consent-error").join(" ")).toContain(
    "Consent revoke failed",
  );
  await app.press("id:admin-app-revoke-consent");
  await app.waitUntil(() => consentCalls === 2);
  await app.waitFor("id:admin-app-consent-revoked");
  expect(app.texts("id:admin-app-consent-revoked").join(" ")).toContain(
    "revoked",
  );

  await app.press("id:apps-tab-history");
  await app.waitFor("id:app-history");
  await app.waitFor("id:app-version-3");
  await app.waitFor("id:app-version-2");
  await app.waitFor("id:app-version-1");
  expect(app.texts("id:app-version-3").join(" ")).toContain("Revision 3");
  expect(app.texts("id:app-version-3").join(" ")).not.toContain("approved");
  expect(app.texts("id:app-version-3").join(" ")).toContain(
    "scopes, dm_enabled, event_url",
  );
  expect(app.texts("id:app-version-2").join(" ")).toContain(
    "Revision 2 · approved",
  );
  expect(app.texts("id:app-version-2").join(" ")).toContain(
    "scopes, events, transport, event_url",
  );
  expect(app.texts("id:app-version-1").join(" ")).toContain("Revision 1");
  await app.waitFor("id:app-audit-entry-a1");
  expect(app.texts("id:app-audit-entry-a1").join(" ")).toContain("app.updated");
  expect(app.texts("id:app-audit-entry-a1").join(" ")).toContain(
    "Alice (@alice)",
  );
  const auditTarget = app.texts("id:app-audit-entry-a2").join(" ");
  expect(auditTarget).toContain("collaborator.added");
  expect(auditTarget).toContain("Bob (@bob)");
  expect(auditTarget).toContain("Carol (@carol)");
  await app.waitFor("id:app-post-audit");
  await app.waitFor("id:app-post-audit-entry-p1");
  await app.waitFor("id:app-post-audit-more");
  await app.press("id:app-post-audit-more");
  await app.waitUntil(() => postsLoadMoreUrl !== null);
  expect(postsLoadMoreUrl!.searchParams.get("category")).toBe("posts");
  expect(postsLoadMoreUrl!.searchParams.get("before_at")).toBe(
    "2026-01-01T00:00:00Z",
  );
  expect(postsLoadMoreUrl!.searchParams.get("before_id")).toBe("p100");
  await app.waitFor("id:app-post-audit-entry-p102");
  await app.waitFor("id:app-post-audit-more", { state: "gone" });
});

test("manages app incoming webhooks with channel filtering, rotation, app selection and deletion", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const baseManifest = {
    scopes: [],
    events: [],
    transport: "websocket",
    notification_only: true,
  };
  const apps = [
    {
      id: "hook-app",
      name: "Hook Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-hook",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "other-notify",
      name: "Other Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-other",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "regular",
      name: "Regular App",
      description: "",
      icon_url: null,
      bot_user_id: "bot-regular",
      owner_id: "u1",
      status: "installed",
      revision: 1,
      manifest: { ...baseManifest, notification_only: false },
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "unmanaged",
      name: "Unmanaged Notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-unmanaged",
      owner_id: "u2",
      status: "installed",
      revision: 1,
      manifest: baseManifest,
      can_manage: false,
      role: null,
      system_key: null,
    },
  ];
  let detail: Record<string, unknown> = {
    ...apps[0],
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "hook_notifier",
    installation: {
      revision: 1,
      active: true,
      transport: "websocket",
      event_url: null,
      endpoint_verified_at: null,
      rate_limit_per_minute: 60,
    },
  };
  type WebhookRow = {
    id: string;
    name: string;
    bot_user_id: string;
    path: string;
    created_at: string;
    channel_id: string;
    channel_name: string;
  };
  let webhooks: WebhookRow[] = [
    {
      id: "wh-1",
      name: "Alerts",
      bot_user_id: "bot-hook",
      path: "/api/webhooks/wh-1?token=old",
      created_at: "2026-12-30T00:00:00Z",
      channel_id: "c1",
      channel_name: "general",
    },
  ];
  const webhookFields = (hook: WebhookRow) => ({
    id: hook.id,
    name: hook.name,
    bot_user_id: hook.bot_user_id,
    path: hook.path,
    created_at: hook.created_at,
  });
  const createBodies: unknown[] = [];
  const appAssociations: unknown[] = [];
  let detailGets = 0;
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert("c1", {
          id: "c1",
          channel_name: "general",
          description: null,
          created_user_id: "u1",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
        insert("c2", {
          id: "c2",
          channel_name: "archived",
          description: null,
          created_user_id: "u1",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: "2026-01-01T00:00:00Z",
        }),
        insert("c3", {
          id: "c3",
          channel_name: "other-channel",
          description: null,
          created_user_id: "u2",
          is_private: "f",
          is_dm: "f",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
        insert("dm1", {
          id: "dm1",
          channel_name: "dm:bob:dm1",
          description: null,
          created_user_id: "u1",
          is_private: "t",
          is_dm: "t",
          encrypted: "f",
          deleted_at: null,
          archive_at: null,
        }),
      ]);
    }
    return channelShape(request);
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": shapes,
      "GET https://zoo.test/api/apps": { status: 200, body: apps },
      "GET https://zoo.test/api/apps/hook-app": () => {
        detailGets += 1;
        return { status: 200, body: detail };
      },
      "GET https://zoo.test/api/apps/hook-app/webhooks": () => ({
        status: 200,
        body: {
          webhooks: webhooks.filter(
            (hook) => hook.bot_user_id === "bot-hook",
          ),
          hidden_count: 2,
        },
      }),
      "POST https://zoo.test/api/channels/c1/webhooks": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          name: string;
          app_id: string;
        };
        createBodies.push(body);
        const created: WebhookRow = {
          id: "wh-2",
          name: body.name,
          bot_user_id: "bot-hook",
          path: "/api/webhooks/wh-2?token=created",
          created_at: "2026-12-30T01:00:00Z",
          channel_id: "c1",
          channel_name: "general",
        };
        webhooks = [...webhooks, created];
        return {
          status: 200,
          body: { data: webhookFields(created), txid: null },
        };
      },
      "POST https://zoo.test/api/channels/c1/webhooks/wh-1/rotate-secret":
        () => {
          webhooks = webhooks.map((hook) =>
            hook.id === "wh-1"
              ? { ...hook, path: "/api/webhooks/wh-1?token=rotated" }
              : hook,
          );
          const updated = webhooks.find((hook) => hook.id === "wh-1")!;
          return {
            status: 200,
            body: { data: webhookFields(updated), txid: null },
          };
        },
      "POST https://zoo.test/api/channels/c1/webhooks/wh-1/app": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as { app_id: string };
        appAssociations.push(body);
        webhooks = webhooks.map((hook) =>
          hook.id === "wh-1"
            ? {
                ...hook,
                bot_user_id:
                  body.app_id === "other-notify" ? "bot-other" : "bot-hook",
              }
            : hook,
        );
        const updated = webhooks.find((hook) => hook.id === "wh-1")!;
        return {
          status: 200,
          body: { data: webhookFields(updated), txid: null },
        };
      },
      "DELETE https://zoo.test/api/channels/c1/webhooks/wh-2": () => {
        webhooks = webhooks.filter((hook) => hook.id !== "wh-2");
        return { status: 200, body: { data: "wh-2", txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-hook-app");
  await app.press("id:admin-app-row-hook-app");
  await app.waitFor("id:apps-tab-webhooks");
  await app.press("id:apps-tab-webhooks");
  await app.waitFor("id:app-webhooks");
  await app.waitFor("id:app-webhook-wh-1");
  const initial = app.texts("id:app-webhook-wh-1").join(" ");
  expect(initial).toContain("Alerts");
  expect(initial).toContain("#general");
  expect(app.texts("id:app-webhook-hidden").join(" ")).toContain(
    "2 more webhooks",
  );
  expect(app.texts("id:app-webhook-url-value-wh-1").join(" ")).not.toContain(
    "token=",
  );
  expect(app.accessibility("id:app-webhook-url-toggle-wh-1")?.label).toBe(
    "Show webhook URL",
  );
  await app.press("id:app-webhook-url-toggle-wh-1");
  await app.waitUntil(
    () =>
      app.texts("id:app-webhook-url-value-wh-1").join(" ") ===
      "https://zoo.test/api/webhooks/wh-1?token=old",
  );
  await app.press("id:app-webhook-url-copy-wh-1");
  await app.waitFor("id:app-webhook-copy-status-wh-1");
  expect(app.texts("id:app-webhook-copy-status-wh-1").join(" ")).toBe(
    "Copied",
  );

  expect(app.value("id:app-webhook-name")).toBe("Webhook");
  await app.press("id:app-webhook-channel-toggle");
  await app.waitFor("id:app-webhook-channel-options");
  expect(app.shows("id:app-webhook-channel-option-c1")).toBe(true);
  expect(app.shows("id:app-webhook-channel-option-c2")).toBe(false);
  expect(app.shows("id:app-webhook-channel-option-c3")).toBe(false);
  expect(app.shows("id:app-webhook-channel-option-dm1")).toBe(false);
  await app.press("id:app-webhook-channel-option-c1");
  await app.clear("id:app-webhook-name");
  await app.type("id:app-webhook-name", "Deploys");
  await app.press("id:app-webhook-create-submit");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({ name: "Deploys", app_id: "hook-app" });
  await app.waitFor("id:app-webhook-wh-2");
  expect(app.value("id:app-webhook-name")).toBe("Webhook");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Regenerate webhook URL");
    expect(dialog.message ?? "").toContain("current URL will stop working");
    return "Confirm";
  });
  await app.press("id:app-webhook-rotate-wh-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((request) =>
        request.url.endsWith("/api/channels/c1/webhooks/wh-1/rotate-secret"),
      ),
  );
  await app.waitUntil(
    () => app.texts("id:app-webhook-url-value-wh-1").join(" ") === "••••••••••••••••",
  );
  await app.press("id:app-webhook-url-toggle-wh-1");
  await app.waitUntil(
    () =>
      app.texts("id:app-webhook-url-value-wh-1").join(" ") ===
      "https://zoo.test/api/webhooks/wh-1?token=rotated",
  );

  await app.press("id:app-webhook-posting-toggle-wh-1");
  await app.waitFor("id:app-webhook-posting-options-wh-1");
  await app.waitFor("id:app-webhook-posting-option-wh-1-other-notify");
  expect(app.shows("id:app-webhook-posting-option-wh-1-hook-app")).toBe(true);
  expect(app.shows("id:app-webhook-posting-option-wh-1-regular")).toBe(false);
  expect(app.shows("id:app-webhook-posting-option-wh-1-unmanaged")).toBe(
    false,
  );
  await app.press("id:app-webhook-posting-option-wh-1-other-notify");
  await app.waitUntil(() => appAssociations.length === 1);
  expect(appAssociations[0]).toEqual({ app_id: "other-notify" });
  await app.waitFor("id:app-webhook-wh-1", { state: "gone" });
  await app.waitFor("id:app-webhook-wh-2");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete");
    expect(dialog.message ?? "").toContain("This URL will stop receiving");
    return "Confirm";
  });
  const detailRequestsBefore = app
    .requests()
    .filter((request) => request.url.endsWith("/api/apps/hook-app")).length;
  await app.press("id:app-webhook-delete-wh-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/channels/c1/webhooks/wh-2"),
      ),
  );
  await app.waitFor("id:app-webhook-wh-2", { state: "gone" });
  await app.waitFor("id:app-webhooks-empty");
  await app.waitUntil(
    () =>
      app
        .requests()
        .filter((request) => request.url.endsWith("/api/apps/hook-app"))
        .length > detailRequestsBefore,
  );
});
