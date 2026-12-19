/** Mirrors the backend `Manifest`; the server rejects unknown fields and fills omitted ones with defaults. */
export type AppManifest = {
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
  /** Where commands, shortcuts and component actions are accepted (`Manifest.command_availability`). */
  command_availability: CommandAvailability;
};

export type CommandAvailability = "joined" | "workspace";

/** Lets an app receive events addressed to it in channels its bot has not joined (docs/apps.md). */
export const ADDRESSED_SCOPE = "messages:read.addressed";

/** Lets an app post in public channels its bot has not joined, in reply to people's actions (docs/apps.md). */
export const UNJOINED_SCOPE = "messages:write.unjoined";

export type AppRole = "owner" | "admin" | "collaborator";

/**
 * What the caller may do with an app. The server's answer (`can_manage`, `role`) is the authority; the
 * owner/admin comparison is only for servers that do not send it yet. Every screen uses this function,
 * so that no component compares `owner_id` by itself.
 * `canAdminister` covers deleting the app and changing its collaborators, which collaborators cannot do.
 */
export function appAccess(
  app: { owner_id: string; can_manage?: boolean; role?: AppRole | null },
  currentUserId: string | null,
  isAdmin: boolean,
): { canManage: boolean; canAdminister: boolean } {
  const fallback = app.owner_id === currentUserId || isAdmin;
  const canManage = app.can_manage ?? fallback;
  const canAdminister = app.role ? app.role !== "collaborator" : fallback;
  return { canManage, canAdminister: canManage && canAdminister };
}

export type AppStatus = "draft" | "pending" | "installed" | "disabled";

/** The approved configuration that deliveries and endpoint checks use until the next approval. */
export type AppInstallation = {
  revision: number;
  active: boolean;
  transport: string | null;
  event_url: string | null;
  endpoint_verified_at: string | null;
  /** App API requests allowed per minute for this installation, set at approval. */
  rate_limit_per_minute?: number;
};

export type AppDetail = {
  id: string;
  name: string;
  description: string;
  icon_url: string | null;
  bot_user_id: string;
  owner_id: string;
  /** Decided by the server (developer, administrator or collaborator); older servers omit it. */
  can_manage?: boolean;
  /** The caller's role for this app (`null` when they cannot manage it). */
  role?: AppRole | null;
  status: AppStatus;
  revision: number;
  updated_at: string;
  /** The bot user's current username, read with the rest of the detail. */
  bot_username?: string | null;
  /**
   * Set for standard apps that ship with Zoo (for example `zoobot`). Zoo manages their configuration, so they
   * cannot be edited or deleted here; administrators approve and disable them (docs/apps.md).
   */
  system_key?: string | null;
  manifest: Partial<AppManifest>;
  installation?: AppInstallation | null;
};

/** The whole PATCH body. Every save sends all of it so one section cannot erase another. */
export type AppDraft = {
  name: string;
  description: string;
  icon_url: string;
  bot_username: string;
  manifest: AppManifest;
};

export type EventCatalog = {
  native_events: { name: string; scope: string | null; audience: string }[];
  /** Compatibility names that resolve to a native event, which then needs that event's scope. */
  aliases?: { alias: string; event: string | null }[];
};

/** Keep in sync with `Manifest.scopes` in docs/apps.openapi.json (checked by model.test.ts). */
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

export const CONSOLE_SECTIONS = [
  "basic",
  "credentials",
  "permissions",
  "events",
  "webhooks",
  "interactivity",
  "home",
  "install",
  "collaborators",
  "deliveries",
  "history",
  "manifest",
] as const;
export type ConsoleSection = (typeof CONSOLE_SECTIONS)[number];

export function parseSection(value: unknown): ConsoleSection {
  return CONSOLE_SECTIONS.includes(value as ConsoleSection) ? (value as ConsoleSection) : "basic";
}

/** Incoming webhooks belong to notification-only apps; regular apps do not show the section. */
export function visibleSections(manifest: Pick<AppManifest, "notification_only">) {
  return CONSOLE_SECTIONS.filter((section) => section !== "webhooks" || manifest.notification_only);
}

export function normalizeManifest(value: Partial<AppManifest> = {}): AppManifest {
  return {
    scopes: value.scopes ?? [],
    events: value.events ?? [],
    notification_only: value.notification_only ?? false,
    include_bot_events: value.include_bot_events ?? false,
    dm_enabled: value.dm_enabled ?? false,
    transport: value.transport === "http" ? "http" : "websocket",
    event_url: value.event_url ?? null,
    redirect_uris: value.redirect_uris ?? [],
    commands: value.commands ?? [],
    shortcuts: value.shortcuts ?? [],
    message_shortcuts: value.message_shortcuts ?? [],
    link_domains: value.link_domains ?? [],
    functions: value.functions ?? [],
    user_connections: value.user_connections ?? false,
    command_availability: value.command_availability === "workspace" ? "workspace" : "joined",
  };
}

export function draftFromDetail(detail: AppDetail): AppDraft {
  return {
    name: detail.name,
    description: detail.description,
    icon_url: detail.icon_url ?? "",
    bot_username: detail.bot_username ?? "",
    manifest: normalizeManifest(detail.manifest),
  };
}

export function saveBody(draft: AppDraft, saved: AppDraft, expectedUpdatedAt: string) {
  // The server omits the default `joined` when it stores the manifest; leave it out here as well so a
  // backend that predates the field (rolling deploys) still accepts the save.
  const { command_availability, ...manifest } = draft.manifest;
  return {
    name: draft.name.trim(),
    description: draft.description,
    icon_url: draft.icon_url.trim() || null,
    // Omitting the username keeps the current one; send it only when it changed.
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

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Manifest keys whose values differ; any of them makes the server start a new revision. */
export function changedManifestKeys(saved: AppManifest, draft: AppManifest) {
  return (Object.keys(draft) as (keyof AppManifest)[]).filter(
    (key) => !same(saved[key], draft[key]),
  );
}

export function isDirty(saved: AppDraft, draft: AppDraft) {
  return !same(saved, draft);
}

/** Profile-only edits keep the revision and approval; manifest edits need re-approval. */
export function needsReapproval(saved: AppDraft, draft: AppDraft) {
  return changedManifestKeys(saved.manifest, draft.manifest).length > 0;
}

/** Sections with unsaved edits, so a save from one section can say what else it includes. */
export function dirtySections(saved: AppDraft, draft: AppDraft): ConsoleSection[] {
  const sections = new Set<ConsoleSection>();
  if (
    saved.name !== draft.name ||
    saved.description !== draft.description ||
    saved.icon_url !== draft.icon_url ||
    saved.bot_username !== draft.bot_username
  )
    sections.add("basic");
  for (const key of changedManifestKeys(saved.manifest, draft.manifest)) {
    sections.add(manifestSection[key]);
  }
  return CONSOLE_SECTIONS.filter((section) => sections.has(section));
}

const manifestSection: Record<keyof AppManifest, ConsoleSection> = {
  scopes: "permissions",
  redirect_uris: "permissions",
  user_connections: "permissions",
  events: "events",
  transport: "events",
  event_url: "events",
  include_bot_events: "events",
  commands: "interactivity",
  shortcuts: "interactivity",
  message_shortcuts: "interactivity",
  link_domains: "interactivity",
  functions: "interactivity",
  command_availability: "interactivity",
  dm_enabled: "home",
  notification_only: "manifest",
};

/** Scopes an event name needs, resolving aliases like `events::required_scopes()` on the server. */
export function requiredScopes(catalog: EventCatalog | null, event: string): string[] {
  if (!catalog) return [];
  const names = new Set([
    event,
    ...(catalog.aliases ?? [])
      .filter((entry) => entry.alias === event && entry.event)
      .map((entry) => entry.event!),
  ]);
  return [
    ...new Set(
      catalog.native_events
        .filter((entry) => names.has(entry.name) && entry.scope)
        .map((entry) => entry.scope!),
    ),
  ];
}

/** Subscribing to an event also requests the scope it needs, as the server would reject it otherwise. */
export function toggleEvent(
  manifest: AppManifest,
  catalog: EventCatalog | null,
  event: string,
  enabled: boolean,
): AppManifest {
  if (!enabled) return { ...manifest, events: manifest.events.filter((name) => name !== event) };
  const missing = requiredScopes(catalog, event).filter(
    (scope) => !manifest.scopes.includes(scope),
  );
  return {
    ...manifest,
    events: manifest.events.includes(event) ? manifest.events : [...manifest.events, event],
    scopes: missing.length ? [...manifest.scopes, ...missing] : manifest.scopes,
  };
}

/** Events that would stop validating if this scope were removed. */
export function eventsNeedingScope(
  manifest: AppManifest,
  catalog: EventCatalog | null,
  scope: string,
) {
  return manifest.events.filter((event) => requiredScopes(catalog, event).includes(scope));
}

/**
 * Scopes that settings other than event subscriptions require, with the settings that need
 * each one. Mirrors `Manifest::validate()` in backend/domains/apps/src/platform.rs.
 */
export function settingScopes(manifest: AppManifest): Record<string, string[]> {
  const needs: Record<string, string[]> = {};
  // `setting` is a manifest field, or a scope that depends on another scope.
  const add = (scope: string, setting: keyof AppManifest | string) => {
    needs[scope] = [...(needs[scope] ?? []), setting];
  };
  if (manifest.functions.length > 0) add("functions:execute", "functions");
  if (manifest.user_connections) add("users:write", "user_connections");
  if (manifest.message_shortcuts.length > 0) add("messages:read", "message_shortcuts");
  if (manifest.dm_enabled) {
    add("messages:read", "dm_enabled");
    add("dm:write", "dm_enabled");
  }
  if (manifest.command_availability === "workspace") add(ADDRESSED_SCOPE, "command_availability");
  if (manifest.scopes.includes(UNJOINED_SCOPE)) add("messages:write", UNJOINED_SCOPE);
  return needs;
}

/** Turning a setting on also requests the scopes it needs, as the server would reject it otherwise. */
export function withSettingScopes(manifest: AppManifest): AppManifest {
  const missing = Object.keys(settingScopes(manifest)).filter(
    (scope) => !manifest.scopes.includes(scope),
  );
  return missing.length ? { ...manifest, scopes: [...manifest.scopes, ...missing] } : manifest;
}

export function eventGroup(name: string) {
  return name.split(".")[0] ?? name;
}

/** Whether the approved endpoint can be checked, and why not otherwise. */
export function endpointCheck(detail: AppDetail, draft: AppDraft) {
  const installation = detail.installation;
  if (!installation?.active) return { state: "unapproved" as const };
  if (installation.transport !== "http" || !installation.event_url)
    return { state: "not-http" as const };
  const draftUrl = draft.manifest.transport === "http" ? draft.manifest.event_url : null;
  return {
    state: "ready" as const,
    url: installation.event_url,
    pendingUrl: draftUrl && draftUrl !== installation.event_url ? draftUrl : null,
  };
}

/** `field` names the first key that is unknown or has the wrong type; without it the text is not a JSON object. */
export type ManifestParse = { ok: true; manifest: AppManifest } | { ok: false; field?: string };

const isStringList = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const manifestFieldChecks: Record<keyof AppManifest, (value: unknown) => boolean> = {
  scopes: isStringList,
  events: isStringList,
  notification_only: (value) => typeof value === "boolean",
  include_bot_events: (value) => typeof value === "boolean",
  dm_enabled: (value) => typeof value === "boolean",
  transport: (value) => value === "websocket" || value === "http",
  event_url: (value) => value === null || typeof value === "string",
  redirect_uris: isStringList,
  commands: isStringList,
  shortcuts: isStringList,
  message_shortcuts: isStringList,
  link_domains: isStringList,
  functions: isStringList,
  user_connections: (value) => typeof value === "boolean",
  command_availability: (value) => value === "joined" || value === "workspace",
};

/** Checks each field at runtime, because the sections read the draft as a typed `AppManifest`. */
export function parseManifestJson(text: string): ManifestParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  for (const [key, field] of Object.entries(value)) {
    // Omitted fields take their defaults, so null is accepted only where the server allows it.
    const check = Object.hasOwn(manifestFieldChecks, key)
      ? manifestFieldChecks[key as keyof AppManifest]
      : undefined;
    if (!check?.(field)) return { ok: false, field: key };
  }
  return { ok: true, manifest: normalizeManifest(value as Partial<AppManifest>) };
}

/** Top-level keys that differ between two saved revisions, for the history view. */
export function revisionChanges(
  previous: Partial<AppManifest> | undefined,
  next: Partial<AppManifest>,
) {
  if (!previous) return [];
  return changedManifestKeys(normalizeManifest(previous), normalizeManifest(next));
}

/**
 * Settings in an approved or pending manifest that widen where the app works beyond its bot's channels
 * (what it receives and where it posts); the approval view warns about each.
 */
export type ApprovalWarning = "addressed" | "workspaceCommands" | "unjoined";

export function approvalWarnings(manifest: Partial<AppManifest>): ApprovalWarning[] {
  const normalized = normalizeManifest(manifest);
  const warnings: ApprovalWarning[] = [];
  if (normalized.scopes.includes(ADDRESSED_SCOPE)) warnings.push("addressed");
  if (normalized.command_availability === "workspace") warnings.push("workspaceCommands");
  if (normalized.scopes.includes(UNJOINED_SCOPE)) warnings.push("unjoined");
  return warnings;
}
