import { asBoolean, asString, parseJsonObject } from "./types";

export interface AdminUsers {
  user_ids: string[];
  protected_user_ids: string[];
}

export interface DefaultChannelSettings {
  channel_ids: string[];
  channels: { id: string; channel_name: string }[];
}

export interface ThemeTopic {
  prefix: string;
  name: string;
}

export interface HomeSettings {
  ltl_channel_pattern: string;
  can_manage: boolean;
}

export interface AppPostingSettings {
  unjoined_posts_enabled: boolean;
}

export type IntegrationWorkerMode = "embedded" | "dedicated" | "off";

export interface IntegrationStatus {
  id: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  worker_mode: IntegrationWorkerMode;
  queue: { due: number; capped: boolean } | null;
}

export type SlackImportStatus =
  | "uploading"
  | "analyzing"
  | "ready"
  | "importing"
  | "fetching_files"
  | "completed"
  | "failed"
  | "cancelled";

const SLACK_IMPORT_STATUSES: readonly SlackImportStatus[] = [
  "uploading",
  "analyzing",
  "ready",
  "importing",
  "fetching_files",
  "completed",
  "failed",
  "cancelled",
];

/** Worker is still processing the job and the UI needs to watch it. */
export const SLACK_IMPORT_RUNNING: readonly SlackImportStatus[] = [
  "uploading",
  "analyzing",
  "importing",
  "fetching_files",
];

export interface SlackChannelSummary {
  slack_channel_id: string;
  name: string;
  is_private: boolean;
  is_archived: boolean;
  members: number;
  creator: string;
  message_count: number;
  suggested_name: string;
  name_taken: boolean;
  existing_channel: {
    id: string;
    name: string;
    is_private?: boolean;
    import_kind?: "created" | "existing" | null;
    imported_at?: string | null;
  } | null;
  existing_hidden: boolean;
  same_name_channel: { id: string; name: string; is_private: boolean } | null;
  deleted_channel: string | null;
}

export interface SlackImport {
  id: string;
  status: SlackImportStatus;
  file_name: string;
  file_size: number;
  team_id: string | null;
  analysis: {
    team_id: string;
    user_count: number;
    channels: SlackChannelSummary[];
  } | null;
  total_messages: number;
  processed_messages: number;
  total_files: number;
  processed_files: number;
  pending_files: number;
  failed_files: number;
  skipped_files: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  source_id: string | null;
}

export type SlackChannelMapping =
  | {
      slack_channel_id: string;
      action: "create";
      name: string;
      is_private: boolean;
      archive?: boolean;
    }
  | { slack_channel_id: string; action: "existing"; channel_id: string }
  | { slack_channel_id: string; action: "skip" };

export interface SlackImportCreateResponse {
  import: SlackImport;
  upload_url: string;
  upload_headers: Record<string, string>;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (text === null) return null;
    result.push(text);
  }
  return result;
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function nullableString(value: unknown): string | null {
  const text = asString(value);
  return text && text.trim() !== "" ? text : null;
}

export function normalizeAdminUsers(value: unknown): AdminUsers | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const userIds = stringList(object.user_ids);
  if (!userIds) return null;
  const protectedIds =
    object.protected_user_ids === undefined ? [] : stringList(object.protected_user_ids);
  if (!protectedIds) return null;
  return { user_ids: userIds, protected_user_ids: protectedIds };
}

export function normalizeDefaultChannelSettings(
  value: unknown,
): DefaultChannelSettings | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const channelIds = stringList(object.channel_ids);
  if (!channelIds || !Array.isArray(object.channels)) return null;
  const channels: DefaultChannelSettings["channels"] = [];
  for (const entry of object.channels) {
    const channel = parseJsonObject(entry);
    const id = asString(channel?.id);
    const name = asString(channel?.channel_name);
    if (!channel || !id || name === null) return null;
    channels.push({ id, channel_name: name });
  }
  return { channel_ids: channelIds, channels };
}

export function normalizeThemeTopics(value: unknown): ThemeTopic[] | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.topics)) return null;
  const topics: ThemeTopic[] = [];
  for (const entry of object.topics) {
    const topic = parseJsonObject(entry);
    const prefix = asString(topic?.prefix);
    const name = asString(topic?.name);
    if (!topic || prefix === null || name === null) return null;
    topics.push({ prefix, name });
  }
  return topics;
}

export function normalizeHomeSettings(value: unknown): HomeSettings | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const pattern = asString(object.ltl_channel_pattern);
  if (pattern === null || typeof object.can_manage !== "boolean") return null;
  return { ltl_channel_pattern: pattern, can_manage: object.can_manage };
}

export function normalizeAppPostingSettings(
  value: unknown,
): AppPostingSettings | null {
  const object = parseJsonObject(value);
  if (!object || typeof object.unjoined_posts_enabled !== "boolean") return null;
  return { unjoined_posts_enabled: object.unjoined_posts_enabled };
}

export function normalizeIntegrationStatuses(
  value: unknown,
): IntegrationStatus[] | null {
  if (!Array.isArray(value)) return null;
  const result: IntegrationStatus[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    if (!object) return null;
    const id = asString(object.id);
    const name = asString(object.name);
    const mode = object.worker_mode;
    if (
      !id ||
      name === null ||
      (mode !== "embedded" && mode !== "dedicated" && mode !== "off")
    ) {
      return null;
    }
    const rawQueue = parseJsonObject(object.queue);
    const queue = rawQueue
      ? {
          due: numberValue(rawQueue.due),
          capped: asBoolean(rawQueue.capped),
        }
      : null;
    result.push({
      id,
      name,
      enabled: asBoolean(object.enabled),
      configured: asBoolean(object.configured),
      worker_mode: mode,
      queue,
    });
  }
  return result;
}

function normalizeSlackChannelSummary(value: unknown): SlackChannelSummary | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const slackChannelId = asString(object.slack_channel_id);
  const name = asString(object.name);
  if (!slackChannelId || name === null) return null;
  const rawExisting = parseJsonObject(object.existing_channel);
  const existingId = asString(rawExisting?.id);
  const existingName = asString(rawExisting?.name);
  const rawKind = rawExisting?.import_kind;
  const importKind: "created" | "existing" | undefined =
    rawKind === "created" || rawKind === "existing" ? rawKind : undefined;
  const existingChannel =
    rawExisting && existingId && existingName !== null
      ? {
          id: existingId,
          name: existingName,
          ...(rawExisting.is_private === undefined
            ? {}
            : { is_private: asBoolean(rawExisting.is_private) }),
          ...(importKind ? { import_kind: importKind } : {}),
          ...(rawExisting.imported_at === undefined
            ? {}
            : { imported_at: nullableString(rawExisting.imported_at) }),
        }
      : null;
  const rawSameName = parseJsonObject(object.same_name_channel);
  const sameNameId = asString(rawSameName?.id);
  const sameNameName = asString(rawSameName?.name);
  const suggested = asString(object.suggested_name) ?? name;
  return {
    slack_channel_id: slackChannelId,
    name,
    is_private: asBoolean(object.is_private),
    is_archived: asBoolean(object.is_archived),
    members: numberValue(object.members),
    creator: asString(object.creator) ?? "",
    message_count: numberValue(object.message_count),
    suggested_name: suggested,
    name_taken: asBoolean(object.name_taken),
    existing_channel: existingChannel,
    existing_hidden: asBoolean(object.existing_hidden),
    same_name_channel:
      rawSameName && sameNameId && sameNameName !== null
        ? {
            id: sameNameId,
            name: sameNameName,
            is_private: asBoolean(rawSameName.is_private),
          }
        : null,
    deleted_channel: nullableString(object.deleted_channel),
  };
}

function normalizeSlackAnalysis(value: unknown): SlackImport["analysis"] {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.channels)) return null;
  const channels: SlackChannelSummary[] = [];
  for (const entry of object.channels) {
    const channel = normalizeSlackChannelSummary(entry);
    if (channel) channels.push(channel);
  }
  return {
    team_id: asString(object.team_id) ?? "",
    user_count: numberValue(object.user_count),
    channels,
  };
}

export function normalizeSlackImport(value: unknown): SlackImport | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const status = object.status;
  if (
    !id ||
    typeof status !== "string" ||
    !SLACK_IMPORT_STATUSES.includes(status as SlackImportStatus)
  ) {
    return null;
  }
  return {
    id,
    status: status as SlackImportStatus,
    file_name: asString(object.file_name) ?? "",
    file_size: numberValue(object.file_size),
    team_id: nullableString(object.team_id),
    analysis: normalizeSlackAnalysis(object.analysis),
    total_messages: numberValue(object.total_messages),
    processed_messages: numberValue(object.processed_messages),
    total_files: numberValue(object.total_files),
    processed_files: numberValue(object.processed_files),
    pending_files: numberValue(object.pending_files),
    failed_files: numberValue(object.failed_files),
    skipped_files: numberValue(object.skipped_files),
    error: nullableString(object.error),
    created_at: asString(object.created_at) ?? "",
    finished_at: nullableString(object.finished_at),
    source_id: nullableString(object.source_id),
  };
}

export function normalizeSlackImportList(value: unknown): SlackImport[] | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.imports)) return null;
  const imports: SlackImport[] = [];
  for (const entry of object.imports) {
    const job = normalizeSlackImport(entry);
    if (!job) return null;
    imports.push(job);
  }
  return imports;
}

export function normalizeSlackImportCreateResponse(
  value: unknown,
): SlackImportCreateResponse | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const job = normalizeSlackImport(object.import);
  const uploadUrl = asString(object.upload_url);
  const rawHeaders = parseJsonObject(object.upload_headers);
  if (!job || !uploadUrl || !rawHeaders) return null;
  const uploadHeaders: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(rawHeaders)) {
    const text = asString(headerValue);
    if (text !== null) uploadHeaders[key] = text;
  }
  return { import: job, upload_url: uploadUrl, upload_headers: uploadHeaders };
}

export const MAX_CHANNEL_NAME_LENGTH = 80;
const CHANNEL_NAME_PATTERN = /^[\p{L}\p{M}\p{N}_-]+$/u;

export type ChannelNameError = "empty" | "tooLong" | "invalidCharacters";

/** Matches Rust's `chars().count()` by counting code points. */
export function channelNameLength(value: string): number {
  return Array.from(value).length;
}

export function validateChannelNamePrefix(prefix: string): ChannelNameError | null {
  if (prefix.trim().length === 0) return "empty";
  if (channelNameLength(prefix) > MAX_CHANNEL_NAME_LENGTH) return "tooLong";
  if (!CHANNEL_NAME_PATTERN.test(prefix)) return "invalidCharacters";
  return null;
}

/** The same validation the backend applies to `PATCH /api/workspace/theme-topics`. */
export function validateThemeTopics(topics: ThemeTopic[]): boolean {
  if (topics.length > 100) return false;
  const prefixes = new Set<string>();
  for (const topic of topics) {
    if (topic.prefix === "" || prefixes.has(topic.prefix)) return false;
    if (validateChannelNamePrefix(topic.prefix) !== null) return false;
    prefixes.add(topic.prefix);
    const name = topic.name.trim();
    if (
      name === "" ||
      channelNameLength(name) > 80 ||
      /\p{Cc}/u.test(name)
    ) {
      return false;
    }
  }
  return true;
}

/** Identifies the job list for clearing stale operation errors, ignoring progress counters. */
export function slackImportsSnapshot(imports: SlackImport[]): string {
  return JSON.stringify(imports.map((job) => [job.id, job.status]));
}

/** An uploaded export ZIP. Import runs have a `source_id`. */
export function isSlackExport(job: SlackImport): boolean {
  return job.source_id === null;
}

export function splitSlackImports(imports: SlackImport[]): {
  cards: SlackImport[];
  history: SlackImport[];
} {
  const exports = imports.filter(
    (job) => isSlackExport(job) && job.status !== "cancelled" && job.status !== "completed",
  );
  const runs = imports.filter(
    (job) => !isSlackExport(job) && job.status !== "completed" && job.status !== "cancelled",
  );
  const latest = imports.find((job) => !isSlackExport(job) && job.status === "completed");
  const cards = [...exports, ...(runs.length > 0 ? runs : latest ? [latest] : [])];
  return { cards, history: imports.filter((job) => !cards.includes(job)) };
}

export function retryableFiles(job: SlackImport): number {
  return job.status === "completed"
    ? job.pending_files + job.failed_files + job.skipped_files
    : 0;
}

export function defaultMappings(channels: SlackChannelSummary[]): SlackChannelMapping[] {
  return channels.map((channel) => ({
    slack_channel_id: channel.slack_channel_id,
    action: "skip",
  }));
}

export type SlackTargetChoice = { id: string; channel_name: string; is_private: boolean };

export function targetChoices(
  channel: SlackChannelSummary,
  targets: SlackTargetChoice[],
): SlackTargetChoice[] {
  const existing = channel.existing_channel;
  const choices = channel.is_private
    ? targets.filter((target) => target.is_private || target.id === existing?.id)
    : targets;
  if (!existing || choices.some((target) => target.id === existing.id)) return choices;
  return [
    {
      id: existing.id,
      channel_name: existing.name,
      is_private: existing.is_private ?? channel.is_private,
    },
    ...choices,
  ];
}

export function mappingFor(
  channel: SlackChannelSummary,
  action: SlackChannelMapping["action"],
  targets: { id: string }[],
): SlackChannelMapping {
  const base = { slack_channel_id: channel.slack_channel_id };
  if (action === "skip") return { ...base, action };
  if (action === "existing") {
    return {
      ...base,
      action,
      channel_id: channel.existing_channel?.id ?? targets[0]?.id ?? "",
    };
  }
  return { ...base, action, name: channel.suggested_name, is_private: channel.is_private };
}

function isFixedTarget(channel: SlackChannelSummary): boolean {
  return (
    channel.existing_channel !== null ||
    channel.existing_hidden ||
    channel.deleted_channel !== null
  );
}

export function applyBulkAction(
  channels: SlackChannelSummary[],
  mappings: SlackChannelMapping[],
  action: "create" | "skip",
): SlackChannelMapping[] {
  return mappings.map((current, index) => {
    const channel = channels[index];
    if (action === "skip") return { slack_channel_id: current.slack_channel_id, action: "skip" };
    if (!channel || isFixedTarget(channel) || current.action === "create") return current;
    return mappingFor(channel, "create", []);
  });
}

export function applyBulkArchive(
  mappings: SlackChannelMapping[],
  archive: boolean,
): SlackChannelMapping[] {
  return mappings.map((mapping) =>
    mapping.action === "create" ? { ...mapping, archive } : mapping,
  );
}
