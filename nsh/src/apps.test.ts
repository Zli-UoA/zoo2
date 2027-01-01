import { expect, test } from "nsh/test";
import {
  APP_AUDIT_PAGE,
  NEW_APP_MANIFEST,
  appAccess,
  appCredentialState,
  appDraftIsDirty,
  appSaveBody,
  approvalWarnings,
  canManageWebhookChannel,
  collaboratorCandidates,
  draftFromDetail,
  endpointCheck,
  eventsNeedingScope,
  groupApps,
  normalizeAppAuditEntries,
  normalizeAppCollaborators,
  normalizeAppCredentials,
  normalizeAppDeliveries,
  normalizeAppDetail,
  normalizeAppList,
  normalizeAppManifest,
  normalizeAppSummary,
  normalizeAppVersions,
  normalizeAppWebhooks,
  normalizeChannelWebhook,
  normalizeEventCatalog,
  requiredScopes,
  revisionChanges,
  settingScopes,
  toggleEvent,
  updateDraftList,
  webhookApps,
  withSettingScopes,
  type AppSummary,
} from "./apps";
import type { Channel, User } from "./types";

function app(overrides: Partial<AppSummary> = {}): AppSummary {
  return {
    id: "app-1",
    name: "App",
    description: "",
    icon_url: null,
    bot_user_id: "bot-1",
    owner_id: "u1",
    status: "installed",
    revision: 1,
    manifest: normalizeAppManifest({}),
    can_manage: true,
    role: "owner",
    system_key: null,
    ...overrides,
  };
}

test("normalizes app manifests with backend defaults", () => {
  expect(normalizeAppManifest(undefined)).toEqual({
    scopes: [],
    events: [],
    notification_only: false,
    include_bot_events: false,
    dm_enabled: false,
    transport: "websocket",
    event_url: null,
    redirect_uris: [],
    commands: [],
    shortcuts: [],
    message_shortcuts: [],
    link_domains: [],
    functions: [],
    user_connections: false,
    command_availability: "joined",
  });
  expect(
    normalizeAppManifest({
      scopes: ["messages:read", 3],
      events: ["message.created"],
      notification_only: "f",
      transport: "http",
      event_url: "https://example.com/events",
      commands: ["deploy"],
      command_availability: "workspace",
      user_connections: "t",
    }),
  ).toMatchObject({
    scopes: ["messages:read", "3"],
    events: ["message.created"],
    transport: "http",
    event_url: "https://example.com/events",
    commands: ["deploy"],
    command_availability: "workspace",
    user_connections: true,
  });
  expect(
    normalizeAppManifest('{"scopes":["dm:write"],"transport":"invalid"}'),
  ).toMatchObject({
    scopes: ["dm:write"],
    transport: "websocket",
  });
});

test("normalizes app summaries, details and lists", () => {
  const summary = {
    id: "app-1",
    name: "Deploy bot",
    description: "Deploys things",
    icon_url: "https://example.com/icon.png",
    bot_user_id: "bot-1",
    owner_id: "u1",
    status: "pending",
    revision: "3",
    manifest: {
      scopes: ["messages:read", "messages:read.addressed"],
      events: ["message.created"],
      transport: "http",
      event_url: "https://example.com/events",
    },
    can_manage: true,
    role: "admin",
    system_key: null,
  };
  expect(normalizeAppSummary(summary)).toMatchObject({
    id: "app-1",
    name: "Deploy bot",
    status: "pending",
    revision: 3,
    can_manage: true,
    role: "admin",
    manifest: {
      scopes: ["messages:read", "messages:read.addressed"],
      events: ["message.created"],
      transport: "http",
      event_url: "https://example.com/events",
    },
  });
  expect(normalizeAppSummary({ ...summary, status: "unknown" })).toBeNull();
  expect(normalizeAppSummary({ ...summary, id: "" })).toBeNull();
  expect(normalizeAppList([summary])?.[0].id).toBe("app-1");
  expect(normalizeAppList([{ ...summary, status: "unknown" }])).toBeNull();
  expect(normalizeAppList({ apps: [summary] })).toBeNull();

  expect(
    normalizeAppDetail({
      ...summary,
      updated_at: "2026-01-01T00:00:00Z",
      bot_username: "deploy_bot",
      installation: {
        revision: 2,
        active: true,
        transport: "http",
        event_url: "https://example.com/events",
        endpoint_verified_at: null,
        rate_limit_per_minute: 60,
      },
    }),
  ).toMatchObject({
    bot_username: "deploy_bot",
    updated_at: "2026-01-01T00:00:00Z",
    installation: {
      revision: 2,
      active: true,
      transport: "http",
      rate_limit_per_minute: 60,
    },
  });
  expect(
    normalizeAppDetail({
      ...summary,
      updated_at: "2026-01-01T00:00:00Z",
      installation: null,
    })?.installation,
  ).toBeNull();
});

test("groups apps like the Web console and hides pending queue from members", () => {
  const apps = [
    app({ id: "mine-draft", owner_id: "me", status: "draft" }),
    app({ id: "review", owner_id: "other", status: "pending", can_manage: true }),
    app({ id: "shared", owner_id: "other", status: "installed", can_manage: false }),
    app({ id: "off", owner_id: "other", status: "disabled", can_manage: true }),
    app({ id: "wip", owner_id: "other", status: "draft", can_manage: true }),
    app({ id: "my-pending", owner_id: "me", status: "pending" }),
  ];
  const adminGroups = groupApps(apps, "me", true);
  expect(adminGroups.map((group) => group.key)).toEqual([
    "pending",
    "mine",
    "installed",
    "other",
  ]);
  expect(adminGroups[0].apps.map((item) => item.id)).toEqual([
    "review",
    "my-pending",
  ]);
  expect(adminGroups[1].apps.map((item) => item.id)).toEqual([
    "mine-draft",
    "my-pending",
  ]);
  expect(adminGroups[2].apps.map((item) => item.id)).toEqual(["shared"]);
  expect(adminGroups[3].apps.map((item) => item.id)).toEqual(["off", "wip"]);

  const memberGroups = groupApps(apps, "me", false);
  expect(memberGroups.map((group) => group.key)).toEqual([
    "mine",
    "installed",
    "other",
  ]);
  expect(memberGroups[0].apps.map((item) => item.id)).toEqual([
    "mine-draft",
    "my-pending",
  ]);

  expect(groupApps([app({ id: "shared", owner_id: "other" })], "me", false)).toEqual([
    { key: "mine", apps: [] },
    {
      key: "installed",
      apps: [app({ id: "shared", owner_id: "other" })],
    },
  ]);
});

test("uses the server app access and mirrors the Web fallback", () => {
  expect(
    appAccess(
      { owner_id: "me", can_manage: false, role: "collaborator" },
      "me",
      true,
    ),
  ).toEqual({ canManage: false, canAdminister: false });
  expect(
    appAccess(
      { owner_id: "other", can_manage: true, role: "collaborator" },
      "me",
      true,
    ),
  ).toEqual({ canManage: true, canAdminister: false });
  expect(
    appAccess(
      { owner_id: "other", can_manage: true, role: "admin" },
      "me",
      true,
    ),
  ).toEqual({ canManage: true, canAdminister: true });
  expect(
    appAccess(
      { owner_id: "me", can_manage: true, role: null },
      "me",
      false,
    ),
  ).toEqual({ canManage: true, canAdminister: true });
});

test("warns on approval for unjoined-channel capabilities", () => {
  expect(approvalWarnings(normalizeAppManifest({}))).toEqual([]);
  expect(
    approvalWarnings({
      scopes: ["messages:read.addressed", "messages:write.unjoined"],
    }),
  ).toEqual(["addressed", "unjoined"]);
  expect(
    approvalWarnings({
      scopes: [],
      command_availability: "workspace",
    }),
  ).toEqual(["workspaceCommands"]);
  expect(
    approvalWarnings({
      scopes: ["messages:read.addressed", "messages:write.unjoined"],
      command_availability: "workspace",
    }),
  ).toEqual(["addressed", "workspaceCommands", "unjoined"]);
});

test("normalizes the event catalog and mirrors event scope rules", () => {
  const catalog = normalizeEventCatalog({
    native_events: [
      { name: "message.created", scope: "messages:read", audience: "channel" },
      { name: "message.updated", scope: "messages:read", audience: "channel" },
      { name: "reaction.added", scope: "reactions:write", audience: "channel" },
      { name: "member.joined", scope: "channels:read", audience: "channel" },
    ],
    aliases: [{ alias: "message", event: "message.created" }],
  });
  expect(catalog?.native_events.length).toBe(4);
  expect(catalog?.aliases).toEqual([{ alias: "message", event: "message.created" }]);
  expect(normalizeEventCatalog({ native_events: [{}] })).toBeNull();
  expect(requiredScopes(catalog, "message")).toEqual(["messages:read"]);
  expect(requiredScopes(catalog, "reaction.added")).toEqual(["reactions:write"]);
  expect(requiredScopes(null, "reaction.added")).toEqual([]);

  let manifest = normalizeAppManifest({});
  manifest = toggleEvent(manifest, catalog, "reaction.added", true);
  expect(manifest.events).toEqual(["reaction.added"]);
  expect(manifest.scopes).toEqual(["reactions:write"]);
  expect(eventsNeedingScope(manifest, catalog, "reactions:write")).toEqual([
    "reaction.added",
  ]);
  manifest = toggleEvent(manifest, catalog, "reaction.added", false);
  expect(manifest.events).toEqual([]);
  expect(manifest.scopes).toEqual(["reactions:write"]);

  expect(
    withSettingScopes(
      normalizeAppManifest({
        dm_enabled: true,
        message_shortcuts: ["pin"],
        functions: ["run"],
        user_connections: true,
        command_availability: "workspace",
      }),
    ).scopes,
  ).toEqual([
    "functions:execute",
    "users:write",
    "messages:read",
    "dm:write",
    "messages:read.addressed",
  ]);
  expect(
    settingScopes(
      normalizeAppManifest({
        scopes: ["messages:write.unjoined"],
      }),
    ),
  ).toEqual({ "messages:write": ["messages:write.unjoined"] });
  expect(Object.keys(settingScopes(normalizeAppManifest({})))).toEqual([]);
});

test("builds app drafts, list fields, and PATCH save bodies", () => {
  const detail = normalizeAppDetail({
    id: "echo",
    name: "Echo",
    description: "Echo app",
    icon_url: null,
    bot_user_id: "bot",
    owner_id: "me",
    status: "installed",
    revision: 2,
    manifest: {
      scopes: ["messages:read"],
      events: ["message.created"],
      transport: "http",
      event_url: "https://example.com/events",
      commands: ["deploy"],
      redirect_uris: ["https://example.com/callback"],
    },
    can_manage: true,
    role: "owner",
    system_key: null,
    updated_at: "2026-12-30T00:00:00Z",
    bot_username: "echo_bot",
    installation: null,
  })!;
  const saved = draftFromDetail(detail);
  expect(saved.listText.commands).toBe("deploy");
  expect(saved.listText.redirect_uris).toBe("https://example.com/callback");
  expect(saved.bot_username).toBe("echo_bot");
  expect(appDraftIsDirty(saved, saved)).toBe(false);

  let draft = {
    ...saved,
    name: " Echo 2 ",
    description: "Updated",
    icon_url: "https://example.com/icon.png",
    bot_username: "echo_bot_2",
  };
  draft = updateDraftList(draft, "message_shortcuts", "pin\n");
  draft = updateDraftList(draft, "functions", "run");
  draft = {
    ...draft,
    manifest: withSettingScopes({
      ...draft.manifest,
      dm_enabled: true,
      command_availability: "workspace",
    }),
  };
  expect(appDraftIsDirty(saved, draft)).toBe(true);
  const body = appSaveBody(draft, saved, detail.updated_at);
  expect(body).toMatchObject({
    name: "Echo 2",
    description: "Updated",
    icon_url: "https://example.com/icon.png",
    bot_username: "echo_bot_2",
    expected_updated_at: "2026-12-30T00:00:00Z",
  });
  const manifest = body.manifest as ReturnType<typeof normalizeAppManifest>;
  expect(manifest.scopes).toEqual([
    "messages:read",
    "functions:execute",
    "dm:write",
    "messages:read.addressed",
  ]);
  expect(manifest.command_availability).toBe("workspace");
  expect(manifest.event_url).toBe("https://example.com/events");
  expect(manifest.message_shortcuts).toEqual(["pin"]);
  expect(manifest.functions).toEqual(["run"]);
  const savedManifest = appSaveBody(saved, saved, detail.updated_at)
    .manifest as Record<string, unknown>;
  expect("command_availability" in savedManifest).toBe(false);
  expect(NEW_APP_MANIFEST.scopes).toContain("messages:read");
});

test("normalizes credentials and deliveries and computes credential state", () => {
  const credentials = normalizeAppCredentials([
    {
      id: "cred-1",
      user_id: null,
      scopes: ["messages:read"],
      expires_at: "2099-01-01T00:00:00Z",
      refresh_expires_at: "2099-01-02T00:00:00Z",
      revoked_at: null,
    },
    {
      id: "cred-2",
      user_id: "u1",
      scopes: [],
      expires_at: "2020-01-01T00:00:00Z",
      refresh_expires_at: "2099-01-02T00:00:00Z",
      revoked_at: null,
    },
  ])!;
  const now = new Date("2026-01-01T00:00:00Z");
  expect(appCredentialState(credentials[0], now)).toBe("active");
  expect(appCredentialState(credentials[1], now)).toBe("refreshable");
  expect(
    appCredentialState(
      { ...credentials[1], refresh_expires_at: "2020-01-02T00:00:00Z" },
      now,
    ),
  ).toBe("expired");
  expect(
    appCredentialState(
      { ...credentials[0], revoked_at: "2025-01-01T00:00:00Z" },
      now,
    ),
  ).toBe("revoked");
  expect(normalizeAppCredentials([{ id: "bad" }, null])).toBeNull();

  const deliveries = normalizeAppDeliveries([
    {
      id: "delivery-1",
      event_id: "e1",
      type: "message.created",
      attempts: "2",
      acked_at: null,
      last_error: "timeout",
      created_at: "2026-01-01T00:00:00Z",
    },
  ])!;
  expect(deliveries[0]).toEqual({
    id: "delivery-1",
    event_id: "e1",
    type: "message.created",
    attempts: 2,
    acked_at: null,
    last_error: "timeout",
    created_at: "2026-01-01T00:00:00Z",
  });
  expect(normalizeAppDeliveries([{ type: "bad" }])).toBeNull();
});

test("normalizes collaborators, versions, audit logs and webhooks", () => {
  const collaborators = normalizeAppCollaborators([
    { user_id: "u2", added_by: "u1", created_at: "2026-01-01T00:00:00Z" },
  ])!;
  expect(collaborators).toEqual([
    { user_id: "u2", added_by: "u1", created_at: "2026-01-01T00:00:00Z" },
  ]);
  expect(normalizeAppCollaborators([{ added_by: "u1" }])).toBeNull();
  expect(normalizeAppCollaborators({})).toBeNull();

  const versions = normalizeAppVersions([
    {
      revision: 2,
      manifest: { scopes: ["messages:read"] },
      created_at: "2026-01-02T00:00:00Z",
    },
    {
      revision: 1,
      manifest: '{"notification_only":true}',
      created_at: "2026-01-01T00:00:00Z",
    },
  ])!;
  expect(versions[0].revision).toBe(2);
  expect(versions[0].manifest.transport).toBe("websocket");
  expect(versions[0].manifest.scopes).toEqual(["messages:read"]);
  expect(versions[1].manifest.notification_only).toBe(true);
  expect(normalizeAppVersions([{ revision: 0, manifest: {} }])).toBeNull();
  expect(normalizeAppVersions("bad")).toBeNull();
  expect(
    normalizeAppVersions([{ revision: 1, manifest: {}, created_at: "t" }])![0]
      .manifest,
  ).toEqual(normalizeAppManifest({}));

  expect(
    normalizeAppAuditEntries([
      {
        id: "a1",
        actor_id: "u1",
        action: "collaborator.added",
        target_user_id: "u2",
        created_at: "2026-01-02T00:00:00Z",
      },
      {
        id: "a2",
        actor_id: "u2",
        action: "app.updated",
        target_user_id: null,
        created_at: "2026-01-01T00:00:00Z",
      },
    ]),
  ).toEqual([
    {
      id: "a1",
      actor_id: "u1",
      action: "collaborator.added",
      target_user_id: "u2",
      created_at: "2026-01-02T00:00:00Z",
    },
    {
      id: "a2",
      actor_id: "u2",
      action: "app.updated",
      target_user_id: null,
      created_at: "2026-01-01T00:00:00Z",
    },
  ]);
  expect(normalizeAppAuditEntries([{ action: "app.updated" }])).toBeNull();
  expect(APP_AUDIT_PAGE).toBe(100);

  const webhook = normalizeChannelWebhook({
    id: "wh1",
    name: "Alerts",
    bot_user_id: "bot1",
    path: "/api/webhooks/wh1?token=secret",
    created_at: "2026-01-01T00:00:00Z",
  })!;
  expect(webhook.path).toBe("/api/webhooks/wh1?token=secret");
  expect(normalizeChannelWebhook({ id: "wh1" })).toBeNull();
  const scoped = {
    ...webhook,
    channel_id: "c1",
    channel_name: "general",
  };
  expect(
    normalizeAppWebhooks({ webhooks: [scoped], hidden_count: "2" }),
  ).toEqual({ webhooks: [scoped], hidden_count: 2 });
  expect(normalizeAppWebhooks({ webhooks: [webhook] })).toBeNull();
  expect(normalizeAppWebhooks({ webhooks: [] })).toEqual({
    webhooks: [],
    hidden_count: 0,
  });
  expect(normalizeAppWebhooks([])).toBeNull();
});

test("computes revision changes and endpoint verification states", () => {
  expect(revisionChanges(undefined, {})).toEqual([]);
  const previous = {
    scopes: ["messages:read"],
    events: ["message.created"],
    transport: "http" as const,
    event_url: "https://a.example/events",
  };
  expect(revisionChanges(previous, { ...previous })).toEqual([]);
  expect(
    revisionChanges(previous, {
      ...previous,
      scopes: ["messages:read", "dm:write"],
      dm_enabled: true,
      event_url: "https://b.example/events",
    }),
  ).toEqual(["scopes", "dm_enabled", "event_url"]);

  const detail = normalizeAppDetail({
    id: "app-1",
    name: "App",
    description: "",
    icon_url: null,
    bot_user_id: "bot-1",
    owner_id: "me",
    status: "installed",
    revision: 2,
    manifest: {
      transport: "http",
      event_url: "https://approved.example/events",
    },
    can_manage: true,
    role: "owner",
    system_key: null,
    updated_at: "2026-01-01T00:00:00Z",
    installation: {
      revision: 2,
      active: true,
      transport: "http",
      event_url: "https://approved.example/events",
      endpoint_verified_at: null,
      rate_limit_per_minute: null,
    },
  })!;
  const draft = draftFromDetail(detail);
  expect(endpointCheck(detail, draft)).toEqual({
    state: "ready",
    url: "https://approved.example/events",
    pendingUrl: null,
  });
  expect(
    endpointCheck(detail, {
      ...draft,
      manifest: {
        ...draft.manifest,
        event_url: "https://draft.example/events",
      },
    }),
  ).toEqual({
    state: "ready",
    url: "https://approved.example/events",
    pendingUrl: "https://draft.example/events",
  });
  expect(
    endpointCheck(detail, {
      ...draft,
      manifest: { ...draft.manifest, transport: "websocket" },
    }),
  ).toEqual({
    state: "ready",
    url: "https://approved.example/events",
    pendingUrl: null,
  });
  expect(endpointCheck({ installation: null }, draft)).toEqual({
    state: "unapproved",
  });
  expect(
    endpointCheck(
      { installation: { ...detail.installation!, active: false } },
      draft,
    ),
  ).toEqual({ state: "unapproved" });
  expect(
    endpointCheck(
      { installation: { ...detail.installation!, transport: "websocket" } },
      draft,
    ),
  ).toEqual({ state: "not-http" });
  expect(
    endpointCheck(
      { installation: { ...detail.installation!, event_url: null } },
      draft,
    ),
  ).toEqual({ state: "not-http" });
});

function candidateUser(overrides: Partial<User> = {}): User {
  return {
    id: "u1",
    user_name: "alice",
    display_name: "Alice",
    avatar_url: null,
    is_bot: false,
    is_guest: false,
    is_deactivated: false,
    ...overrides,
  };
}

function webhookChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: "c1",
    channel_name: "general",
    description: null,
    created_user_id: "u1",
    is_private: false,
    is_dm: false,
    encrypted: false,
    membership_epoch: 0,
    archive_at: null,
    deleted_at: null,
    created_at: null,
    ...overrides,
  };
}

test("filters collaborator candidates and manageable webhook channels and apps", () => {
  const users = [
    candidateUser({ id: "bot", user_name: "bot", display_name: "Bot", is_bot: true }),
    candidateUser({
      id: "off",
      user_name: "carol",
      display_name: "Carol",
      is_deactivated: true,
    }),
    candidateUser({ id: "taken", user_name: "alice", display_name: "Alice" }),
    candidateUser({ id: "bob", user_name: "bob", display_name: "Bob" }),
    candidateUser({ id: "bobby", user_name: "bobby", display_name: "Bobby" }),
    candidateUser({ id: "prefix", user_name: "carolyn", display_name: "Carolyn" }),
    candidateUser({ id: "match", user_name: "xcarol", display_name: "Carol Match" }),
  ];
  const taken = new Set(["taken"]);
  expect(collaboratorCandidates(users, taken, "   ")).toEqual([]);
  expect(collaboratorCandidates(users, taken, "carol").map((user) => user.id)).toEqual([
    "prefix",
    "match",
  ]);
  expect(collaboratorCandidates(users, taken, "bob").map((user) => user.id)).toEqual([
    "bob",
    "bobby",
  ]);
  expect(collaboratorCandidates(users, taken, "alice")).toEqual([]);
  expect(collaboratorCandidates(users, taken, "bot")).toEqual([]);

  const many = Array.from({ length: 12 }, (_, index) =>
    candidateUser({
      id: `u${index}`,
      user_name: `member${index}`,
      display_name: `Member ${index}`,
    }),
  );
  expect(collaboratorCandidates(many, [], "member")).toHaveLength(8);
  const exact = candidateUser({ id: "exact", user_name: "x", display_name: "Exact" });
  const prefixes = Array.from({ length: 10 }, (_, index) =>
    candidateUser({
      id: `p${index}`,
      user_name: `x${index}`,
      display_name: `Prefix ${index}`,
    }),
  );
  expect(
    collaboratorCandidates([...prefixes, exact], [], "x").map((user) => user.id)[0],
  ).toBe("exact");

  expect(canManageWebhookChannel(webhookChannel(), "u1", false)).toBe(true);
  expect(
    canManageWebhookChannel(webhookChannel({ created_user_id: "u2" }), "u1", false),
  ).toBe(false);
  expect(
    canManageWebhookChannel(webhookChannel({ created_user_id: "u2" }), "u1", true),
  ).toBe(true);
  expect(canManageWebhookChannel(webhookChannel(), null, false)).toBe(false);
  expect(
    canManageWebhookChannel(webhookChannel({ is_dm: true }), "u1", true),
  ).toBe(false);
  expect(
    canManageWebhookChannel(
      webhookChannel({ archive_at: "2026-01-01T00:00:00Z" }),
      "u1",
      true,
    ),
  ).toBe(false);
  expect(
    canManageWebhookChannel(
      webhookChannel({ deleted_at: "2026-01-01T00:00:00Z" }),
      "u1",
      true,
    ),
  ).toBe(false);

  const appList = [
    app({
      id: "notify",
      status: "installed",
      can_manage: true,
      manifest: normalizeAppManifest({ notification_only: true }),
    }),
    app({
      id: "regular",
      status: "installed",
      can_manage: true,
      manifest: normalizeAppManifest({}),
    }),
    app({
      id: "unmanaged",
      status: "installed",
      can_manage: false,
      manifest: normalizeAppManifest({ notification_only: true }),
    }),
    app({
      id: "draft",
      status: "draft",
      can_manage: true,
      manifest: normalizeAppManifest({ notification_only: true }),
    }),
  ];
  expect(webhookApps(appList).map((item) => item.id)).toEqual(["notify"]);
});
