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

  /** Gives the stream a complete row for a key learned from a subset snapshot, so partial updates merge into it. */
  seedRow(key: string, row: Row): void {
    this.state.seedRow(key, row);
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
        if (error instanceof UnauthorizedShapeError) {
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

  private async nextBatch(): Promise<ShapeBatch> {
    const response = await this.fetchImpl(
      this.state.buildUrl(this.options.url, this.options.params),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(await this.options.headers()),
        },
        signal: this.options.signal,
      },
    );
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

    const { batch } = this.state.receive(
      response.status,
      response.headers,
      messages,
    );
    this.settleReady();
    return batch;
  }
}
