import { expect, test } from "nsh/test";
import { RNNOISE_ASSETS, type DenoiseEnvironment } from "./denoise";
import {
  BrowserMeshMediaEngine,
  type BrowserRuntime,
} from "./meshBrowserEngine";
import type { MeshMediaEvent } from "./meshMedia";

test("browser mesh media engine reports unavailable when WebRTC is missing", async () => {
  const engine = new BrowserMeshMediaEngine();
  const events: MeshMediaEvent[] = [];
  engine.onEvent((event) => events.push(event));
  engine.start({ muted: false, iceServers: [] });
  await Promise.resolve();
  expect(events[0]).toMatchObject({ type: "failed", code: "failed" });
  expect(events[0]?.type === "failed" && events[0]?.message).toContain("WebRTC");
  expect(await engine.probeVideo()).toBe(false);
  expect(engine.supportsScreenShare()).toBe(false);
  engine.setCamera(true);
  expect(events[events.length - 1]).toMatchObject({
    type: "camera-failed",
    code: "failed",
  });
  engine.setScreenShare(true);
  expect(events[events.length - 1]).toMatchObject({
    type: "screen-failed",
    code: "failed",
  });
  engine.setVideoQuality("save");
  engine.setRemoteVideoPaused(true);
  engine.dispose();
});

test("browser mesh media engine negotiates video, renders tracks, and pauses received video", async () => {
  const failSinkIds = new Set<string>();
  class FakeTrack {
    kind: string;
    muted = false;
    enabled = true;
    readyState = "live";
    contentHint = "";
    settings: { facingMode?: string } = {};
    onmute: (() => void) | null = null;
    onunmute: (() => void) | null = null;
    onended: (() => void) | null = null;
    stopped = false;
    constructor(kind: string) {
      this.kind = kind;
    }
    getSettings() {
      return this.settings;
    }
    stop() {
      this.readyState = "ended";
      this.stopped = true;
    }
  }
  class FakeStream {
    constructor(private readonly tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks.filter((track) => track.kind === "audio");
    }
    getVideoTracks() {
      return this.tracks.filter((track) => track.kind === "video");
    }
  }
  class FakeSender {
    track: FakeTrack | null = null;
    params: { encodings: Record<string, unknown>[] } = {
      encodings: [{ active: true }],
    };
    setParametersCalls: { encodings?: Record<string, unknown>[] }[] = [];
    replaceTrack(track: FakeTrack | null) {
      this.track = track;
      return Promise.resolve();
    }
    getParameters() {
      return { encodings: this.params.encodings.map((value) => ({ ...value })) };
    }
    setParameters(params: { encodings?: Record<string, unknown>[] }) {
      this.params = params as { encodings: Record<string, unknown>[] };
      this.setParametersCalls.push(params);
      return Promise.resolve();
    }
    static getCapabilities(kind: string) {
      return kind === "video"
        ? {
            codecs: [
              { mimeType: "video/VP8" },
              { mimeType: "video/rtx" },
              { mimeType: "video/H264" },
            ],
          }
        : { codecs: [] };
    }
  }
  class FakeTransceiver {
    direction = "sendrecv";
    receiver: { track: { kind: string; muted: boolean } };
    sender = new FakeSender();
    codecs: unknown[] | null = null;
    constructor(
      public mid: string,
      kind: string,
    ) {
      this.receiver = { track: { kind, muted: true } };
    }
    setCodecPreferences(codecs: unknown[]) {
      this.codecs = codecs;
    }
  }
  class FakePC {
    transceivers: FakeTransceiver[] = [];
    audioTracks: FakeTrack[] = [];
    audioSenders: FakeSender[] = [];
    remoteDescription: Record<string, unknown> | null = null;
    localDescription: { sdp?: string } | null = null;
    connectionState = "new";
    closed = false;
    onicecandidate: ((event: { candidate?: unknown }) => void) | null = null;
    ontrack: ((event: {
      streams?: FakeStream[];
      track?: FakeTrack;
      transceiver?: FakeTransceiver;
    }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    private midSeq = 0;
    constructor(public config: Record<string, unknown>) {
      pcs.push(this);
    }
    addTrack(track: FakeTrack) {
      this.audioTracks.push(track);
      const sender = new FakeSender();
      sender.track = track;
      this.audioSenders.push(sender);
    }
    getSenders() {
      return this.audioSenders;
    }
    addTransceiver(kind: string, init?: { direction?: string }) {
      const transceiver = new FakeTransceiver(`mid-${++this.midSeq}`, kind);
      transceiver.direction = init?.direction ?? "sendrecv";
      this.transceivers.push(transceiver);
      return transceiver;
    }
    getTransceivers() {
      return this.transceivers;
    }
    createOffer() {
      return Promise.resolve({ type: "offer", sdp: `v=0 offer ${pcs.length}` });
    }
    createAnswer() {
      return Promise.resolve({ type: "answer", sdp: `v=0 answer ${pcs.length}` });
    }
    setLocalDescription(description: { sdp?: string }) {
      this.localDescription = { sdp: description.sdp };
      return Promise.resolve();
    }
    setRemoteDescription(description: { type: string; sdp: string }) {
      this.remoteDescription = description;
      if (description.type === "offer" && /video/.test(description.sdp) && this.transceivers.length === 0) {
        this.transceivers.push(new FakeTransceiver("cam-mid", "video"));
        this.transceivers.push(new FakeTransceiver("scr-mid", "video"));
      }
      return Promise.resolve();
    }
    addIceCandidate() {
      return Promise.resolve();
    }
    close() {
      this.closed = true;
    }
  }
  class FakeElement {
    children: FakeElement[] = [];
    parentNode: FakeElement | null = null;
    className = "";
    style: { cssText?: string } = {};
    srcObject: unknown = null;
    muted = false;
    autoplay = false;
    attributes: Record<string, string> = {};
    sinkId = "";
    setSinkIdCalls: string[] = [];
    async setSinkId(deviceId: string) {
      if (failSinkIds.has(deviceId)) throw new Error("sink failed");
      this.sinkId = deviceId;
      this.setSinkIdCalls.push(deviceId);
    }
    constructor(public tagName: string) {}
    get firstChild() {
      return this.children[0] ?? null;
    }
    appendChild(node: FakeElement) {
      node.parentNode = this;
      this.children.push(node);
    }
    removeChild(node: FakeElement) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
    }
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
  }
  const pcs: FakePC[] = [];
  const createdElements: FakeElement[] = [];
  const body = new FakeElement("body");
  const document = {
    createElement(tag: string) {
      const element = new FakeElement(tag);
      createdElements.push(element);
      return element;
    },
    body,
  };
  const mediaTracks: {
    camera: FakeTrack | null;
    screen: FakeTrack | null;
    audio: FakeTrack | null;
  } = { camera: null, screen: null, audio: null };
  const audioConstraintCalls: Record<string, unknown>[] = [];
  const cameraConstraintCalls: unknown[] = [];
  let rejectAudio = false;
  const runtime = {
    RTCPeerConnection: FakePC,
    RTCRtpSender: FakeSender,
    RTCRtpTransceiver: FakeTransceiver,
    MediaStream: FakeStream,
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints: Record<string, unknown>) {
          if (constraints.video) {
            const facing = (constraints.video as {
              facingMode?: { ideal?: string; exact?: string };
            }).facingMode;
            cameraConstraintCalls.push(facing);
            const track = new FakeTrack("video");
            if (facing?.ideal || facing?.exact) {
              track.settings.facingMode = facing.exact ?? facing.ideal;
            }
            mediaTracks.camera = track;
            return new FakeStream([track]);
          }
          const audioConstraints = constraints.audio as Record<string, unknown>;
          audioConstraintCalls.push(audioConstraints);
          if (rejectAudio) {
            return Promise.reject({ name: "NotAllowedError" });
          }
          const exact = (audioConstraints.deviceId as { exact?: string } | undefined)?.exact;
          if (exact === "missing-mic") {
            return Promise.reject({ name: "NotFoundError" });
          }
          const track = new FakeTrack("audio");
          mediaTracks.audio = track;
          return new FakeStream([track]);
        },
        async getDisplayMedia() {
          mediaTracks.screen = new FakeTrack("video");
          return new FakeStream([mediaTracks.screen]);
        },
        async enumerateDevices() {
          return [
            { kind: "videoinput" },
            { kind: "videoinput" },
            { kind: "audioinput", deviceId: "mic-1", label: "Mic One" },
            { kind: "audioinput", deviceId: "mic-2", label: "" },
            { kind: "audioinput", deviceId: "default", label: "" },
            { kind: "audiooutput", deviceId: "spk-1", label: "Speaker One" },
            { kind: "audiooutput", deviceId: "default", label: "" },
          ];
        },
      },
    },
    document,
    packSdp: async (sdp: string) => btoa(sdp),
    unpackSdp: async (z: string) => atob(z),
  } as unknown as import("./meshBrowserEngine").BrowserRuntime;
  const engine = new BrowserMeshMediaEngine(runtime);
  const events: MeshMediaEvent[] = [];
  engine.onEvent((event) => events.push(event));
  const settle = async () => {
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  expect(await engine.probeVideo()).toBe(true);
  expect(engine.supportsScreenShare()).toBe(true);
  engine.start({ muted: false, iceServers: [{ urls: "stun:example.test" }] });
  await settle();
  expect(events.some((event) => event.type === "started")).toBe(true);
  expect(audioConstraintCalls[0]).toEqual({
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });

  engine.ensurePeer("p2", true, true);
  await settle();
  const offer = events.find(
    (event): event is Extract<MeshMediaEvent, { type: "signal" }> =>
      event.type === "signal" && event.signal.type === "offer" && "z" in event.signal,
  );
  expect(offer?.signal.type).toBe("offer");
  if (offer && offer.signal.type === "offer" && "z" in offer.signal) {
    expect(atob(offer.signal.z)).toMatch(/^v=0 offer/);
    expect(offer.signal.mids.camera).not.toBe(offer.signal.mids.screen);
  }
  const p2 = pcs[0];
  expect(p2.transceivers.length).toBe(2);
  expect(
    p2.transceivers.every((transceiver) =>
      transceiver.codecs?.some((codec) => (codec as { mimeType?: string }).mimeType === "video/VP8"),
    ),
  ).toBe(true);

  engine.setCamera(true);
  await settle();
  expect(events.some((event) => event.type === "camera-state" && event.on)).toBe(true);
  expect(
    events.some(
      (event) =>
        event.type === "camera-state" && event.on && event.switchable === true,
    ),
  ).toBe(true);
  expect(cameraConstraintCalls[0]).toEqual({ ideal: "user" });
  expect(p2.transceivers[0].sender.track).toBe(mediaTracks.camera);
  const stageContainer = () => body.children.find((child) => child.className === "zoo-call-video-stage");
  expect(stageContainer()?.children.some((tile) => /local/.test(tile.className))).toBe(true);

  const screen = new FakeTrack("video");
  screen.muted = false;
  p2.ontrack?.({ track: screen, transceiver: p2.transceivers[1], streams: [] });
  await settle();
  expect(
    stageContainer()?.children.some(
      (tile) => /screen/.test(tile.className) && (tile.children[0]?.srcObject as FakeStream).getTracks()[0] === screen,
    ),
  ).toBe(true);

  engine.setScreenShare(true);
  await settle();
  expect(events.some((event) => event.type === "screen-state" && event.on)).toBe(true);
  expect(p2.transceivers[1].sender.track).toBe(mediaTracks.screen);
  expect(
    stageContainer()?.children.some(
      (tile) => /screen/.test(tile.className) && (tile.children[0]?.srcObject as FakeStream).getTracks()[0] === mediaTracks.screen,
    ),
  ).toBe(true);

  engine.setVideoQuality("save");
  const cameraParams = p2.transceivers[0].sender.setParametersCalls.pop();
  const screenParams = p2.transceivers[1].sender.setParametersCalls.pop();
  expect(cameraParams?.encodings?.[0]).toMatchObject({
    maxBitrate: 200_000,
    maxFramerate: 12,
    scaleResolutionDownBy: 2,
  });
  expect(screenParams?.encodings?.[0]).toMatchObject({
    maxBitrate: 800_000,
    maxFramerate: 5,
    scaleResolutionDownBy: 1.5,
  });

  engine.setRemoteVideoPaused(true);
  expect(
    events.some(
      (event) =>
        event.type === "signal" &&
        event.peerId === "p2" &&
        event.signal.type === "video_pause" &&
        event.signal.camera &&
        event.signal.screen,
    ),
  ).toBe(true);
  expect(
    stageContainer()?.children.some(
      (tile) => (tile.children[0]?.srcObject as FakeStream).getTracks()[0] === screen,
    ),
  ).toBe(false);
  engine.signal("p2", {
    type: "video_pause",
    seq: 1,
    camera: true,
    screen: false,
  });
  await settle();
  const pausedCamera = p2.transceivers[0].sender.setParametersCalls.pop();
  expect(pausedCamera?.encodings?.[0].active).toBe(false);
  engine.setRemoteVideoPaused(false);

  engine.signal("p3", {
    type: "offer",
    z: btoa("v=0 remote video offer"),
    mids: { camera: "cam-mid", screen: "scr-mid" },
  });
  await settle();
  const answer = events.find(
    (event): event is Extract<MeshMediaEvent, { type: "signal" }> =>
      event.type === "signal" &&
      event.peerId === "p3" &&
      event.signal.type === "answer" &&
      "z" in event.signal,
  );
  expect(answer?.signal.type).toBe("answer");
  if (answer && answer.signal.type === "answer" && "z" in answer.signal) {
    expect(atob(answer.signal.z)).toMatch(/^v=0 answer/);
  }
  const p3 = pcs[pcs.length - 1];
  expect(p3.transceivers.length).toBe(2);
  expect(p3.transceivers[0].sender.track).toBe(mediaTracks.camera);
  expect(p3.transceivers[1].sender.track).toBe(mediaTracks.screen);

  const oldCamera = mediaTracks.camera;
  engine.switchCamera();
  await settle();
  expect(cameraConstraintCalls[1]).toEqual({ exact: "environment" });
  expect(oldCamera?.stopped).toBe(true);
  expect(mediaTracks.camera).not.toBe(oldCamera);
  expect(p2.transceivers[0].sender.track).toBe(mediaTracks.camera);
  expect(p3.transceivers[0].sender.track).toBe(mediaTracks.camera);
  expect(
    events.some(
      (event) =>
        event.type === "camera-state" && event.on && event.switchable === true,
    ),
  ).toBe(true);

  const firstAudio = mediaTracks.audio;
  expect(firstAudio).not.toBeNull();
  engine.setAudioProcessing({
    denoise: "off",
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  await settle();
  expect(audioConstraintCalls[audioConstraintCalls.length - 1]).toEqual({
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  const secondAudio = mediaTracks.audio;
  expect(secondAudio).not.toBe(firstAudio);
  expect(firstAudio?.stopped).toBe(true);
  expect(p2.audioSenders[0].track).toBe(secondAudio);
  expect(p3.audioSenders[0].track).toBe(secondAudio);
  expect(events.some((event) => event.type === "audio-processing-applied")).toBe(true);

  rejectAudio = true;
  engine.setAudioProcessing({
    denoise: "off",
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: true,
  });
  await settle();
  expect(events.some((event) => event.type === "audio-processing-failed")).toBe(true);
  expect(secondAudio?.readyState).toBe("live");
  expect(p2.audioSenders[0].track).toBe(secondAudio);
  rejectAudio = false;

  engine.listAudioDevices();
  await settle();
  expect(events[events.length - 1]).toEqual({
    type: "audio-devices",
    inputs: [
      { deviceId: "mic-1", label: "Mic One" },
      { deviceId: "mic-2", label: "" },
    ],
    outputs: [{ deviceId: "spk-1", label: "Speaker One" }],
    outputSupported: true,
  });

  engine.setMicrophone("mic-1");
  await settle();
  expect(
    (audioConstraintCalls[audioConstraintCalls.length - 1].deviceId as { exact?: string })
      ?.exact,
  ).toBe("mic-1");
  const thirdAudio = mediaTracks.audio;
  expect(thirdAudio).not.toBe(secondAudio);
  expect(secondAudio?.stopped).toBe(true);
  expect(p2.audioSenders[0].track).toBe(thirdAudio);
  expect(events).toContainEqual({
    type: "audio-input-applied",
    deviceId: "mic-1",
  });

  engine.setMicrophone("missing-mic");
  await settle();
  expect(events).toContainEqual({
    type: "audio-input-failed",
    deviceId: "missing-mic",
  });
  expect(thirdAudio?.readyState).toBe("live");
  expect(p2.audioSenders[0].track).toBe(thirdAudio);

  engine.setSpeaker("spk-1");
  await settle();
  expect(events[events.length - 1]).toEqual({
    type: "audio-output-applied",
    deviceId: "spk-1",
  });
  const remoteAudio = new FakeTrack("audio");
  p2.ontrack?.({ track: remoteAudio, streams: [] });
  await settle();
  const audioElements = createdElements.filter(
    (element) => element.tagName === "audio" && element.srcObject !== null,
  );
  expect(audioElements.length).toBeGreaterThan(0);
  expect(audioElements[audioElements.length - 1].sinkId).toBe("spk-1");

  failSinkIds.add("spk-bad");
  engine.setSpeaker("spk-bad");
  await settle();
  expect(events[events.length - 1]).toEqual({
    type: "audio-output-failed",
    deviceId: "spk-bad",
  });
  failSinkIds.delete("spk-bad");
  engine.setSpeaker("spk-1");
  await settle();
  expect(audioElements[audioElements.length - 1].sinkId).toBe("spk-1");

  engine.stop();
  expect(mediaTracks.audio?.readyState).toBe("ended");
  expect(mediaTracks.camera?.readyState).toBe("ended");
  expect(mediaTracks.screen?.readyState).toBe("ended");
  expect(pcs.every((pc) => pc.closed)).toBe(true);
  expect(stageContainer()).toBeUndefined();
  expect(events.some((event) => event.type === "video-active" && !event.active)).toBe(true);

  engine.start({
    muted: false,
    iceServers: [],
    audioInputId: "missing-mic",
    audioOutputId: "spk-1",
  });
  await settle();
  expect(events).toContainEqual({ type: "audio-input-fallback" });
  expect(audioConstraintCalls[audioConstraintCalls.length - 1].deviceId).toBeUndefined();
  engine.stop();
  engine.dispose();
});


test("browser mesh media engine joins Cloudflare SFU, updates tracks, and cleans up", async () => {
  class FakeTrack {
    kind: string;
    id: string;
    enabled = true;
    readyState = "live";
    stopped = false;
    constructor(kind: string, id = kind) {
      this.kind = kind;
      this.id = id;
    }
    stop() {
      this.readyState = "ended";
      this.stopped = true;
    }
  }
  class FakeStream {
    constructor(private readonly tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks.filter((track) => track.kind === "audio");
    }
    getVideoTracks() {
      return this.tracks.filter((track) => track.kind === "video");
    }
  }
  class FakeSender {
    track: FakeTrack | null = null;
    replaceTrackCalls: (FakeTrack | null)[] = [];
    replaceTrack(track: FakeTrack | null) {
      this.track = track;
      this.replaceTrackCalls.push(track);
      return Promise.resolve();
    }
  }
  class FakeTransceiver {
    sender = new FakeSender();
    constructor(public mid: string) {}
  }
  class FakePC {
    transceivers: FakeTransceiver[] = [];
    listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
    iceGatheringState = "complete";
    connectionState = "new";
    localDescription: { sdp?: string } | null = null;
    remoteDescription: { type?: string; sdp?: string } | null = null;
    closed = false;
    constructor(public config: Record<string, unknown>) {
      pcs.push(this);
    }
    addTransceiver(track: FakeTrack, init?: Record<string, unknown>) {
      const transceiver = new FakeTransceiver("0");
      transceiver.sender.track = track;
      this.transceivers.push(transceiver);
      senderInit.push(init ?? {});
      return transceiver;
    }
    createOffer() {
      return Promise.resolve({
        type: "offer",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\n",
      });
    }
    createAnswer() {
      return Promise.resolve({ type: "answer", sdp: "v=0 answer" });
    }
    setLocalDescription(description: { sdp?: string }) {
      this.localDescription = { sdp: description.sdp };
      return Promise.resolve();
    }
    setRemoteDescription(description: { type?: string; sdp?: string }) {
      this.remoteDescription = description;
      return Promise.resolve();
    }
    addEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
      const set = this.listeners.get(name) ?? new Set();
      set.add(listener);
      this.listeners.set(name, set);
    }
    removeEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
      this.listeners.get(name)?.delete(listener);
    }
    emit(name: string, event: Record<string, unknown> = {}) {
      for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
    }
    close() {
      this.closed = true;
      this.connectionState = "closed";
    }
  }
  class FakeElement {
    children: FakeElement[] = [];
    parentNode: FakeElement | null = null;
    autoplay = false;
    muted = false;
    attributes: Record<string, string> = {};
    sinkId = "";
    srcObject: unknown = null;
    constructor(public tagName: string) {}
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    }
    appendChild(node: FakeElement) {
      node.parentNode = this;
      this.children.push(node);
    }
    removeChild(node: FakeElement) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
    }
    setSinkId(deviceId: string) {
      this.sinkId = deviceId;
      return Promise.resolve();
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
  }
  const pcs: FakePC[] = [];
  const senderInit: Record<string, unknown>[] = [];
  const createdElements: FakeElement[] = [];
  const body = new FakeElement("body");
  const document = {
    createElement(tag: string) {
      const element = new FakeElement(tag);
      createdElements.push(element);
      return element;
    },
    body,
  };
  let micTracks: FakeTrack[] = [];
  const runtime = {
    RTCPeerConnection: FakePC,
    MediaStream: FakeStream,
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          const track = new FakeTrack("audio", `mic-${micTracks.length + 1}`);
          micTracks.push(track);
          return new FakeStream([track]);
        },
      },
    },
    document,
    packSdp: async (sdp: string) => btoa(sdp),
    unpackSdp: async (z: string) => atob(z),
  } as unknown as import("./meshBrowserEngine").BrowserRuntime;
  const settle = async () => {
    for (let i = 0; i < 25; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const engine = new BrowserMeshMediaEngine(runtime);
  const events: MeshMediaEvent[] = [];
  engine.onEvent((event) => events.push(event));
  engine.start({ muted: false, iceServers: [] });
  await settle();
  const publishCalls: unknown[] = [];
  const pullCalls: string[][] = [];
  const answerCalls: unknown[] = [];
  const api: import("./sfu").SfuApi = {
    publish: async (offer) => {
      publishCalls.push(offer);
      const pc = pcs[pcs.length - 1];
      pc.connectionState = "connected";
      pc.emit("connectionstatechange");
      return {
        sessionDescription: { type: "answer", sdp: "v=0 answer" },
        requiresImmediateRenegotiation: false,
        tracks: [],
      };
    },
    pull: async (ids) => {
      pullCalls.push(ids);
      const first = ids[0] ?? "unknown";
      return {
        tracks: [{ mid: first === "t1" ? "1" : "2", trackName: first === "t1" ? "peer-1" : "peer-2" }],
        requiresImmediateRenegotiation: true,
        sessionDescription: { type: "offer", sdp: "v=0 renegotiate" },
      };
    },
    answer: async (answer) => {
      answerCalls.push(answer);
    },
  };
  const initialTrack = { id: "t1", session_id: "peer-1", source: "direct" as const };
  engine.startSfu({
    sessionId: "b0000000-0000-4000-8000-000000000000",
    initialTracks: [initialTrack],
    initialVersion: 1,
    muted: false,
    api,
  });
  await settle();
  expect(publishCalls).toHaveLength(1);
  expect((publishCalls[0] as { sdp: string }).sdp).toContain("usedtx=1");
  expect(senderInit[0]).toEqual({
    direction: "sendonly",
    sendEncodings: [{ priority: "high", networkPriority: "high" }],
  });
  expect(pullCalls).toEqual([["t1"]]);
  expect(answerCalls).toEqual([{ type: "answer", sdp: "v=0 answer" }]);
  expect(events).toContainEqual({ type: "sfu-connected" });

  const pc = pcs[pcs.length - 1];
  expect(pc.transceivers[0].sender.track).toBe(micTracks[0]);
  const remoteStream1 = new FakeStream([new FakeTrack("audio", "remote-1")]);
  pc.emit("track", {
    transceiver: { mid: "1" },
    streams: [remoteStream1],
  });
  await settle();
  const sfuAudioElements = () =>
    createdElements.filter(
      (element) => element.tagName === "audio" && element.parentNode === body,
    );
  expect(sfuAudioElements()).toHaveLength(1);
  expect(sfuAudioElements()[0].srcObject).toBe(remoteStream1);
  expect(sfuAudioElements()[0].autoplay).toBe(true);

  engine.setSpeaker("spk-1");
  await settle();
  expect(sfuAudioElements()[0].sinkId).toBe("spk-1");

  engine.mute(true);
  expect(micTracks[0].enabled).toBe(false);
  engine.mute(false);
  expect(micTracks[0].enabled).toBe(true);

  engine.updateSfuTracks(
    [{ id: "t2", session_id: "peer-2", source: "direct" }],
    2,
  );
  await settle();
  expect(pullCalls).toEqual([["t1"], ["t2"]]);
  expect(sfuAudioElements()).toHaveLength(0);
  const remoteStream2 = new FakeStream([new FakeTrack("audio", "remote-2")]);
  pc.emit("track", {
    transceiver: { mid: "2" },
    streams: [remoteStream2],
  });
  await settle();
  expect(sfuAudioElements()).toHaveLength(1);
  expect(sfuAudioElements()[0].srcObject).toBe(remoteStream2);

  engine.updateSfuTracks([], 3);
  await settle();
  expect(sfuAudioElements()).toHaveLength(0);
  expect(pc.closed).toBe(false);

  engine.stop();
  expect(pc.closed).toBe(true);
  expect(micTracks[0].stopped).toBe(true);
  expect(sfuAudioElements()).toHaveLength(0);
  engine.dispose();

  const failed = new BrowserMeshMediaEngine(runtime);
  const failedEvents: MeshMediaEvent[] = [];
  failed.onEvent((event) => failedEvents.push(event));
  failed.start({ muted: false, iceServers: [] });
  await settle();
  failed.startSfu({
    sessionId: "b0000000-0000-4000-8000-000000000000",
    initialTracks: [],
    initialVersion: 1,
    muted: false,
    api: {
      publish: async () => {
        throw new Error("publish failed");
      },
      pull: async () => ({ tracks: [] }),
      answer: async () => {},
    },
  });
  await settle();
  expect(failedEvents.some((event) => event.type === "sfu-failed")).toBe(true);
  expect(pcs[pcs.length - 1].closed).toBe(true);
  failed.stop();
  failed.dispose();
});

test("browser mesh media engine adapts sending and pauses unhealthy received video", async () => {
  class FakeTrack {
    kind: string;
    id: string;
    enabled = true;
    readyState = "live";
    muted = false;
    contentHint = "";
    onmute: (() => void) | null = null;
    onunmute: (() => void) | null = null;
    onended: (() => void) | null = null;
    constructor(kind: string, id = kind) {
      this.kind = kind;
      this.id = id;
    }
    stop() {
      this.readyState = "ended";
      this.stopped = true;
    }
    stopped = false;
  }
  class FakeStream {
    constructor(private readonly tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks.filter((track) => track.kind === "audio");
    }
    getVideoTracks() {
      return this.tracks.filter((track) => track.kind === "video");
    }
  }
  class FakeSender {
    track: FakeTrack | null = null;
    params: { encodings: Record<string, unknown>[] } = {
      encodings: [{ active: true }],
    };
    replaceTrack(track: FakeTrack | null) {
      this.track = track;
      return Promise.resolve();
    }
    getParameters() {
      return { encodings: this.params.encodings.map((value) => ({ ...value })) };
    }
    setParameters(params: { encodings?: Record<string, unknown>[] }) {
      this.params = { encodings: params.encodings ?? this.params.encodings };
      return Promise.resolve();
    }
    static getCapabilities(kind: string) {
      return kind === "video"
        ? { codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/rtx" }] }
        : { codecs: [] };
    }
  }
  class FakeTransceiver {
    direction = "sendrecv";
    receiver: { track: { kind: string; muted: boolean; id: string } };
    sender = new FakeSender();
    constructor(
      public mid: string,
      kind: string,
    ) {
      this.receiver = { track: { kind, muted: true, id: `${mid}-track` } };
    }
    setCodecPreferences() {}
  }
  class FakePC {
    transceivers: FakeTransceiver[] = [];
    audioSenders: FakeSender[] = [];
    remoteDescription: Record<string, unknown> | null = null;
    localDescription: { sdp?: string } | null = null;
    connectionState = "new";
    statsReport: unknown = [];
    onicecandidate: ((event: { candidate?: unknown }) => void) | null = null;
    ontrack: ((event: { streams?: FakeStream[]; track?: FakeTrack; transceiver?: FakeTransceiver }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    private midSeq = 0;
    constructor() {
      pcs.push(this);
    }
    addTrack(track: FakeTrack) {
      const sender = new FakeSender();
      sender.track = track;
      this.audioSenders.push(sender);
    }
    getSenders() {
      return this.audioSenders;
    }
    getStats() {
      return Promise.resolve(this.statsReport);
    }
    addTransceiver(kind: string) {
      const transceiver = new FakeTransceiver(`mid-${++this.midSeq}`, kind);
      this.transceivers.push(transceiver);
      return transceiver;
    }
    getTransceivers() {
      return this.transceivers;
    }
    createOffer() {
      return Promise.resolve({ type: "offer", sdp: "v=0 offer" });
    }
    createAnswer() {
      return Promise.resolve({ type: "answer", sdp: "v=0 answer" });
    }
    setLocalDescription(description: { sdp?: string }) {
      this.localDescription = { sdp: description.sdp };
      return Promise.resolve();
    }
    setRemoteDescription(description: Record<string, unknown>) {
      this.remoteDescription = description;
      return Promise.resolve();
    }
    addIceCandidate() {
      return Promise.resolve();
    }
    close() {}
  }
  class FakeElement {
    children: FakeElement[] = [];
    parentNode: FakeElement | null = null;
    className = "";
    style: { cssText?: string } = {};
    srcObject: unknown = null;
    muted = false;
    autoplay = false;
    attributes: Record<string, string> = {};
    constructor(public tagName: string) {}
    get firstChild() {
      return this.children[0] ?? null;
    }
    appendChild(node: FakeElement) {
      node.parentNode = this;
      this.children.push(node);
    }
    removeChild(node: FakeElement) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
    }
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
  }
  const pcs: FakePC[] = [];
  const body = new FakeElement("body");
  const document = { createElement: (tag: string) => new FakeElement(tag), body };
  const audioTrack = new FakeTrack("audio", "audio-1");
  const cameraTrack = new FakeTrack("video", "camera-1");
  const runtime = {
    RTCPeerConnection: FakePC,
    RTCRtpSender: FakeSender,
    RTCRtpTransceiver: FakeTransceiver,
    MediaStream: FakeStream,
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints: Record<string, unknown>) {
          if (constraints.video) return new FakeStream([cameraTrack]);
          return new FakeStream([audioTrack]);
        },
      },
    },
    document,
    packSdp: async (sdp: string) => btoa(sdp),
    unpackSdp: async (z: string) => atob(z),
  } as unknown as import("./meshBrowserEngine").BrowserRuntime;

  let nowMs = 0;
  const engine = new BrowserMeshMediaEngine(runtime, {
    pollIntervalMs: 5,
    now: () => nowMs,
  });
  const events: MeshMediaEvent[] = [];
  engine.onEvent((event) => events.push(event));
  const settle = async (ms = 0) => {
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  engine.start({ muted: false, iceServers: [] });
  await settle();
  engine.ensurePeer("p2", true, true);
  await settle();
  const p2 = pcs[0];
  p2.connectionState = "connected";
  p2.onconnectionstatechange?.();
  engine.setCamera(true);
  await settle();
  expect(p2.transceivers[0].sender.track).toBe(cameraTrack);

  let outSeq = 0;
  let outPackets = 100;
  let outBytes = 10_000;
  let inReceived = 100;
  let inLost = 0;
  let inDecoded = 100;
  let inDropped = 0;
  const report = (outLoss: number, inLostDelta: number, receivedDelta: number, droppedDelta = 0) => {
    outSeq += 1;
    outPackets += 50;
    outBytes += 2_500;
    inReceived += receivedDelta;
    inLost += inLostDelta;
    inDecoded += 50;
    inDropped += droppedDelta;
    const cameraMid = p2.transceivers[0].mid;
    return [
      { id: "out-audio", type: "outbound-rtp", kind: "audio", packetsSent: outPackets, bytesSent: outBytes },
      { id: "out-video", type: "outbound-rtp", kind: "video", active: true, packetsSent: outPackets, bytesSent: outBytes, qualityLimitationReason: "none" },
      { type: "remote-inbound-rtp", localId: "out-audio", id: "r1", fractionLost: outLoss, reportsReceived: outSeq, roundTripTime: 0.05, roundTripTimeMeasurements: outSeq },
      { id: "pair", type: "candidate-pair", selected: true, state: "succeeded", availableOutgoingBitrate: null, currentRoundTripTime: 0.05, responsesReceived: outSeq },
      { id: "in-audio", type: "inbound-rtp", kind: "audio", mid: "a", packetsReceived: inReceived, packetsLost: inLost },
      { id: "in-camera", type: "inbound-rtp", kind: "video", mid: cameraMid, packetsReceived: inReceived, packetsLost: inLost, framesDecoded: inDecoded, framesDropped: inDropped },
    ];
  };
  const poll = async (stats: unknown, stepMs = 2_000) => {
    p2.statsReport = stats;
    nowMs += stepMs;
    await settle(14);
  };

  await poll(report(0, 0, 100));
  await poll(report(0.05, 0, 100));
  await poll(report(0.05, 0, 100));
  expect(p2.transceivers[0].sender.params.encodings[0]).toMatchObject({
    maxBitrate: 200_000,
    maxFramerate: 12,
    scaleResolutionDownBy: 2,
    active: true,
  });
  expect(events[events.length - 1]).toMatchObject({
    type: "send-quality",
    camera: "medium",
  });

  await poll(report(0.2, 0, 100));
  await poll(report(0.2, 0, 100));
  await poll(report(0.2, 0, 100));
  expect(p2.transceivers[0].sender.params.encodings[0].active).toBe(false);
  expect(p2.transceivers[1].sender.params.encodings[0].active).toBe(false);
  expect(p2.audioSenders[0].params.encodings[0].maxBitrate).toBe(16_384);
  expect(events[events.length - 1]).toMatchObject({
    type: "send-quality",
    camera: "audio",
  });

  const remoteCamera = new FakeTrack("video", "remote-camera");
  p2.ontrack?.({ track: remoteCamera, transceiver: p2.transceivers[0], streams: [] });
  await settle();
  const stageContainer = () =>
    body.children.find((child) => child.className === "zoo-call-video-stage");
  const hasRemoteTile = () =>
    stageContainer()?.children.some((tile) => tile.className === "tile") ?? false;
  expect(hasRemoteTile()).toBe(true);

  await poll(report(0, 20, 80));
  await poll(report(0, 20, 80));
  expect(hasRemoteTile()).toBe(false);
  expect(
    events.some(
      (event) =>
        event.type === "signal" &&
        event.peerId === "p2" &&
        event.signal.type === "video_pause" &&
        event.signal.camera === true &&
        event.signal.screen === false,
    ),
  ).toBe(true);

  for (let i = 0; i < 5; i += 1) await poll(report(0, 0, 100));
  expect(hasRemoteTile()).toBe(true);
  expect(
    events.some(
      (event) =>
        event.type === "signal" &&
        event.peerId === "p2" &&
        event.signal.type === "video_pause" &&
        event.signal.camera === false &&
        event.signal.screen === false,
    ),
  ).toBe(true);

  engine.stop();
  engine.dispose();
});


test("browser mesh media engine applies RNNoise to the microphone and reports its status", async () => {
  class FakeTrack {
    kind = "audio";
    id = "processed";
    readyState = "live";
    enabled = true;
    stopped = 0;
    stop() {
      this.readyState = "ended";
      this.stopped += 1;
    }
  }
  class FakeStream {
    constructor(private readonly tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks.filter((track) => track.kind === "audio");
    }
    getVideoTracks() {
      return this.tracks.filter((track) => track.kind === "video");
    }
  }
  class FakeNode {
    connect() {}
    disconnect() {}
    port = null;
    onprocessorerror = null;
  }
  const contexts: {
    sampleRate: number;
    state: string;
    closed: boolean;
    modules: string[];
    audioWorklet: { addModule(url: string): Promise<void> };
  }[] = [];
  const workletNames: string[] = [];
  const rawTracks: FakeTrack[] = [];
  class FakeAudioContext {
    sampleRate: number;
    state = "running";
    closed = false;
    modules: string[] = [];
    audioWorklet: { addModule(url: string): Promise<void> };
    constructor(options: { sampleRate?: number } = {}) {
      this.sampleRate = options.sampleRate ?? 48_000;
      this.audioWorklet = {
        addModule: async (url: string) => {
          this.modules.push(url);
        },
      };
      contexts.push(this);
    }
    createGain() {
      return new FakeNode();
    }
    createMediaStreamSource() {
      return new FakeNode();
    }
    createMediaStreamDestination() {
      return Object.assign(new FakeNode(), {
        stream: new FakeStream([new FakeTrack()]),
      });
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }
  class FakeAudioWorkletNode extends FakeNode {
    constructor(_ctx: unknown, name: string, _options?: unknown) {
      super();
      workletNames.push(name);
    }
  }
  const denoiseEnvironment: DenoiseEnvironment = {
    AudioContext: FakeAudioContext as unknown as NonNullable<
      DenoiseEnvironment["AudioContext"]
    >,
    AudioWorkletNode: FakeAudioWorkletNode as unknown as NonNullable<
      DenoiseEnvironment["AudioWorkletNode"]
    >,
    fetch: async (url) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      text: async () => `worklet:${url}`,
    }),
    Blob: class {
      constructor(public parts: unknown[]) {}
    } as unknown as NonNullable<DenoiseEnvironment["Blob"]>,
    createObjectURL: () => "blob:rnnoise-worklet",
    revokeObjectURL: () => {},
    WebAssembly: {
      validate: () => true,
      compile: async () => ({}),
    },
    timers: { setTimeout, clearTimeout },
  };
  const runtime = {
    RTCPeerConnection: class {},
    MediaStream: FakeStream,
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          const track = new FakeTrack();
          track.id = "raw";
          rawTracks.push(track);
          return new FakeStream([track]);
        },
      },
    },
    document: undefined,
    packSdp: async (sdp: string) => btoa(sdp),
    unpackSdp: async (z: string) => atob(z),
  } as unknown as import("./meshBrowserEngine").BrowserRuntime;
  const engine = new BrowserMeshMediaEngine(runtime, { denoiseEnvironment });
  const events: MeshMediaEvent[] = [];
  engine.onEvent((event) => events.push(event));
  engine.start({
    muted: false,
    iceServers: [],
    audioProcessing: {
      denoise: "rnnoise",
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    },
  });
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(events).toContainEqual({ type: "denoise-status", status: "active" });
  expect(events.some((event) => event.type === "started")).toBe(true);
  expect(workletNames).toEqual(["@sapphi-red/web-noise-suppressor/rnnoise"]);
  expect(contexts[0].modules).toEqual(["blob:rnnoise-worklet"]);
  engine.stop();
  expect(rawTracks[0].stopped).toBe(1);
  expect(contexts.every((context) => context.closed)).toBe(true);
  engine.dispose();
});
