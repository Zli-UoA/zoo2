import { asString, parseJsonObject, type Row } from "./types";
import {
  FatalShapeError,
  ShapeState,
  UnauthorizedShapeError,
  parseElectricMessages,
  type ShapeBatch,
  type ShapeFailure,
} from "./electricProtocol";

export type { ShapeBatch, ShapeChange } from "./electricProtocol";

export interface ElectricFetchResponse {
  status: number;
  ok: boolean;
  headers: {
    get(name: string): string | null;
    has(name: string): boolean;
  };
  text(): Promise<string>;
}

export type ElectricFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    signal: AbortSignal;
  },
) => Promise<ElectricFetchResponse>;

export interface ShapeSnapshotOptions {
  where: string;
  params?: Record<string, string>;
  orderBy: string;
  limit: number;
}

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
  /** Fetches the latest bounded window with a subset snapshot before following live changes. */
  snapshot?: ShapeSnapshotOptions;
  /** Called when reconnect() interrupts the stream, so pending subset requests can be retried too. */
  onReconnect?: () => void;
  /** Transport override for tests. */
  fetch?: ElectricFetch;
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

const defaultFetch: ElectricFetch = (url, init) => fetch(url, init);

function errorMessageFromBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  try {
    const parsed = parseJsonObject(JSON.parse(body));
    return asString(parsed?.error) ?? trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * A small, self-contained Electric shape reader for the backend's shape proxy.
 *
 * The HTTP loop (fetch, auth refresh, retry, backoff) lives here; the v1 shape
 * protocol state (handle/offset/cursor, row merge, visibility, changes_only)
 * lives in `electricProtocol.ts` so it can be tested without a network.
 */
export class ShapeStream {
  private readonly state: ShapeState;
  private readonly fetchImpl: ElectricFetch;
  private readyResolve: ((value: void) => void) | null = null;
  private readyReject: ((error: unknown) => void) | null = null;
  private readonly readyPromise: Promise<void>;
  private wakeController = new AbortController();
  private reconnecting = false;

  constructor(private readonly options: ShapeStreamOptions) {
    this.state = new ShapeState(options.changesOnly === true);
    this.fetchImpl = options.fetch ?? defaultFetch;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Streams whose callers do not await readiness must not surface an unhandled rejection.
    this.readyPromise.catch(() => {});
  }

  currentRows(): Map<string, Row> {
    return this.state.currentRows();
  }

  currentHandle(): string | null {
    return this.state.currentHandle();
  }

  currentOffset(): string {
    return this.state.currentOffset();
  }

  /** Resolves once the first request answered with a position; rejects on a fatal or aborted start. */
  waitReady(): Promise<void> {
    return this.readyPromise;
  }

  /**
   * Aborts a request that may have been suspended while the app was in the
   * background and retries from the current handle/offset. The protocol state
   * and loaded rows stay in place, so a snapshot in flight is retried as is.
   */
  reconnect(): void {
    if (this.options.signal.aborted) return;
    this.reconnecting = true;
    this.wakeController.abort();
    this.options.onReconnect?.();
  }

  private async runWithWake<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const outer = this.options.signal;
    const wake = this.wakeController.signal;
    let rejectInterrupted: ((error: Error) => void) | null = null;
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectInterrupted = reject;
    });
    // The race may settle before `work`; its late rejection is not unhandled.
    interrupted.catch(() => {});
    const onInterrupt = () => {
      controller.abort();
      rejectInterrupted?.(new Error("Aborted"));
    };
    if (outer.aborted || wake.aborted) onInterrupt();
    else {
      outer.addEventListener("abort", onInterrupt, { once: true });
      wake.addEventListener("abort", onInterrupt, { once: true });
    }
    let work: Promise<T>;
    try {
      work = run(controller.signal);
    } catch (error) {
      work = Promise.reject(error);
    }
    work.catch(() => {});
    try {
      // Do not wait for a fetch that ignores its abort signal: a request
      // suspended in the background may otherwise never settle.
      return await Promise.race([work, interrupted]);
    } finally {
      outer.removeEventListener("abort", onInterrupt);
      wake.removeEventListener("abort", onInterrupt);
    }
  }

  private async sleepWithWake(ms: number): Promise<void> {
    try {
      await this.runWithWake((wakeSignal) => sleep(ms, wakeSignal));
    } catch {
      // Woken by reconnect or outer abort; the loop checks both signals.
    }
  }

  /** Gives the stream a complete row for a key learned from a subset snapshot, so partial updates merge into it. */
  seedRow(key: string, row: Row): void {
    this.state.seedRow(key, row);
  }

  /** Records a subset snapshot's metadata and keys so delayed live changes already in it are ignored. */
  recordSnapshot(metadata: unknown, keys: Iterable<string>): void {
    this.state.recordSnapshot(metadata, keys);
  }

  /** Drops held rows whose key `keep` rejects (for a changes-only subscription that only tracks selected rows). */
  retainRows(keep: (key: string) => boolean): void {
    this.state.retainRows(keep);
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
    activeStreams.add(this);
    try {
      if (signal.aborted) {
        this.settleReady(new Error("aborted"));
        return;
      }
      let backoff = 500;
      let delayNext = false;
      let snapshotPending = this.options.snapshot !== undefined;
      while (!signal.aborted) {
        if (this.reconnecting) {
          this.reconnecting = false;
          this.wakeController = new AbortController();
          backoff = 500;
          delayNext = false;
        }
        if (delayNext) {
          await this.sleepWithWake(40);
          if (signal.aborted) break;
          if (this.reconnecting) continue;
        }
        delayNext = true;
        try {
          if (snapshotPending && this.options.snapshot) {
            const batch = await this.runWithWake((wakeSignal) =>
              this.nextSnapshot(this.options.snapshot!, wakeSignal),
            );
            if (batch.reset) {
              this.options.onBatch(batch);
              continue;
            }
            snapshotPending = false;
            backoff = 500;
            this.settleReady();
            this.options.onBatch(batch);
            continue;
          }
          const batch = await this.runWithWake((wakeSignal) => this.nextBatch(wakeSignal));
          backoff = 500;
          if (batch.reset && this.options.snapshot) snapshotPending = true;
          this.options.onBatch(batch);
        } catch (error) {
          if (signal.aborted) {
            this.settleReady(new Error("aborted"));
            return;
          }
          if (this.reconnecting) continue;
          if (error instanceof UnauthorizedShapeError) {
            try {
              const refreshed = await this.runWithWake(() => this.options.onUnauthorized());
              if (refreshed) continue;
              this.settleReady(error);
              this.options.onFatalError?.("unauthorized", "Authentication expired");
              return;
            } catch (refreshError) {
              if (signal.aborted) {
                this.settleReady(new Error("aborted"));
                return;
              }
              if (this.reconnecting) continue;
              const message =
                refreshError instanceof Error ? refreshError.message : String(refreshError);
              this.options.onRecoverableError?.(message);
              await this.sleepWithWake(backoff);
              if (signal.aborted) break;
              if (this.reconnecting) continue;
              backoff = Math.min(backoff * 2, 30_000);
              continue;
            }
          }
          if (error instanceof FatalShapeError) {
            this.settleReady(error);
            this.options.onFatalError?.("fatal", error.message);
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.options.onRecoverableError?.(message);
          await this.sleepWithWake(backoff);
          if (signal.aborted) break;
          if (this.reconnecting) continue;
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
      this.settleReady(new Error("aborted"));
    } finally {
      activeStreams.delete(this);
    }
  }

  private async nextSnapshot(
    snapshot: ShapeSnapshotOptions,
    signal: AbortSignal,
  ): Promise<ShapeBatch> {
    const query = new URLSearchParams(this.options.params ?? {});
    query.set("log", "changes_only");
    query.set("offset", "-1");
    query.set("subset__where", snapshot.where);
    if (snapshot.params) query.set("subset__params", JSON.stringify(snapshot.params));
    query.set("subset__order_by", snapshot.orderBy);
    query.set("subset__limit", String(snapshot.limit));
    if (this.state.handle) query.set("handle", this.state.handle);
    if (this.state.cacheBuster) query.set("cache-buster", this.state.cacheBuster);
    const url = `${this.options.url}?${query.toString()}`;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(await this.options.headers()),
      },
      signal,
    });
    if (signal.aborted) throw new Error("Aborted");
    if (response.status === 401) throw new UnauthorizedShapeError();
    if (response.status === 409) {
      this.state.restart(response.headers.get("electric-handle"));
      return { reset: true, changes: [], upToDate: false };
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const message = errorMessageFromBody(body);
      const messageText = `HTTP ${response.status}${message ? `: ${message}` : ""}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new FatalShapeError(messageText, response.status);
      }
      throw new Error(messageText);
    }
    const text = await response.text();
    if (signal.aborted) throw new Error("Aborted");
    const parsedBody: unknown = text.trim() === "" ? null : (JSON.parse(text) as unknown);
    const messages = parsedBody === null ? [] : parseElectricMessages(parsedBody);
    const { batch } = this.state.receive(response.status, response.headers, messages);
    if (batch.reset) return batch;
    const envelope = parseJsonObject(parsedBody);
    if (envelope?.metadata !== undefined) {
      const keys = batch.changes
        .filter((change) => change.op === "upsert")
        .map((change) => change.key);
      this.state.recordSnapshot(envelope.metadata, keys);
    }
    return { ...batch, snapshot: true };
  }

  private async nextBatch(signal: AbortSignal): Promise<ShapeBatch> {
    const response = await this.fetchImpl(
      this.state.buildUrl(this.options.url, this.options.params),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(await this.options.headers()),
        },
        signal,
      },
    );
    if (signal.aborted) throw new Error("Aborted");
    if (response.status === 401) {
      throw new UnauthorizedShapeError();
    }
    if (response.status === 409) {
      this.state.restart(response.headers.get("electric-handle"));
      return { reset: true, changes: [], upToDate: false };
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const message = errorMessageFromBody(body);
      const messageText = `HTTP ${response.status}${message ? `: ${message}` : ""}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new FatalShapeError(messageText, response.status);
      }
      throw new Error(messageText);
    }

    const messages =
      response.status === 204 || response.status === 205
        ? []
        : parseElectricMessages(await response.text().then((body) => {
            if (body.trim() === "") return null;
            return JSON.parse(body) as unknown;
          }));
    if (signal.aborted) throw new Error("Aborted");

    const { batch } = this.state.receive(
      response.status,
      response.headers,
      messages,
    );
    this.settleReady();
    return batch;
  }
}

const activeStreams = new Set<ShapeStream>();

/** Aborts suspended requests on every active shape stream so they retry now. */
export function reconnectShapeStreams(): void {
  for (const stream of [...activeStreams]) stream.reconnect();
}
