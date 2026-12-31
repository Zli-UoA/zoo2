import { asString, parseJsonObject, type Row } from "./types";

export interface ShapeChange {
  op: "upsert" | "delete";
  key: string;
  row?: Row;
}

export interface ShapeBatch {
  reset: boolean;
  changes: ShapeChange[];
  upToDate: boolean;
}

export type ShapeFailure = "fatal" | "unauthorized";

export interface ShapeStreamOptions {
  url: string;
  params?: Record<string, string>;
  headers: () => Promise<Record<string, string>>;
  onBatch: (batch: ShapeBatch) => void;
  onRecoverableError?: (message: string) => void;
  onFatalError?: (failure: ShapeFailure, message: string) => void;
  onUnauthorized: () => Promise<boolean>;
  signal: AbortSignal;
  /** Starts at `offset=now` with `log=changes_only`: only later changes, and updates include rows not yet held. */
  changesOnly?: boolean;
}

interface ElectricHeaders {
  event?: string;
  patterns?: { pos: number; value: string }[];
  tags?: string[];
  removedTags?: string[];
  activeConditions?: boolean[];
  operation?: string;
  control?: string;
}

interface ElectricMessage {
  headers: ElectricHeaders;
  key?: string | null;
  value?: Row | null;
}

class Visibility {
  tags = new Set<string>();
  conditions: boolean[] = [];

  visible(): boolean {
    for (const tag of this.tags) {
      if (this.conditions.length === 0) return true;
      const parts = tag.split("/");
      if (parts.every((value, index) => value === "" || this.conditions[index] === true)) {
        return true;
      }
    }
    return false;
  }

  applyMove(patterns: Set<string>, entering: boolean, hasActiveConditions: boolean) {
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

function headerValue(headers: Headers, name: string): string | null {
  return headers.get(name);
}

function parseMessage(raw: unknown): ElectricMessage | null {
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
    ? rawHeaders.removed_tags.filter((tag): tag is string => typeof tag === "string")
    : undefined;
  const activeConditions = Array.isArray(rawHeaders.active_conditions)
    ? rawHeaders.active_conditions.map((value) => value === true)
    : undefined;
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
    },
    key: key ?? undefined,
    value,
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const id = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class UnauthorizedError extends Error {}
class FatalShapeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * A small, self-contained Electric shape reader for the backend's shape proxy.
 *
 * It mirrors the proxy protocol used by the existing Zoo clients: offset=-1, then
 * electric-handle / electric-offset / electric-cursor, switching to long polling
 * with live=true after the first up-to-date batch. Rows are accumulated and merged
 * locally so updates that carry only changed columns stay complete.
 */
export class ShapeStream {
  private handle: string | null = null;
  private offset: string;
  private cursor: string | null = null;
  private live = false;
  private cacheBuster: string | null = null;
  private readonly changesOnly: boolean;
  private readonly initialOffset: string;
  private readonly rows = new Map<string, Row>();
  private readonly visibility = new Map<string, Visibility>();
  private readyResolve: ((value: void) => void) | null = null;
  private readyReject: ((error: unknown) => void) | null = null;
  private readonly readyPromise: Promise<void>;

  constructor(private readonly options: ShapeStreamOptions) {
    this.changesOnly = options.changesOnly === true;
    this.initialOffset = this.changesOnly ? "now" : "-1";
    this.offset = this.initialOffset;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Streams whose callers do not await readiness must not surface an unhandled rejection.
    this.readyPromise.catch(() => {});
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

  /** Resolves once the first request answered with a position; rejects on a fatal or aborted start. */
  waitReady(): Promise<void> {
    return this.readyPromise;
  }

  /** Gives the stream a complete row for a key learned from a subset snapshot, so partial updates merge into it. */
  seedRow(key: string, row: Row): void {
    this.rows.set(key, { ...row });
  }

  /** Drops held rows whose key `keep` rejects (for a changes-only subscription that only tracks selected rows). */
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

  private settleReady(error?: unknown): void {
    const resolve = this.readyResolve;
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    if (error !== undefined) reject?.(error);
    else resolve?.();
  }

  async run(): Promise<void> {
    const signal = this.options.signal;
    if (signal.aborted) {
      this.settleReady(new Error("aborted"));
      return;
    }
    let backoff = 500;
    let delayNext = false;
    while (!signal.aborted) {
      if (delayNext) {
        await sleep(40, signal);
        if (signal.aborted) break;
      }
      delayNext = true;
      try {
        const batch = await this.nextBatch();
        backoff = 500;
        this.options.onBatch(batch);
      } catch (error) {
        if (signal.aborted) {
          this.settleReady(new Error("aborted"));
          return;
        }
        if (error instanceof UnauthorizedError) {
          const refreshed = await this.options.onUnauthorized();
          if (refreshed) continue;
          this.settleReady(error);
          this.options.onFatalError?.("unauthorized", "Authentication expired");
          return;
        }
        if (error instanceof FatalShapeError) {
          this.settleReady(error);
          this.options.onFatalError?.("fatal", error.message);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.options.onRecoverableError?.(message);
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
    this.settleReady(new Error("aborted"));
  }

  private buildUrl(): string {
    const query = new URLSearchParams(this.options.params ?? {});
    if (this.changesOnly) query.set("log", "changes_only");
    query.set("offset", this.offset);
    if (this.handle) query.set("handle", this.handle);
    if (this.live) {
      query.set("live", "true");
      if (this.cursor) query.set("cursor", this.cursor);
    }
    if (this.cacheBuster) query.set("cache-buster", this.cacheBuster);
    return `${this.options.url}?${query.toString()}`;
  }

  private restart(handle: string | null) {
    this.handle = handle;
    this.offset = this.initialOffset;
    this.cursor = null;
    this.live = false;
    this.rows.clear();
    this.visibility.clear();
    this.cacheBuster = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  private async nextBatch(): Promise<ShapeBatch> {
    const response = await fetch(this.buildUrl(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(await this.options.headers()),
      },
      signal: this.options.signal,
    });
    if (response.status === 401) {
      throw new UnauthorizedError("401");
    }
    if (response.status === 409) {
      this.restart(headerValue(response.headers, "electric-handle"));
      return { reset: true, changes: [], upToDate: false };
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      let message = body.trim();
      try {
        const parsed = parseJsonObject(JSON.parse(body));
        message = asString(parsed?.error) ?? message;
      } catch {
        // Keep the raw body.
      }
      const messageText = `HTTP ${response.status}${message ? `: ${message}` : ""}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new FatalShapeError(messageText, response.status);
      }
      throw new Error(messageText);
    }

    const currentHandle = headerValue(response.headers, "electric-handle");
    const currentOffset = headerValue(response.headers, "electric-offset");
    const currentCursor = headerValue(response.headers, "electric-cursor");
    if (currentHandle) this.handle = currentHandle;
    if (currentOffset) this.offset = currentOffset;
    if (currentCursor) this.cursor = currentCursor;

    let messages: ElectricMessage[] = [];
    if (response.status !== 204 && response.status !== 205) {
      const body = await response.text();
      if (body.trim() !== "") {
        const parsed: unknown = JSON.parse(body);
        if (Array.isArray(parsed)) {
          messages = parsed
            .map(parseMessage)
            .filter((message): message is ElectricMessage => message !== null);
        } else {
          const single = parseMessage(parsed);
          if (single) messages = [single];
        }
      }
    }
    this.cacheBuster = null;

    const batch: ShapeBatch = {
      reset: false,
      changes: [],
      upToDate:
        response.status === 204 ||
        response.status === 205 ||
        response.headers.has("electric-up-to-date"),
    };

    for (const message of messages) {
      const { headers } = message;
      if (headers.control === "must-refetch") {
        this.restart(null);
        return { reset: true, changes: [], upToDate: false };
      }
      if (headers.control === "up-to-date") {
        batch.upToDate = true;
        continue;
      }
      if (headers.control) continue;
      if (headers.operation) {
        const change = this.applyOperation(
          headers.operation,
          message.key,
          message.value,
          headers,
        );
        if (change) batch.changes.push(change);
      } else {
        this.applyMove(headers, batch.changes);
      }
    }

    if (batch.upToDate) this.live = true;
    this.settleReady();
    return batch;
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
    if (operation === "update" && this.initialOffset === "-1" && !this.rows.has(key)) {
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
