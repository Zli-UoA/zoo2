/**
 * Microphone AI noise removal for NSH mesh calls, following the Web client's
 * pipeline: RNNoise (light) and DeepFilterNet3 (high quality) through Web Audio
 * AudioWorklet nodes. Unsupported/failed setups fall back to the raw stream so
 * the call continues, with a status the audio settings sheet shows.
 */
import rnnoiseWorkletUrl from "../vendor/denoise/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "../vendor/denoise/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "../vendor/denoise/rnnoise_simd.wasm?url";

export type MeshDenoiseMode = "off" | "rnnoise" | "deepfilter";
export type MeshDenoiseStatus =
  | "off"
  | "active"
  | "unavailable"
  | "loading"
  | "fallback"
  | "overloaded";

export const DENOISE_MODES: readonly MeshDenoiseMode[] = [
  "off",
  "rnnoise",
  "deepfilter",
];

export const RNNOISE_ASSETS = {
  workletUrl: rnnoiseWorkletUrl,
  wasmUrl: rnnoiseWasmUrl,
  simdWasmUrl: rnnoiseSimdWasmUrl,
};

export interface DenoiseTrack {
  kind?: string;
  label?: string;
  stop(): void;
  addEventListener?(name: string, listener: () => void, options?: unknown): void;
}

export interface DenoiseStream {
  getTracks(): DenoiseTrack[];
  getAudioTracks(): DenoiseTrack[];
}

export interface DenoiseNode {
  connect(destination: unknown): void;
  disconnect(): void;
  port?: {
    postMessage(message: unknown): void;
    onmessage: ((event: { data?: unknown }) => void) | null;
    close?(): void;
  } | null;
  onprocessorerror?: (() => void) | null;
}

export interface DenoiseContext {
  sampleRate: number;
  state?: string;
  audioWorklet?: { addModule(url: string): Promise<void> };
  createGain?(): DenoiseNode;
  createMediaStreamSource(stream: DenoiseStream): DenoiseNode;
  createMediaStreamDestination(): DenoiseNode & { stream: DenoiseStream };
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

export interface DenoiseResponse {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text?(): Promise<string>;
}

export interface DenoiseWasmModule {}

export interface DenoiseWasm {
  validate?(buffer: ArrayBuffer | Uint8Array): boolean;
  compile?(buffer: ArrayBuffer): Promise<DenoiseWasmModule>;
}

export interface DenoiseEnvironment {
  AudioContext?: new (options?: { sampleRate?: number }) => DenoiseContext;
  AudioWorkletNode?: new (
    context: DenoiseContext,
    name: string,
    options?: Record<string, unknown>,
  ) => DenoiseNode;
  fetch?: (input: string, init?: { signal?: AbortSignal; cache?: string }) => Promise<DenoiseResponse>;
  Blob?: new (parts: unknown[], options?: { type?: string }) => unknown;
  createObjectURL?: (blob: unknown) => string;
  revokeObjectURL?: (url: string) => void;
  WebAssembly?: DenoiseWasm;
  timers?: {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
}

export const SAMPLE_RATE = 48_000;
export const LOAD_TIMEOUT_MS = 5_000;
export const INIT_TIMEOUT_MS = 10_000;
export const RESUME_TIMEOUT_MS = 1_500;
export const MAX_DEEP_FILTER_MANIFEST_BYTES = 64 * 1024;
export const MAX_DEEP_FILTER_BYTES = 64 * 1024 * 1024;

const DEEPFILTER_WASM = "zoo_deepfilter_wasm_bg.wasm";
const DEEPFILTER_MODEL = "model.bin";
const DEEPFILTER_WORKLET = "deepfilter-worklet.js";
const DEEPFILTER_WASM_JS = "zoo_deepfilter_wasm.js";
const DEEPFILTER_TEXT_DECODER = "text-decoder.js";
const PROCESSOR_NAME = "zoo-deepfilter";
const VERSION = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILE_NAME = /^[A-Za-z0-9._-]+$/;

export interface DeepFilterFile {
  name: string;
  sha256: string;
  size: number;
}
export interface DeepFilterManifest {
  version: string;
  files: DeepFilterFile[];
}

export function parseDeepFilterManifest(value: unknown): DeepFilterManifest {
  if (!value || typeof value !== "object") throw new Error("invalid manifest");
  const { version, files } = value as Record<string, unknown>;
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error("invalid version");
  if (!Array.isArray(files)) throw new Error("invalid files");
  const parsed = files.map((raw: unknown): DeepFilterFile => {
    const { name, sha256, size } = (raw ?? {}) as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      !FILE_NAME.test(name) ||
      name.startsWith(".") ||
      typeof sha256 !== "string" ||
      !SHA256.test(sha256) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= 0
    ) {
      throw new Error("invalid file");
    }
    return { name, sha256, size };
  });
  let total = 0;
  for (const file of parsed) {
    if (file.size > MAX_DEEP_FILTER_BYTES - total) throw new Error("files are too large");
    total += file.size;
  }
  for (const required of [DEEPFILTER_WASM, DEEPFILTER_MODEL, DEEPFILTER_WORKLET]) {
    if (!parsed.some((file) => file.name === required)) throw new Error(`missing ${required}`);
  }
  return { version, files: parsed };
}

function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

function base64Of(buffer: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(buffer));
}

function arrayBufferOf(response: DenoiseResponse): Promise<ArrayBuffer> {
  return response.arrayBuffer();
}

const rnnoiseBridgeCache = new Map<string, Promise<DenoiseBridgeRnnoise | null>>();
const deepFilterBridgeCache = new Map<string, Promise<DenoiseBridgeDeepFilter | null>>();

export interface DenoiseBridgeRnnoise {
  workletSource: string;
  wasmBase64: string;
  simdWasmBase64: string;
}

export interface DenoiseBridgeDeepFilter {
  workletSource: string;
  wasmBase64: string;
  modelBase64: string;
}

export interface DenoiseBridgeAssets {
  rnnoise?: DenoiseBridgeRnnoise;
  deepfilter?: DenoiseBridgeDeepFilter;
}

/** Loads the RNNoise worklet and wasm files shipped with the app for the WebView page. */
export function loadRnnoiseBridgeAssets(
  fetchImpl?: (input: string) => Promise<DenoiseResponse>,
): Promise<DenoiseBridgeRnnoise | null> {
  const key = `${RNNOISE_ASSETS.workletUrl}\u0000${RNNOISE_ASSETS.wasmUrl}\u0000${RNNOISE_ASSETS.simdWasmUrl}`;
  const cached = rnnoiseBridgeCache.get(key);
  if (cached) return cached;
  const request = fetchImpl ?? ((input: string) => defaultFetch(input));
  const promise = (async () => {
    try {
      const [workletResponse, wasmResponse, simdResponse] = await Promise.all([
        request(RNNOISE_ASSETS.workletUrl),
        request(RNNOISE_ASSETS.wasmUrl),
        request(RNNOISE_ASSETS.simdWasmUrl),
      ]);
      if (!workletResponse.ok || !wasmResponse.ok || !simdResponse.ok) return null;
      const [workletSource, wasm, simd] = await Promise.all([
        workletResponse.text?.(),
        arrayBufferOf(wasmResponse),
        arrayBufferOf(simdResponse),
      ]);
      if (typeof workletSource !== "string" || workletSource.length === 0) return null;
      return {
        workletSource,
        wasmBase64: base64Of(wasm),
        simdWasmBase64: base64Of(simd),
      };
    } catch {
      rnnoiseBridgeCache.delete(key);
      return null;
    }
  })();
  rnnoiseBridgeCache.set(key, promise);
  return promise;
}

function standaloneModule(source: string): string {
  return source
    .replace(/^\s*import\s+[^;\n]*;\s*$/gm, "")
    .replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, "")
    .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "");
}

async function verifyFile(
  buffer: ArrayBuffer,
  file: DeepFilterFile,
): Promise<boolean> {
  if (buffer.byteLength !== file.size) return false;
  const subtle = (globalThis as {
    crypto?: { subtle?: { digest(algorithm: string, data: ArrayBuffer): Promise<ArrayBuffer> } };
  }).crypto?.subtle;
  if (!subtle) return true;
  const digest = new Uint8Array(await subtle.digest("SHA-256", buffer));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex === file.sha256;
}

function defaultFetch(
  input: string,
  init?: { cache?: string },
): Promise<DenoiseResponse> {
  return (fetch as unknown as (
    input: string,
    init?: { cache?: string },
  ) => Promise<DenoiseResponse>)(input, init);
}

async function fetchDeepFilterFile(
  fetchImpl: (input: string, init?: { cache?: string }) => Promise<DenoiseResponse>,
  url: string,
  file: DeepFilterFile,
): Promise<ArrayBuffer> {
  const response = await fetchImpl(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`failed to fetch ${file.name}: ${response.status}`);
  const buffer = await arrayBufferOf(response);
  if (!(await verifyFile(buffer, file))) throw new Error(`${file.name} does not match`);
  return buffer;
}

/** Loads DeepFilterNet3 files from the API origin's `/denoise/dfn/` and combines its imports into one worklet. */
export function loadDeepFilterBridgeAssets(
  baseUrl: string,
  fetchImpl?: (input: string, init?: { cache?: string }) => Promise<DenoiseResponse>,
): Promise<DenoiseBridgeDeepFilter | null> {
  const request = fetchImpl ?? defaultFetch;
  const cached = deepFilterBridgeCache.get(baseUrl);
  if (cached) return cached;
  const promise = (async () => {
    try {
      const manifestUrl = new URL("manifest.json", baseUrl).href;
      const manifestResponse = await request(manifestUrl, { cache: "no-cache" });
      if (!manifestResponse.ok) return null;
      const manifestBuffer = await arrayBufferOf(manifestResponse);
      if (manifestBuffer.byteLength > MAX_DEEP_FILTER_MANIFEST_BYTES) return null;
      const manifest = parseDeepFilterManifest(
        JSON.parse(new TextDecoder().decode(new Uint8Array(manifestBuffer))),
      );
      const dir = new URL(`${manifest.version}/`, manifestUrl).href;
      const urlOf = (name: string) => new URL(name, dir).href;
      const fileOf = (name: string) => manifest.files.find((file) => file.name === name);
      const wasmFile = fileOf(DEEPFILTER_WASM);
      const modelFile = fileOf(DEEPFILTER_MODEL);
      const workletFile = fileOf(DEEPFILTER_WORKLET);
      if (!wasmFile || !modelFile || !workletFile) return null;
      const textOf = async (name: string) => {
        const response = await request(urlOf(name));
        if (!response.ok) throw new Error(`failed to fetch ${name}`);
        return response.text?.() ?? "";
      };
      const [wasm, model, workletText, decoderText, glueText] = await Promise.all([
        fetchDeepFilterFile(request, urlOf(DEEPFILTER_WASM), wasmFile),
        fetchDeepFilterFile(request, urlOf(DEEPFILTER_MODEL), modelFile),
        textOf(DEEPFILTER_WORKLET),
        textOf(DEEPFILTER_TEXT_DECODER),
        textOf(DEEPFILTER_WASM_JS),
      ]);
      if (!workletText || !glueText) return null;
      const workletSource = [
        decoderText,
        standaloneModule(glueText),
        standaloneModule(workletText),
      ].join("\n");
      return {
        workletSource,
        wasmBase64: base64Of(wasm),
        modelBase64: base64Of(model),
      };
    } catch {
      deepFilterBridgeCache.delete(baseUrl);
      return null;
    }
  })();
  deepFilterBridgeCache.set(baseUrl, promise);
  return promise;
}

class TimeoutError extends Error {}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout },
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new TimeoutError("timed out")), ms);
    }),
  ]).finally(() => timers.clearTimeout(timer));
}

function defaultTimers(): {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
} {
  return { setTimeout, clearTimeout };
}

function simdSupported(wasm: DenoiseWasm | undefined): boolean {
  if (!wasm?.validate) return false;
  try {
    return wasm.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0,
        65, 0, 253, 15, 253, 98, 11,
      ]),
    );
  } catch {
    return false;
  }
}

const wasmCache = new Map<string, Promise<ArrayBuffer>>();

function loadRnnoiseWasm(env: DenoiseEnvironment): Promise<ArrayBuffer> {
  const wasm = env.WebAssembly ?? (globalThis as unknown as { WebAssembly?: DenoiseWasm }).WebAssembly;
  const url = simdSupported(wasm) ? RNNOISE_ASSETS.simdWasmUrl : RNNOISE_ASSETS.wasmUrl;
  const cached = wasmCache.get(url);
  if (cached) return cached;
  const fetchImpl = env.fetch;
  if (!fetchImpl) return Promise.reject(new Error("fetch is not available"));
  const promise = fetchImpl(url)
    .then(async (response) => {
      if (!response.ok) throw new Error(`failed to fetch RNNoise wasm: ${response.status}`);
      const binary = await arrayBufferOf(response);
      if (wasm?.validate && !wasm.validate(binary)) throw new Error("invalid RNNoise wasm");
      return binary;
    });
  wasmCache.set(url, promise);
  promise.catch(() => {
    if (wasmCache.get(url) === promise) wasmCache.delete(url);
  });
  return promise;
}

let deepFilterOverloaded = false;

interface Engine {
  input: DenoiseNode | null;
  node: DenoiseNode;
  destroy(): void;
}

/** Allows tests and callers to reset the per-session overload memory. */
export function resetDeepFilterOverloaded(): void {
  deepFilterOverloaded = false;
}

async function createRnnoiseEngine(
  ctx: DenoiseContext,
  env: DenoiseEnvironment,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout },
  loadTimeoutMs: number,
): Promise<Engine> {
  if (!ctx.audioWorklet || !env.AudioWorkletNode) throw new Error("AudioWorklet is not available");
  const fetchImpl = env.fetch;
  if (!fetchImpl) throw new Error("fetch is not available");
  const wasmLoading = loadRnnoiseWasm(env);
  try {
    const binary = await withTimeout(
      (async () => {
        const workletResponse = await fetchImpl(RNNOISE_ASSETS.workletUrl);
        if (!workletResponse.ok) {
          throw new Error(`failed to fetch RNNoise worklet: ${workletResponse.status}`);
        }
        const workletSource = await workletResponse.text?.();
        if (!workletSource) throw new Error("RNNoise worklet is empty");
        let workletUrl = RNNOISE_ASSETS.workletUrl;
        let blobUrl: string | null = null;
        if (env.Blob && env.createObjectURL) {
          blobUrl = env.createObjectURL(
            new env.Blob([workletSource], { type: "text/javascript" }),
          );
          workletUrl = blobUrl;
        }
        try {
          const [wasm] = await Promise.all([
            wasmLoading,
            ctx.audioWorklet!.addModule(workletUrl),
          ]);
          return wasm;
        } finally {
          if (blobUrl && env.revokeObjectURL) env.revokeObjectURL(blobUrl);
        }
      })(),
      loadTimeoutMs,
      timers,
    );
    const node = new env.AudioWorkletNode(
      ctx,
      "@sapphi-red/web-noise-suppressor/rnnoise",
      {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { maxChannels: 1, wasmBinary: binary },
      },
    );
    return {
      input: node,
      node,
      destroy: () => {
        try {
          node.disconnect();
          node.port?.postMessage("destroy");
        } catch {
          // Already released.
        }
      },
    };
  } catch (error) {
    const url = simdSupported(env.WebAssembly) ? RNNOISE_ASSETS.simdWasmUrl : RNNOISE_ASSETS.wasmUrl;
    const cached = wasmCache.get(url);
    if (cached === wasmLoading) wasmCache.delete(url);
    throw error;
  }
}

function createBypass(ctx: DenoiseContext): Engine {
  const node = ctx.createGain?.() ?? { connect() {}, disconnect() {} };
  return { input: node, node, destroy: () => node.disconnect() };
}

interface DeepFilterLoaded {
  workletUrl: string;
  module: DenoiseWasmModule;
  model: ArrayBuffer;
}

const deepFilterCache = new Map<string, Promise<DeepFilterLoaded>>();

function loadDeepFilterAssets(
  base: string,
  env: DenoiseEnvironment,
): Promise<DeepFilterLoaded> {
  const cached = deepFilterCache.get(base);
  if (cached) return cached;
  const fetchImpl = env.fetch;
  const wasm = env.WebAssembly ?? (globalThis as unknown as { WebAssembly?: DenoiseWasm }).WebAssembly;
  const compileWasm = wasm?.compile;
  if (!fetchImpl || !compileWasm) return Promise.reject(new Error("DeepFilter is not available"));
  const promise = (async () => {
    const manifestUrl = new URL("manifest.json", base).href;
    const response = await fetchImpl(manifestUrl, { cache: "no-cache" });
    if (!response.ok) throw new Error(`failed to fetch manifest: ${response.status}`);
    const buffer = await arrayBufferOf(response);
    if (buffer.byteLength > MAX_DEEP_FILTER_MANIFEST_BYTES) throw new Error("manifest is too large");
    const manifest = parseDeepFilterManifest(
      JSON.parse(new TextDecoder().decode(new Uint8Array(buffer))),
    );
    const dir = new URL(`${manifest.version}/`, manifestUrl).href;
    const urlOf = (name: string) => new URL(name, dir).href;
    const fileOf = (name: string) => manifest.files.find((file) => file.name === name)!;
    const [wasmBuffer, model] = await Promise.all([
      fetchDeepFilterFile(fetchImpl, urlOf(DEEPFILTER_WASM), fileOf(DEEPFILTER_WASM)),
      fetchDeepFilterFile(fetchImpl, urlOf(DEEPFILTER_MODEL), fileOf(DEEPFILTER_MODEL)),
    ]);
    const module = await compileWasm(wasmBuffer);
    return { workletUrl: urlOf(DEEPFILTER_WORKLET), module, model };
  })();
  deepFilterCache.set(base, promise);
  promise.catch(() => {
    if (deepFilterCache.get(base) === promise) deepFilterCache.delete(base);
  });
  return promise;
}

async function ensureRunning(
  ctx: DenoiseContext,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout },
  resumeTimeoutMs: number,
): Promise<boolean> {
  if (ctx.state === "running") return true;
  if (!ctx.resume) return false;
  await Promise.race([
    ctx.resume().catch(() => {}),
    new Promise((resolve) => timers.setTimeout(resolve, resumeTimeoutMs)),
  ]);
  return ctx.state === "running";
}

async function createDeepFilterEngineBeside(
  primary: DenoiseContext,
  rawStream: DenoiseStream,
  env: DenoiseEnvironment,
  assets: Promise<DeepFilterLoaded>,
  events: { onOverload: () => void; onError: () => void },
  cancelled: () => boolean,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout },
  initTimeoutMs: number,
): Promise<Engine> {
  const AudioContextClass = env.AudioContext;
  if (!AudioContextClass) throw new Error("AudioContext is not available");
  const loaded = await assets;
  if (cancelled()) throw new Error("DeepFilter creation cancelled");
  const own = new AudioContextClass({ sampleRate: SAMPLE_RATE });
  let node: DenoiseNode | null = null;
  let sourceNode: DenoiseNode | null = null;
  try {
    if (own.sampleRate !== SAMPLE_RATE) throw new Error("unsupported sample rate");
    if (!own.audioWorklet || !env.AudioWorkletNode) throw new Error("AudioWorklet is not available");
    await withTimeout(own.audioWorklet.addModule(loaded.workletUrl), initTimeoutMs, timers);
    if (cancelled()) throw new Error("DeepFilter creation cancelled");
    node = new env.AudioWorkletNode(own, PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { module: loaded.module, model: loaded.model },
    });
    const worklet = node;
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        worklet.onprocessorerror = () => reject(new Error("DeepFilter processor error"));
        if (!worklet.port) {
          reject(new Error("DeepFilter port is not available"));
          return;
        }
        const port = worklet.port;
        port.onmessage = (event: { data?: unknown }) => {
          const data = event.data as { type?: string; message?: string } | undefined;
          if (data?.type === "ready") resolve();
          else if (data?.type === "error") reject(new Error(data.message ?? "error"));
        };
      }),
      initTimeoutMs,
      timers,
    );
    if (cancelled()) throw new Error("DeepFilter creation cancelled");
    worklet.onprocessorerror = () => events.onError();
    const activePort = worklet.port;
    if (activePort) {
      activePort.onmessage = (event: { data?: unknown }) => {
        const data = event.data as { type?: string } | undefined;
        if (data?.type === "overload") events.onOverload();
        else if (data?.type === "error") events.onError();
      };
    }
    if (!(await ensureRunning(own, timers, RESUME_TIMEOUT_MS))) {
      throw new Error("AudioContext is not running");
    }
    const input = own.createMediaStreamSource(rawStream);
    const output = own.createMediaStreamDestination();
    input.connect(worklet);
    worklet.connect(output);
    const bridge = primary.createMediaStreamSource(output.stream);
    sourceNode = input;
    return {
      input: null,
      node: bridge,
      destroy: () => {
        try {
          bridge.disconnect();
          sourceNode?.disconnect();
        } catch {
          // Already released.
        }
        try {
          worklet.port && (worklet.port.onmessage = null);
          worklet.onprocessorerror = null;
          worklet.disconnect();
          worklet.port?.postMessage({ type: "stop" });
          worklet.port?.close?.();
        } catch {
          // Already stopped.
        }
        void own.close?.().catch(() => {});
      },
    };
  } catch (error) {
    if (node) {
      try {
        node.disconnect();
        node.port?.postMessage({ type: "stop" });
      } catch {
        // Ignore teardown failure.
      }
    }
    void own.close?.().catch(() => {});
    throw error;
  }
}

export interface DenoiseOptions {
  env?: DenoiseEnvironment;
  deepFilterBaseUrl?: string | null;
  onStatus?: (status: MeshDenoiseStatus) => void;
  loadTimeoutMs?: number;
  initTimeoutMs?: number;
  resumeTimeoutMs?: number;
}

export interface DenoiseResult {
  stream: DenoiseStream;
  status: MeshDenoiseStatus;
}

export function defaultDenoiseEnvironment(): DenoiseEnvironment {
  const scope = globalThis as unknown as {
    AudioContext?: new (options?: { sampleRate?: number }) => DenoiseContext;
    webkitAudioContext?: new (options?: { sampleRate?: number }) => DenoiseContext;
    AudioWorkletNode?: new (
      context: DenoiseContext,
      name: string,
      options?: Record<string, unknown>,
    ) => DenoiseNode;
    fetch?: DenoiseEnvironment["fetch"];
    Blob?: DenoiseEnvironment["Blob"];
    URL?: {
      createObjectURL?(blob: unknown): string;
      revokeObjectURL?(url: string): void;
    };
    WebAssembly?: DenoiseWasm;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  return {
    AudioContext: scope.AudioContext ?? scope.webkitAudioContext,
    AudioWorkletNode: scope.AudioWorkletNode,
    fetch: scope.fetch,
    Blob: scope.Blob,
    createObjectURL: scope.URL?.createObjectURL,
    revokeObjectURL: scope.URL?.revokeObjectURL,
    WebAssembly: scope.WebAssembly,
    timers: { setTimeout: scope.setTimeout, clearTimeout: scope.clearTimeout },
  };
}

/**
 * Applies the chosen AI noise removal to a raw microphone stream. Returns the
 * processed stream (or the raw one when processing is unavailable) together
 * with the status; live changes such as DeepFilter loading completion,
 * fallback or overload are reported through `onStatus`.
 */
export async function denoiseMicrophone(
  rawStream: DenoiseStream,
  mode: Exclude<MeshDenoiseMode, "off">,
  options: DenoiseOptions = {},
): Promise<DenoiseResult> {
  const env = options.env ?? defaultDenoiseEnvironment();
  const timers = env.timers ?? defaultTimers();
  const loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
  const initTimeoutMs = options.initTimeoutMs ?? INIT_TIMEOUT_MS;
  const resumeTimeoutMs = options.resumeTimeoutMs ?? RESUME_TIMEOUT_MS;
  const rawTrack = rawStream.getAudioTracks()[0];
  if (!rawTrack || !env.AudioContext || !env.AudioWorkletNode) {
    options.onStatus?.("unavailable");
    return { stream: rawStream, status: "unavailable" };
  }
  let ctx: DenoiseContext | null = null;
  let source: DenoiseNode | null = null;
  let destination: (DenoiseNode & { stream: DenoiseStream }) | null = null;
  let current: Engine | null = null;
  let outputStream: DenoiseStream | null = null;
  let status: MeshDenoiseStatus = "active";
  let released = false;

  const setStatus = (next: MeshDenoiseStatus) => {
    status = next;
    options.onStatus?.(next);
  };
  const use = (engine: Engine) => {
    if (released) {
      engine.destroy();
      return;
    }
    const previous = current;
    current = engine;
    if (source && destination) {
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
      if (engine.input) source.connect(engine.input);
      engine.node.connect(destination);
    }
    previous?.destroy();
  };
  const fallBack = (reason: "fallback" | "overloaded") => {
    if (released || !ctx) return;
    const context = ctx;
    void createRnnoiseEngine(context, env, timers, loadTimeoutMs).then(
      (engine) => {
        use(engine);
        setStatus(reason);
      },
      () => {
        if (released) return;
        use(createBypass(context));
        setStatus("unavailable");
      },
    );
  };
  const deepFilterEvents = {
    onOverload: () => {
      deepFilterOverloaded = true;
      fallBack("overloaded");
    },
    onError: () => fallBack("fallback"),
  };

  try {
    ctx = new env.AudioContext({ sampleRate: SAMPLE_RATE });
    if (ctx.sampleRate !== SAMPLE_RATE) throw new Error("unsupported sample rate");
    const context = ctx;
    if (mode === "deepfilter" && deepFilterOverloaded) {
      current = await createRnnoiseEngine(context, env, timers, loadTimeoutMs);
      status = "overloaded";
    } else if (mode === "deepfilter" && options.deepFilterBaseUrl) {
      const deepFilter = createDeepFilterEngineBeside(
        context,
        rawStream,
        env,
        loadDeepFilterAssets(options.deepFilterBaseUrl, env),
        deepFilterEvents,
        () => released,
        timers,
        initTimeoutMs,
      );
      try {
        current = await withTimeout(deepFilter, loadTimeoutMs, timers);
      } catch (error) {
        const timedOut = error instanceof TimeoutError;
        try {
          current = await createRnnoiseEngine(context, env, timers, loadTimeoutMs);
          status = timedOut ? "loading" : "fallback";
        } catch (rnnoiseError) {
          if (!timedOut) throw rnnoiseError;
          current = createBypass(context);
          status = "unavailable";
        }
        if (timedOut) {
          const waiting = status;
          deepFilter.then(
            (engine) => {
              use(engine);
              if (!released) setStatus("active");
            },
            () => {
              if (!released && waiting === "loading") setStatus("fallback");
            },
          );
        }
      }
    } else if (mode === "deepfilter") {
      // No DeepFilter server configured: fall back to the lightweight model.
      current = await createRnnoiseEngine(context, env, timers, loadTimeoutMs);
      status = "fallback";
    } else {
      current = await createRnnoiseEngine(context, env, timers, loadTimeoutMs);
    }
    if (!(await ensureRunning(context, timers, resumeTimeoutMs))) {
      throw new Error("AudioContext is not running");
    }
    source = context.createMediaStreamSource(rawStream);
    destination = context.createMediaStreamDestination();
    if (current.input) source.connect(current.input);
    current.node.connect(destination);
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error("no processed track");
    const inputNode = source;
    const release = () => {
      if (released) return;
      released = true;
      try {
        inputNode.disconnect();
      } catch {
        // Already disconnected.
      }
      current?.destroy();
      rawTrack.stop();
      void context.close?.().catch(() => {});
    };
    const stop = track.stop.bind(track);
    track.stop = () => {
      stop();
      release();
    };
    rawTrack.addEventListener?.("ended", () => track.stop(), { once: true });
    outputStream = { getTracks: () => destination!.stream.getTracks(), getAudioTracks: () => destination!.stream.getAudioTracks() };
    options.onStatus?.(status);
    return { stream: outputStream, status };
  } catch {
    released = true;
    current?.destroy();
    void ctx?.close?.().catch(() => {});
    options.onStatus?.("unavailable");
    return { stream: rawStream, status: "unavailable" };
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Decodes the bridge assets for the WebView page (exposed for tests). */
export function decodeBridgeBase64(value: string): Uint8Array {
  return base64ToBytes(value);
}
