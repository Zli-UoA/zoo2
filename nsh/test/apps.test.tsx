import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { type StubRequest, baseRoutes } from "./harness";

test("administrators review, approve, disable and resubmit apps", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let detail: Record<string, unknown> = {
    id: "review",
    name: "Deploy bot",
    description: "Deploys releases",
    icon_url: null,
    bot_user_id: "bot-1",
    owner_id: "u2",
    status: "pending",
    revision: 3,
    manifest: {
      scopes: ["messages:read", "messages:read.addressed", "messages:write.unjoined"],
      events: ["message.created"],
      notification_only: false,
      include_bot_events: false,
      dm_enabled: false,
      transport: "http",
      event_url: "https://deploy.example/events",
      redirect_uris: [],
      commands: ["deploy"],
      shortcuts: [],
      message_shortcuts: [],
      link_domains: [],
      functions: [],
      user_connections: false,
      command_availability: "workspace",
    },
    can_manage: true,
    role: "admin",
    system_key: null,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "deploy_bot",
    installation: null,
  };
  let appList: Record<string, unknown>[] = [
    {
      id: "review",
      name: "Deploy bot",
      description: "Deploys releases",
      icon_url: null,
      bot_user_id: "bot-1",
      owner_id: "u2",
      status: "pending",
      revision: 3,
      manifest: detail.manifest,
      can_manage: true,
      role: "admin",
      system_key: null,
    },
    {
      id: "mine",
      name: "My draft app",
      description: "",
      icon_url: null,
      bot_user_id: "bot-2",
      owner_id: "u1",
      status: "draft",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "owner",
      system_key: null,
    },
    {
      id: "shared",
      name: "Shared notifier",
      description: "",
      icon_url: null,
      bot_user_id: "bot-3",
      owner_id: "u2",
      status: "installed",
      revision: 2,
      manifest: { notification_only: true },
      can_manage: false,
      role: null,
      system_key: null,
    },
    {
      id: "old",
      name: "Old disabled app",
      description: "",
      icon_url: null,
      bot_user_id: "bot-4",
      owner_id: "u3",
      status: "disabled",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
    {
      id: "wip",
      name: "Other draft",
      description: "",
      icon_url: null,
      bot_user_id: "bot-5",
      owner_id: "u3",
      status: "draft",
      revision: 1,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
  ];
  const actionBodies: { action: string; body: unknown }[] = [];
  const setStatus = (status: string) => {
    detail = { ...detail, status };
    appList = appList.map((app) =>
      app.id === "review" ? { ...app, status } : app,
    );
  };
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
      "GET https://zoo.test/api/apps": () => ({
        status: 200,
        body: appList,
      }),
      "GET https://zoo.test/api/apps/review": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/review/actions/install": (
        request: StubRequest,
      ) => {
        actionBodies.push({
          action: "install",
          body: JSON.parse(request.body ?? "{}"),
        });
        detail = {
          ...detail,
          status: "installed",
          installation: {
            revision: 3,
            active: true,
            transport: "http",
            event_url: "https://deploy.example/events",
            endpoint_verified_at: null,
            rate_limit_per_minute: 60,
          },
        };
        setStatus("installed");
        return { status: 200, body: { status: "installed" } };
      },
      "POST https://zoo.test/api/apps/review/actions/disable": () => {
        actionBodies.push({ action: "disable", body: null });
        setStatus("disabled");
        const installation = detail.installation as Record<string, unknown> | null;
        detail = {
          ...detail,
          installation: installation
            ? { ...installation, active: false }
            : null,
        };
        return { status: 200, body: { status: "disabled" } };
      },
      "POST https://zoo.test/api/apps/review/actions/submit": () => {
        actionBodies.push({ action: "submit", body: null });
        setStatus("pending");
        return { status: 200, body: { status: "pending" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-apps-group-pending");
  expect(app.texts("id:admin-apps-group-pending").join(" ")).toContain("Deploy bot");
  expect(app.texts("id:admin-apps-group-mine").join(" ")).toContain("My draft app");
  const installedGroup = app.texts("id:admin-apps-group-installed").join(" ");
  expect(installedGroup).toContain("Shared notifier");
  expect(installedGroup).toContain("Notification only");
  expect(installedGroup).toContain("View only");
  const otherGroup = app.texts("id:admin-apps-group-other").join(" ");
  expect(otherGroup).toContain("Old disabled app");
  expect(otherGroup).toContain("Other draft");

  await app.press("id:admin-app-row-review");
  await app.waitFor("id:admin-app-info");
  await app.waitFor("id:admin-app-approval-warnings");
  expect(app.texts("id:admin-app-status").join(" ")).toBe("Pending approval");
  const infoText = app.texts("id:admin-app-info").join(" ");
  expect(infoText).toContain("Deploys releases");
  expect(infoText).toContain("Bob");
  expect(infoText).toContain("@deploy_bot");
  expect(infoText).toContain("Revision");
  expect(app.texts("id:admin-app-scopes").join(" ")).toContain("messages:read.addressed");
  expect(app.texts("id:admin-app-events").join(" ")).toContain("message.created");
  const configText = app.texts("id:admin-app-config").join(" ");
  expect(configText).toContain("HTTP (Request URL)");
  expect(configText).toContain("https://deploy.example/events");
  expect(configText).toContain("deploy");
  expect(configText).toContain("Every public channel people can see");
  const warningText = app.texts("id:admin-app-approval-warnings").join(" ");
  expect(warningText).toContain("messages:read.addressed");
  expect(warningText).toContain("messages:write.unjoined");
  expect(warningText).toContain("Commands work in every public channel");
  expect(app.shows("id:admin-app-warning-addressed")).toBe(true);
  expect(app.shows("id:admin-app-warning-workspaceCommands")).toBe(true);
  expect(app.shows("id:admin-app-warning-unjoined")).toBe(true);
  await app.press("id:admin-app-toggle-manifest");
  await app.waitFor("id:admin-app-manifest-json");
  expect(app.texts("id:admin-app-manifest-json").join(" ")).toContain(
    '"command_availability": "workspace"',
  );

  await app.press("id:admin-app-approve");
  await app.waitUntil(() => actionBodies.length === 1);
  expect(actionBodies[0]).toEqual({ action: "install", body: { revision: 3 } });
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Installed",
  );
  await app.waitFor("id:admin-app-rate-limit");
  expect(app.texts("id:admin-app-rate-limit").join(" ")).toContain(
    "App API limit: 60 requests per minute",
  );
  expect(app.texts("id:admin-app-installed-revision").join(" ")).toBe(
    "Installed revision 3",
  );
  await app.waitFor("id:admin-app-approve", { state: "gone" });

  await app.press("id:admin-app-back");
  await app.waitFor("id:admin-apps-group-pending");
  await app.waitUntil(() =>
    app.texts("id:admin-app-row-review").join(" ").includes("Installed"),
  );
  await app.press("id:admin-app-row-review");
  await app.waitFor("id:admin-app-approval");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Disable Deploy bot?");
    return "Disable";
  });
  await app.press("id:admin-app-disable");
  await app.waitUntil(() => actionBodies.length === 2);
  expect(actionBodies[1].action).toBe("disable");
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Disabled",
  );
  await app.waitFor("id:admin-app-submit");
  await app.press("id:admin-app-submit");
  await app.waitUntil(() => actionBodies.length === 3);
  expect(actionBodies[2].action).toBe("submit");
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Pending approval",
  );
  await app.waitFor("id:admin-app-approve");
});

test("reloads an app after an approval revision conflict and keeps standard apps non-deletable", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let detail: Record<string, unknown> = {
    id: "std",
    name: "Zoo Bot",
    description: "Reminders and standard features",
    icon_url: null,
    bot_user_id: "bot-std",
    owner_id: "u2",
    status: "pending",
    revision: 4,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "websocket",
    },
    can_manage: true,
    role: "admin",
    system_key: "zoobot",
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "zoo_bot",
    installation: null,
  };
  let listCalls = 0;
  const installBodies: unknown[] = [];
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
      "GET https://zoo.test/api/apps": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return { status: 500, body: { error: "temporary failure" } };
        }
        return {
          status: 200,
          body: [
            {
              id: "std",
              name: "Zoo Bot",
              description: "",
              icon_url: null,
              bot_user_id: "bot-std",
              owner_id: "u2",
              status: detail.status,
              revision: detail.revision,
              manifest: detail.manifest,
              can_manage: true,
              role: "admin",
              system_key: "zoobot",
            },
          ],
        };
      },
      "GET https://zoo.test/api/apps/std": () => ({
        status: 200,
        body: detail,
      }),
      "POST https://zoo.test/api/apps/std/actions/install": (
        request: StubRequest,
      ) => {
        installBodies.push(JSON.parse(request.body ?? "{}"));
        if (installBodies.length === 1) {
          detail = { ...detail, revision: 5 };
          return {
            status: 409,
            body: { error: "App configuration changed; review the current revision" },
          };
        }
        detail = {
          ...detail,
          status: "installed",
          installation: {
            revision: 5,
            active: true,
            transport: "websocket",
            event_url: null,
            endpoint_verified_at: null,
            rate_limit_per_minute: 30,
          },
        };
        return { status: 200, body: { status: "installed" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-apps-load-error");
  await app.press("id:admin-apps-retry");
  await app.waitFor("id:admin-app-row-std");
  await app.press("id:admin-app-row-std");
  await app.waitFor("id:admin-app-approval");
  expect(app.texts("id:admin-app-approve").join(" ")).toBe(
    "Approve and install revision 4",
  );
  expect(app.texts("id:admin-app-info").join(" ")).toContain("Standard app");
  expect(app.shows("id:admin-app-delete")).toBe(false);

  await app.press("id:admin-app-approve");
  await app.waitUntil(() => installBodies.length === 1);
  await app.waitFor("id:admin-app-action-error");
  expect(app.texts("id:admin-app-action-error").join(" ")).toContain(
    "The app configuration changed. The latest configuration was reloaded",
  );
  await app.waitUntil(
    () => app.texts("id:admin-app-approve").join(" ") === "Approve and install revision 5",
  );
  await app.press("id:admin-app-approve");
  await app.waitUntil(() => installBodies.length === 2);
  expect(installBodies).toEqual([{ revision: 4 }, { revision: 5 }]);
  await app.waitUntil(
    () => app.texts("id:admin-app-status").join(" ") === "Installed",
  );
  expect(app.texts("id:admin-app-rate-limit").join(" ")).toContain(
    "App API limit: 30 requests per minute",
  );
  expect(app.shows("id:admin-app-delete")).toBe(false);
});

test("deletes a non-standard app after confirmation and returns to the list", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let apps: Record<string, unknown>[] = [
    {
      id: "helper",
      name: "Helper",
      description: "",
      icon_url: null,
      bot_user_id: "bot-helper",
      owner_id: "u2",
      status: "installed",
      revision: 2,
      manifest: {},
      can_manage: true,
      role: "admin",
      system_key: null,
    },
  ];
  const detail = {
    ...apps[0],
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "helper_bot",
    installation: null,
  };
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
      "GET https://zoo.test/api/apps": () => ({ status: 200, body: apps }),
      "GET https://zoo.test/api/apps/helper": {
        status: 200,
        body: detail,
      },
      "POST https://zoo.test/api/apps/helper/actions/delete": () => {
        apps = [];
        return { status: 200, body: { status: "disabled" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-app-console");
  await app.press("id:admin-menu-app-console");
  await app.waitFor("id:admin-app-row-helper");
  await app.press("id:admin-app-row-helper");
  await app.waitFor("id:admin-app-delete");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete “Helper”?");
    return "Delete app";
  });
  await app.press("id:admin-app-delete");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/apps/helper/actions/delete"),
      ),
  );
  await app.waitFor("id:admin-app-info", { state: "gone" });
  await app.waitFor("id:admin-apps-refresh");
  await app.waitUntil(() => !app.shows("id:admin-app-row-helper"));
});

test("creates an app, edits its permissions and events, and handles an edit conflict", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const createBodies: unknown[] = [];
  const patchBodies: unknown[] = [];
  let detail: Record<string, unknown> | null = null;
  let appList: Record<string, unknown>[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": () => ({ status: 200, body: appList }),
      "GET https://zoo.test/api/apps/events": {
        status: 200,
        body: {
          native_events: [
            { name: "app.mentioned", scope: "messages:read", audience: "channel" },
            { name: "message.created", scope: "messages:read", audience: "channel" },
            { name: "message.updated", scope: "messages:read", audience: "channel" },
            { name: "reaction.added", scope: "reactions:write", audience: "channel" },
            { name: "member.joined", scope: "channels:read", audience: "channel" },
          ],
          aliases: [],
        },
      },
      "POST https://zoo.test/api/apps": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as {
          name: string;
          description: string;
          manifest: Record<string, unknown>;
        };
        createBodies.push(body);
        detail = {
          id: "new-app",
          name: body.name,
          description: body.description,
          icon_url: null,
          bot_user_id: "bot-new",
          owner_id: "u1",
          status: "draft",
          revision: 1,
          manifest: body.manifest,
          can_manage: true,
          role: "owner",
          system_key: null,
          updated_at: "2026-12-30T00:00:00Z",
          bot_username: "deploy_bot",
          installation: null,
        };
        appList = [
          {
            id: "new-app",
            name: body.name,
            description: body.description,
            icon_url: null,
            bot_user_id: "bot-new",
            owner_id: "u1",
            status: "draft",
            revision: 1,
            manifest: body.manifest,
            can_manage: true,
            role: "owner",
            system_key: null,
          },
        ];
        return {
          status: 200,
          body: { id: "new-app", bot_user_id: "bot-new", status: "draft" },
        };
      },
      "GET https://zoo.test/api/apps/new-app": () => ({
        status: 200,
        body: detail,
      }),
      "PATCH https://zoo.test/api/apps/new-app": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        patchBodies.push(body);
        if (patchBodies.length === 2) {
          detail = {
            ...detail!,
            name: "Deploy bot server",
            updated_at: "2027-01-01T00:00:00Z",
          };
          return {
            status: 409,
            body: { error: "App was updated by someone else; reload before saving" },
          };
        }
        detail = {
          ...detail!,
          name: body.name,
          description: body.description,
          icon_url: body.icon_url,
          manifest: body.manifest,
          updated_at: "2026-12-31T00:00:00Z",
          revision: 2,
        };
        return {
          status: 200,
          body: {
            id: "new-app",
            status: "draft",
            updated_at: "2026-12-31T00:00:00Z",
            revision: 2,
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-apps-refresh");
  expect(app.shows("id:admin-apps-group-pending")).toBe(false);
  await app.press("id:apps-create-open");
  await app.waitFor("id:apps-create-form");
  expect(app.enabled("id:apps-create-submit")).toBe(false);
  await app.type("id:apps-create-name", "Deploy bot");
  await app.type("id:apps-create-description", "Deploys releases");
  await app.press("id:apps-create-submit");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({
    name: "Deploy bot",
    description: "Deploys releases",
    manifest: {
      scopes: ["messages:read", "messages:write", "dm:write", "ui:write"],
      events: ["message.created", "app.mentioned"],
      transport: "websocket",
      dm_enabled: true,
    },
  });
  await app.waitFor("id:admin-app-info");
  await app.waitFor("id:apps-tab-edit");
  await app.press("id:apps-tab-edit");
  await app.waitFor("id:app-edit-panel");
  await app.waitFor("id:app-edit-event-filter");
  expect(app.value("id:app-edit-name")).toBe("Deploy bot");
  expect(app.accessibility("id:app-edit-scope-messages_read")?.checked).toBe("true");
  expect(app.enabled("id:app-edit-scope-messages_read")).toBe(false);
  await app.type("id:app-edit-event-filter", "reaction");
  await app.waitFor("id:app-edit-event-reaction_added");
  await app.waitUntil(
    () => app.accessibility("id:app-edit-event-reaction_added")?.checked === "false",
  );
  await app.press("id:app-edit-event-reaction_added");
  await app.waitUntil(
    () => app.accessibility("id:app-edit-scope-reactions_write")?.checked === "true",
  );
  await app.press("id:app-edit-availability-workspace");
  await app.waitUntil(
    () =>
      app.accessibility("id:app-edit-scope-messages_read_addressed")?.checked ===
      "true",
  );
  await app.press("id:app-edit-transport-http");
  await app.waitFor("id:app-edit-event-url");
  await app.type("id:app-edit-event-url", "https://deploy.example/events");
  await app.clear("id:app-edit-description");
  await app.type("id:app-edit-description", "Deploys safely");
  await app.type("id:app-edit-commands", "deploy");
  await app.press("id:app-edit-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toMatchObject({
    name: "Deploy bot",
    description: "Deploys safely",
    icon_url: null,
    bot_username: null,
    expected_updated_at: "2026-12-30T00:00:00Z",
  });
  const savedManifest = (patchBodies[0] as { manifest: Record<string, unknown> }).manifest;
  expect(savedManifest).toMatchObject({
    scopes: [
      "messages:read",
      "messages:write",
      "dm:write",
      "ui:write",
      "reactions:write",
      "messages:read.addressed",
    ],
    events: ["message.created", "app.mentioned", "reaction.added"],
    transport: "http",
    event_url: "https://deploy.example/events",
    dm_enabled: true,
    commands: ["deploy"],
    command_availability: "workspace",
  });
  await app.waitFor("id:app-edit-saved");
  await app.waitUntil(() => app.enabled("id:app-edit-save") === false);

  await app.clear("id:app-edit-name");
  await app.type("id:app-edit-name", "Deploy bot 2");
  await app.press("id:app-edit-save");
  await app.waitUntil(() => patchBodies.length === 2);
  expect((patchBodies[1] as Record<string, unknown>).expected_updated_at).toBe(
    "2026-12-31T00:00:00Z",
  );
  await app.waitFor("id:app-edit-conflict");
  await app.waitFor("id:app-edit-reload");
  await app.press("id:app-edit-reload");
  await app.waitFor("id:app-edit-conflict", { state: "gone" });
  await app.waitUntil(
    () => app.value("id:app-edit-name") === "Deploy bot server",
  );
});

test("shows app credentials, issues tokens and secrets, revokes credentials, and retries deliveries", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const detail = {
    id: "echo",
    name: "Echo",
    description: "Echo app",
    icon_url: null,
    bot_user_id: "bot-echo",
    owner_id: "u1",
    status: "installed",
    revision: 1,
    manifest: {
      scopes: ["messages:read", "messages:write"],
      events: ["message.created"],
      notification_only: false,
      dm_enabled: false,
      transport: "http",
      event_url: "https://echo.example/events",
    },
    can_manage: true,
    role: "owner",
    system_key: null,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "echo_bot",
    installation: {
      revision: 1,
      active: true,
      transport: "http",
      event_url: "https://echo.example/events",
      endpoint_verified_at: "2026-12-30T00:00:00Z",
      rate_limit_per_minute: 120,
    },
  };
  let credentials: Record<string, unknown>[] = [
    {
      id: "cred-1",
      user_id: null,
      scopes: ["messages:read"],
      expires_at: "2099-01-01T00:00:00Z",
      refresh_expires_at: "2099-01-02T00:00:00Z",
      revoked_at: null,
    },
    {
      id: "cred-old",
      user_id: "u2",
      scopes: ["dm:write"],
      expires_at: "2020-01-01T00:00:00Z",
      refresh_expires_at: "2020-01-02T00:00:00Z",
      revoked_at: "2025-01-01T00:00:00Z",
    },
  ];
  let deliveries: Record<string, unknown>[] = [    {
      id: "del-1",
      event_id: "e1",
      type: "message.created",
      attempts: 1,
      acked_at: "2026-12-30T00:01:00Z",
      last_error: null,
      created_at: "2026-12-30T00:00:00Z",
    },
    {
      id: "del-2",
      event_id: "e2",
      type: "reaction.added",
      attempts: 2,
      acked_at: null,
      last_error: "timeout",
      created_at: "2026-12-30T00:02:00Z",
    },
  ];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/apps": {
        status: 200,
        body: [
          {
            id: "echo",
            name: "Echo",
            description: "Echo app",
            icon_url: null,
            bot_user_id: "bot-echo",
            owner_id: "u1",
            status: "installed",
            revision: 1,
            manifest: detail.manifest,
            can_manage: true,
            role: "owner",
            system_key: null,
          },
        ],
      },
      "GET https://zoo.test/api/apps/echo": { status: 200, body: detail },
      "GET https://zoo.test/api/apps/echo/records/credentials": () => ({
        status: 200,
        body: credentials,
      }),
      "POST https://zoo.test/api/apps/echo/actions/token": () => {
        credentials = [
          {
            id: "cred-new",
            user_id: null,
            scopes: ["messages:read", "messages:write"],
            expires_at: "2099-01-03T00:00:00Z",
            refresh_expires_at: "2099-01-04T00:00:00Z",
            revoked_at: null,
          },
          ...credentials,
        ];
        return {
          status: 200,
          body: {
            access_token: "zoo_at_test",
            refresh_token: "zoo_rt_test",
            expires_in: 3600,
            token_type: "Bearer",
            scopes: ["messages:read", "messages:write"],
          },
        };
      },
      "POST https://zoo.test/api/apps/echo/actions/connection": {
        status: 200,
        body: { signing_secret: "zoo_sign_test" },
      },
      "POST https://zoo.test/api/apps/echo/actions/rotate-signing-secret": {
        status: 200,
        body: { signing_secret: "zoo_sign_new" },
      },
      "DELETE https://zoo.test/api/apps/echo/credentials/cred-1": () => {
        credentials = credentials.map((credential) =>
          credential.id === "cred-1"
            ? { ...credential, revoked_at: "2026-12-30T01:00:00Z" }
            : credential,
        );
        return { status: 200, body: { ok: true } };
      },
      "GET https://zoo.test/api/apps/echo/deliveries": () => ({
        status: 200,
        body: deliveries,
      }),
      "POST https://zoo.test/api/apps/echo/deliveries/del-2/retry": () => {
        deliveries = deliveries.map((delivery) =>
          delivery.id === "del-2"
            ? { ...delivery, last_error: null }
            : delivery,
        );
        return { status: 200, body: { id: "del-2" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-apps");
  await app.press("id:settings-apps");
  await app.waitFor("id:admin-app-row-echo");
  await app.press("id:admin-app-row-echo");
  await app.waitFor("id:apps-tab-credentials");
  await app.press("id:apps-tab-credentials");
  await app.waitFor("id:app-credentials");
  await app.waitFor("id:app-credential-cred-1");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("Bot");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("messages:read");
  expect(app.texts("id:app-credential-cred-1").join(" ")).toContain("Active");
  expect(app.texts("id:app-credential-cred-old").join(" ")).toContain("Revoked");
  expect(app.shows("id:app-credential-revoke-cred-old")).toBe(false);

  await app.press("id:app-issue-token");
  await app.waitUntil(() =>
    app.requests().some((request) => request.url.endsWith("/api/apps/echo/actions/token")),
  );
  await app.waitFor("id:app-token-value");
  expect(app.texts("id:app-token-value").join(" ")).toContain("zoo_at_test");
  expect(app.texts("id:app-credentials").join(" ")).toContain(
    "This value is shown only now.",
  );
  await app.waitFor("id:app-credential-cred-new");
  await app.press("id:app-show-secret");
  await app.waitFor("id:app-secret-value");
  expect(app.texts("id:app-secret-value").join(" ")).toBe("zoo_sign_test");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Regenerate");
    return "Regenerate";
  });
  await app.press("id:app-rotate-secret");
  await app.waitUntil(() =>
    app
      .requests()
      .some((request) => request.url.endsWith("/actions/rotate-signing-secret")),
  );
  await app.waitUntil(
    () => app.texts("id:app-secret-value").join(" ") === "zoo_sign_new",
  );
  await app.press("id:app-credential-revoke-cred-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/apps/echo/credentials/cred-1"),
      ),
  );
  await app.waitUntil(() =>
    app.texts("id:app-credential-cred-1").join(" ").includes("Revoked"),
  );
  expect(app.shows("id:app-credential-revoke-cred-1")).toBe(false);

  await app.press("id:apps-tab-deliveries");
  await app.waitFor("id:app-delivery-del-1");
  await app.waitFor("id:app-delivery-del-2");
  expect(app.texts("id:app-delivery-del-1").join(" ")).toContain("Delivered");
  const pendingText = app.texts("id:app-delivery-del-2").join(" ");
  expect(pendingText).toContain("Pending");
  expect(pendingText).toContain("timeout");
  await app.press("id:app-delivery-retry-del-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/apps/echo/deliveries/del-2/retry"),
      ),
  );
  await app.waitUntil(
    () => !app.texts("id:app-delivery-del-2").join(" ").includes("timeout"),
  );
});
