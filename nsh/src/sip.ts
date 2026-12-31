import { asBoolean, asString, parseJsonObject } from "./types";
import {
  normalizeRtcSignal,
  type RtcCallSession,
  type RtcMediaEngine,
  type RtcSignal,
} from "./rtcMedia";

export interface SipPhone {
  id?: string;
  name: string;
  extension: string;
}

export interface SipLine {
  id: string;
  name: string;
  shared: boolean;
  owner_user_id: string | null;
  websocket_path: string;
  sip_domain: string;
  username: string;
  phone_number: string;
  member_ids: string[];
  phones: SipPhone[];
  can_manage: boolean;
  can_connect: boolean;
}

export interface SipDirectory {
  enabled: boolean;
  lines: SipLine[];
}

export interface SipLineInput {
  name: string;
  shared: boolean;
  websocket_path: string;
  sip_domain: string;
  username: string;
  password?: string;
  phone_number: string;
  member_ids: string[];
  phones: SipPhone[];
}

export interface PhoneConnection {
  session_id: string;
  peer_id: string;
  revision: string;
  ice_servers: unknown[];
  relay_only: boolean;
}

export type SipStatus =
  | "offline"
  | "connecting"
  | "ready"
  | "dialing"
  | "incoming"
  | "active";

export type SipError = "mediaUnavailable" | "failed";

export interface SipState {
  status: SipStatus;
  lineId: string | null;
  muted: boolean;
  busy: boolean;
  error: SipError | null;
  peer: string;
}

export type SipLineValidationError =
  | "name"
  | "websocketPath"
  | "sipDomain"
  | "username"
  | "phoneNumber"
  | "passwordRequired"
  | "passwordTooLong"
  | "membersNotAllowed"
  | "tooManyMembers"
  | "tooManyPhones"
  | "phoneName"
  | "extension";

/**
 * Audio media runs in the WebView media engine (`createWebRtcSipDriver`) or the
 * browser's own WebRTC. The control-plane driver remains for platforms where
 * only server-side registration is usable and reports `mediaUnavailable`.
 */

export class SipMediaUnavailableError extends Error {
  constructor() {
    super("SIP audio media is not available in this build");
    this.name = "SipMediaUnavailableError";
  }
}

export const initialSipState: SipState = {
  status: "offline",
  lineId: null,
  muted: false,
  busy: false,
  error: null,
  peer: "",
};

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (text !== null) result.push(text);
  }
  return result;
}

function normalizePhone(value: unknown): SipPhone | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const name = asString(object.name);
  const extension = asString(object.extension);
  if (name === null || extension === null) return null;
  const id = asString(object.id);
  return {
    ...(id ? { id } : {}),
    name,
    extension,
  };
}

export function normalizeSipLine(value: unknown): SipLine | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const name = asString(object.name);
  if (!id || name === null) return null;
  if (!Array.isArray(object.phones)) return null;
  const phones: SipPhone[] = [];
  for (const entry of object.phones) {
    const phone = normalizePhone(entry);
    if (!phone) return null;
    phones.push(phone);
  }
  return {
    id,
    name,
    shared: asBoolean(object.shared),
    owner_user_id:
      object.owner_user_id === null || object.owner_user_id === undefined
        ? null
        : asString(object.owner_user_id),
    websocket_path: asString(object.websocket_path) ?? "/sip/ws",
    sip_domain: asString(object.sip_domain) ?? "",
    username: asString(object.username) ?? "",
    phone_number: asString(object.phone_number) ?? "",
    member_ids: stringList(object.member_ids),
    phones,
    can_manage: asBoolean(object.can_manage),
    can_connect: asBoolean(object.can_connect),
  };
}

export function normalizeSipDirectory(value: unknown): SipDirectory | null {
  const object = parseJsonObject(value);
  if (!object || typeof object.enabled !== "boolean") return null;
  if (!Array.isArray(object.lines)) return null;
  const lines: SipLine[] = [];
  for (const entry of object.lines) {
    const line = normalizeSipLine(entry);
    if (!line) return null;
    lines.push(line);
  }
  return { enabled: object.enabled, lines };
}

export function normalizePhoneConnection(value: unknown): PhoneConnection | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const sessionId = asString(object.session_id);
  const peerId = asString(object.peer_id);
  const revision = asString(object.revision);
  if (!sessionId || !peerId || !revision) return null;
  if (!/^[a-f0-9-]{36}$/.test(sessionId)) return null;
  const ice = Array.isArray(object.ice_servers) ? object.ice_servers : [];
  return {
    session_id: sessionId,
    peer_id: peerId,
    revision,
    ice_servers: ice,
    relay_only: object.relay_only !== false,
  };
}

export function emptySipLineInput(shared: boolean): SipLineInput {
  return {
    name: "",
    shared,
    websocket_path: "/sip/ws",
    sip_domain: "",
    username: "",
    password: "",
    phone_number: "",
    member_ids: [],
    phones: [],
  };
}

export function sipLineInputFromLine(line: SipLine): SipLineInput {
  return {
    name: line.name,
    shared: line.shared,
    websocket_path: line.websocket_path,
    sip_domain: line.sip_domain,
    username: line.username,
    password: "",
    phone_number: line.phone_number,
    member_ids: [...line.member_ids],
    phones: line.phones.map((phone) => ({ ...phone })),
  };
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isValidNumber(value: string): boolean {
  if (value === "" || value === "+") return false;
  const digits = value.startsWith("+") ? value.slice(1) : value;
  return digits.length >= 1 && digits.length <= 32 && /^[0-9]+$/.test(digits);
}

function safeToken(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    Array.from(value).every(
      (char) =>
        /^[A-Za-z0-9]$/.test(char) || char === "." || char === "_" || char === "-",
    )
  );
}

function safeWebsocketPath(value: string): boolean {
  return (
    value.startsWith("/sip/") &&
    value.length <= 200 &&
    !value.includes("..") &&
    Array.from(value).every(
      (char) =>
        /^[A-Za-z0-9]$/.test(char) ||
        char === "/" ||
        char === "_" ||
        char === "-" ||
        char === ".",
    )
  );
}

/** Mirrors the backend's `LineInput::validate`. */
export function validateSipLineInput(
  input: SipLineInput,
  isNew: boolean,
): SipLineValidationError | null {
  const name = input.name.trim();
  if (name === "" || Array.from(name).length > 100) return "name";
  if (!safeWebsocketPath(input.websocket_path)) return "websocketPath";
  if (!safeToken(input.sip_domain)) return "sipDomain";
  if (!safeToken(input.username)) return "username";
  if (input.phone_number !== "" && !isValidNumber(input.phone_number)) {
    return "phoneNumber";
  }
  const password = input.password ?? "";
  if (isNew && password === "") return "passwordRequired";
  if (utf8Length(password) > 1024) return "passwordTooLong";
  if (!input.shared && input.member_ids.length > 0) return "membersNotAllowed";
  if (input.member_ids.length > 100) return "tooManyMembers";
  if (input.phones.length > 100) return "tooManyPhones";
  for (const phone of input.phones) {
    const phoneName = phone.name.trim();
    if (phoneName === "" || Array.from(phoneName).length > 100) {
      return "phoneName";
    }
    if (!isValidNumber(phone.extension)) return "extension";
  }
  return null;
}

/** Outbound numbers and phone extensions allow 1–32 digits with an optional leading +. */
export function validateSipDialTarget(value: string): string | null {
  const target = value.trim();
  return isValidNumber(target) ? target : null;
}

export function isValidSipDtmfTone(value: string): boolean {
  return /^[0-9*#]$/.test(value);
}

export function sipGatewayAccount(lineId: string): string {
  return `home-${lineId}`;
}

export function sipPhoneAccount(phone: SipPhone): string | null {
  return phone.id ? `phone-${phone.id}` : null;
}

export interface SipSseEvent {
  eventType: string;
  data: Record<string, unknown>;
}

function parseSseBlock(block: string): SipSseEvent | null {
  if (block.length > 65_536) return null;
  let eventType = "message";
  let body = "";
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) eventType = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      body += (body === "" ? "" : "\n") + line.slice(5).trimStart();
    }
  }
  if (body === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return { eventType, data: parsed as Record<string, unknown> };
}

/** Incremental parser for the authenticated phone SSE stream. */
export class SseParser {
  private buffer = "";

  push(chunk: string): SipSseEvent[] {
    this.buffer += chunk;
    if (this.buffer.length > 131_072) {
      throw new Error("Call event too large");
    }
    const events: SipSseEvent[] = [];
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match || match.index === undefined) break;
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const event = parseSseBlock(block);
      if (event) events.push(event);
    }
    return events;
  }

  flush(): SipSseEvent[] {
    const block = this.buffer;
    this.buffer = "";
    if (block.trim() === "") return [];
    const event = parseSseBlock(block);
    return event ? [event] : [];
  }
}

export interface SipApi {
  connect(lineId: string, signal?: AbortSignal): Promise<PhoneConnection>;
  authorize(lineId: string, signal?: AbortSignal): Promise<string>;
  command(
    sessionId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void>;
  openStream(
    sessionId: string,
    onEvent: (eventType: string, data: Record<string, unknown>) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface SipDriver {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  call(number: string): Promise<void>;
  answer(): Promise<void>;
  hangup(): Promise<void>;
  mute(muted: boolean): void;
  dtmf(tone: string): Promise<void>;
}

export interface SipDriverEvents {
  ready(): void;
  incoming(): void;
  answered(): void;
  ended(): void;
  disconnected(): void;
}

export type SipDriverFactory = (
  connection: PhoneConnection,
  events: SipDriverEvents,
) => Promise<SipDriver>;

/**
 * Control-plane driver: opens the server gateway session stream, handles
 * registration, incoming calls, hangup/decline and DTMF, and reports media
 * operations as unavailable until a WebRTC/audio engine is attached.
 */
export function createControlSipDriver(api: SipApi): SipDriverFactory {
  return async (connection, events) => {
    if (!/^[a-f0-9-]{36}$/.test(connection.session_id) || !connection.peer_id) {
      throw new Error("Invalid phone connection");
    }
    const sessionId = connection.session_id;
    const abort = new AbortController();
    let closed = false;
    let incoming = false;
    let active = false;
    let ending: (() => void) | null = null;

    const finishEnding = () => {
      const resolve = ending;
      ending = null;
      resolve?.();
    };
    const fail = () => {
      if (closed) return;
      closed = true;
      abort.abort();
      finishEnding();
      events.disconnected();
    };
    const driver: SipDriver = {
      async connect() {
        void api
          .openStream(
            sessionId,
            (eventType) => {
              if (closed) return;
              if (eventType === "registered") {
                events.ready();
              } else if (eventType === "incoming") {
                incoming = true;
                events.incoming();
              } else if (eventType === "accepted") {
                incoming = false;
                active = true;
                events.answered();
              } else if (eventType === "ended") {
                incoming = false;
                active = false;
                finishEnding();
                events.ended();
              } else if (eventType === "disconnected") {
                fail();
              }
            },
            abort.signal,
          )
          .then(() => {
            if (!closed) fail();
          })
          .catch(() => {
            if (!closed) fail();
          });
      },
      async disconnect() {
        if (closed) return;
        closed = true;
        abort.abort();
        finishEnding();
        await api
          .command(sessionId, { action: "disconnect" })
          .catch(() => {});
      },
      async call() {
        throw new SipMediaUnavailableError();
      },
      async answer() {
        throw new SipMediaUnavailableError();
      },
      async hangup() {
        if (closed) return;
        const action = incoming ? "decline" : "hangup";
        const ended = new Promise<void>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            ending = null;
            reject(new Error("Phone hangup timed out"));
          }, 5000);
          ending = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
        });
        void ended.catch(() => {});
        try {
          await api.command(sessionId, { action }, abort.signal);
          await ended;
        } catch (error) {
          ending = null;
          throw error;
        }
      },
      mute() {
        // Control-plane only: there is no local audio track to mute.
      },
      async dtmf(tone) {
        if (closed || !active || !isValidSipDtmfTone(tone)) {
          throw new Error("Invalid telephone tone");
        }
        await api.command(sessionId, { action: "dtmf", tone }, abort.signal);
      },
    };
    return driver;
  };
}

function sipDeferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * SIP driver using an RTC media engine for the WebRTC audio session and the
 * authenticated phone session stream for signaling. The gateway's offer and
 * answer are exchanged over `/api/phone/sessions/{id}/command`, candidates are
 * trickled after the description, and `accepted` + media connected marks the
 * call answered.
 */
export function createWebRtcSipDriver(
  api: SipApi,
  engine: RtcMediaEngine,
): SipDriverFactory {
  return async (connection, events) => {
    if (!/^[a-f0-9-]{36}$/.test(connection.session_id) || !connection.peer_id) {
      throw new Error("Invalid phone connection");
    }
    const sessionId = connection.session_id;
    const abort = new AbortController();
    let closed = false;
    let generation = 0;
    let submittedGeneration: number | null = null;
    let media: RtcCallSession | null = null;
    let unsubscribeMedia: (() => void) | null = null;
    let incoming: RtcSignal | null = null;
    let accepted = false;
    let connected = false;
    let notified = false;
    let descriptionSent = false;
    let description: ReturnType<typeof sipDeferred> | null = null;
    let callNumber = "";
    let candidates: RtcSignal[] = [];
    let earlySignals: RtcSignal[] = [];
    let queue: Promise<unknown> = Promise.resolve();
    let ending: ReturnType<typeof sipDeferred> | null = null;

    const active = () => {
      if (accepted && connected && !notified && !closed) {
        notified = true;
        events.answered();
      }
    };
    const stopMedia = () => {
      generation += 1;
      unsubscribeMedia?.();
      unsubscribeMedia = null;
      try {
        media?.stop();
      } catch {
        // Already closed.
      }
      media = null;
      candidates = [];
      earlySignals = [];
      callNumber = "";
      description?.reject(new Error("Phone call ended"));
      description = null;
      accepted = false;
      connected = false;
      notified = false;
      descriptionSent = false;
    };
    const disconnect = async () => {
      if (closed) return;
      closed = true;
      abort.abort();
      stopMedia();
      incoming = null;
      ending?.resolve();
      ending = null;
      await api
        .command(sessionId, { action: "disconnect" })
        .catch(() => {});
    };
    const fail = () => {
      if (!closed) {
        void disconnect();
        events.disconnected();
      }
    };
    const send = (
      body: Record<string, unknown>,
      mine?: number,
    ): Promise<void> => {
      const request = queue.then(async () => {
        if (closed || (mine !== undefined && mine !== generation)) return;
        if (body.action === "call" || body.action === "accept") {
          submittedGeneration = mine ?? null;
        }
        await api.command(sessionId, body, abort.signal);
      });
      queue = request.catch(() => {});
      return request;
    };
    const signalOut = (signal: RtcSignal, mine: number) => {
      if (mine !== generation || closed) return;
      const failIfCurrent = () => {
        if (mine === generation) fail();
      };
      if (signal.type === "candidate") {
        if (!descriptionSent) {
          if (candidates.length >= 128) {
            fail();
            return;
          }
          candidates.push(signal);
        } else {
          void send({ action: "candidate", signal }, mine).catch(failIfCurrent);
        }
        return;
      }
      const done = description;
      void send(
        {
          action: signal.type === "offer" ? "call" : "accept",
          ...(signal.type === "offer" ? { number: callNumber } : {}),
          signal,
        },
        mine,
      )
        .then(() => {
          if (mine !== generation || closed) return;
          descriptionSent = true;
          for (const candidate of candidates.splice(0)) {
            void send({ action: "candidate", signal: candidate }, mine).catch(
              failIfCurrent,
            );
          }
          done?.resolve();
        })
        .catch(() => {
          done?.reject(new Error("Phone operation failed"));
          if (mine === generation) fail();
        });
    };
    const start = async (number?: string) => {
      if (closed || media) throw new Error("Phone call unavailable");
      const mine = ++generation;
      const offer = incoming;
      callNumber = number ?? "";
      accepted = false;
      connected = false;
      notified = false;
      descriptionSent = false;
      candidates = [];
      description = sipDeferred();
      const done = description;
      const next = engine.createSession();
      media = next;
      unsubscribeMedia = next.onEvent((event) => {
        if (mine !== generation || closed) return;
        if (event.type === "signal") {
          signalOut(event.signal, mine);
        } else if (event.type === "connected") {
          connected = true;
          active();
        } else if (event.type === "failed") {
          fail();
        }
      });
      try {
        next.start({
          iceServers: Array.isArray(connection.ice_servers)
            ? connection.ice_servers
            : [],
          relayOnly: connection.relay_only !== false,
          offerer: number !== undefined,
        });
        if (offer) next.signal(offer);
        for (const pending of earlySignals.splice(0)) next.signal(pending);
        let timeout!: ReturnType<typeof setTimeout>;
        try {
          await Promise.race([
            done.promise,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error("Phone signaling timed out")),
                15_000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      } catch (error) {
        if (mine === generation) {
          if (submittedGeneration === mine) fail();
          else stopMedia();
        }
        throw error;
      }
    };
    return {
      connect: async () => {
        void api
          .openStream(
            sessionId,
            (eventType, data) => {
              if (closed) return;
              if (eventType === "registered") {
                events.ready();
              } else if (eventType === "incoming") {
                if (!media && !incoming) {
                  const signal = normalizeRtcSignal(data.signal);
                  if (signal?.type === "offer") {
                    incoming = signal;
                    events.incoming();
                  }
                }
              } else if (eventType === "signal") {
                const signal = normalizeRtcSignal(data.signal);
                if (!signal) return;
                if (media) {
                  media.signal(signal);
                } else if (incoming) {
                  if (earlySignals.length >= 128) {
                    fail();
                    return;
                  }
                  earlySignals.push(signal);
                }
              } else if (eventType === "accepted") {
                incoming = null;
                accepted = true;
                active();
              } else if (eventType === "ended") {
                stopMedia();
                incoming = null;
                ending?.resolve();
                ending = null;
                events.ended();
              } else if (eventType === "disconnected") {
                fail();
              }
            },
            abort.signal,
          )
          .then(() => {
            if (!closed) fail();
          })
          .catch(() => {
            if (!closed) fail();
          });
      },
      disconnect,
      call: (number) => start(number),
      answer: () => {
        if (!incoming) return Promise.reject(new Error("Phone invitation ended"));
        return start();
      },
      hangup: async () => {
        const mine = generation;
        if (closed || (!media && !incoming)) return;
        const decline = !media && incoming !== null;
        if (media && !descriptionSent) {
          await description?.promise.catch(() => {});
          if (closed || mine !== generation) return;
        }
        ending = sipDeferred();
        const done = ending;
        unsubscribeMedia?.();
        unsubscribeMedia = null;
        try {
          media?.stop();
        } catch {
          // Already closed.
        }
        let timeout!: ReturnType<typeof setTimeout>;
        try {
          await send({ action: decline ? "decline" : "hangup" }, mine);
          await Promise.race([
            done.promise,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error("Phone hangup timed out")),
                5_000,
              );
            }),
          ]);
        } catch (error) {
          if (mine === generation) fail();
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      },
      mute: (muted) => {
        media?.mute(muted);
      },
      dtmf: (tone) => {
        if (closed || !isValidSipDtmfTone(tone)) {
          return Promise.reject(new Error("Invalid telephone tone"));
        }
        return send({ action: "dtmf", tone }, generation).then(() => undefined);
      },
    };
  };
}

interface SipControllerOptions {
  registrationTimeoutMs?: number;
}

/** State machine for one SIP line registration and its inbound/outbound call. */
export class SipController {
  private state: SipState = { ...initialSipState };
  private listeners = new Set<() => void>();
  private driver: SipDriver | null = null;
  private generation = 0;
  private registrationTimeout: number | undefined;
  private revision = "";
  private driverFactory: SipDriverFactory;
  private registrationTimeoutMs: number;

  constructor(
    private api: SipApi,
    driverFactory?: SipDriverFactory,
    options: SipControllerOptions = {},
  ) {
    this.driverFactory = driverFactory ?? createControlSipDriver(api);
    this.registrationTimeoutMs = options.registrationTimeoutMs ?? 15000;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): SipState => this.state;

  private set(patch: Partial<SipState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private clearRegistrationTimeout() {
    if (this.registrationTimeout !== undefined) {
      clearTimeout(this.registrationTimeout);
      this.registrationTimeout = undefined;
    }
  }

  disconnect = () => {
    this.generation++;
    this.clearRegistrationTimeout();
    const driver = this.driver;
    this.driver = null;
    this.revision = "";
    this.set({ ...initialSipState });
    if (driver) void driver.disconnect().catch(() => {});
  };

  connect = async (lineId: string) => {
    this.disconnect();
    const generation = this.generation;
    this.set({
      status: "connecting",
      lineId,
      busy: true,
      muted: false,
      error: null,
      peer: "",
    });
    this.registrationTimeout = setTimeout(() => {
      if (generation === this.generation) {
        this.disconnect();
        this.set({ ...initialSipState, error: "failed" });
      }
    }, this.registrationTimeoutMs);
    try {
      const connection = await this.api.connect(lineId);
      if (generation !== this.generation) return;
      const current = () => generation === this.generation;
      const driver = await this.driverFactory(connection, {
        ready: () => {
          if (current() && this.state.status === "connecting") {
            this.clearRegistrationTimeout();
            this.set({ status: "ready", busy: false, error: null });
          }
        },
        incoming: () => {
          if (current()) {
            this.set({
              status: "incoming",
              peer: "",
              muted: false,
              error: null,
            });
          }
        },
        answered: () => {
          if (current()) this.set({ status: "active", error: null });
        },
        ended: () => {
          if (current()) {
            this.set({ status: "ready", peer: "", muted: false });
          }
        },
        disconnected: () => {
          if (current()) {
            this.disconnect();
            this.set({ ...initialSipState, error: "failed" });
          }
        },
      });
      if (!current()) {
        void driver.disconnect().catch(() => {});
        return;
      }
      this.driver = driver;
      this.revision = connection.revision;
      await driver.connect();
    } catch {
      if (generation === this.generation) {
        this.disconnect();
        this.set({ ...initialSipState, error: "failed" });
      }
    }
  };

  private async action(
    run: (driver: SipDriver, generation: number) => Promise<void>,
  ) {
    if (!this.driver || this.state.busy) return;
    const generation = this.generation;
    const previousStatus = this.state.status;
    const previousPeer = this.state.peer;
    this.set({ busy: true, error: null });
    try {
      await run(this.driver, generation);
      if (generation === this.generation) {
        this.set({ busy: false });
      }
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof SipMediaUnavailableError) {
        this.set({
          busy: false,
          error: "mediaUnavailable",
          ...(this.state.status === "dialing"
            ? { status: previousStatus, peer: previousPeer }
            : {}),
        });
      } else {
        this.set({
          busy: false,
          error: "failed",
          ...(this.state.status === "dialing"
            ? { status: "ready", peer: "" }
            : {}),
        });
      }
    }
  }

  private async checkRevision(lineId: string, generation: number) {
    let revision: string;
    try {
      revision = await this.api.authorize(lineId);
    } catch (error) {
      if (generation === this.generation) {
        this.disconnect();
        this.set({ ...initialSipState, error: "failed" });
      }
      throw error;
    }
    if (generation !== this.generation) return false;
    if (revision !== this.revision) {
      this.disconnect();
      this.set({ ...initialSipState, error: "failed" });
      throw new Error("Connection settings changed");
    }
    return true;
  }

  dial = async (number: string) => {
    if (this.state.status !== "ready" || !this.state.lineId) return;
    const target = validateSipDialTarget(number);
    if (!target) {
      this.set({ error: "failed" });
      return;
    }
    await this.action(async (driver, generation) => {
      const lineId = this.state.lineId;
      if (!lineId) return;
      if (!(await this.checkRevision(lineId, generation))) return;
      if (driver !== this.driver || this.state.status !== "ready") return;
      this.set({ status: "dialing", peer: target, muted: false });
      await driver.call(target);
    });
  };

  answer = () =>
    this.action(async (driver, generation) => {
      if (this.state.status !== "incoming" || !this.state.lineId) return;
      const lineId = this.state.lineId;
      if (!(await this.checkRevision(lineId, generation))) return;
      if (driver === this.driver && this.state.status === "incoming") {
        await driver.answer();
      }
    });

  hangup = () => this.action((driver) => driver.hangup());

  dtmf = (tone: string) =>
    this.action(async (driver) => {
      if (this.state.status === "active" && isValidSipDtmfTone(tone)) {
        await driver.dtmf(tone);
      }
    });

  toggleMute = () => {
    if (!this.driver || this.state.status !== "active") return;
    const muted = !this.state.muted;
    this.driver.mute(muted);
    this.set({ muted });
  };
}
