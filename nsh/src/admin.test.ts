import { expect, test } from "nsh/test";
import {
  applyBulkAction,
  applyBulkArchive,
  channelNameLength,
  defaultMappings,
  isSlackExport,
  mappingFor,
  normalizeAdminUsers,
  normalizeAppPostingSettings,
  normalizeDefaultChannelSettings,
  normalizeHomeSettings,
  normalizeIntegrationStatuses,
  normalizeSlackImport,
  normalizeSlackImportCreateResponse,
  normalizeSlackImportList,
  normalizeThemeTopics,
  retryableFiles,
  slackImportsSnapshot,
  splitSlackImports,
  targetChoices,
  validateChannelNamePrefix,
  validateThemeTopics,
  type SlackChannelSummary,
  type SlackImport,
  type SlackImportStatus,
} from "./admin";

function slackChannel(
  overrides: Partial<SlackChannelSummary> = {},
): SlackChannelSummary {
  return {
    slack_channel_id: "C1",
    name: "general",
    is_private: false,
    is_archived: false,
    members: 1,
    creator: "U1",
    message_count: 1,
    suggested_name: "slack-general",
    name_taken: false,
    existing_channel: null,
    existing_hidden: false,
    same_name_channel: null,
    deleted_channel: null,
    ...overrides,
  };
}

function slackJob(
  id: string,
  status: SlackImportStatus,
  source_id: string | null = null,
): SlackImport {
  return {
    id,
    status,
    file_name: "export.zip",
    file_size: 10,
    team_id: null,
    analysis: null,
    total_messages: 0,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: 0,
    failed_files: 0,
    skipped_files: 0,
    error: null,
    created_at: "2026-01-01T00:00:00Z",
    finished_at: null,
    source_id,
  };
}

test("normalizes administrator API responses", () => {
  expect(normalizeAdminUsers({ user_ids: ["u1"], protected_user_ids: ["u1"] })).toEqual({
    user_ids: ["u1"],
    protected_user_ids: ["u1"],
  });
  expect(normalizeAdminUsers({ user_ids: ["u1"] })).toEqual({
    user_ids: ["u1"],
    protected_user_ids: [],
  });
  expect(normalizeAdminUsers({ user_ids: "u1" })).toBeNull();

  expect(
    normalizeDefaultChannelSettings({
      channel_ids: ["c1"],
      channels: [{ id: "c1", channel_name: "general" }],
    }),
  ).toEqual({
    channel_ids: ["c1"],
    channels: [{ id: "c1", channel_name: "general" }],
  });
  expect(normalizeDefaultChannelSettings({ channel_ids: [], channels: [{}] })).toBeNull();
  expect(normalizeThemeTopics({ topics: [{ prefix: "z-", name: "Zoo" }] })).toEqual([
    { prefix: "z-", name: "Zoo" },
  ]);
  expect(normalizeThemeTopics({ topics: [{ prefix: 1 }] })).toBeNull();
  expect(normalizeHomeSettings({ ltl_channel_pattern: "^public-", can_manage: true })).toEqual({
    ltl_channel_pattern: "^public-",
    can_manage: true,
  });
  expect(normalizeHomeSettings({ ltl_channel_pattern: "", can_manage: "yes" })).toBeNull();
  expect(normalizeAppPostingSettings({ unjoined_posts_enabled: false })).toEqual({
    unjoined_posts_enabled: false,
  });
  expect(normalizeAppPostingSettings({ unjoined_posts_enabled: "false" })).toBeNull();
});

test("normalizes integration statuses and tolerates unavailable queues", () => {
  expect(
    normalizeIntegrationStatuses([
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
    ]),
  ).toEqual([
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
  ]);
  expect(normalizeIntegrationStatuses({ integrations: [] })).toBeNull();
  expect(
    normalizeIntegrationStatuses([
      {
        id: "slack",
        name: "Slack",
        enabled: true,
        configured: false,
        worker_mode: "invalid",
      },
    ]),
  ).toBeNull();
});

test("validates theme topics with the same rules as the backend", () => {
  expect(channelNameLength("a😀b")).toBe(3);
  expect(validateChannelNamePrefix("z_")).toBeNull();
  expect(validateChannelNamePrefix("")).toBe("empty");
  expect(validateChannelNamePrefix("bad prefix")).toBe("invalidCharacters");
  expect(validateChannelNamePrefix("a".repeat(81))).toBe("tooLong");

  expect(
    validateThemeTopics([
      { prefix: "z-", name: "Zoo" },
      { prefix: "デザイン-", name: " デザイン " },
    ]),
  ).toBe(true);
  expect(
    validateThemeTopics([
      { prefix: "z-", name: "Zoo" },
      { prefix: "z-", name: "Other" },
    ]),
  ).toBe(false);
  expect(validateThemeTopics([{ prefix: "z-", name: "  " }])).toBe(false);
  expect(validateThemeTopics([{ prefix: "z-", name: "bad\nname" }])).toBe(false);
  expect(
    validateThemeTopics([{ prefix: "z-", name: "a".repeat(81) }]),
  ).toBe(false);
  expect(
    validateThemeTopics(
      Array.from({ length: 101 }, (_, index) => ({
        prefix: `p${index}-`,
        name: "Topic",
      })),
    ),
  ).toBe(false);
});

test("normalizes Slack imports and upload responses", () => {
  const raw = {
    id: "exp-1",
    status: "ready",
    file_name: "export.zip",
    file_size: "1024",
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
          members: 2,
          creator: "U1",
          message_count: 12,
          suggested_name: "slack-general",
          name_taken: true,
          existing_channel: {
            id: "ch-random",
            name: "random",
            is_private: false,
            import_kind: "existing",
            imported_at: "2026-01-01T00:00:00Z",
          },
          deleted_channel: null,
        },
      ],
    },
    total_messages: 12,
    processed_messages: 0,
    total_files: 0,
    processed_files: 0,
    pending_files: "1",
    failed_files: 2,
    skipped_files: 3,
    error: "",
    created_at: "2026-01-01T00:00:00Z",
    finished_at: null,
    source_id: null,
  };
  expect(normalizeSlackImport(raw)).toMatchObject({
    id: "exp-1",
    status: "ready",
    file_size: 1024,
    pending_files: 1,
    failed_files: 2,
    skipped_files: 3,
    error: null,
    source_id: null,
    analysis: {
      team_id: "T1",
      user_count: 2,
      channels: [
        {
          slack_channel_id: "C1",
          name: "general",
          suggested_name: "slack-general",
          existing_channel: {
            id: "ch-random",
            name: "random",
            import_kind: "existing",
            imported_at: "2026-01-01T00:00:00Z",
          },
          existing_hidden: false,
          deleted_channel: null,
        },
      ],
    },
  });
  expect(normalizeSlackImport({ ...raw, status: "unknown" })).toBeNull();
  expect(normalizeSlackImportList({ imports: [raw] })?.[0].id).toBe("exp-1");
  expect(normalizeSlackImportList({ imports: [{ id: "bad" }] })).toBeNull();
  expect(
    normalizeSlackImportCreateResponse({
      import: raw,
      upload_url: "https://upload.test/exp-1",
      upload_headers: { "content-type": "application/zip" },
    }),
  ).toEqual({
    import: normalizeSlackImport(raw),
    upload_url: "https://upload.test/exp-1",
    upload_headers: { "content-type": "application/zip" },
  });
  expect(normalizeSlackImportCreateResponse({ import: raw })).toBeNull();
});

test("ports Slack import mapping and split rules", () => {
  expect(defaultMappings([slackChannel(), slackChannel({ slack_channel_id: "C2" })])).toEqual([
    { slack_channel_id: "C1", action: "skip" },
    { slack_channel_id: "C2", action: "skip" },
  ]);
  const targets = [{ id: "channel-random" }];
  expect(mappingFor(slackChannel({ is_private: true }), "create", targets)).toEqual({
    slack_channel_id: "C1",
    action: "create",
    name: "slack-general",
    is_private: true,
  });
  expect(
    mappingFor(
      slackChannel({ existing_channel: { id: "old", name: "old" } }),
      "existing",
      targets,
    ),
  ).toEqual({
    slack_channel_id: "C1",
    action: "existing",
    channel_id: "old",
  });
  expect(mappingFor(slackChannel(), "existing", targets)).toMatchObject({
    channel_id: "channel-random",
  });

  const channels = [
    slackChannel({ slack_channel_id: "C1", name: "general" }),
    slackChannel({
      slack_channel_id: "C2",
      name: "random",
      existing_channel: { id: "z-random", name: "random" },
    }),
    slackChannel({
      slack_channel_id: "C3",
      name: "design",
      deleted_channel: "slack-design",
    }),
    slackChannel({
      slack_channel_id: "C4",
      name: "dev",
      is_private: true,
      suggested_name: "slack-dev",
    }),
  ];
  const created = applyBulkAction(channels, defaultMappings(channels), "create");
  expect(created).toEqual([
    { slack_channel_id: "C1", action: "create", name: "slack-general", is_private: false },
    { slack_channel_id: "C2", action: "skip" },
    { slack_channel_id: "C3", action: "skip" },
    { slack_channel_id: "C4", action: "create", name: "slack-dev", is_private: true },
  ]);
  expect(applyBulkArchive(created, true)[0]).toMatchObject({
    action: "create",
    archive: true,
  });
  expect(applyBulkAction(channels, created, "skip")).toEqual(defaultMappings(channels));

  const targetList = [
    { id: "public", channel_name: "public", is_private: false },
    { id: "secret", channel_name: "secret", is_private: true },
  ];
  expect(targetChoices(slackChannel({ is_private: true }), targetList).map((t) => t.id)).toEqual([
    "secret",
  ]);
  expect(
    targetChoices(
      slackChannel({
        is_private: true,
        existing_channel: { id: "old", name: "old-secret", is_private: true },
      }),
      targetList,
    ).map((t) => t.id),
  ).toEqual(["old", "secret"]);

  const imports = [
    slackJob("run-b", "importing", "export"),
    slackJob("run-a", "failed", "export"),
    slackJob("export", "ready"),
    slackJob("run-z", "completed", "export"),
    slackJob("old", "cancelled"),
  ];
  const { cards, history } = splitSlackImports(imports);
  expect(cards.map((job) => job.id)).toEqual(["export", "run-b", "run-a"]);
  expect(history.map((job) => job.id)).toEqual(["run-z", "old"]);
  expect(splitSlackImports(imports.slice(2)).cards.map((job) => job.id)).toEqual([
    "export",
    "run-z",
  ]);
  expect(isSlackExport(imports[0])).toBe(false);
  expect(isSlackExport(imports[2])).toBe(true);
  expect(
    retryableFiles({
      ...slackJob("run", "completed", "export"),
      pending_files: 1,
      failed_files: 2,
      skipped_files: 3,
    }),
  ).toBe(6);
  expect(retryableFiles(slackJob("run", "importing", "export"))).toBe(0);
  expect(
    slackImportsSnapshot([
      { ...slackJob("run", "importing", "export"), processed_messages: 1 },
    ]),
  ).toBe(
    slackImportsSnapshot([
      { ...slackJob("run", "importing", "export"), processed_messages: 9 },
    ]),
  );
  expect(
    slackImportsSnapshot([{ ...slackJob("run", "importing", "export") }]),
  ).not.toBe(slackImportsSnapshot([slackJob("run", "completed", "export")]));
});
