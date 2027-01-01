import { expect, test } from "nsh/test";
import {
  CallController,
  callErrorFromFailure,
  callInviteExpiresAt,
  liveCallInvites,
  normalizeCallInvite,
  normalizeCallParticipant,
  normalizeCallStatus,
  splitCallInvites,
  type CallApi,
  type CallInvite,
  type CallSignalBody,
  type CallStreamHandlers,
  type CallUpdateStateBody,
} from "./call";
import type {
  MeshAudioProcessing,
  MeshMediaEngine,
  MeshMediaEvent,
  MeshMediaStartOptions,
  MeshSignal,
  SfuMediaStartOptions,
} from "./meshMedia";
import type {
  SfuJoinResponse,
  SfuSessionDescription,
  SfuTrackInfo,
  SfuTracksResponse,
} from "./sfu";

const SELF = "b0000000-0000-4000-8000-000000000000";
const PEER_LOW = "a0000000-0000-4000-8000-000000000000";
const PEER_HIGH = "c0000000-0000-4000-8000-000000000000";
const PEER_NEW = "d0000000-0000-4000-8000-000000000000";

test("normalizes call status, participants and invites with expiry", () => {
  const participant = normalizeCallParticipant({
    session_id: PEER_HIGH,
    user_id: "user-2",
    user_name: "bob",
    display_name: "Bob",
    is_muted: true,
    joined_at: "2026-12-31 00:00:00+00",
    video_capable: false,
    is_video_on: true,
    is_screen_sharing: false,
  });
  expect(participant).toEqual({
    session_id: PEER_HIGH,
    user_id: "user-2",
    user_name: "bob",
    display_name: "Bob",
    is_muted: true,
    joined_at: "2026-12-31 00:00:00+00",
    video_capable: false,
    is_video_on: true,
    is_screen_sharing: false,
  });
  expect(normalizeCallParticipant({ user_id: "user-2" })).toBeNull();
  expect(
    normalizeCallStatus({
      is_active: true,
      channel_id: "c1",
      participant_count: 1,
      participants: [participant],
      max_participants: 6,
      ice_servers: [{ urls: "stun:example.test" }],
      mode: "mesh",
    }),
  ).toMatchObject({
    is_active: true,
    channel_id: "c1",
    participant_count: 1,
    max_participants: 6,
    mode: "mesh",
  });
  expect(normalizeCallStatus({ channel_id: "c1" })).toBeNull();

  const invite = normalizeCallInvite({
    id: "invite-1",
    channel_id: "c1",
    inviter_id: "user-1",
    invitee_id: "user-2",
    status: "pending",
    created_at: "2026-12-31 00:00:00.000+00",
    expires_at: "2026-12-31 00:00:30.000+00",
  });
  expect(invite?.id).toBe("invite-1");
  expect(callInviteExpiresAt(invite!)).toBe(Date.parse("2026-12-31T00:00:30.000Z"));
  const rows: CallInvite[] = [
    invite!,
    { ...invite!, id: "invite-2", invitee_id: "user-1", inviter_id: "user-2", expires_at: "2026-12-31 00:00:10.000+00" },
    { ...invite!, id: "invite-old", expires_at: "2026-12-30 23:59:00.000+00" },
    { ...invite!, id: "invite-done", status: "accepted" },
  ];
  const now = Date.parse("2026-12-31T00:00:00.000Z");
  expect(liveCallInvites(rows, now).map((row) => row.id)).toEqual([
    "invite-2",
    "invite-1",
  ]);
  expect(splitCallInvites(rows, "user-1", now)).toMatchObject({
    incoming: [{ id: "invite-2" }],
    outgoing: [{ id: "invite-1" }],
  });
  expect(splitCallInvites(rows, null, now)).toEqual({ incoming: [], outgoing: [] });
  expect(callErrorFromFailure({ status: 409 })).toBe("full");
  expect(callErrorFromFailure({ status: 409, code: "CALL_SFU_UNSUPPORTED" })).toBe(
    "sfuUnsupported",
  );
  expect(callErrorFromFailure({ status: 403 })).toBe("archived");
  expect(callErrorFromFailure({ status: 404 })).toBe("notFound");
  expect(callErrorFromFailure({ status: 503 })).toBe("reconnecting");
  expect(callErrorFromFailure(new Error("boom"))).toBe("connectError");
});

interface Harness {
  controller: CallController;
  apiCalls: {
    openStream: { channelId: string; sessionId: string; video: boolean; sfu: boolean; signal: AbortSignal }[];
    signals: { channelId: string; body: CallSignalBody }[];
    states: { channelId: string; body: CallUpdateStateBody }[];
    heartbeats: { channelId: string; sessionId: string }[];
    leaves: { channelId: string; sessionId: string }[];
    sfuJoins: { channelId: string; sessionId: string; fallback: boolean | undefined }[];
    sfuPublishes: { channelId: string; sessionId: string; offer: SfuSessionDescription }[];
    sfuPulls: { channelId: string; sessionId: string; trackIds: string[] }[];
    sfuAnswers: { channelId: string; sessionId: string; answer: SfuSessionDescription }[];
  };
  engineCalls: {
    starts: MeshMediaStartOptions[];
    mutes: boolean[];
    ice: unknown[][];
    peers: { peerId: string; offerer: boolean; video: boolean }[];
    signals: { peerId: string; signal: MeshSignal }[];
    cameras: boolean[];
    cameraSwitches: number;
    audioProcessings: MeshAudioProcessing[];
    audioDevicesRequests: number;
    microphones: string[];
    speakers: string[];
    screenShares: boolean[];
    qualities: string[];
    remotePauses: boolean[];
    probes: number;
    closed: string[];
    stops: number;
    sfuStarts: SfuMediaStartOptions[];
    sfuTracks: { tracks: SfuTrackInfo[]; version: number }[];
  };
  handlers: () => CallStreamHandlers | null;
  emitMedia: (event: MeshMediaEvent) => void;
  emitStream: (eventType: string, data: Record<string, unknown>) => void;
  endStream: () => void;
  failOpenStream: (error: unknown) => void;
  leaveCalls: () => number;
}

function harness(options: {
  newSessionId?: () => string;
  heartbeatIntervalMs?: number;
  rejectStream?: unknown;
  videoSupported?: boolean;
  screenShareSupported?: boolean;
  joinSfu?: (channelId: string, sessionId: string) => Promise<SfuJoinResponse>;
  sfuPublish?: (
    channelId: string,
    sessionId: string,
    offer: SfuSessionDescription,
  ) => Promise<SfuTracksResponse>;
  sfuPull?: (
    channelId: string,
    sessionId: string,
    trackIds: string[],
  ) => Promise<SfuTracksResponse>;
} = {}): Harness {
  const apiCalls: Harness["apiCalls"] = {
    openStream: [],
    signals: [],
    states: [],
    heartbeats: [],
    leaves: [],
    sfuJoins: [],
    sfuPublishes: [],
    sfuPulls: [],
    sfuAnswers: [],
  };
  const engineCalls: Harness["engineCalls"] = {
    starts: [],
    mutes: [],
    ice: [],
    peers: [],
    signals: [],
    cameras: [],
    cameraSwitches: 0,
    audioProcessings: [],
    audioDevicesRequests: 0,
    microphones: [],
    speakers: [],
    screenShares: [],
    qualities: [],
    remotePauses: [],
    probes: 0,
    closed: [],
    stops: 0,
    sfuStarts: [],
    sfuTracks: [],
  };
  const mediaListeners = new Set<(event: MeshMediaEvent) => void>();
  const engine: MeshMediaEngine = {
    start: (value) => engineCalls.starts.push(value),
    mute: (muted) => engineCalls.mutes.push(muted),
    setIceServers: (servers) => engineCalls.ice.push(servers),
    probeVideo: async () => {
      engineCalls.probes += 1;
      return options.videoSupported === true;
    },
    supportsScreenShare: () => options.screenShareSupported === true,
    ensurePeer: (peerId, offerer, video) =>
      engineCalls.peers.push({ peerId, offerer, video }),
    signal: (peerId, signal) => engineCalls.signals.push({ peerId, signal }),
    setCamera: (on) => engineCalls.cameras.push(on),
    switchCamera: () => {
      engineCalls.cameraSwitches += 1;
    },
    setAudioProcessing: (processing) => engineCalls.audioProcessings.push(processing),
    listAudioDevices: () => {
      engineCalls.audioDevicesRequests += 1;
    },
    setMicrophone: (deviceId) => engineCalls.microphones.push(deviceId),
    setSpeaker: (deviceId) => engineCalls.speakers.push(deviceId),
    setScreenShare: (on) => engineCalls.screenShares.push(on),
    setVideoQuality: (quality) => engineCalls.qualities.push(quality),
    setRemoteVideoPaused: (paused) => engineCalls.remotePauses.push(paused),
    closePeer: (peerId) => engineCalls.closed.push(peerId),
    stop: () => {
      engineCalls.stops += 1;
    },
    startSfu: (value) => engineCalls.sfuStarts.push(value),
    updateSfuTracks: (tracks, version) =>
      engineCalls.sfuTracks.push({ tracks, version }),
    onEvent: (listener) => {
      mediaListeners.add(listener);
      return () => {
        mediaListeners.delete(listener);
      };
    },
  };
  let currentHandlers: CallStreamHandlers | null = null;
  let streamEnd: (() => void) | null = null;
  const api: CallApi = {
    openStream: (channelId, sessionId, handlers, video, sfu, signal) => {
      apiCalls.openStream.push({ channelId, sessionId, video, sfu, signal });
      currentHandlers = handlers;
      if (options.rejectStream !== undefined) {
        return Promise.reject(options.rejectStream);
      }
      handlers.onOpen();
      return new Promise<void>((resolve) => {
        streamEnd = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    signal: async (channelId, body) => {
      apiCalls.signals.push({ channelId, body });
    },
    state: async (channelId, body) => {
      apiCalls.states.push({ channelId, body });
    },
    heartbeat: async (channelId, sessionId) => {
      apiCalls.heartbeats.push({ channelId, sessionId });
    },
    leave: async (channelId, sessionId) => {
      apiCalls.leaves.push({ channelId, sessionId });
    },
    joinSfu: (channelId, sessionId, fallback) => {
      apiCalls.sfuJoins.push({ channelId, sessionId, fallback });
      if (options.joinSfu) return options.joinSfu(channelId, sessionId);
      return Promise.resolve({
        sfu: "cloudflare",
        epoch: 1,
        version: 0,
        tracks: [],
      });
    },
    sfuPublish: (channelId, sessionId, offer) => {
      apiCalls.sfuPublishes.push({ channelId, sessionId, offer });
      if (options.sfuPublish) return options.sfuPublish(channelId, sessionId, offer);
      return Promise.resolve({ tracks: [] });
    },
    sfuPull: (channelId, sessionId, trackIds) => {
      apiCalls.sfuPulls.push({ channelId, sessionId, trackIds });
      if (options.sfuPull) return options.sfuPull(channelId, sessionId, trackIds);
      return Promise.resolve({ tracks: [] });
    },
    sfuAnswer: async (channelId, sessionId, answer) => {
      apiCalls.sfuAnswers.push({ channelId, sessionId, answer });
    },
  };
  const controller = new CallController(api, engine, {
    newSessionId: options.newSessionId ?? (() => SELF),
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 10_000,
    heartbeatFailureLimit: 2,
  });
  return {
    controller,
    apiCalls,
    engineCalls,
    handlers: () => currentHandlers,
    emitMedia: (event) => {
      for (const listener of [...mediaListeners]) listener(event);
    },
    emitStream: (eventType, data) => {
      currentHandlers?.onEvent(eventType, data);
    },
    endStream: () => streamEnd?.(),
    failOpenStream: () => {},
    leaveCalls: () => apiCalls.leaves.length,
  };
}

test("joins, exchanges mesh signaling, updates mute, heartbeats and leaves", async () => {
  const h = harness({ heartbeatIntervalMs: 20 });
  const states: unknown[] = [];
  h.controller.subscribe(() => states.push(h.controller.snapshot()));
  await h.controller.join("c1");
  expect(h.controller.snapshot()).toMatchObject({
    phase: "connected",
    channelId: "c1",
    sessionId: SELF,
    muted: false,
    error: null,
  });
  expect(h.apiCalls.openStream).toHaveLength(1);
  expect(h.apiCalls.openStream[0].channelId).toBe("c1");
  expect(h.apiCalls.openStream[0].sessionId).toBe(SELF);
  expect(h.apiCalls.openStream[0].sfu).toBe(true);
  expect(h.engineCalls.starts).toEqual([
    {
      muted: false,
      iceServers: [],
      audioProcessing: {
        denoise: "rnnoise",
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
      audioInputId: "",
      audioOutputId: "",
    },
  ]);

  h.emitStream("room_state", {
    participants: [
      { session_id: SELF, user_id: "me", user_name: "alice", display_name: "Alice", is_muted: false, joined_at: "" },
      { session_id: PEER_LOW, user_id: "low", user_name: "low", display_name: "Low", is_muted: false, joined_at: "" },
      { session_id: PEER_HIGH, user_id: "high", user_name: "high", display_name: "High", is_muted: false, joined_at: "" },
    ],
    ice_servers: [{ urls: "stun:example.test" }],
    mode: "mesh",
    max_participants: 6,
  });
  expect(h.controller.snapshot().participants.map((p) => p.session_id)).toEqual([
    SELF,
    PEER_LOW,
    PEER_HIGH,
  ]);
  expect(h.engineCalls.ice).toEqual([[{ urls: "stun:example.test" }]]);
  expect(h.apiCalls.openStream[0].video).toBe(false);
  expect(h.engineCalls.peers).toEqual([
    { peerId: PEER_LOW, offerer: false, video: false },
    { peerId: PEER_HIGH, offerer: true, video: false },
  ]);

  h.emitMedia({
    type: "signal",
    peerId: PEER_HIGH,
    signal: { type: "offer", sdp: "v=0 offer" },
  });
  await Promise.resolve();
  expect(h.apiCalls.signals[0]).toEqual({
    channelId: "c1",
    body: {
      session_id: SELF,
      target_session_id: PEER_HIGH,
      signal: { type: "offer", sdp: "v=0 offer" },
    },
  });
  h.emitStream("signal", {
    from_session_id: PEER_LOW,
    signal: { type: "answer", sdp: "v=0 answer" },
  });
  expect(h.engineCalls.signals).toEqual([
    { peerId: PEER_LOW, signal: { type: "answer", sdp: "v=0 answer" } },
  ]);

  h.emitStream("participant_joined", {
    participant: {
      session_id: PEER_NEW,
      user_id: "new",
      user_name: "new",
      display_name: "New",
      is_muted: false,
      joined_at: "",
    },
  });
  expect(h.engineCalls.peers[h.engineCalls.peers.length - 1]).toEqual({
    peerId: PEER_NEW,
    offerer: true,
    video: false,
  });
  expect(h.controller.snapshot().participants).toHaveLength(4);
  h.emitStream("participant_updated", {
    participant: {
      session_id: SELF,
      user_id: "me",
      user_name: "alice",
      display_name: "Alice",
      is_muted: true,
      joined_at: "",
    },
  });
  expect(
    h.controller.snapshot().participants.find((p) => p.session_id === SELF)?.is_muted,
  ).toBe(true);
  h.emitStream("participant_left", { session_id: PEER_HIGH, user_id: "high" });
  expect(h.engineCalls.closed).toEqual([PEER_HIGH]);
  expect(h.controller.snapshot().participants.map((p) => p.session_id)).toEqual([
    SELF,
    PEER_LOW,
    PEER_NEW,
  ]);

  await h.controller.toggleMute();
  expect(h.engineCalls.mutes).toEqual([true]);
  expect(h.controller.snapshot().muted).toBe(true);
  expect(h.apiCalls.states).toEqual([
    {
      channelId: "c1",
      body: {
        session_id: SELF,
        is_muted: true,
        is_video_on: false,
        is_screen_sharing: false,
      },
    },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 35));
  expect(h.apiCalls.heartbeats.length).toBeGreaterThan(0);
  expect(h.apiCalls.heartbeats[0]).toEqual({ channelId: "c1", sessionId: SELF });

  await h.controller.leave();
  expect(h.controller.snapshot()).toMatchObject({
    phase: "idle",
    channelId: null,
    sessionId: null,
    participants: [],
  });
  expect(h.engineCalls.stops).toBeGreaterThan(0);
  expect(h.apiCalls.openStream[0].signal.aborted).toBe(true);
  await Promise.resolve();
  expect(h.apiCalls.leaves).toEqual([{ channelId: "c1", sessionId: SELF }]);
  const heartbeatsAfterLeave = h.apiCalls.heartbeats.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(h.apiCalls.heartbeats.length).toBe(heartbeatsAfterLeave);
  expect(states.length).toBeGreaterThan(0);
  h.controller.dispose();
});

test("reports join failures, microphone failure and disconnects", async () => {
  for (const [error, expected] of [
    [{ status: 409 }, "full"],
    [{ status: 403 }, "archived"],
    [{ status: 404 }, "notFound"],
    [{ status: 503 }, "reconnecting"],
    [{ status: 409, code: "CALL_SFU_UNSUPPORTED" }, "sfuUnsupported"],
  ] as const) {
    const h = harness({ rejectStream: error });
    await h.controller.join("c1");
    expect(h.controller.snapshot()).toMatchObject({
      phase: "error",
      error: expected,
      channelId: null,
      sessionId: null,
    });
    expect(h.engineCalls.stops).toBeGreaterThan(0);
    expect(h.apiCalls.leaves).toEqual([]);
    h.controller.dispose();
  }

  const mic = harness();
  await mic.controller.join("c1");
  mic.emitMedia({ type: "failed", code: "micPermission", message: "denied" });
  await Promise.resolve();
  await Promise.resolve();
  expect(mic.controller.snapshot()).toMatchObject({
    phase: "error",
    error: "micPermission",
  });
  expect(mic.engineCalls.stops).toBeGreaterThan(0);
  expect(mic.apiCalls.leaves).toEqual([{ channelId: "c1", sessionId: SELF }]);

  const ended = harness();
  await ended.controller.join("c1");
  ended.endStream();
  await Promise.resolve();
  await Promise.resolve();
  expect(ended.controller.snapshot()).toMatchObject({
    phase: "error",
    error: "disconnected",
  });
  ended.controller.clearError();
  expect(ended.controller.snapshot()).toMatchObject({
    phase: "idle",
    error: null,
  });
  ended.controller.dispose();
});

test("switching channels leaves the previous call first", async () => {
  let next = SELF;
  const h = harness({ newSessionId: () => next });
  await h.controller.join("c1");
  next = PEER_HIGH;
  await h.controller.join("c2");
  await Promise.resolve();
  expect(h.apiCalls.leaves).toEqual([{ channelId: "c1", sessionId: SELF }]);
  expect(h.controller.snapshot()).toMatchObject({
    phase: "connected",
    channelId: "c2",
    sessionId: PEER_HIGH,
  });
  await h.controller.leave();
  expect(h.apiCalls.leaves).toEqual([
    { channelId: "c1", sessionId: SELF },
    { channelId: "c2", sessionId: PEER_HIGH },
  ]);
  h.controller.dispose();
});

test("re-sends the mute state when room_state arrives", async () => {
  const h = harness();
  await h.controller.join("c1");
  await h.controller.toggleMute();
  expect(h.apiCalls.states).toHaveLength(1);
  h.emitStream("room_state", {
    participants: [
      {
        session_id: SELF,
        user_id: "me",
        user_name: "alice",
        display_name: "Alice",
        is_muted: true,
        joined_at: "",
      },
    ],
    ice_servers: [],
    mode: "mesh",
  });
  await Promise.resolve();
  expect(h.apiCalls.states).toHaveLength(2);
  expect(h.apiCalls.states[1]).toEqual({
    channelId: "c1",
    body: {
      session_id: SELF,
      is_muted: true,
      is_video_on: false,
      is_screen_sharing: false,
    },
  });
  await h.controller.leave();
  h.controller.dispose();
});


test("negotiates video with capable peers, toggles the camera, and tracks video state", async () => {
  const h = harness({ videoSupported: true });
  await h.controller.join("c1");
  expect(h.engineCalls.probes).toBe(1);
  expect(h.apiCalls.openStream[0].video).toBe(true);
  expect(h.controller.snapshot()).toMatchObject({
    videoSupported: true,
    localCameraOn: false,
    videoActive: false,
    cameraError: null,
    cameraSwitchable: false,
    cameraSwitchFailed: false,
    audioProcessingError: false,
    sendQuality: { camera: null, screen: null },
  });
  h.emitStream("room_state", {
    participants: [
      {
        session_id: SELF,
        user_id: "me",
        user_name: "alice",
        display_name: "Alice",
        is_muted: false,
        joined_at: "",
        video_capable: true,
      },
      {
        session_id: PEER_HIGH,
        user_id: "high",
        user_name: "high",
        display_name: "High",
        is_muted: false,
        joined_at: "",
        video_capable: true,
      },
      {
        session_id: PEER_LOW,
        user_id: "low",
        user_name: "low",
        display_name: "Low",
        is_muted: false,
        joined_at: "",
        video_capable: false,
      },
    ],
    ice_servers: [],
    mode: "mesh",
  });
  expect(h.engineCalls.peers).toEqual([
    { peerId: PEER_HIGH, offerer: true, video: true },
    { peerId: PEER_LOW, offerer: false, video: false },
  ]);
  h.emitStream("signal", {
    from_session_id: PEER_HIGH,
    signal: { type: "offer", z: "AAAA", mids: { camera: "0", screen: "1" } },
  });
  expect(h.engineCalls.signals[0]).toEqual({
    peerId: PEER_HIGH,
    signal: { type: "offer", z: "AAAA", mids: { camera: "0", screen: "1" } },
  });
  h.emitMedia({
    type: "signal",
    peerId: PEER_HIGH,
    signal: { type: "answer", z: "BBBB" },
  });
  await Promise.resolve();
  expect(h.apiCalls.signals[0].body.signal).toEqual({ type: "answer", z: "BBBB" });

  await h.controller.toggleCamera();
  expect(h.engineCalls.cameras).toEqual([true]);
  h.emitMedia({ type: "camera-state", on: true, switchable: true });
  expect(h.controller.snapshot()).toMatchObject({
    localCameraOn: true,
    cameraSwitchable: true,
    cameraSwitchFailed: false,
  });
  expect(h.apiCalls.states[h.apiCalls.states.length - 1].body.is_video_on).toBe(true);
  h.controller.switchCamera();
  expect(h.engineCalls.cameraSwitches).toBe(1);
  h.emitMedia({ type: "camera-switch-failed", code: "notFound" });
  expect(h.controller.snapshot()).toMatchObject({
    localCameraOn: true,
    cameraSwitchFailed: true,
  });
  h.controller.switchCamera();
  expect(h.engineCalls.cameraSwitches).toBe(2);
  expect(h.controller.snapshot().cameraSwitchFailed).toBe(false);
  h.controller.setAudioProcessing({
    denoise: "off",
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  expect(h.engineCalls.audioProcessings[h.engineCalls.audioProcessings.length - 1]).toEqual({
    denoise: "off",
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  h.emitMedia({ type: "denoise-status", status: "loading" });
  expect(h.controller.snapshot().denoiseStatus).toBe("loading");
  h.emitMedia({ type: "denoise-status", status: "active" });
  expect(h.controller.snapshot().denoiseStatus).toBe("active");
  expect(h.controller.snapshot().audioProcessing.noiseSuppression).toBe(false);
  h.emitMedia({ type: "audio-processing-failed" });
  expect(h.controller.snapshot().audioProcessingError).toBe(true);
  h.controller.retryAudioProcessing();
  expect(h.controller.snapshot().audioProcessingError).toBe(false);
  expect(h.engineCalls.audioProcessings.length).toBe(2);
  h.emitMedia({ type: "audio-processing-failed" });
  h.emitMedia({ type: "audio-processing-applied" });
  expect(h.controller.snapshot().audioProcessingError).toBe(false);
  h.emitMedia({ type: "send-quality", camera: "medium", screen: null });
  expect(h.controller.snapshot().sendQuality).toEqual({
    camera: "medium",
    screen: null,
  });
  h.emitMedia({ type: "video-active", active: true });
  expect(h.controller.snapshot().videoActive).toBe(true);
  await h.controller.toggleCamera();
  expect(h.engineCalls.cameras).toEqual([true, false]);
  h.emitMedia({ type: "camera-state", on: false });
  h.emitMedia({ type: "camera-failed", code: "permission" });
  expect(h.controller.snapshot()).toMatchObject({
    localCameraOn: false,
    cameraError: "permission",
  });
  await h.controller.leave();
  expect(h.controller.snapshot()).toMatchObject({
    phase: "idle",
    videoSupported: false,
    localCameraOn: false,
    videoActive: false,
    cameraError: null,
  });
  h.controller.dispose();
});


test("lists audio devices, switches microphone and speaker, and handles fallbacks", async () => {
  const h = harness();
  h.controller.setAudioSelection("mic-saved", "spk-saved");
  expect(h.controller.snapshot()).toMatchObject({
    audioInputId: "mic-saved",
    audioOutputId: "spk-saved",
  });
  await h.controller.join("c1");
  expect(h.engineCalls.starts[0]).toMatchObject({
    audioInputId: "mic-saved",
    audioOutputId: "spk-saved",
  });
  h.emitMedia({ type: "started" });
  expect(h.engineCalls.audioDevicesRequests).toBe(1);
  h.emitMedia({
    type: "audio-devices",
    inputs: [{ deviceId: "mic-1", label: "Mic 1" }],
    outputs: [{ deviceId: "spk-1", label: "Spk 1" }],
    outputSupported: true,
  });
  expect(h.controller.snapshot().audioDevices).toEqual({
    inputs: [{ deviceId: "mic-1", label: "Mic 1" }],
    outputs: [{ deviceId: "spk-1", label: "Spk 1" }],
    outputSupported: true,
  });
  h.controller.setMicrophone("mic-1");
  expect(h.engineCalls.microphones).toEqual(["mic-1"]);
  expect(h.controller.snapshot()).toMatchObject({
    audioInputId: "mic-1",
    audioInputBusy: true,
    audioDeviceError: null,
  });
  h.emitMedia({ type: "audio-input-applied", deviceId: "mic-1" });
  expect(h.controller.snapshot()).toMatchObject({
    audioInputId: "mic-1",
    audioInputBusy: false,
  });
  h.controller.setMicrophone("mic-missing");
  h.emitMedia({ type: "audio-input-failed", deviceId: "mic-missing" });
  expect(h.controller.snapshot()).toMatchObject({
    audioInputId: "mic-1",
    audioInputBusy: false,
    audioDeviceError: "mic",
  });
  h.controller.setSpeaker("spk-1");
  expect(h.engineCalls.speakers).toEqual(["spk-1"]);
  expect(h.controller.snapshot()).toMatchObject({
    audioOutputId: "spk-1",
    audioOutputBusy: true,
  });
  h.emitMedia({ type: "audio-output-applied", deviceId: "spk-1" });
  expect(h.controller.snapshot()).toMatchObject({
    audioOutputId: "spk-1",
    audioOutputBusy: false,
  });
  h.controller.setSpeaker("spk-missing");
  h.emitMedia({ type: "audio-output-failed", deviceId: "spk-missing" });
  expect(h.controller.snapshot()).toMatchObject({
    audioOutputId: "spk-1",
    audioOutputBusy: false,
    audioDeviceError: "speaker",
  });
  h.emitMedia({ type: "audio-input-fallback" });
  expect(h.controller.snapshot()).toMatchObject({
    audioInputId: "",
    audioDeviceError: "micFallback",
  });
  h.emitMedia({
    type: "audio-devices",
    inputs: [],
    outputs: [],
    outputSupported: false,
  });
  expect(h.controller.snapshot()).toMatchObject({
    audioOutputId: "",
    audioDevices: { outputSupported: false },
  });
  h.controller.listAudioDevices();
  expect(h.engineCalls.audioDevicesRequests).toBe(2);
  await h.controller.leave();
  h.controller.dispose();
});

test("shares the screen, adjusts video sending quality, and pauses received video", async () => {
  const h = harness({ videoSupported: true, screenShareSupported: true });
  await h.controller.join("c1");
  expect(h.controller.snapshot()).toMatchObject({
    videoSupported: true,
    screenShareSupported: true,
    localScreenSharing: false,
    screenError: null,
    remoteVideoPaused: false,
    videoQuality: "auto",
  });
  await h.controller.toggleScreenShare();
  expect(h.engineCalls.screenShares).toEqual([true]);
  h.emitMedia({ type: "screen-state", on: true });
  expect(h.controller.snapshot().localScreenSharing).toBe(true);
  expect(
    h.apiCalls.states[h.apiCalls.states.length - 1].body.is_screen_sharing,
  ).toBe(true);
  h.emitMedia({ type: "screen-failed", code: "permission" });
  expect(h.controller.snapshot()).toMatchObject({
    localScreenSharing: false,
    screenError: "permission",
  });
  h.controller.setVideoQuality("save");
  expect(h.engineCalls.qualities).toEqual(["save"]);
  expect(h.controller.snapshot().videoQuality).toBe("save");
  h.controller.toggleRemoteVideoPause();
  expect(h.engineCalls.remotePauses).toEqual([true]);
  expect(h.controller.snapshot().remoteVideoPaused).toBe(true);
  h.controller.toggleRemoteVideoPause();
  expect(h.engineCalls.remotePauses).toEqual([true, false]);
  expect(h.controller.snapshot().remoteVideoPaused).toBe(false);

  const unsupported = harness({ videoSupported: true });
  await unsupported.controller.join("c1");
  expect(unsupported.controller.snapshot().screenShareSupported).toBe(false);
  await unsupported.controller.toggleScreenShare();
  expect(unsupported.engineCalls.screenShares).toEqual([]);
  await unsupported.controller.leave();
  unsupported.controller.dispose();
  await h.controller.leave();
  h.controller.dispose();
});


test("joins Cloudflare SFU, proxies publish/pull/answer, and tracks SFU events", async () => {
  let resolveJoin!: (value: SfuJoinResponse) => void;
  const joinPromise = new Promise<SfuJoinResponse>((resolve) => {
    resolveJoin = resolve;
  });
  const h = harness({
    joinSfu: () => joinPromise,
    sfuPublish: async () => ({
      sessionDescription: { type: "answer", sdp: "v=0 answer" },
      requiresImmediateRenegotiation: false,
      tracks: [{ mid: "0", trackName: PEER_HIGH }],
    }),
  });
  await h.controller.join("c1");
  expect(h.controller.snapshot()).toMatchObject({
    sfuConnecting: false,
    sfuConnected: false,
    maxParticipants: 6,
  });
  h.emitStream("room_state", {
    participants: [
      { session_id: SELF, user_id: "me", user_name: "alice", display_name: "Alice", is_muted: false, joined_at: "" },
      { session_id: PEER_HIGH, user_id: "high", user_name: "high", display_name: "High", is_muted: false, joined_at: "" },
    ],
    ice_servers: [{ urls: "stun:example.test" }],
    mode: "sfu",
    max_participants: 50,
  });
  expect(h.controller.snapshot()).toMatchObject({
    mode: "sfu",
    maxParticipants: 50,
    sfuConnecting: true,
    sfuConnected: false,
  });
  expect(h.engineCalls.peers).toEqual([]);
  expect(h.engineCalls.ice).toEqual([]);
  expect(h.apiCalls.sfuJoins).toEqual([
    { channelId: "c1", sessionId: SELF, fallback: false },
  ]);

  const peerTrack = { id: "t-high", session_id: PEER_HIGH, source: "direct" as const };
  h.emitStream("sfu_tracks", { version: 3, tracks: [peerTrack] });
  h.emitStream("sfu_tracks", { version: 2, tracks: [] });
  h.emitStream("sfu_reassign", { epoch: 2 });

  resolveJoin({ sfu: "cloudflare", epoch: 1, version: 1, tracks: [] });
  await joinPromise;
  await Promise.resolve();
  await Promise.resolve();
  expect(h.controller.snapshot()).toMatchObject({
    sfuConnecting: true,
    sfuConnected: false,
  });
  expect(h.engineCalls.sfuStarts).toHaveLength(1);
  const start = h.engineCalls.sfuStarts[0];
  expect(start).toMatchObject({
    sessionId: SELF,
    initialVersion: 3,
    initialTracks: [peerTrack],
    muted: false,
  });
  const offer = { type: "offer", sdp: "v=0 offer" };
  const published = await start.api.publish(offer);
  expect(h.apiCalls.sfuPublishes).toEqual([
    { channelId: "c1", sessionId: SELF, offer },
  ]);
  expect(published.sessionDescription).toEqual({
    type: "answer",
    sdp: "v=0 answer",
  });
  await start.api.pull([peerTrack.id]);
  expect(h.apiCalls.sfuPulls).toEqual([
    { channelId: "c1", sessionId: SELF, trackIds: [peerTrack.id] },
  ]);
  const answer = { type: "answer", sdp: "v=0 answer" };
  await start.api.answer(answer);
  expect(h.apiCalls.sfuAnswers).toEqual([
    { channelId: "c1", sessionId: SELF, answer },
  ]);

  h.emitStream("signal", {
    from_session_id: PEER_HIGH,
    signal: { type: "offer", sdp: "v=0" },
  });
  expect(h.engineCalls.signals).toEqual([]);
  h.emitStream("participant_joined", {
    participant: {
      session_id: PEER_NEW,
      user_id: "new",
      user_name: "new",
      display_name: "New",
      is_muted: false,
      joined_at: "",
    },
  });
  expect(h.engineCalls.peers).toEqual([]);

  h.emitMedia({ type: "sfu-connected" });
  expect(h.controller.snapshot()).toMatchObject({
    sfuConnected: true,
    sfuConnecting: false,
  });
  expect(h.engineCalls.sfuTracks).toEqual([
    { tracks: [peerTrack], version: 3 },
  ]);

  const newerTrack = { id: "t-new", session_id: PEER_NEW, source: "direct" as const };
  h.emitStream("sfu_tracks", {
    version: 4,
    tracks: [peerTrack, newerTrack],
  });
  expect(h.engineCalls.sfuTracks[h.engineCalls.sfuTracks.length - 1]).toEqual({
    tracks: [peerTrack, newerTrack],
    version: 4,
  });
  h.emitStream("sfu_tracks", { version: 4, tracks: [] });
  expect(h.engineCalls.sfuTracks).toHaveLength(2);

  h.emitStream("participant_left", { session_id: PEER_NEW });
  expect(h.engineCalls.closed).toEqual([]);
  expect(h.controller.snapshot().participants.map((p) => p.session_id)).toEqual([
    SELF,
    PEER_HIGH,
  ]);

  h.emitMedia({ type: "sfu-failed", message: "cloudflare_failed" });
  await Promise.resolve();
  expect(h.controller.snapshot()).toMatchObject({
    phase: "error",
    error: "sfuFailed",
    sfuConnected: false,
    sfuConnecting: false,
  });
  expect(h.engineCalls.stops).toBeGreaterThan(0);
  expect(h.apiCalls.leaves).toEqual([{ channelId: "c1", sessionId: SELF }]);
  h.controller.dispose();
});

test("handles SFU join failures and mesh to SFU transitions", async () => {
  const failed = harness({
    joinSfu: () => Promise.reject(Object.assign(new Error("not enabled"), { status: 404 })),
  });
  await failed.controller.join("c1");
  failed.emitStream("room_state", { participants: [], ice_servers: [], mode: "sfu" });
  await Promise.resolve();
  await Promise.resolve();
  expect(failed.controller.snapshot()).toMatchObject({
    phase: "error",
    error: "sfuFailed",
  });
  expect(failed.apiCalls.leaves).toEqual([{ channelId: "c1", sessionId: SELF }]);
  failed.controller.dispose();

  const livekit = harness({
    joinSfu: async () => ({
      sfu: "livekit",
      url: "wss://livekit.test",
      token: "token",
      epoch: 1,
      version: 1,
      tracks: [],
    }),
  });
  await livekit.controller.join("c1");
  livekit.emitStream("room_state", { participants: [], ice_servers: [], mode: "sfu" });
  await Promise.resolve();
  await Promise.resolve();
  expect(livekit.controller.snapshot()).toMatchObject({
    phase: "error",
    error: "sfuFailed",
  });
  expect(livekit.engineCalls.sfuStarts).toEqual([]);
  livekit.controller.dispose();

  const switched = harness({ videoSupported: true });
  await switched.controller.join("c1");
  switched.emitStream("room_state", {
    participants: [],
    ice_servers: [{ urls: "stun:example.test" }],
    mode: "mesh",
  });
  switched.emitStream("participant_joined", {
    participant: {
      session_id: PEER_HIGH,
      user_id: "high",
      user_name: "high",
      display_name: "High",
      is_muted: false,
      joined_at: "",
      video_capable: true,
    },
  });
  expect(switched.engineCalls.peers).toHaveLength(1);
  switched.emitStream("mode_changed", {
    mode: "sfu",
    epoch: 2,
    max_participants: 50,
  });
  expect(switched.controller.snapshot()).toMatchObject({
    mode: "sfu",
    maxParticipants: 50,
    sfuConnecting: true,
    localCameraOn: false,
    localScreenSharing: false,
    videoActive: false,
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(switched.engineCalls.sfuStarts).toHaveLength(1);
  switched.emitStream("mode_changed", { mode: "sfu", epoch: 3 });
  await Promise.resolve();
  expect(switched.apiCalls.sfuJoins).toHaveLength(1);
  switched.controller.dispose();

  let resolveLate!: (value: SfuJoinResponse) => void;
  const lateJoin = new Promise<SfuJoinResponse>((resolve) => {
    resolveLate = resolve;
  });
  const late = harness({ joinSfu: () => lateJoin });
  await late.controller.join("c1");
  late.emitStream("room_state", { participants: [], ice_servers: [], mode: "sfu" });
  await late.controller.leave();
  resolveLate({ sfu: "cloudflare", epoch: 1, version: 1, tracks: [] });
  await lateJoin;
  await Promise.resolve();
  await Promise.resolve();
  expect(late.engineCalls.sfuStarts).toEqual([]);
  late.controller.dispose();
});
