import { connect as connectWebSocket } from "websocket";

export interface HomeLiveConnection {
  write(data: string): Promise<void>;
  read(): Promise<string | Uint8Array | null>;
  close(code?: number | null, reason?: string | null): Promise<void>;
}

export type HomeLiveConnect = (url: string) => Promise<HomeLiveConnection>;

export interface HomeLiveTimers {
  set(callback: () => void, delay: number): number;
  clear(handle: number): void;
}

export interface HomeLiveClientOptions {
  url: () => string;
  headers: () => Promise<Record<string, string>>;
  onRefresh: () => void;
  coalesceMs?: number;
  connect?: HomeLiveConnect;
  timers?: HomeLiveTimers;
}

export function homeLiveWebSocketUrl(apiBaseUrl: string): string {
  const base = apiBaseUrl.trim().replace(/\/+$/, "");
  const url = new URL(`${base}/api/home/live`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

const defaultTimers: HomeLiveTimers = {
  set: (callback, delay) => setTimeout(callback, delay),
  clear: (handle) => clearTimeout(handle),
};

/**
 * The authenticated Home invalidation connection. The server sends content-free
 * "refresh" frames; bursts are coalesced and the connection reconnects with
 * exponential backoff (and renewed credentials) until stopped.
 */
export class HomeLiveClient {
  private readonly connect: HomeLiveConnect;
  private readonly timers: HomeLiveTimers;
  private started = false;
  private generation = 0;
  private connecting = false;
  private connection: HomeLiveConnection | null = null;
  private retryTimer: number | null = null;
  private refreshTimer: number | null = null;
  private attempts = 0;

  constructor(private readonly options: HomeLiveClientOptions) {
    this.connect = options.connect ?? ((url) => connectWebSocket(url));
    this.timers = options.timers ?? defaultTimers;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    this.attempts = 0;
    void this.open(generation);
  }

  stop(): void {
    this.started = false;
    this.generation++;
    this.connecting = false;
    if (this.retryTimer !== null) {
      this.timers.clear(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.refreshTimer !== null) {
      this.timers.clear(this.refreshTimer);
      this.refreshTimer = null;
    }
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      void connection.close().catch(() => {
        // The connection is being discarded; a failed close handshake needs no retry.
      });
    }
  }

  private isCurrent(generation: number): boolean {
    return this.started && this.generation === generation;
  }

  private async open(generation: number): Promise<void> {
    if (!this.isCurrent(generation) || this.connecting || this.connection) return;
    this.connecting = true;
    try {
      let headers: Record<string, string>;
      try {
        headers = await this.options.headers();
      } catch {
        if (this.isCurrent(generation)) this.scheduleRetry(generation, 3000);
        return;
      }
      if (!this.isCurrent(generation)) return;

      let connection: HomeLiveConnection;
      try {
        connection = await this.connect(this.options.url());
      } catch {
        if (this.isCurrent(generation)) this.scheduleRetry(generation, 3000);
        return;
      }
      if (!this.isCurrent(generation)) {
        void connection.close().catch(() => {});
        return;
      }
      this.connection = connection;
      try {
        // Tokens travel in the first frame, never in the URL or handshake headers.
        const frame: Record<string, string> = {};
        for (const [name, value] of Object.entries(headers)) {
          frame[name.toLowerCase()] = value;
        }
        await connection.write(JSON.stringify(frame));
        while (this.isCurrent(generation) && this.connection === connection) {
          const message = await connection.read();
          if (!this.isCurrent(generation) || this.connection !== connection) return;
          if (message === null) break;
          if (message !== "refresh") continue;
          this.attempts = 0;
          this.queueRefresh(generation);
        }
      } catch {
        // A dropped or rejected connection reconnects below with a fresh token.
      } finally {
        if (this.connection === connection) {
          this.connection = null;
          if (this.isCurrent(generation)) this.scheduleReconnect(generation);
        }
      }
    } finally {
      if (generation === this.generation) this.connecting = false;
    }
  }

  private queueRefresh(generation: number): void {
    if (!this.isCurrent(generation) || this.refreshTimer !== null) return;
    this.refreshTimer = this.timers.set(() => {
      this.refreshTimer = null;
      if (this.isCurrent(generation)) this.options.onRefresh();
    }, this.options.coalesceMs ?? 1000);
  }

  private scheduleReconnect(generation: number): void {
    if (!this.isCurrent(generation) || this.retryTimer !== null) return;
    const delay = Math.min(1000 * 2 ** this.attempts, 15000);
    this.attempts++;
    this.scheduleRetry(generation, delay);
  }

  private scheduleRetry(generation: number, delay: number): void {
    if (!this.isCurrent(generation) || this.retryTimer !== null) return;
    this.retryTimer = this.timers.set(() => {
      this.retryTimer = null;
      if (this.isCurrent(generation)) void this.open(generation);
    }, delay);
  }
}
