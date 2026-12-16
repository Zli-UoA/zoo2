export type * from "./lime.ts";
export { EVENT_TYPES, type EventType } from "./events.ts";
export * from "./components.ts";
import type { ComponentDocument, SelectOption } from "./components.ts";
import { waitForShared } from "./abort.ts";
export interface Credentials { access_token: string; refresh_token: string; expires_in?: number }
export interface AppEvent { id: string; version: 1; type: string; actor_id: string | null; channel_id?: string | null; subject_user_id?: string | null; data: Record<string, unknown> }
export interface Delivery { delivery_id: string; ack_token: string; event: AppEvent; attempt: number }
export interface EventStore { has(id: string): Promise<boolean>; mark(id: string): Promise<void> }
export interface Options { baseUrl: string; credentials: Credentials; saveCredentials?: (credentials: Credentials) => Promise<void>; fetch?: typeof fetch; eventStore?: EventStore }
/** Use an access token supplied by the caller until it expires, without refreshing it. */
export type StaticTokenOptions = Omit<Options, "credentials" | "saveCredentials"> & { accessToken: string };
export class ZooError extends Error {
  readonly status: number;
  /** The error body returned by Zoo (for example `{error, code, current_epoch}`), if any. */
  readonly body: unknown;
  constructor(status: number, message: string, body?: unknown) { super(message); this.status=status; this.body=body; }
  /** The machine-readable `code` of the error body (for example `E2EE_STALE_EPOCH`), if any. */
  get code(): string | undefined { const code = (this.body as { code?: unknown } | undefined)?.code; return typeof code === "string" ? code : undefined; }
}
export class ZooApp {
  private credentials: Omit<Credentials, "refresh_token"> & { refresh_token?: string };
  private refreshPromise: Promise<void> | undefined;
  private readonly fetcher: typeof fetch;
  private readonly base: string;
  private readonly seen = new Set<string>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly options: Options | StaticTokenOptions;
  constructor(options: Options | StaticTokenOptions) {
    this.options = options;
    this.base = options.baseUrl.replace(/\/$/, "");
    this.credentials = "accessToken" in options ? { access_token: options.accessToken } : options.credentials;
    this.fetcher = options.fetch ?? fetch;
  }
  private async refresh(signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.refreshPromise ??= (async () => {
      const response = await this.fetcher(`${this.base}/api/apps/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: this.credentials.refresh_token }) });
      if (!response.ok) throw new ZooError(response.status, "Could not refresh app credentials");
      const credentials = await response.json() as Credentials;
      this.credentials = credentials;
      if ("credentials" in this.options) await this.options.saveCredentials?.(credentials);
    })().finally(() => { this.refreshPromise = undefined; });
    await waitForShared(this.refreshPromise, signal);
  }
  async request<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("An API path is required");
    for (let attempt = 0; attempt < 3; attempt++) {
      const access = this.credentials.access_token;
      const response = await this.fetcher(`${this.base}/api/apps/v1${path}`, { method, signal, headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      if (response.status === 401 && attempt < 2 && "credentials" in this.options) { if (this.credentials.access_token === access) await this.refresh(signal); continue; }
      if (response.status === 429 && attempt < 2) { await delay(Math.min(60, Number(response.headers.get("retry-after")) || 1) * 1000, signal); continue; }
      const value: unknown = await response.json();
      if (!response.ok) throw new ZooError(response.status, typeof value === "object" && value && "error" in value ? String(value.error) : "Zoo API request failed", value);
      if (typeof value === "object" && value && "txid" in value && "data" in value) return value.data as T;
      return value as T;
    }
    throw new Error("Zoo API retry limit reached");
  }
  postMessage(input: { channel_id: string; content: string; parent_id?: string; id?: string; kind?: "message" | "emote"; broadcast?: boolean; metadata?: Record<string, unknown> }, signal?: AbortSignal) { return this.request<{ id: string }>("POST", "/messages", { ...input, id: input.id ?? crypto.randomUUID() }, signal); }
  updateMessage(id: string, content: string) { return this.request("PATCH", `/messages/${encodeURIComponent(id)}`, { content }); }
  deleteMessage(id: string) { return this.request("DELETE", `/messages/${encodeURIComponent(id)}`); }
  /** @deprecated Use {@link setComponents}. Accepts the legacy block list or Slack Block Kit (`{ blocks }`). */
  setBlocks(id: string, blocks: unknown[] | { blocks: unknown[] }) { return this.request("POST", `/messages/${encodeURIComponent(id)}/blocks`, blocks); }
  /** Attach message components (Discord Components V2 shape) to a message this app posted. */
  setComponents(id: string, document: ComponentDocument) { return this.request<{ id: string; components: ComponentDocument }>("POST", `/messages/${encodeURIComponent(id)}/components`, document); }
  publish(input: { kind: "home" | "modal" | "ephemeral"; user_id: string; channel_id?: string; trigger_id?: string } & ({ components: ComponentDocument["components"]; flags?: number } | { blocks: unknown[] })) { return this.request("POST", "/surfaces", input); }
  /** Answer an `options.requested` event (external select) with up to 100 options. */
  provideOptions(requestId: string, options: SelectOption[]) { return this.request("POST", `/options/${encodeURIComponent(requestId)}`, { options }); }
  openDm(userId: string) { return this.request<{ id: string }>("POST", "/dms", { target_user_ids: [userId] }); }
  async dispatch(delivery: Delivery, handler: (event: AppEvent) => Promise<void>) {
    const id = delivery.event.id;
    if (this.seen.has(id)) return;
    let pending = this.inFlight.get(id);
    if (!pending) {
      // Reserve the ID before awaiting the durable store, including slow or failed reads.
      pending = Promise.resolve().then(async () => {
        if (this.seen.has(id) || await this.options.eventStore?.has(id)) return;
        await handler(delivery.event);
        await this.options.eventStore?.mark(id);
        this.seen.add(id);
        if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!);
      }).finally(() => this.inFlight.delete(id));
      this.inFlight.set(id, pending);
    }
    await pending;
  }
  /** Receive with reconnects. ACK follows successful processing; use a durable EventStore across restarts. */
  async connect(handler: (event: AppEvent) => Promise<void>, signal?: AbortSignal) {
    let backoff = 500;
    while (!signal?.aborted) {
      try {
        const ticket = await this.request<{ ticket: string; path: string }>("POST", "/socket-ticket", undefined, signal);
        const url = new URL(ticket.path, this.base); url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.searchParams.set("ticket", ticket.ticket);
        await new Promise<void>((resolve) => {
          const ws = new WebSocket(url);
          const abort = () => ws.close(); signal?.addEventListener("abort", abort, { once: true });
          ws.onopen = () => { backoff = 500; if (signal?.aborted) ws.close(); };
          ws.onmessage = (message) => {
            let delivery: Delivery;
            try { delivery = JSON.parse(String(message.data)) as Delivery; if (!delivery.event?.id || !delivery.ack_token) return; } catch { return; }
            void this.dispatch(delivery, handler).then(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ack: delivery.delivery_id, ack_token: delivery.ack_token })); }).catch(() => { /* Do not ACK failed processing; Zoo retries it. */ });
          };
          ws.onerror = () => ws.close();
          ws.onclose = () => { signal?.removeEventListener("abort", abort); resolve(); };
        });
      } catch (error) { if (signal?.aborted) break; if (error instanceof ZooError && (error.status === 401 || error.status === 403)) throw error; }
      if (signal?.aborted) break;
      try { await delay(backoff, signal); } catch (error) { if (signal?.aborted) break; throw error; } backoff = Math.min(backoff * 2, 30_000);
    }
  }
  /** Electric protocol passthrough, suitable for an Electric client or one-shot shape reads. */
  async shape(name: "messages" | "channels" | "users" | "channel_users" | "message_reactions", params: Record<string, string>, signal?: AbortSignal) {
    const path = `/shapes/${name}?${new URLSearchParams(params)}`;
    for(let attempt=0;attempt<2;attempt++) {
      const access=this.credentials.access_token;
      const response = await this.fetcher(`${this.base}/api/apps/v1${path}`, { headers: { authorization: `Bearer ${access}` }, signal });
      if (response.status === 401 && attempt===0 && "credentials" in this.options) { if(this.credentials.access_token===access) await this.refresh(signal); continue; }
      if (!response.ok) throw new ZooError(response.status, "Shape request failed");
      return response;
    }
    throw new Error("Shape retry limit reached");
  }
}
function delay(ms: number, signal?: AbortSignal): Promise<void> { return new Promise((resolve, reject) => { if (signal?.aborted) { reject(signal.reason); return; } const abort = () => { clearTimeout(timer); reject(signal?.reason); }; const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms); signal?.addEventListener("abort", abort, { once: true }); }); }

/** Verify the raw HTTP body before JSON parsing. Timestamps have a five-minute tolerance. */
export async function verifySignature(secret: string, timestamp: string, body: string, signature: string, now = Date.now()): Promise<boolean> {
  if (!/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300 || !/^v1=[a-f0-9]{64}$/.test(signature)) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(signature.slice(3).match(/../g)!, (b) => Number.parseInt(b, 16));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(`v1:${timestamp}:${body}`));
}
