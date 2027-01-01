import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { type StubRequest, baseRoutes } from "./harness";

test("hides administration settings from non-administrators", async () => {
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
  await app.press("text:Settings");
  await app.waitFor("text:Alice");
  expect(app.shows("id:settings-admin-section")).toBe(false);
  expect(app.shows("id:settings-admin")).toBe(false);
});

test("administrators change member roles and see last-admin protection", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const adminBodies: unknown[] = [];
  let patchCount = 0;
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
      "GET https://zoo.test/api/users/admins": {
        body: { user_ids: ["u1"], protected_user_ids: [] },
      },
      "PATCH https://zoo.test/api/users/u2/admin": (request: StubRequest) => {
        patchCount += 1;
        adminBodies.push(JSON.parse(request.body ?? "{}"));
        if (patchCount === 2) {
          return { status: 409, body: { error: "last admin cannot be removed" } };
        }
        return {
          status: 200,
          body: {
            data: {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              is_admin: true,
            },
            txid: "1",
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-roles");
  await app.press("id:admin-menu-roles");
  await app.waitFor("id:admin-role-row-u2");
  await app.waitFor("id:admin-role-badge-u1");
  await app.waitUntil(() => app.enabled("id:admin-role-action-u2"));
  expect(app.enabled("id:admin-role-action-u1")).toBe(false);
  expect(app.texts("id:admin-role-row-u2").join(" ")).toContain("Bob");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Make administrator");
    expect(dialog.message ?? "").toContain("Bob");
    return "Make administrator";
  });
  await app.press("id:admin-role-action-u2");
  await app.waitUntil(() => patchCount === 1);
  expect(adminBodies[0]).toEqual({ is_admin: true });
  await app.waitFor("id:admin-role-badge-u2");
  await app.waitFor("text:Remove administrator");

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove administrator");
    return "Remove administrator";
  });
  await app.press("id:admin-role-action-u2");
  await app.waitUntil(() => patchCount === 2);
  expect(adminBodies[1]).toEqual({ is_admin: false });
  await app.waitFor("id:admin-roles-error");
  expect(app.texts("id:admin-roles-error").join(" ")).toContain(
    "The last administrator or fixed development administrator cannot be removed.",
  );

  await app.type("id:admin-roles-search", "bob");
  await app.waitFor("id:admin-role-row-u1", { state: "gone" });
  expect(app.shows("id:admin-role-row-u2")).toBe(true);
});

test("saves default channels and reloads after an unavailable channel", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patchBodies: unknown[] = [];
  let getCount = 0;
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
      "GET https://zoo.test/api/workspace/default-channels": () => {
        getCount += 1;
        return {
          status: 200,
          body:
            getCount === 1
              ? {
                  channel_ids: ["c1"],
                  channels: [
                    { id: "c1", channel_name: "general" },
                    { id: "c2", channel_name: "random" },
                  ],
                }
              : {
                  channel_ids: ["c1"],
                  channels: [{ id: "c1", channel_name: "general" }],
                },
        };
      },
      "PATCH https://zoo.test/api/workspace/default-channels": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          channel_ids: string[];
        };
        patchBodies.push(body);
        if (patchBodies.length === 1) {
          return {
            status: 400,
            body: {
              code: "default_channel_unavailable",
              error: "Default channels must be active public channels",
            },
          };
        }
        return {
          status: 200,
          body: {
            channel_ids: body.channel_ids,
            channels: [{ id: "c1", channel_name: "general" }],
          },
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-defaults");
  await app.press("id:admin-menu-defaults");
  await app.waitFor("id:admin-default-channel-c2");
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c1")?.checked === "true",
  );
  expect(app.accessibility("id:admin-default-channel-c2")?.checked).toBe("false");
  await app.press("id:admin-default-channel-c2");
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c2")?.checked === "true",
  );
  await app.press("id:admin-defaults-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toEqual({ channel_ids: ["c1", "c2"] });
  await app.waitFor("id:admin-defaults-refreshed");
  await app.waitFor("id:admin-default-channel-c2", { state: "gone" });
  await app.waitUntil(
    () => app.accessibility("id:admin-default-channel-c1")?.checked === "true",
  );
  await app.waitUntil(() => app.enabled("id:admin-defaults-save"));
  await app.press("id:admin-defaults-save");
  await app.waitUntil(() => patchBodies.length === 2);
  expect(patchBodies[1]).toEqual({ channel_ids: ["c1"] });
  await app.waitFor("id:admin-defaults-saved");
});

test("validates and saves theme topics", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const patchBodies: unknown[] = [];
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
      "GET https://zoo.test/api/workspace/theme-topics": {
        body: { topics: [{ prefix: "z-", name: "Zoo" }] },
      },
      "PATCH https://zoo.test/api/workspace/theme-topics": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          topics: { prefix: string; name: string }[];
        };
        patchBodies.push(body);
        return { status: 200, body };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-topics");
  await app.press("id:admin-menu-topics");
  await app.waitFor("id:admin-topic-prefix-0");
  expect(app.value("id:admin-topic-prefix-0")).toBe("z-");
  expect(app.value("id:admin-topic-name-0")).toBe("Zoo");
  await app.press("id:admin-topic-add");
  await app.waitFor("id:admin-topic-prefix-1");
  await app.type("id:admin-topic-prefix-1", "bad prefix");
  await app.type("id:admin-topic-name-1", "Design");
  await app.press("id:admin-topic-save");
  await app.waitFor("id:admin-topics-invalid");
  expect(patchBodies.length).toBe(0);
  await app.clear("id:admin-topic-prefix-1");
  await app.type("id:admin-topic-prefix-1", "d-");
  await app.press("id:admin-topic-save");
  await app.waitUntil(() => patchBodies.length === 1);
  expect(patchBodies[0]).toEqual({
    topics: [
      { prefix: "z-", name: "Zoo" },
      { prefix: "d-", name: "Design" },
    ],
  });
  await app.waitFor("id:admin-topics-saved");
});

test("updates the local timeline rule and app posting settings", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const putBodies: unknown[] = [];
  const appPatchBodies: unknown[] = [];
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
      "GET https://zoo.test/api/home/settings": {
        body: { ltl_channel_pattern: "^public-", can_manage: true },
      },
      "PUT https://zoo.test/api/home/settings": (request: StubRequest) => {
        putBodies.push(JSON.parse(request.body ?? "{}"));
        if (putBodies.length === 1) {
          return { status: 400, body: { error: "Invalid channel regular expression" } };
        }
        return { status: 200, body: { ltl_channel_pattern: "^public-.*$" } };
      },
      "GET https://zoo.test/api/workspace/app-settings": {
        body: { unjoined_posts_enabled: true },
      },
      "PATCH https://zoo.test/api/workspace/app-settings": (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as {
          unjoined_posts_enabled: boolean;
        };
        appPatchBodies.push(body);
        return { status: 200, body };
      },
      "GET https://zoo.test/api/apps": { status: 200, body: [] },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-ltl");
  await app.press("id:admin-menu-ltl");
  await app.waitFor("id:admin-ltl-input");
  expect(app.value("id:admin-ltl-input")).toBe("^public-");
  await app.clear("id:admin-ltl-input");
  await app.type("id:admin-ltl-input", "^public-.*$");
  await app.press("id:admin-ltl-save");
  await app.waitUntil(() => putBodies.length === 1);
  expect(putBodies[0]).toEqual({ ltl_channel_pattern: "^public-.*$" });
  await app.waitFor("id:admin-ltl-error");
  expect(app.texts("id:admin-ltl-error").join(" ")).toContain(
    "Enter a valid regular expression of up to 200 characters.",
  );
  await app.press("id:admin-ltl-save");
  await app.waitUntil(() => putBodies.length === 2);
  await app.waitFor("id:admin-ltl-saved");

  await app.press("id:admin-back");
  await app.waitFor("id:admin-menu-apps");
  await app.press("id:admin-menu-apps");
  await app.waitFor("id:admin-app-posting-toggle");
  await app.waitUntil(
    () => app.accessibility("id:admin-app-posting-toggle")?.checked === "true",
  );
  await app.press("id:admin-app-posting-toggle");
  await app.waitUntil(() => appPatchBodies.length === 1);
  expect(appPatchBodies[0]).toEqual({ unjoined_posts_enabled: false });
  await app.waitUntil(
    () => app.accessibility("id:admin-app-posting-toggle")?.checked === "false",
  );
  await app.waitFor("id:admin-app-posting-saved");
  await app.press("id:admin-app-posting-open-apps");
  await app.waitFor("id:admin-apps-refresh");
});

test("loads integration status with retry", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let getCount = 0;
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
      "GET https://zoo.test/api/integrations/status": () => {
        getCount += 1;
        if (getCount === 1) {
          return { status: 500, body: { error: "boom" } };
        }
        return {
          status: 200,
          body: [
            {
              id: "slack",
              name: "Slack",
              enabled: true,
              configured: false,
              worker_mode: "dedicated",
              queue: { due: 100, capped: true },
            },
            {
              id: "activitypub",
              name: "ActivityPub",
              enabled: false,
              configured: true,
              worker_mode: "off",
              queue: null,
            },
          ],
        };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-integrations");
  await app.press("id:admin-menu-integrations");
  await app.waitFor("id:admin-integrations-error");
  await app.press("id:admin-integrations-retry");
  await app.waitFor("id:admin-integration-slack");
  const slackTexts = app.texts("id:admin-integration-slack").join(" ");
  expect(slackTexts).toContain("Slack");
  expect(slackTexts).toContain("Account linking configuration");
  expect(slackTexts).toContain("Unconfigured");
  expect(slackTexts).toContain("Dedicated process");
  expect(slackTexts).toContain("More than 100");
  const apubTexts = app.texts("id:admin-integration-activitypub").join(" ");
  expect(apubTexts).toContain("ActivityPub");
  expect(apubTexts).toContain("Configuration");
  expect(apubTexts).toContain("Configured");
  expect(apubTexts).toContain("Off");
  expect(apubTexts).toContain("Unavailable");
});

test("uploads, maps, and starts a Slack import", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const uploadBody = (status: "uploading" | "ready" | "importing" | "completed") => ({
    id: status === "importing" || status === "completed" ? "run-1" : "exp-1",
    status,
    file_name: "export.zip",
    file_size: 4,
    team_id: "T1",
    analysis:
      status === "ready"
        ? {
            team_id: "T1",
            user_count: 2,
            channels: [
              {
                slack_channel_id: "C1",
                name: "general",
                is_private: false,
                is_archived: false,
                members: 3,
                creator: "U1",
                message_count: 10,
                suggested_name: "slack-general",
                name_taken: false,
                existing_channel: null,
              },
            ],
          }
        : null,
    total_messages: status === "importing" ? 10 : 0,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
    error: null,
    created_at: "2026-12-30T00:00:00Z",
    finished_at: null,
    source_id: status === "importing" || status === "completed" ? "exp-1" : null,
  });
  let currentImports: unknown[] = [];
  const startBodies: unknown[] = [];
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
      "GET https://zoo.test/api/admin/slack-imports": () => ({
        status: 200,
        body: { imports: currentImports },
      }),
      "POST https://zoo.test/api/admin/slack-imports": (request: StubRequest) => {
        expect(JSON.parse(request.body ?? "{}")).toEqual({
          file_name: "export.zip",
          file_size: 4,
        });
        return {
          status: 200,
          body: {
            import: uploadBody("uploading"),
            upload_url: "https://upload.test/slack-exp-1",
            upload_headers: { "content-type": "application/zip" },
          },
        };
      },
      "PUT https://upload.test/slack-exp-1": {
        status: 200,
        body: "",
      },
      "POST https://zoo.test/api/admin/slack-imports/exp-1/uploaded": {
        status: 200,
        body: uploadBody("ready"),
      },
      "POST https://zoo.test/api/admin/slack-imports/exp-1/start": (
        request: StubRequest,
      ) => {
        startBodies.push(JSON.parse(request.body ?? "{}"));
        const run = uploadBody("importing");
        currentImports = [run, uploadBody("ready")];
        return { status: 200, body: run };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-choose-file");
  app.onPick(() => [
    {
      name: "export.zip",
      type: "application/zip",
      data: new Uint8Array([1, 2, 3, 4]),
    },
  ]);
  await app.press("id:slack-choose-file");
  await app.waitFor("id:slack-channel-C1");
  const upload = app
    .requests()
    .find(
      (request) =>
        request.method === "PUT" &&
        request.url === "https://upload.test/slack-exp-1",
    );
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("application/zip");
  expect(
    app
      .requests()
      .some((request) =>
        request.url.endsWith("/api/admin/slack-imports/exp-1/uploaded"),
      ),
  ).toBe(true);
  await app.press("id:slack-action-C1-create");
  await app.waitUntil(
    () => app.value("id:slack-channel-name-C1") === "slack-general",
  );
  await app.clear("id:slack-channel-name-C1");
  await app.type("id:slack-channel-name-C1", "slack-general-jp");
  await app.press("id:slack-start");
  await app.waitUntil(() => startBodies.length === 1);
  expect(startBodies[0]).toEqual({
    mappings: [
      {
        slack_channel_id: "C1",
        action: "create",
        name: "slack-general-jp",
        is_private: false,
      },
    ],
  });
  await app.waitFor("id:slack-import-run-1");
  expect(app.texts("id:slack-import-status-run-1").join(" ")).toBe("Importing");
  expect(app.texts("id:slack-import-run-1").join(" ")).toContain("0 / 10 messages");
});

test("cancels a stored Slack ZIP and fetches attachments", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const readyExport = {
    id: "exp-2",
    status: "ready",
    file_name: "export.zip",
    file_size: 4,
    team_id: "T1",
    analysis: {
      team_id: "T1",
      user_count: 2,
      channels: [
        {
          slack_channel_id: "C1",
          name: "general",
          is_private: false,
          is_archived: false,
          members: 3,
          creator: "U1",
          message_count: 10,
          suggested_name: "slack-general",
          name_taken: false,
          existing_channel: null,
        },
        {
          slack_channel_id: "C2",
          name: "random",
          is_private: false,
          is_archived: false,
          members: 2,
          creator: "U2",
          message_count: 5,
          suggested_name: "slack-random",
          name_taken: false,
          existing_channel: { id: "c2", name: "random" },
        },
      ],
    },
    total_messages: 0,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
    error: null,
    created_at: "2026-12-30T00:00:00Z",
    finished_at: null,
    source_id: null,
  };
  const completedRun = {
    ...readyExport,
    id: "run-2",
    status: "completed",
    analysis: null,
    total_messages: 5,
    processed_messages: 5,
    pending_files: 1,
    failed_files: 1,
    source_id: "exp-2",
  };
  const cancelledExport = {
    ...readyExport,
    id: "exp-2",
    status: "cancelled",
    analysis: null,
  };
  const fetchingRun = {
    ...completedRun,
    status: "fetching_files",
    total_files: 2,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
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
      "GET https://zoo.test/api/admin/slack-imports": {
        status: 200,
        body: { imports: [readyExport, completedRun] },
      },
      "DELETE https://zoo.test/api/admin/slack-imports/exp-2": {
        status: 200,
        body: cancelledExport,
      },
      "POST https://zoo.test/api/admin/slack-imports/run-2/fetch-files": {
        status: 200,
        body: fetchingRun,
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-channel-C1");
  await app.waitFor("id:slack-channel-C2");
  await app.press("id:slack-bulk-create");
  await app.waitUntil(
    () => app.value("id:slack-channel-name-C1") === "slack-general",
  );
  expect(app.shows("id:slack-channel-name-C2")).toBe(false);
  await app.press("id:slack-action-C1-existing");
  await app.waitFor("id:slack-target-C1-c2");
  await app.press("id:slack-target-C1-c2");
  expect(app.shows("id:slack-channel-name-C1")).toBe(false);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete the stored ZIP?");
    return "Delete ZIP";
  });
  await app.press("id:slack-cancel-exp-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/admin/slack-imports/exp-2"),
      ),
  );
  await app.waitFor("id:slack-history-exp-2");
  await app.waitFor("id:slack-import-exp-2", { state: "gone" });

  await app.press("id:slack-fetch-files-run-2");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/api/admin/slack-imports/run-2/fetch-files"),
      ),
  );
  await app.waitFor("id:slack-import-run-2");
  await app.waitUntil(
    () => app.texts("id:slack-import-status-run-2").join(" ").length > 0,
  );
  await app.waitFor("text:0 / 2 attachments");
});

test("shows a forbidden error when Slack import listing is denied", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let getCount = 0;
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
      "GET https://zoo.test/api/admin/slack-imports": () => {
        getCount += 1;
        if (getCount === 1) {
          return {
            status: 403,
            body: { error: "Only workspace admins can import from Slack" },
          };
        }
        return { status: 200, body: { imports: [] } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-admin");
  await app.press("id:settings-admin");
  await app.waitFor("id:admin-menu-slack");
  await app.press("id:admin-menu-slack");
  await app.waitFor("id:slack-load-error");
  expect(app.texts("id:slack-load-error").join(" ")).toContain(
    "Only admins can import from Slack.",
  );
  await app.press("id:slack-retry");
  await app.waitFor("id:slack-load-error", { state: "gone" });
  await app.waitFor("id:slack-choose-file");
});
