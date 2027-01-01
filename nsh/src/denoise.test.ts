import { expect, test } from "nsh/test";
import {
  RNNOISE_ASSETS,
  denoiseMicrophone,
  loadDeepFilterBridgeAssets,
  loadRnnoiseBridgeAssets,
  parseDeepFilterManifest,
  resetDeepFilterOverloaded,
  type DenoiseContext,
  type DenoiseEnvironment,
  type DenoiseNode,
  type DenoiseResponse,
  type DenoiseStream,
  type DenoiseTrack,
  type MeshDenoiseStatus,
} from "./denoise";

class FakeTrack implements DenoiseTrack {
  stopped = 0;
  private ended: (() => void)[] = [];
  constructor(
    public kind = "audio",
    public label = "mic",
  ) {}
  stop() {
    this.stopped += 1;
    const listeners = this.ended.splice(0);
    for (const listener of listeners) listener();
  }
  addEventListener(name: string, listener: () => void) {
    if (name === "ended") this.ended.push(listener);
  }
}

class FakeStream implements DenoiseStream {
  constructor(private readonly tracks: DenoiseTrack[]) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks;
  }
}

interface FakePort {
  messages: unknown[];
  onmessage: ((event: { data?: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

class FakeNode implements DenoiseNode {
  connected: DenoiseNode[] = [];
  disconnected = 0;
  port: FakePort | null = null;
  onprocessorerror: (() => void) | null = null;
  connect(destination: unknown) {
    this.connected.push(destination as DenoiseNode);
  }
  disconnect() {
    this.disconnected += 1;
  }
}

class FakeContext implements DenoiseContext {
  sampleRate: number;
  state = "running";
  modules: string[] = [];
  closed = false;
  audioWorklet: { addModule(url: string): Promise<void> };
  constructor(options: { sampleRate?: number } = {}) {
    this.sampleRate = options.sampleRate ?? 48_000;
    this.audioWorklet = {
      addModule: async (url: string) => {
        this.modules.push(url);
      },
    };
  }
  createGain() {
    return new FakeNode();
  }
  createMediaStreamSource(_stream: DenoiseStream) {
    return new FakeNode();
  }
  createMediaStreamDestination() {
    const node = new FakeNode() as FakeNode & { stream: DenoiseStream };
    node.stream = new FakeStream([new FakeTrack("audio", "processed")]);
    return node as DenoiseNode & { stream: DenoiseStream };
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

interface WorkletRecord {
  name: string;
  context: FakeContext;
  options: Record<string, unknown>;
  node: FakeNode;
}

interface FakeEnvSetup {
  env: DenoiseEnvironment;
  contexts: FakeContext[];
  worklets: WorkletRecord[];
  fetchCalls: string[];
}

function fakeFetch(
  handler: (url: string, init?: { cache?: string }) => DenoiseResponse | Promise<DenoiseResponse>,
  calls: string[],
): (input: string, init?: { cache?: string }) => Promise<DenoiseResponse> {
  return async (input, init) => {
    calls.push(input);
    return await handler(input, init);
  };
}

function responseOf(body: string | Uint8Array): DenoiseResponse {
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    text: async () => new TextDecoder().decode(bytes),
  };
}

function makeEnv(options: {
  fetchHandler?: (url: string) => DenoiseResponse | Promise<DenoiseResponse>;
  withoutAudio?: boolean;
} = {}): FakeEnvSetup {
  const contexts: FakeContext[] = [];
  const worklets: WorkletRecord[] = [];
  const fetchCalls: string[] = [];
  class FakeAudioWorkletNode extends FakeNode {
    constructor(
      context: FakeContext,
      name: string,
      nodeOptions: Record<string, unknown> = {},
    ) {
      super();
      const port: FakePort = {
        messages: [],
        onmessage: null,
        postMessage(message) {
          port.messages.push(message);
        },
        close() {},
      };
      this.port = port;
      worklets.push({ name, context, options: nodeOptions, node: this });
      if (name === "zoo-deepfilter") {
        setTimeout(() => {
          port.onmessage?.({ data: { type: "ready" } });
        }, 1);
      }
    }
  }
  const fetchHandler = options.fetchHandler ?? ((url: string) => {
    if (url.endsWith(".wasm") || url.endsWith(".bin")) {
      return responseOf(new Uint8Array([1, 2, 3, 4]));
    }
    return responseOf("worklet source");
  });
  const env: DenoiseEnvironment = options.withoutAudio
    ? {
        fetch: fakeFetch(fetchHandler, fetchCalls),
        timers: { setTimeout, clearTimeout },
      }
    : {
        AudioContext: class extends FakeContext {
          constructor(opts: { sampleRate?: number } = {}) {
            super(opts);
            contexts.push(this);
          }
        } as unknown as NonNullable<DenoiseEnvironment["AudioContext"]>,
        AudioWorkletNode: FakeAudioWorkletNode as unknown as NonNullable<
          DenoiseEnvironment["AudioWorkletNode"]
        >,
        fetch: fakeFetch(fetchHandler, fetchCalls),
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
  return { env, contexts, worklets, fetchCalls };
}

test("returns the raw microphone when Web Audio noise removal is unavailable", async () => {
  const rawTrack = new FakeTrack();
  const raw = new FakeStream([rawTrack]);
  const statuses: MeshDenoiseStatus[] = [];
  const { env } = makeEnv({ withoutAudio: true });
  const result = await denoiseMicrophone(raw, "rnnoise", {
    env,
    onStatus: (status) => statuses.push(status),
  });
  expect(result.stream).toBe(raw);
  expect(result.status).toBe("unavailable");
  expect(statuses).toEqual(["unavailable"]);
});

test("runs RNNoise through an AudioWorklet and releases the raw microphone on stop", async () => {
  resetDeepFilterOverloaded();
  const rawTrack = new FakeTrack("audio", "raw-mic");
  const raw = new FakeStream([rawTrack]);
  const statuses: MeshDenoiseStatus[] = [];
  const setup = makeEnv();
  const result = await denoiseMicrophone(raw, "rnnoise", {
    env: setup.env,
    onStatus: (status) => statuses.push(status),
  });
  expect(result.status).toBe("active");
  expect(statuses).toContain("active");
  expect(result.stream).not.toBe(raw);
  expect(setup.contexts).toHaveLength(1);
  expect(setup.contexts[0].modules).toEqual(["blob:rnnoise-worklet"]);
  expect(setup.fetchCalls).toContain(RNNOISE_ASSETS.workletUrl);
  expect(setup.worklets).toHaveLength(1);
  expect(setup.worklets[0].name).toBe("@sapphi-red/web-noise-suppressor/rnnoise");
  expect(setup.worklets[0].options.processorOptions).toMatchObject({
    maxChannels: 1,
  });
  expect(setup.fetchCalls.some((url) => url === RNNOISE_ASSETS.wasmUrl || url === RNNOISE_ASSETS.simdWasmUrl)).toBe(true);
  const processed = result.stream.getAudioTracks()[0];
  processed.stop();
  expect(rawTrack.stopped).toBe(1);
  expect(setup.contexts[0].closed).toBe(true);
});

async function deepFilterFetchMap(version = "0123456789abcdef") {
  const wasm = new Uint8Array([9, 8, 7]);
  const model = new Uint8Array([6, 5, 4, 3]);
  const hash = async (bytes: Uint8Array) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let hex = "";
    for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
    return hex;
  };
  const files = [
    { name: "zoo_deepfilter_wasm_bg.wasm", sha256: await hash(wasm), size: wasm.byteLength },
    { name: "model.bin", sha256: await hash(model), size: model.byteLength },
    { name: "deepfilter-worklet.js", sha256: await hash(new TextEncoder().encode("registerProcessor('zoo-deepfilter', class {})")), size: new TextEncoder().encode("registerProcessor('zoo-deepfilter', class {})").byteLength },
  ];
  const manifest = JSON.stringify({ version, files });
  const workletText =
    'import "./text-decoder.js";\nimport { initSync, DeepFilter } from "./zoo_deepfilter_wasm.js";\nregisterProcessor("zoo-deepfilter", class {});';
  const decoderText = "globalThis.TextDecoder = globalThis.TextDecoder;";
  const glueText =
    "export function initSync() {}\nexport class DeepFilter {}\nexport { initSync, DeepFilter };";
  const handler = (url: string): DenoiseResponse => {
    if (url.endsWith("/manifest.json")) return responseOf(manifest);
    if (url.endsWith("/zoo_deepfilter_wasm_bg.wasm")) return responseOf(wasm);
    if (url.endsWith("/model.bin")) return responseOf(model);
    if (url.endsWith("/deepfilter-worklet.js")) return responseOf(workletText);
    if (url.endsWith("/text-decoder.js")) return responseOf(decoderText);
    if (url.endsWith("/zoo_deepfilter_wasm.js")) return responseOf(glueText);
    if (url.endsWith(".wasm")) return responseOf(wasm);
    if (url.endsWith(".js")) return responseOf(workletText);
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  return { handler, wasm, model, workletText, decoderText, glueText };
}

test("runs DeepFilterNet3 when its assets and worklet are ready", async () => {
  resetDeepFilterOverloaded();
  const base = "https://zoo.test/denoise/dfn/v1/";
  const assets = await deepFilterFetchMap();
  const raw = new FakeStream([new FakeTrack()]);
  const statuses: MeshDenoiseStatus[] = [];
  const setup = makeEnv({ fetchHandler: assets.handler });
  const result = await denoiseMicrophone(raw, "deepfilter", {
    env: setup.env,
    deepFilterBaseUrl: base,
    onStatus: (status) => statuses.push(status),
  });
  expect(result.status).toBe("active");
  expect(statuses).toContain("active");
  expect(setup.contexts).toHaveLength(2);
  expect(setup.worklets.map((item) => item.name)).toEqual(["zoo-deepfilter"]);
  expect(setup.worklets[0].options.processorOptions).toMatchObject({
    module: {},
  });
  expect(setup.fetchCalls).toContain(new URL("manifest.json", base).href);
  result.stream.getAudioTracks()[0].stop();
  expect(setup.contexts.every((context) => context.closed)).toBe(true);
});

test("falls back to RNNoise when high-quality assets cannot be loaded", async () => {
  resetDeepFilterOverloaded();
  const base = "https://zoo.test/denoise/dfn/broken/";
  const raw = new FakeStream([new FakeTrack()]);
  const statuses: MeshDenoiseStatus[] = [];
  const setup = makeEnv({
    fetchHandler: (url) =>
      url.endsWith("manifest.json")
        ? { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
        : responseOf(new Uint8Array([1, 2, 3])),
  });
  const result = await denoiseMicrophone(raw, "deepfilter", {
    env: setup.env,
    deepFilterBaseUrl: base,
    onStatus: (status) => statuses.push(status),
  });
  expect(result.status).toBe("fallback");
  expect(statuses).toContain("fallback");
  expect(setup.worklets.map((item) => item.name)).toEqual([
    "@sapphi-red/web-noise-suppressor/rnnoise",
  ]);
});

test("shows loading while high-quality prepares, switches to active, and falls back on overload", async () => {
  resetDeepFilterOverloaded();
  const base = "https://zoo.test/denoise/dfn/slow/";
  const assets = await deepFilterFetchMap("fedcba9876543210");
  let releaseManifest!: () => void;
  const manifestGate = new Promise<void>((resolve) => {
    releaseManifest = resolve;
  });
  const raw = new FakeStream([new FakeTrack()]);
  const statuses: MeshDenoiseStatus[] = [];
  const setup = makeEnv({
    fetchHandler: async (url) => {
      if (url.endsWith("manifest.json")) {
        await manifestGate;
        return assets.handler(url);
      }
      return assets.handler(url);
    },
  });
  const result = await denoiseMicrophone(raw, "deepfilter", {
    env: setup.env,
    deepFilterBaseUrl: base,
    loadTimeoutMs: 5,
    initTimeoutMs: 50,
    onStatus: (status) => statuses.push(status),
  });
  expect(result.status).toBe("loading");
  expect(statuses).toContain("loading");
  expect(setup.worklets.map((item) => item.name)).toEqual([
    "@sapphi-red/web-noise-suppressor/rnnoise",
  ]);
  releaseManifest();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(statuses).toContain("active");
  const deep = setup.worklets.find((item) => item.name === "zoo-deepfilter");
  expect(deep).toBeDefined();
  deep?.node.port?.onmessage?.({ data: { type: "overload" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(statuses).toContain("overloaded");
  result.stream.getAudioTracks()[0].stop();
  resetDeepFilterOverloaded();
});

test("loads and combines the browser-host RNNoise and DeepFilter assets", async () => {
  resetDeepFilterOverloaded();
  const rnnoiseFetches: string[] = [];
  const rnnoise = await loadRnnoiseBridgeAssets(
    fakeFetch(
      (url) =>
        url.endsWith(".wasm")
          ? responseOf(new Uint8Array([1, 2, 3]))
          : responseOf("registerProcessor('rnnoise', class {})"),
      rnnoiseFetches,
    ),
  );
  expect(rnnoise).not.toBeNull();
  expect(rnnoise?.workletSource).toContain("registerProcessor");
  expect(atob(rnnoise?.wasmBase64 ?? "")).toBe("\u0001\u0002\u0003");
  expect(rnnoiseFetches).toEqual([
    RNNOISE_ASSETS.workletUrl,
    RNNOISE_ASSETS.wasmUrl,
    RNNOISE_ASSETS.simdWasmUrl,
  ]);

  const base = "https://zoo.test/denoise/dfn/bridge/";
  const assets = await deepFilterFetchMap();
  const deep = await loadDeepFilterBridgeAssets(
    base,
    fakeFetch(assets.handler, []),
  );
  expect(deep).not.toBeNull();
  expect(deep?.workletSource).toContain("registerProcessor(\"zoo-deepfilter\"");
  expect(deep?.workletSource).toContain("function initSync()");
  expect(deep?.workletSource).not.toContain('import "./text-decoder.js"');
  expect(deep?.workletSource).not.toContain("export function");
  expect(deep?.wasmBase64).toBeTruthy();
  expect(deep?.modelBase64).toBeTruthy();

  expect(() =>
    parseDeepFilterManifest({ version: "bad", files: [] }),
  ).toThrow();
});
