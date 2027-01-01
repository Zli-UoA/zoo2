import { expect, test } from "nsh/test";
import {
  SipController,
  SseParser,
  SipMediaUnavailableError,
  createControlSipDriver,
  createWebRtcSipDriver,
  emptySipLineInput,
  initialSipState,
  isValidSipDtmfTone,
  normalizePhoneConnection,
  normalizeSipDirectory,
  sipGatewayAccount,
  sipLineInputFromLine,
  sipPhoneAccount,
  validateSipDialTarget,
  validateSipLineInput,
  type PhoneConnection,
  type SipApi,
  type SipDriver,
  type SipDriverEvents,
  type SipLineInput,
} from "./sip";

const connection: PhoneConnection = {
  session_id: "00000000-0000-4000-8000-000000000001",
  peer_id: "00000000-0000-4000-8000-000000000002",
  revision: "v1",
  ice_servers: [],
  relay_only: false,
};

const validInput: SipLineInput = {
  name: "Home",
  shared: false,
  websocket_path: "/sip/ws",
  sip_domain: "pbx.example",
  username: "alice",
  password: "secret",
  phone_number: "0312345678",
  member_ids: [],
  phones: [{ name: "Home desk", extension: "101" }],
};

test("normalizes SIP directories and connection data without credentials", () => {
  const line = {
    id: "line-1",
    name: "Home",
    owner_user_id: "u1",
    shared: false,
    websocket_path: "/sip/ws",
    sip_domain: "pbx.example",
    username: "alice",
    password: "must-not-leak",
    phone_number: "0312345678",
    member_ids: [],
    phones: [{ id: "phone-1", name: "Desk", extension: "101" }],
    can_manage: true,
    can_connect: true,
  };
  const directory = normalizeSipDirectory({ enabled: true, lines: [line] });
  expect(directory).toEqual({
    enabled: true,
    lines: [
      {
        id: "line-1",
        name: "Home",
        shared: false,
        owner_user_id: "u1",
        websocket_path: "/sip/ws",
        sip_domain: "pbx.example",
        username: "alice",
        phone_number: "0312345678",
        member_ids: [],
        phones: [{ id: "phone-1", name: "Desk", extension: "101" }],
        can_manage: true,
        can_connect: true,
      },
    ],
  });
  expect(
    normalizeSipDirectory({ enabled: false, lines: [] }),
  ).toEqual({ enabled: false, lines: [] });
  expect(normalizeSipDirectory({ lines: [] })).toBeNull();
  expect(
    normalizeSipDirectory({ enabled: true, lines: [{ name: "no id" }] }),
  ).toBeNull();

  expect(normalizePhoneConnection(connection)).toEqual(connection);
  expect(
    normalizePhoneConnection({ ...connection, session_id: "bad" }),
  ).toBeNull();
  expect(normalizePhoneConnection({ ...connection, revision: "" })).toBeNull();
  expect(
    normalizePhoneConnection({
      ...connection,
      ice_servers: undefined,
      relay_only: undefined,
    }),
  ).toEqual({ ...connection, ice_servers: [], relay_only: true });
});

test("validates SIP line inputs, dial strings, tones and account names", () => {
  expect(validateSipLineInput(validInput, true)).toBeNull();
  expect(validateSipLineInput({ ...validInput, name: "  " }, true)).toBe("name");
  expect(
    validateSipLineInput({ ...validInput, name: "x".repeat(101) }, true),
  ).toBe("name");
  for (const path of [
    "//evil/sip/ws",
    "https://evil/ws",
    "/sip/../api/users",
    "/sip/ws?x=y",
  ]) {
    expect(
      validateSipLineInput({ ...validInput, websocket_path: path }, true),
    ).toBe("websocketPath");
  }
  expect(
    validateSipLineInput({ ...validInput, username: "alice@evil" }, true),
  ).toBe("username");
  expect(
    validateSipLineInput({ ...validInput, phone_number: "+" }, true),
  ).toBe("phoneNumber");
  expect(
    validateSipLineInput({ ...validInput, phone_number: "123;foo" }, true),
  ).toBe("phoneNumber");
  expect(
    validateSipLineInput({ ...validInput, password: "" }, true),
  ).toBe("passwordRequired");
  expect(
    validateSipLineInput({ ...validInput, password: "" }, false),
  ).toBeNull();
  expect(
    validateSipLineInput({ ...validInput, password: "x".repeat(1025) }, true),
  ).toBe("passwordTooLong");
  expect(
    validateSipLineInput({ ...validInput, member_ids: ["u2"] }, true),
  ).toBe("membersNotAllowed");
  expect(
    validateSipLineInput(
      {
        ...validInput,
        shared: true,
        member_ids: Array.from({ length: 101 }, (_, i) => `u${i}`),
      },
      true,
    ),
  ).toBe("tooManyMembers");
  expect(
    validateSipLineInput(
      {
        ...validInput,
        phones: Array.from({ length: 101 }, () => ({
          name: "Desk",
          extension: "101",
        })),
      },
      true,
    ),
  ).toBe("tooManyPhones");
  expect(
    validateSipLineInput(
      { ...validInput, phones: [{ name: "", extension: "101" }] },
      true,
    ),
  ).toBe("phoneName");
  expect(
    validateSipLineInput(
      { ...validInput, phones: [{ name: "Desk", extension: "123;x" }] },
      true,
    ),
  ).toBe("extension");

  expect(validateSipDialTarget("+81312345678")).toBe("+81312345678");
  expect(validateSipDialTarget(" 101 ")).toBe("101");
  for (const value of [
    "",
    "+",
    "123@evil.example",
    "123;transport=udp",
    "1".repeat(33),
  ]) {
    expect(validateSipDialTarget(value)).toBeNull();
  }
  expect(isValidSipDtmfTone("#")).toBe(true);
  expect(isValidSipDtmfTone("12")).toBe(false);

  expect(emptySipLineInput(true)).toMatchObject({
    shared: true,
    websocket_path: "/sip/ws",
    member_ids: [],
    phones: [],
  });
  expect(
    sipLineInputFromLine({
      id: "line-1",
      name: "Home",
      shared: false,
      owner_user_id: "u1",
      websocket_path: "/sip/ws",
      sip_domain: "pbx.example",
      username: "alice",
      phone_number: "",
      member_ids: [],
      phones: [{ id: "phone-1", name: "Desk", extension: "101" }],
      can_manage: true,
      can_connect: true,
    }),
  ).toMatchObject({ password: "", phones: [{ id: "phone-1" }] });
  expect(sipGatewayAccount("line-1")).toBe("home-line-1");
  expect(sipPhoneAccount({ id: "phone-1", name: "Desk", extension: "101" })).toBe(
    "phone-phone-1",
  );
  expect(sipPhoneAccount({ name: "Desk", extension: "101" })).toBeNull();
});

test("parses chunked SSE events and ignores malformed blocks", () => {
  const parser = new SseParser();
  expect(parser.push("event: registered\ndata: {}\n\nevent: incoming\r\ndata: ")).toEqual([
    { eventType: "registered", data: {} },
  ]);
  expect(
    parser.push(
      '{"signal":{"type":"offer"}}\r\n\r\nevent: bad\ndata: not-json\n\ndata: []\n\n',
    ),
  ).toEqual([
    { eventType: "incoming", data: { signal: { type: "offer" } } },
  ]);
  expect(parser.push("event: ended\ndata: {}")).toEqual([]);
  expect(parser.flush()).toEqual([{ eventType: "ended", data: {} }]);
  expect(parser.flush()).toEqual([]);
  expect(() => parser.push("x".repeat(140_000))).toThrow();
});

function controllerSetup() {
  let events!: SipDriverEvents;
  const driver: SipDriver = {
    connect: async () => {
      events.ready();
    },
    disconnect: async () => {},
    call: async () => {},
    answer: async () => {
      events.answered();
    },
    hangup: async () => {
      events.ended();
    },
    mute: () => {},
    dtmf: async () => {},
  };
  const connect = async () => connection;
  const authorize = async () => "v1";
  const command = async () => {};
  const openStream = async () => {};
  const api: SipApi = { connect, authorize, command, openStream };
  let factoryCalls = 0;
  const factory = async (_c: PhoneConnection, e: SipDriverEvents) => {
    factoryCalls += 1;
    events = e;
    return driver;
  };
  const controller = new SipController(api, factory, {
    registrationTimeoutMs: 20,
  });
  return { controller, driver, api, factory, events: () => events, factoryCalls: () => factoryCalls };
}

test("controller registers, dials, mutes, sends tones and hangs up", async () => {
  const s = controllerSetup();
  let authorized = 0;
  s.api.authorize = async () => {
    authorized += 1;
    return "v1";
  };
  await s.controller.connect("personal");
  expect(s.controller.snapshot()).toMatchObject({
    status: "ready",
    lineId: "personal",
    busy: false,
  });
  await s.controller.dial("101");
  expect(authorized).toBe(1);
  expect(s.controller.snapshot().status).toBe("dialing");
  expect(s.controller.snapshot().peer).toBe("101");
  s.events().answered();
  expect(s.controller.snapshot().status).toBe("active");
  s.controller.toggleMute();
  expect(s.controller.snapshot().muted).toBe(true);
  await s.controller.dtmf("#");
  await s.controller.dtmf("invalid");
  await s.controller.hangup();
  expect(s.controller.snapshot()).toMatchObject({
    status: "ready",
    peer: "",
    muted: false,
  });
  s.controller.disconnect();
  expect(s.controller.snapshot()).toEqual(initialSipState);
});

test("controller times out registration and drops late connections after disconnect", async () => {
  let disconnected = 0;
  const slowDriver: SipDriver = {
    connect: async () => {},
    disconnect: async () => {
      disconnected += 1;
    },
    call: async () => {},
    answer: async () => {},
    hangup: async () => {},
    mute: () => {},
    dtmf: async () => {},
  };
  const slowApi: SipApi = {
    connect: async () => connection,
    authorize: async () => "v1",
    command: async () => {},
    openStream: async () => {},
  };
  const slow = new SipController(
    slowApi,
    async () => slowDriver,
    { registrationTimeoutMs: 10 },
  );
  await slow.connect("personal");
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(slow.snapshot()).toMatchObject({
    status: "offline",
    error: "failed",
  });
  expect(disconnected).toBe(1);

  const s2 = controllerSetup();
  let finishConnect!: (value: PhoneConnection) => void;
  s2.api.connect = () =>
    new Promise((resolve) => {
      finishConnect = resolve;
    });
  const connecting = s2.controller.connect("private");
  s2.controller.disconnect();
  finishConnect(connection);
  await connecting;
  expect(s2.factoryCalls()).toBe(0);
  expect(s2.controller.snapshot().status).toBe("offline");
});

test("controller rejects dialing after a membership or revision change", async () => {
  const s = controllerSetup();
  await s.controller.connect("shared");
  let called = 0;
  s.driver.call = async () => {
    called += 1;
  };
  s.api.authorize = async () => "v2";
  await s.controller.dial("101");
  expect(called).toBe(0);
  expect(s.controller.snapshot()).toMatchObject({
    status: "offline",
    error: "failed",
  });
});

test("control driver registers, handles incoming calls, declines and reports media unavailable", async () => {
  let onEvent!: (eventType: string, data: Record<string, unknown>) => void;
  let streamEnd!: () => void;
  const commands: Record<string, unknown>[] = [];
  const api: SipApi = {
    connect: async () => connection,
    authorize: async () => "v1",
    command: async (_sessionId, body) => {
      commands.push(body);
    },
    openStream: async (_sessionId, emit, signal) => {
      onEvent = emit;
      await new Promise<void>((resolve) => {
        streamEnd = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  const controller = new SipController(api);
  await controller.connect("personal");
  expect(controller.snapshot().status).toBe("connecting");
  onEvent("registered", {});
  expect(controller.snapshot().status).toBe("ready");

  onEvent("incoming", { signal: { type: "offer", sdp: "v=0" } });
  expect(controller.snapshot().status).toBe("incoming");
  expect(controller.snapshot().peer).toBe("");

  await controller.answer();
  expect(controller.snapshot().status).toBe("incoming");
  expect(controller.snapshot().error).toBe("mediaUnavailable");

  const hangingUp = controller.hangup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(commands).toEqual([{ action: "decline" }]);
  onEvent("ended", {});
  await hangingUp;
  expect(controller.snapshot()).toMatchObject({
    status: "ready",
    error: null,
  });

  await controller.dial("101");
  expect(controller.snapshot().status).toBe("ready");
  expect(controller.snapshot().error).toBe("mediaUnavailable");
  expect(commands).toEqual([{ action: "decline" }]);

  controller.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(commands).toContainEqual({ action: "disconnect" });
  streamEnd();
});

test("control driver treats invalid phone connection as a failure", async () => {
  const api: SipApi = {
    connect: async () => ({ ...connection, peer_id: "" }),
    authorize: async () => "v1",
    command: async () => {},
    openStream: async () => {},
  };
  const controller = new SipController(api);
  await controller.connect("personal");
  expect(controller.snapshot()).toMatchObject({
    status: "offline",
    error: "failed",
  });
});

test("media unavailable error type is exported for engines", () => {
  const error = new SipMediaUnavailableError();
  expect(error.name).toBe("SipMediaUnavailableError");
  expect(error instanceof Error).toBe(true);
  expect(typeof createControlSipDriver).toBe("function");
});

async function mediaDriverSetup() {
  const commands: Record<string, unknown>[] = [];
  let streamEvent: ((eventType: string, data: Record<string, unknown>) => void) | null = null;
  let streamSignal: AbortSignal | null = null;
  const api: SipApi = {
    connect: async () => connection,
    authorize: async () => "v1",
    command: async (_sessionId, body) => {
      commands.push(body);
    },
    openStream: async (_sessionId, onEvent, signal) => {
      streamEvent = onEvent;
      streamSignal = signal;
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }).catch(() => {});
    },
  };
  const sent: unknown[] = [];
  let startOptions: unknown = null;
  let listener: ((event: import("./rtcMedia").RtcCallEvent) => void) | null = null;
  const session = {
    id: "rtc-1",
    start(options: unknown) {
      startOptions = options;
    },
    signal(signal: unknown) {
      sent.push(signal);
    },
    mute: () => {},
    stop: () => {},
    onEvent(callback: (event: import("./rtcMedia").RtcCallEvent) => void) {
      listener = callback;
      return () => {
        listener = null;
      };
    },
  } as const;
  const engine: import("./rtcMedia").RtcMediaEngine = {
    createSession: () => session as unknown as import("./rtcMedia").RtcCallSession,
    dispose: () => {},
  };
  const apiEvents = {
    ready: 0,
    incoming: 0,
    answered: 0,
    ended: 0,
    disconnected: 0,
  };
  const events: SipDriverEvents = {
    ready: () => {
      apiEvents.ready += 1;
    },
    incoming: () => {
      apiEvents.incoming += 1;
    },
    answered: () => {
      apiEvents.answered += 1;
    },
    ended: () => {
      apiEvents.ended += 1;
    },
    disconnected: () => {
      apiEvents.disconnected += 1;
    },
  };
  return {
    api,
    driver: await createWebRtcSipDriver(api, engine)(connection, events),
    commands,
    sent,
    emit: (type: string, data: Record<string, unknown>) => streamEvent?.(type, data),
    media: (event: import("./rtcMedia").RtcCallEvent) => listener?.(event),
    startOptions: () => startOptions,
    events: apiEvents,
    streamSignal: () => streamSignal,
  };
}

test("WebRTC SIP driver negotiates an outgoing call and streams audio signals", async () => {
  const s = await mediaDriverSetup();
  await s.driver.connect();
  s.emit("registered", {});
  expect(s.events.ready).toBe(1);
  const calling = s.driver.call("101");
  await Promise.resolve();
  await Promise.resolve();
  expect(s.startOptions()).toMatchObject({
    relayOnly: false,
    offerer: true,
  });
  s.media({ type: "connected" });
  s.media({
    type: "signal",
    signal: { type: "candidate", candidate: { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 } },
  });
  s.media({ type: "signal", signal: { type: "offer", sdp: "v=0 offer" } });
  await calling;
  expect(s.commands[0]).toEqual({
    action: "call",
    number: "101",
    signal: { type: "offer", sdp: "v=0 offer" },
  });
  expect(s.commands[1]).toEqual({
    action: "candidate",
    signal: { type: "candidate", candidate: { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 } },
  });
  expect(s.events.answered).toBe(0);
  s.emit("accepted", {});
  expect(s.events.answered).toBe(1);
  await s.driver.dtmf("#");
  expect(s.commands.some((command) => command.action === "dtmf" && command.tone === "#")).toBe(true);
  const hanging = s.driver.hangup();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.commands.some((command) => command.action === "hangup")).toBe(true);
  s.emit("ended", {});
  await hanging;
  expect(s.events.ended).toBe(1);
});

test("WebRTC SIP driver answers an incoming offer and sends the gateway answer", async () => {
  const s = await mediaDriverSetup();
  await s.driver.connect();
  s.emit("registered", {});
  s.emit("incoming", { signal: { type: "offer", sdp: "v=0 gateway offer" } });
  expect(s.events.incoming).toBe(1);
  const answering = s.driver.answer();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.startOptions()).toMatchObject({ offerer: false });
  expect(s.sent).toEqual([{ type: "offer", sdp: "v=0 gateway offer" }]);
  s.media({ type: "signal", signal: { type: "answer", sdp: "v=0 local answer" } });
  await answering;
  expect(s.commands[0]).toEqual({
    action: "accept",
    signal: { type: "answer", sdp: "v=0 local answer" },
  });
  s.media({ type: "connected" });
  expect(s.events.answered).toBe(0);
  s.emit("accepted", {});
  expect(s.events.answered).toBe(1);
  await s.driver.disconnect();
  expect(s.commands.some((command) => command.action === "disconnect")).toBe(true);
});
