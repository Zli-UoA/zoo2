import { asString, parseJsonObject, type Row } from "./types";

export interface ShapeChange {
  op: "upsert" | "delete";
  key: string;
  row?: Row;
  txids?: unknown[];
}

export interface ShapeBatch {
  reset: boolean;
  changes: ShapeChange[];
  upToDate: boolean;
  /** True for a successful bounded subset snapshot response. */
  snapshot?: boolean;
  /** Update messages dropped because a changes_only snapshot does not hold the row yet. */
  ignoredUpdates?: { key: string; row: Row; txids?: unknown[] }[];
}

export type ShapeFailure = "fatal" | "unauthorized";

export interface ElectricHeaders {
  event?: string;
  patterns?: { pos: number; value: string }[];
  tags?: string[];
  removedTags?: string[];
  activeConditions?: boolean[];
  operation?: string;
  control?: string;
  txids?: unknown[];
  lsn?: unknown;
  globalLastSeenLsn?: unknown;
}

export interface ElectricMessage {
  headers: ElectricHeaders;
  key?: string | null;
  value?: Row | null;
}

export interface ElectricResponseHeaders {
  get(name: string): string | null;
  has(name: string): boolean;
}

export class UnauthorizedShapeError extends Error {
  constructor() {
    super("401");
    this.name = "UnauthorizedShapeError";
  }
}

export class FatalShapeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "FatalShapeError";
  }
}

/** Tracks the tags and active conditions that make an Electric row visible. */
export class Visibility {
  tags = new Set<string>();
  conditions: boolean[] = [];

  visible(): boolean {
    if (this.tags.size === 0) return false;
    return [...this.tags].some((tag) => {
      if (this.conditions.length === 0) return true;
      const parts = tag.split("/");
      return parts.every(
        (value, index) => value === "" || this.conditions[index] === true,
      );
    });
  }

  applyMove(
    patterns: Set<string>,
    entering: boolean,
    hasActiveConditions: boolean,
  ) {
    for (const tag of [...this.tags]) {
      const parts = tag.split("/");
      for (let pos = 0; pos < parts.length; pos++) {
        const value = parts[pos];
        if (!value || !patterns.has(`${pos}:${value}`)) continue;
        if (pos < this.conditions.length) {
          this.conditions[pos] = entering;
        } else if (!entering && !hasActiveConditions) {
          this.tags.delete(tag);
          break;
        }
      }
    }
  }
}

function parseElectricMessage(raw: unknown): ElectricMessage | null {
  const object = parseJsonObject(raw);
  if (!object) return null;
  const rawHeaders = parseJsonObject(object.headers) ?? {};
  const patterns = Array.isArray(rawHeaders.patterns)
    ? rawHeaders.patterns
        .map((entry) => parseJsonObject(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => ({
          pos: Number(entry.pos),
          value: asString(entry.value) ?? "",
        }))
    : undefined;
  const tags = Array.isArray(rawHeaders.tags)
    ? rawHeaders.tags.filter((tag): tag is string => typeof tag === "string")
    : undefined;
  const removedTags = Array.isArray(rawHeaders.removed_tags)
    ? rawHeaders.removed_tags.filter(
        (tag): tag is string => typeof tag === "string",
      )
    : undefined;
  const activeConditions = Array.isArray(rawHeaders.active_conditions)
    ? rawHeaders.active_conditions.map((value) => value === true)
    : undefined;
  const txids = Array.isArray(rawHeaders.txids) ? rawHeaders.txids : undefined;
  const key = asString(object.key);
  const value =
    object.value && typeof object.value === "object" && !Array.isArray(object.value)
      ? (object.value as Row)
      : null;
  return {
    headers: {
      event: asString(rawHeaders.event) ?? undefined,
      patterns,
      tags,
      removedTags,
      activeConditions,
      operation: asString(rawHeaders.operation) ?? undefined,
      control: asString(rawHeaders.control) ?? undefined,
      txids,
      lsn: rawHeaders.lsn,
      globalLastSeenLsn: rawHeaders.global_last_seen_lsn,
    },
    key: key ?? undefined,
    value,
  };
}

export function parseElectricMessages(raw: unknown): ElectricMessage[] {
  if (Array.isArray(raw)) {
    return raw
      .map(parseElectricMessage)
      .filter((message): message is ElectricMessage => message !== null);
  }
  // subset snapshot: { metadata, data: [{ key, value, headers }] }
  if (raw && typeof raw === "object") {
    const data = (raw as Record<string, unknown>).data;
    if (Array.isArray(data)) {
      return data
        .map(parseElectricMessage)
        .filter((message): message is ElectricMessage => message !== null);
    }
  }
  const single = parseElectricMessage(raw);
  return single ? [single] : [];
}

function electricNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 取得時点の Postgres snapshot。subset snapshot に含まれる変更が live で
 * 遅れて届いたとき、行を巻き戻さないために txid で判定する（client-core と同じ規則）。
 */
class ShapeSnapshotTracker {
  readonly keys: Set<string>;
  private readonly inProgress: Set<number>;

  constructor(
    private readonly xmin: number,
    readonly xmax: number,
    inProgress: readonly number[],
    readonly databaseLsn: number | null,
    keys: Iterable<string>,
  ) {
    this.inProgress = new Set(inProgress);
    this.keys = new Set(keys);
  }

  static fromMetadata(metadata: unknown, keys: Iterable<string>): ShapeSnapshotTracker | null {
    const object = parseJsonObject(metadata);
    if (!object) return null;
    const xmin = electricNumber(object.xmin);
    const xmax = electricNumber(object.xmax);
    if (xmin === null || xmax === null) return null;
    const inProgress = Array.isArray(object.xip_list)
      ? object.xip_list
          .map(electricNumber)
          .filter((value): value is number => value !== null)
      : [];
    return new ShapeSnapshotTracker(
      xmin,
      xmax,
      inProgress,
      electricNumber(object.database_lsn),
      keys,
    );
  }

  latest(txids: readonly unknown[]): number | null {
    let latest: number | null = null;
    for (const raw of txids) {
      const txid = electricNumber(raw);
      if (txid === null) continue;
      const offset = (Math.trunc(txid) - Math.trunc(this.xmax)) | 0;
      const mapped = Math.max(0, this.xmax + offset);
      if (latest === null || mapped > latest) latest = mapped;
    }
    return latest;
  }

  contains(xid: number): boolean {
    return xid < this.xmin || (xid < this.xmax && !this.inProgress.has(xid));
  }
}

/** Whether `txids` belong to transactions already included in `metadata`'s snapshot. */
export function snapshotContainsChange(
  metadata: unknown,
  txids: readonly unknown[] | undefined,
): boolean {
  if (metadata === null || metadata === undefined || !txids || txids.length === 0) {
    return false;
  }
  const tracker = ShapeSnapshotTracker.fromMetadata(metadata, []);
  if (!tracker) return false;
  const latest = tracker.latest(txids);
  return latest !== null && tracker.contains(latest);
}

/**
 * Electric v1 Shape のプロトコル状態: offset/handle/cursor、可視タグ、行のマージ。
 * HTTP の取得・認証・再試行は呼び出し側 (`ShapeStream`) が担当する。
 */
export class ShapeState {
  handle: string | null = null;
  offset: string;
  cursor: string | null = null;
  live = false;
  cacheBuster: string | null = null;
  readonly changesOnly: boolean;
  readonly initialOffset: string;
  readonly rows = new Map<string, Row>();
  readonly visibility = new Map<string, Visibility>();
  private snapshots: ShapeSnapshotTracker[] = [];

  constructor(changesOnly: boolean) {
    this.changesOnly = changesOnly;
    this.initialOffset = changesOnly ? "now" : "-1";
    this.offset = this.initialOffset;
  }

  currentRows(): Map<string, Row> {
    return new Map(this.rows);
  }

  currentHandle(): string | null {
    return this.handle;
  }

  currentOffset(): string {
    return this.offset;
  }

  /** Gives the state a complete row for a key learned from a subset snapshot. */
  seedRow(key: string, row: Row): void {
    this.rows.set(key, { ...row });
  }

  /** Records a subset snapshot so its already-included live changes are ignored later. */
  recordSnapshot(metadata: unknown, keys: Iterable<string>): void {
    const tracker = ShapeSnapshotTracker.fromMetadata(metadata, keys);
    if (tracker) this.snapshots.push(tracker);
  }

  /** Drops held rows whose key `keep` rejects (for a changes-only subscription). */
  retainRows(keep: (key: string) => boolean): void {
    for (const key of [...this.rows.keys()]) {
      if (!keep(key)) {
        this.rows.delete(key);
        this.visibility.delete(key);
      }
    }
    for (const key of [...this.visibility.keys()]) {
      if (!this.rows.has(key)) this.visibility.delete(key);
    }
  }

  buildUrl(baseUrl: string, params?: Record<string, string>): string {
    const query = new URLSearchParams(params ?? {});
    if (this.changesOnly) query.set("log", "changes_only");
    query.set("offset", this.offset);
    if (this.handle) query.set("handle", this.handle);
    if (this.live) {
      query.set("live", "true");
      if (this.cursor) query.set("cursor", this.cursor);
    }
    if (this.cacheBuster) query.set("cache-buster", this.cacheBuster);
    return `${baseUrl}?${query.toString()}`;
  }

  restart(handle: string | null): void {
    this.handle = handle;
    this.offset = this.initialOffset;
    this.cursor = null;
    this.live = false;
    this.rows.clear();
    this.visibility.clear();
    this.snapshots = [];
    this.cacheBuster = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  receive(
    status: number,
    headers: ElectricResponseHeaders,
    messages: ElectricMessage[],
  ): { batch: ShapeBatch; restart: boolean } {
    const currentHandle = headers.get("electric-handle");
    const currentOffset = headers.get("electric-offset");
    const currentCursor = headers.get("electric-cursor");
    if (currentHandle) this.handle = currentHandle;
    if (currentOffset) this.offset = currentOffset;
    if (currentCursor) this.cursor = currentCursor;
    this.cacheBuster = null;

    const batch: ShapeBatch = {
      reset: false,
      changes: [],
      upToDate:
        status === 204 || status === 205 || headers.has("electric-up-to-date"),
    };

    for (const message of messages) {
      const { headers: messageHeaders } = message;
      if (messageHeaders.control === "must-refetch") {
        this.restart(null);
        return {
          batch: { reset: true, changes: [], upToDate: false },
          restart: true,
        };
      }
      if (messageHeaders.control === "up-to-date") {
        this.passSnapshots(messageHeaders.globalLastSeenLsn);
        batch.upToDate = true;
        continue;
      }
      if (messageHeaders.control) continue;
      if (messageHeaders.operation) {
        this.passSnapshots(messageHeaders.lsn);
        if (this.inSnapshot(message.key, messageHeaders.txids)) continue;
        const unheldUpdate =
          messageHeaders.operation === "update" &&
          !!message.key &&
          !this.rows.has(message.key);
        const change = this.applyOperation(
          messageHeaders.operation,
          message.key,
          message.value,
          messageHeaders,
        );
        if (change) {
          if (messageHeaders.txids) change.txids = messageHeaders.txids;
          batch.changes.push(change);
        } else if (unheldUpdate && message.key) {
          (batch.ignoredUpdates ??= []).push({
            key: message.key,
            row: { ...(message.value ?? {}) },
            ...(messageHeaders.txids ? { txids: messageHeaders.txids } : {}),
          });
        }
      } else {
        this.applyMove(messageHeaders, batch.changes);
      }
    }

    if (batch.upToDate) this.live = true;
    return { batch, restart: false };
  }

  private passSnapshots(lsn: unknown): void {
    const value = electricNumber(lsn);
    if (value === null) return;
    this.snapshots = this.snapshots.filter(
      (snapshot) => snapshot.databaseLsn === null || snapshot.databaseLsn > value,
    );
  }

  private inSnapshot(key: string | null | undefined, txids: readonly unknown[] | undefined): boolean {
    if (!key || !txids || txids.length === 0) return false;
    this.snapshots = this.snapshots.filter((snapshot) => {
      const latest = snapshot.latest(txids);
      return latest === null || latest < snapshot.xmax;
    });
    for (const snapshot of this.snapshots) {
      if (!snapshot.keys.has(key)) continue;
      const latest = snapshot.latest(txids);
      if (latest !== null && snapshot.contains(latest)) return true;
    }
    return false;
  }

  private applyMove(headers: ElectricHeaders, changes: ShapeChange[]) {
    const entering =
      headers.event === "move-in" ? true : headers.event === "move-out" ? false : null;
    if (entering === null) return;
    const patterns = new Set<string>();
    for (const pattern of headers.patterns ?? []) {
      patterns.add(`${pattern.pos}:${pattern.value}`);
    }
    const hasActiveConditions = (headers.activeConditions?.length ?? 0) > 0;
    for (const [key, visibility] of [...this.visibility.entries()]) {
      visibility.applyMove(patterns, entering, hasActiveConditions);
      if (!entering && !visibility.visible()) {
        this.visibility.delete(key);
        this.rows.delete(key);
        changes.push({ op: "delete", key });
      }
    }
  }

  private applyOperation(
    operation: string,
    key: string | null | undefined,
    value: Row | null | undefined,
    headers: ElectricHeaders,
  ): ShapeChange | null {
    if (!key) return null;
    if (operation === "update" && !this.rows.has(key)) {
      return null;
    }
    if (operation === "insert" || operation === "delete") {
      this.visibility.delete(key);
    }
    const hasVisibility =
      (headers.tags?.length ?? 0) > 0 ||
      (headers.removedTags?.length ?? 0) > 0 ||
      (headers.activeConditions?.length ?? 0) > 0 ||
      this.visibility.has(key);
    if ((operation === "insert" || operation === "update") && hasVisibility) {
      const visibility = this.visibility.get(key) ?? new Visibility();
      for (const tag of headers.tags ?? []) visibility.tags.add(tag);
      for (const tag of headers.removedTags ?? []) visibility.tags.delete(tag);
      if ((headers.activeConditions?.length ?? 0) > 0) {
        visibility.conditions = [...(headers.activeConditions ?? [])];
      }
      if (!visibility.visible()) {
        this.visibility.delete(key);
        this.rows.delete(key);
        return { op: "delete", key };
      }
      this.visibility.set(key, visibility);
    }
    if (operation === "insert") {
      const row = value ?? {};
      this.rows.set(key, { ...row });
      return { op: "upsert", key, row: { ...row } };
    }
    if (operation === "update") {
      const existing = this.rows.get(key) ?? {};
      const merged = { ...existing, ...(value ?? {}) };
      this.rows.set(key, merged);
      return { op: "upsert", key, row: { ...merged } };
    }
    if (operation === "delete") {
      this.rows.delete(key);
      return { op: "delete", key };
    }
    return null;
  }
}
