import {
  asBoolean,
  asString,
  parseJsonObject,
  parseTimestamp,
  type Channel,
  type User,
} from "./types";

export type AppStatus = "draft" | "pending" | "installed" | "disabled";
export type AppRole = "owner" | "admin" | "collaborator";
export type AppAction = "submit" | "install" | "disable" | "delete";

const APP_STATUSES: readonly AppStatus[] = [
  "draft",
  "pending",
  "installed",
  "disabled",
];
const APP_ROLES: readonly AppRole[] = ["owner", "admin", "collaborator"];

export interface AppManifest {
  scopes: string[];
  events: string[];
  notification_only: boolean;
  include_bot_events: boolean;
  dm_enabled: boolean;
  transport: "websocket" | "http";
  event_url: string | null;
  redirect_uris: string[];
  commands: string[];
  shortcuts: string[];
  message_shortcuts: string[];
  link_domains: string[];
  functions: string[];
  user_connections: boolean;
  command_availability: "joined" | "workspace";
}

export interface AppInstallation {
  revision: number;
  active: boolean;
  transport: string | null;
  event_url: string | null;
  endpoint_verified_at: string | null;
  rate_limit_per_minute: number | null;
}

export interface AppSummary {
  id: string;
  name: string;
  description: string;
  icon_url: string | null;
  bot_user_id: string;
  owner_id: string;
  status: AppStatus;
  revision: number;
  manifest: AppManifest;
  can_manage: boolean;
  role: AppRole | null;
  system_key: string | null;
}

export interface AppDetail extends AppSummary {
  updated_at: string;
  bot_username: string | null;
  installation: AppInstallation | null;
}

export type AppAccess = {
  canManage: boolean;
  canAdminister: boolean;
};

export type ApprovalWarning = "addressed" | "workspaceCommands" | "unjoined";

export type AppGroupKey = "pending" | "mine" | "installed" | "other";

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (text !== null) result.push(text);
  }
  return result;
}

function nullableString(value: unknown): string | null {
  const text = asString(value);
  return text && text.trim() !== "" ? text : null;
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** Mirrors the backend defaults for omitted manifest fields. */
export function normalizeAppManifest(value: unknown): AppManifest {
  const object = parseJsonObject(value) ?? {};
  const transport = object.transport === "http" ? "http" : "websocket";
  return {
    scopes: stringList(object.scopes),
    events: stringList(object.events),
    notification_only: asBoolean(object.notification_only),
    include_bot_events: asBoolean(object.include_bot_events),
    dm_enabled: asBoolean(object.dm_enabled),
    transport,
    event_url: nullableString(object.event_url),
    redirect_uris: stringList(object.redirect_uris),
    commands: stringList(object.commands),
    shortcuts: stringList(object.shortcuts),
    message_shortcuts: stringList(object.message_shortcuts),
    link_domains: stringList(object.link_domains),
    functions: stringList(object.functions),
    user_connections: asBoolean(object.user_connections),
    command_availability:
      object.command_availability === "workspace" ? "workspace" : "joined",
  };
}

function normalizeRole(value: unknown): AppRole | null {
  return typeof value === "string" && APP_ROLES.includes(value as AppRole)
    ? (value as AppRole)
    : null;
}

function normalizeStatus(value: unknown): AppStatus | null {
  return typeof value === "string" && APP_STATUSES.includes(value as AppStatus)
    ? (value as AppStatus)
    : null;
}

function normalizeCommon(
  object: Record<string, unknown>,
): Omit<AppSummary, "id" | "name" | "status"> & {
  id: string;
  name: string;
  status: AppStatus;
} | null {
  const id = asString(object.id);
  const name = asString(object.name);
  const status = normalizeStatus(object.status);
  if (!id || name === null || !status) return null;
  return {
    id,
    name,
    status,
    description: asString(object.description) ?? "",
    icon_url: nullableString(object.icon_url),
    bot_user_id: asString(object.bot_user_id) ?? "",
    owner_id: asString(object.owner_id) ?? "",
    revision: numberValue(object.revision),
    manifest: normalizeAppManifest(object.manifest),
    can_manage: asBoolean(object.can_manage),
    role: normalizeRole(object.role),
    system_key: nullableString(object.system_key),
  };
}

export function normalizeAppSummary(value: unknown): AppSummary | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  return normalizeCommon(object);
}

function normalizeInstallation(value: unknown): AppInstallation | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const rawRate = object.rate_limit_per_minute;
  return {
    revision: numberValue(object.revision),
    active: asBoolean(object.active),
    transport: nullableString(object.transport),
    event_url: nullableString(object.event_url),
    endpoint_verified_at: nullableString(object.endpoint_verified_at),
    rate_limit_per_minute:
      typeof rawRate === "number" && Number.isFinite(rawRate)
        ? rawRate
        : typeof rawRate === "string" && rawRate.trim() !== "" && Number.isFinite(Number(rawRate))
          ? Number(rawRate)
          : null,
  };
}

export function normalizeAppDetail(value: unknown): AppDetail | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const common = normalizeCommon(object);
  if (!common) return null;
  return {
    ...common,
    updated_at: asString(object.updated_at) ?? "",
    bot_username: nullableString(object.bot_username),
    installation: normalizeInstallation(object.installation),
  };
}

export function normalizeAppList(value: unknown): AppSummary[] | null {
  if (!Array.isArray(value)) return null;
  const apps: AppSummary[] = [];
  for (const entry of value) {
    const app = normalizeAppSummary(entry);
    if (!app) return null;
    apps.push(app);
  }
  return apps;
}

/**
 * Matches the Web console grouping: administrators see every pending app first,
 * own apps and installed apps follow, and other developers' drafts/disabled apps
 * stay reachable in the "other" group.
 */
export function groupApps(
  apps: AppSummary[],
  currentUserId: string | null,
  isAdmin: boolean,
): { key: AppGroupKey; apps: AppSummary[] }[] {
  const pending = isAdmin ? apps.filter((app) => app.status === "pending") : [];
  const mine = apps.filter((app) => app.owner_id === currentUserId);
  const installed = apps.filter(
    (app) => app.status === "installed" && app.owner_id !== currentUserId,
  );
  const shown = new Set<AppSummary>([...pending, ...mine, ...installed]);
  const rest = apps.filter((app) => !shown.has(app));
  const groups: { key: AppGroupKey; apps: AppSummary[] }[] = [];
  if (isAdmin) groups.push({ key: "pending", apps: pending });
  groups.push({ key: "mine", apps: mine });
  groups.push({ key: "installed", apps: installed });
  if (rest.length > 0) groups.push({ key: "other", apps: rest });
  return groups;
}

/** The server's answer (`can_manage`, `role`) is the authority; the fallback mirrors older servers. */
export function appAccess(
  app: Pick<AppSummary, "owner_id" | "can_manage" | "role">,
  currentUserId: string | null,
  isAdmin: boolean,
): AppAccess {
  const fallback = app.owner_id === currentUserId || isAdmin;
  const canManage = app.can_manage ?? fallback;
  const canAdminister = app.role ? app.role !== "collaborator" : fallback;
  return { canManage, canAdminister: canManage && canAdminister };
}

const ADDRESSED_SCOPE = "messages:read.addressed";
const UNJOINED_SCOPE = "messages:write.unjoined";

/** Same starting manifest as the Web console's create dialog. */
export const NEW_APP_MANIFEST = {
  scopes: ["messages:read", "messages:write", "dm:write", "ui:write"],
  events: ["message.created", "app.mentioned"],
  transport: "websocket",
  dm_enabled: true,
};

export const APP_SCOPES = [
  "messages:read",
  "messages:write",
  "messages:read.addressed",
  "messages:write.unjoined",
  "reactions:write",
  "channels:read",
  "channels:manage",
  "users:read",
  "dm:write",
  "files:read",
  "files:write",
  "ui:write",
  "commands:read",
  "links:write",
  "users:write",
  "preferences:read",
  "preferences:write",
  "pins:read",
  "pins:write",
  "stars:read",
  "stars:write",
  "emoji:read",
  "emoji:write",
  "usergroups:read",
  "usergroups:write",
  "workspace:read",
  "workspace:write",
  "apps:read",
  "invites:read",
  "invites:write",
  "reminders:read",
  "reminders:write",
  "files:share",
  "metadata:read",
  "metadata:write",
  "assistant:write",
  "functions:execute",
  "e2ee:device",
] as const;

export interface EventCatalogEntry {
  name: string;
  scope: string | null;
  audience: string;
}

export interface EventCatalogAlias {
  alias: string;
  event: string | null;
}

export interface EventCatalog {
  native_events: EventCatalogEntry[];
  aliases: EventCatalogAlias[];
}

export function normalizeEventCatalog(value: unknown): EventCatalog | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.native_events)) return null;
  const events: EventCatalogEntry[] = [];
  for (const entry of object.native_events) {
    const item = parseJsonObject(entry);
    const name = asString(item?.name);
    if (!item || !name) return null;
    events.push({
      name,
      scope: item.scope === null || item.scope === undefined ? null : asString(item.scope),
      audience: asString(item.audience) ?? "",
    });
  }
  const aliases: EventCatalogAlias[] = [];
  if (Array.isArray(object.aliases)) {
    for (const entry of object.aliases) {
      const item = parseJsonObject(entry);
      const alias = asString(item?.alias);
      if (!item || !alias) continue;
      aliases.push({
        alias,
        event: item.event === null || item.event === undefined ? null : asString(item.event),
      });
    }
  }
  return { native_events: events, aliases };
}

/** Scopes an event name needs, resolving aliases as the backend does. */
export function requiredScopes(
  catalog: EventCatalog | null,
  event: string,
): string[] {
  if (!catalog) return [];
  const names = new Set<string>([event]);
  for (const alias of catalog.aliases) {
    if (alias.alias === event && alias.event) names.add(alias.event);
  }
  const scopes = new Set<string>();
  for (const entry of catalog.native_events) {
    if (names.has(entry.name) && entry.scope) scopes.add(entry.scope);
  }
  return [...scopes];
}

export function toggleEvent(
  manifest: AppManifest,
  catalog: EventCatalog | null,
  event: string,
  enabled: boolean,
): AppManifest {
  if (!enabled) {
    return {
      ...manifest,
      events: manifest.events.filter((name) => name !== event),
    };
  }
  const missing = requiredScopes(catalog, event).filter(
    (scope) => !manifest.scopes.includes(scope),
  );
  return {
    ...manifest,
    events: manifest.events.includes(event)
      ? manifest.events
      : [...manifest.events, event],
    scopes: missing.length > 0 ? [...manifest.scopes, ...missing] : manifest.scopes,
  };
}

export function eventsNeedingScope(
  manifest: AppManifest,
  catalog: EventCatalog | null,
  scope: string,
): string[] {
  return manifest.events.filter((event) =>
    requiredScopes(catalog, event).includes(scope),
  );
}

/** Scopes required by manifest settings other than event subscriptions. */
export function settingScopes(manifest: AppManifest): Record<string, string[]> {
  const needs: Record<string, string[]> = {};
  const add = (scope: string, setting: string) => {
    needs[scope] = [...(needs[scope] ?? []), setting];
  };
  if (manifest.functions.length > 0) add("functions:execute", "functions");
  if (manifest.user_connections) add("users:write", "user_connections");
  if (manifest.message_shortcuts.length > 0) {
    add("messages:read", "message_shortcuts");
  }
  if (manifest.dm_enabled) {
    add("messages:read", "dm_enabled");
    add("dm:write", "dm_enabled");
  }
  if (manifest.command_availability === "workspace") {
    add(ADDRESSED_SCOPE, "command_availability");
  }
  if (manifest.scopes.includes(UNJOINED_SCOPE)) add("messages:write", UNJOINED_SCOPE);
  return needs;
}

/** Enabling a setting also adds the scopes it needs, as the server requires. */
export function withSettingScopes(manifest: AppManifest): AppManifest {
  const missing = Object.keys(settingScopes(manifest)).filter(
    (scope) => !manifest.scopes.includes(scope),
  );
  return missing.length > 0
    ? { ...manifest, scopes: [...manifest.scopes, ...missing] }
    : manifest;
}

export type AppListFieldKey =
  | "redirect_uris"
  | "commands"
  | "shortcuts"
  | "message_shortcuts"
  | "link_domains"
  | "functions";

export interface AppDraft {
  name: string;
  description: string;
  icon_url: string;
  bot_username: string;
  manifest: AppManifest;
  listText: Record<AppListFieldKey, string>;
}

export function parseLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function draftFromDetail(detail: AppDetail): AppDraft {
  const manifest = { ...detail.manifest };
  return {
    name: detail.name,
    description: detail.description,
    icon_url: detail.icon_url ?? "",
    bot_username: detail.bot_username ?? "",
    manifest,
    listText: {
      redirect_uris: manifest.redirect_uris.join("\n"),
      commands: manifest.commands.join("\n"),
      shortcuts: manifest.shortcuts.join("\n"),
      message_shortcuts: manifest.message_shortcuts.join("\n"),
      link_domains: manifest.link_domains.join("\n"),
      functions: manifest.functions.join("\n"),
    },
  };
}

export function updateDraftList(
  draft: AppDraft,
  key: AppListFieldKey,
  text: string,
): AppDraft {
  return {
    ...draft,
    listText: { ...draft.listText, [key]: text },
    manifest: withSettingScopes({
      ...draft.manifest,
      [key]: parseLines(text),
    }),
  };
}

export function appDraftIsDirty(saved: AppDraft, draft: AppDraft): boolean {
  return JSON.stringify(saved) !== JSON.stringify(draft);
}

/** PATCH body for `/api/apps/{id}`; mirrors the Web console's save payload. */
export function appSaveBody(
  draft: AppDraft,
  saved: AppDraft,
  expectedUpdatedAt: string,
): Record<string, unknown> {
  const { command_availability, ...manifest } = draft.manifest;
  return {
    name: draft.name.trim(),
    description: draft.description,
    icon_url: draft.icon_url.trim() || null,
    bot_username:
      draft.bot_username.trim() && draft.bot_username !== saved.bot_username
        ? draft.bot_username.trim()
        : null,
    manifest: {
      ...manifest,
      ...(command_availability === "workspace" ? { command_availability } : {}),
      event_url: draft.manifest.event_url?.trim() || null,
    },
    expected_updated_at: expectedUpdatedAt,
  };
}

export interface AppCredential {
  id: string;
  user_id: string | null;
  scopes: string[];
  expires_at: string | null;
  refresh_expires_at: string | null;
  revoked_at: string | null;
}

function normalizeAppCredential(value: unknown): AppCredential | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  if (!id) return null;
  return {
    id,
    user_id: nullableString(object.user_id),
    scopes: stringList(object.scopes),
    expires_at: nullableString(object.expires_at),
    refresh_expires_at: nullableString(object.refresh_expires_at),
    revoked_at: nullableString(object.revoked_at),
  };
}

export function normalizeAppCredentials(value: unknown): AppCredential[] | null {
  if (!Array.isArray(value)) return null;
  const credentials: AppCredential[] = [];
  for (const entry of value) {
    const credential = normalizeAppCredential(entry);
    if (!credential) return null;
    credentials.push(credential);
  }
  return credentials;
}

export type AppCredentialState = "active" | "expired" | "revoked" | "refreshable";

export function appCredentialState(
  record: AppCredential,
  now = new Date(),
): AppCredentialState {
  if (record.revoked_at) return "revoked";
  const past = (time: string | null | undefined) => {
    if (!time) return false;
    const date = parseTimestamp(time);
    return date !== null && date.getTime() <= now.getTime();
  };
  if (!past(record.expires_at)) return "active";
  return record.refresh_expires_at && !past(record.refresh_expires_at)
    ? "refreshable"
    : "expired";
}

export interface AppDelivery {
  id: string;
  event_id: string;
  type: string;
  attempts: number;
  acked_at: string | null;
  last_error: string | null;
  created_at: string;
}

export function normalizeAppDeliveries(value: unknown): AppDelivery[] | null {
  if (!Array.isArray(value)) return null;
  const deliveries: AppDelivery[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    const id = asString(object?.id);
    if (!object || !id) return null;
    deliveries.push({
      id,
      event_id: asString(object.event_id) ?? "",
      type: asString(object.type) ?? "",
      attempts: numberValue(object.attempts),
      acked_at: nullableString(object.acked_at),
      last_error: nullableString(object.last_error),
      created_at: asString(object.created_at) ?? "",
    });
  }
  return deliveries;
}


export interface AppCollaborator {
  user_id: string;
  added_by: string;
  created_at: string;
}

export function normalizeAppCollaborators(value: unknown): AppCollaborator[] | null {
  if (!Array.isArray(value)) return null;
  const collaborators: AppCollaborator[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    const userId = asString(object?.user_id);
    if (!object || !userId) return null;
    collaborators.push({
      user_id: userId,
      added_by: asString(object.added_by) ?? "",
      created_at: asString(object.created_at) ?? "",
    });
  }
  return collaborators;
}

export interface AppVersion {
  revision: number;
  manifest: AppManifest;
  created_at: string;
}

export function normalizeAppVersions(value: unknown): AppVersion[] | null {
  if (!Array.isArray(value)) return null;
  const versions: AppVersion[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    if (!object) return null;
    const revision = numberValue(object.revision);
    if (revision <= 0) return null;
    versions.push({
      revision,
      manifest: normalizeAppManifest(object.manifest),
      created_at: asString(object.created_at) ?? "",
    });
  }
  return versions;
}

export interface AppAuditEntry {
  id: string;
  actor_id: string;
  action: string;
  target_user_id: string | null;
  created_at: string;
}

/** Page size returned by `records/audit` (newest first, maximum 100 entries). */
export const APP_AUDIT_PAGE = 100;

export function normalizeAppAuditEntries(value: unknown): AppAuditEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: AppAuditEntry[] = [];
  for (const entry of value) {
    const object = parseJsonObject(entry);
    if (!object) return null;
    const id = asString(object.id);
    const action = asString(object.action);
    if (!id || action === null) return null;
    entries.push({
      id,
      actor_id: asString(object.actor_id) ?? "",
      action,
      target_user_id: nullableString(object.target_user_id),
      created_at: asString(object.created_at) ?? "",
    });
  }
  return entries;
}

export interface ChannelWebhook {
  id: string;
  name: string;
  bot_user_id: string;
  path: string;
  created_at: string;
}

export interface AppWebhook extends ChannelWebhook {
  channel_id: string;
  channel_name: string;
}

export interface AppWebhooks {
  webhooks: AppWebhook[];
  hidden_count: number;
}

export function normalizeChannelWebhook(value: unknown): ChannelWebhook | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const name = asString(object.name);
  const path = asString(object.path);
  if (!id || name === null || path === null) return null;
  return {
    id,
    name,
    path,
    bot_user_id: asString(object.bot_user_id) ?? "",
    created_at: asString(object.created_at) ?? "",
  };
}

export function normalizeAppWebhooks(value: unknown): AppWebhooks | null {
  const object = parseJsonObject(value);
  if (!object || !Array.isArray(object.webhooks)) return null;
  const webhooks: AppWebhook[] = [];
  for (const entry of object.webhooks) {
    const webhook = normalizeChannelWebhook(entry);
    const row = parseJsonObject(entry);
    const channelId = asString(row?.channel_id);
    const channelName = asString(row?.channel_name);
    if (!webhook || !channelId || channelName === null) return null;
    webhooks.push({
      ...webhook,
      channel_id: channelId,
      channel_name: channelName,
    });
  }
  return { webhooks, hidden_count: numberValue(object.hidden_count) };
}

/** Top-level manifest keys that differ between two saved revisions. */
export function revisionChanges(
  previous: Partial<AppManifest> | undefined,
  next: Partial<AppManifest>,
): (keyof AppManifest)[] {
  if (!previous) return [];
  const before = normalizeAppManifest(previous);
  const after = normalizeAppManifest(next);
  return (Object.keys(after) as (keyof AppManifest)[]).filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
}

export type EndpointCheck =
  | { state: "unapproved" }
  | { state: "not-http" }
  | { state: "ready"; url: string; pendingUrl: string | null };

/** Whether the approved endpoint can be verified, and whether the draft URL is waiting for approval. */
export function endpointCheck(
  detail: Pick<AppDetail, "installation">,
  draft: Pick<AppDraft, "manifest"> | null,
): EndpointCheck {
  const installation = detail.installation;
  if (!installation?.active) return { state: "unapproved" };
  if (installation.transport !== "http" || !installation.event_url) {
    return { state: "not-http" };
  }
  const draftUrl =
    draft?.manifest.transport === "http" ? draft.manifest.event_url : null;
  return {
    state: "ready",
    url: installation.event_url,
    pendingUrl:
      draftUrl !== null && draftUrl !== "" && draftUrl !== installation.event_url
        ? draftUrl
        : null,
  };
}

/** Matches the server's channel-manager rule for incoming webhooks. */
export function canManageWebhookChannel(
  channel: Channel,
  userId: string | null,
  isAdmin: boolean,
): boolean {
  if (channel.deleted_at !== null || channel.is_dm || channel.archive_at !== null) {
    return false;
  }
  return isAdmin || (userId !== null && channel.created_user_id === userId);
}

/** Apps that incoming webhooks can post as: installed, notification-only and manageable. */
export function webhookApps(apps: AppSummary[]): AppSummary[] {
  return apps.filter(
    (app) =>
      app.can_manage && app.status === "installed" && app.manifest.notification_only,
  );
}

/**
 * Active member candidates for the collaborator picker: exact user names first, then prefixes,
 * then other matches. The limit keeps the list compact while never cutting off an exact match.
 */
export function collaboratorCandidates(
  users: User[],
  taken: Iterable<string>,
  query: string,
): User[] {
  const takenSet = new Set(taken);
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const rank = (user: User) =>
    user.user_name.toLowerCase() === needle
      ? 0
      : user.user_name.toLowerCase().startsWith(needle)
        ? 1
        : 2;
  return users
    .filter(
      (user) =>
        !user.is_bot &&
        !user.is_deactivated &&
        !takenSet.has(user.id) &&
        `${user.display_name} ${user.user_name}`.toLowerCase().includes(needle),
    )
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 8);
}

/** Settings that let the app work in channels where its bot has not joined. */
export function approvalWarnings(manifest: Partial<AppManifest>): ApprovalWarning[] {
  const warnings: ApprovalWarning[] = [];
  if ((manifest.scopes ?? []).includes(ADDRESSED_SCOPE)) warnings.push("addressed");
  if (manifest.command_availability === "workspace") warnings.push("workspaceCommands");
  if ((manifest.scopes ?? []).includes(UNJOINED_SCOPE)) warnings.push("unjoined");
  return warnings;
}
